import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { assertToken } from "./token.ts";
import { Sessions, setCookie } from "./session.ts";
import { Store } from "./db.ts";
import { StatusdClient } from "./statusd-client.ts";
import { ID_RE, MAX_LINE, validateCommand } from "./validate.ts";
import { runValidation as runSet, DEFAULT_CORPUS_DIR, loadSet, settingsHash, type StopSignal } from "./runner.ts";
import { CORPUS_ID_RE, STATION_RE, QsrError, corpusDetail, findQsr, listCorpus, readTraceCached } from "./corpus.ts";
import { DrillTracker, drillOf, processOf } from "./drills.ts";
import type { ConnInfo, DrillRecord, Hello, Line, ProcessLine, StateLine, ValidationRun } from "./types.ts";

export interface BridgeOptions {
  statusdAddr: string; // host:port of statusd
  token: string;
  port: number; // bridge port (0 = ephemeral, tests)
  consolePort?: number; // default 4310
  dbPath?: string; // default console/.data/bridge.sqlite
  corpusDir?: string;
  validationTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  connectTimeoutMs?: number;
  graceMs?: number;
  log?: (msg: string) => void;
  /** procs.conf drill_duration_s (default the shipped 70 s): bounds a drill without its end line */
  drillDurationS?: number;
  /** a replay with no end line is taken as over once the target has been idle this long (default 640 s) */
  replayIdleMaxMs?: number;
  /** M1: run-quakestop.sh's one-time launch secret, exchanged once at POST /api/session for a session cookie */
  launchSecret?: string;
  /** dev/e2e only (QS_DEV_SESSION): a session cookie value accepted without an exchange */
  devSession?: string;
}

export interface Bridge {
  port: number;
  client: StatusdClient;
  store: Store;
  readonly validating: boolean;
  runValidation(setId: string, classes?: string[]): Promise<ValidationRun>;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const DEFAULT_DB = join(dirname(fileURLToPath(import.meta.url)), "..", ".data", "bridge.sqlite");
const MAX_WS_CLIENTS = 32;
/** wave lines are batched into one WS message per WAVE_FLUSH_MS; at most WAVE_MAX_PENDING are buffered (oldest dropped). */
const WAVE_FLUSH_MS = 100;
const WAVE_MAX_PENDING = 600;
const MAX_PROCESSES = 64;
/** GET /api/events/:id/waves: event ids are statusd's (`ev-<ms>-<boot>`) or the store's (any up to 128). */
const EVENT_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_WAVE_STATIONS = 8;
/** L3: a WS client this far behind is dropped rather than buffered without bound */
const WS_MAX_BUFFERED = 1024 * 1024;
/** M3: never framed */
const FRAME_HEADERS = { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'" } as const;

/**
 * kind:"settings" for the console: the active settings (hello.settings, then each `settings` line), their
 * revision, and the hash a validation run started now is recorded under (runner.ts settingsHash of the
 * same object). A detector rejection carries rejected_rev + detail, with the unchanged old object.
 */
function settingsMsg(l: Line | Hello, fromHello: boolean): Record<string, unknown> {
  const settings = (l as Record<string, unknown>).settings;
  const msg: Record<string, unknown> = { kind: "settings", settings: settings ?? null, settings_hash: settingsHash(settings) };
  if (fromHello) msg.from_hello = true;
  else {
    const { settings_rev, rejected_rev, deferred_rev, detail } = l as Record<string, unknown>;
    if (typeof settings_rev === "number") msg.settings_rev = settings_rev;
    if (typeof rejected_rev === "number") msg.rejected_rev = rejected_rev;
    // H2b: the detector holds a valid revision until its open event closes; a plain line follows when applied
    if (typeof deferred_rev === "number") msg.deferred_rev = deferred_rev;
    if (typeof detail === "string") msg.detail = detail.slice(0, 200);
  }
  return msg;
}

interface WaveLine {
  station: string;
  t0: string;
  rate_hz: number;
  z: (number | null)[];
  ratio: number | null;
}

/** Shape check for a `wave` line (docs/statusd-protocol.md); returns the forwarded subset or undefined. */
export function waveOf(l: Line): WaveLine | undefined {
  const { station, t0, rate_hz, z, ratio } = l as Record<string, unknown>;
  if (typeof station !== "string" || !STATION_RE.test(station)) return undefined;
  if (typeof t0 !== "string" || !/^\d{1,20}$/.test(t0)) return undefined;
  if (typeof rate_hz !== "number" || !(rate_hz > 0 && rate_hz <= 1000)) return undefined;
  if (!Array.isArray(z) || z.length === 0 || z.length > 200 || !z.every((x) => x === null || typeof x === "number")) return undefined;
  return { station, t0, rate_hz, z: z as (number | null)[], ratio: typeof ratio === "number" ? ratio : null };
}

export async function startBridge(opts: BridgeOptions): Promise<Bridge> {
  const token = assertToken(opts.token);
  const log = opts.log ?? ((m) => console.error(`[bridge] ${m}`));
  const consolePort = opts.consolePort ?? 4310;
  const allowedOrigins = new Set([`http://127.0.0.1:${consolePort}`, `http://localhost:${consolePort}`]);

  const store = new Store(opts.dbPath ?? DEFAULT_DB);
  const abandoned = store.abandonRunning();
  if (abandoned) log(`closed ${abandoned} validation run(s) left running by a previous bridge`);
  const lostDrills = store.abandonDrills();
  if (lostDrills) log(`marked ${lostDrills} drill(s) left running by a previous bridge as lost`);
  const client = new StatusdClient({ addr: opts.statusdAddr, token, backoffMinMs: opts.backoffMinMs, backoffMaxMs: opts.backoffMaxMs, connectTimeoutMs: opts.connectTimeoutMs, log });
  const sessions = new Sessions(opts.launchSecret, opts.devSession);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_LINE });

  let lastConn: ConnInfo = { status: "disconnected" };
  let validating = false;

  const broadcast = (msg: Record<string, unknown>) => {
    const data = JSON.stringify(msg);
    for (const ws of wss.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // L3: a client that stopped reading is dropped, not buffered for without bound
      if (ws.bufferedAmount > WS_MAX_BUFFERED) {
        log("dropped a WebSocket client more than 1 MB behind");
        ws.terminate();
        continue;
      }
      ws.send(data);
    }
  };
  /**
   * A replay is running on the target: from its start line to its end line. If the end line is missed (a connection
   * gap), the flag clears once the target's own lines show the replay is over: the state line idle (not detecting,
   * no open event) and the replayer reported not running after the replay started; or idle for replayIdleMaxMs
   * (longer than any replay: drill_duration_s is at most 600 s).
   */
  let replaying = false;
  let replayStartT: string | undefined;
  let idleSince: number | undefined;
  const replayIdleMaxMs = opts.replayIdleMaxMs ?? 640_000;
  const replayerDone = () => {
    const r = processes.get("replayer");
    return !!r && r.state !== "running" && replayStartT !== undefined && /^\d{1,20}$/.test(r.t) && BigInt(r.t) > BigInt(replayStartT);
  };
  const checkReplayOver = () => {
    if (!replaying) return;
    const st = client.lastState as Record<string, unknown> | undefined;
    const idle = !!st && st.detecting !== true && st.event_id === undefined;
    if (!idle) {
      idleSince = undefined;
      return;
    }
    idleSince ??= Date.now();
    if (replayerDone() || Date.now() - idleSince >= replayIdleMaxMs) {
      replaying = false;
      log("no replay end line: the target is idle and its replay is over");
    }
  };
  // lag_ms / clock_offset_ms: the latest state line's lag over the link's fastest delivery, and the host − target
  // clock offset it is measured against, tracked through drift and steps (clock-offset.ts); never the host clock
  // minus a target stamp
  const stateMsg = () => {
    const lag = client.lastStateLag;
    return {
      kind: "state", state: client.lastState ?? null, hello: client.lastHello ?? null, replaying,
      ...(lag ? { lag_ms: Math.round(lag.lagMs * 1000) / 1000, clock_offset_ms: Math.round(lag.offsetMs * 1000) / 1000 } : {}),
    };
  };

  client.on("conn", (c) => {
    lastConn = c;
    // statusd does not resend lines after a reconnect: a drill running across the gap gets no end line from us
    if (c.status !== "connected") drills.onGap();
    broadcast({ kind: "conn", ...c });
  });
  // a statusd restart (new boot_id) ends whatever replay the old one reported
  let bootId: string | undefined;
  client.on("hello", (h) => {
    if (bootId !== undefined && h.boot_id !== bootId) replaying = false;
    bootId = h.boot_id;
  });
  client.on("hello", () => broadcast(stateMsg()));
  // active settings: from hello (no revision yet), then every `settings` line; replayed to new consoles
  let lastSettings: Record<string, unknown> | undefined;
  client.on("hello", (h) => {
    lastSettings = settingsMsg(h, true);
    broadcast(lastSettings);
  });
  client.on("settings", (l) => {
    lastSettings = settingsMsg(l, false);
    broadcast(lastSettings);
  });
  client.on("state", () => {
    checkReplayOver();
    broadcast(stateMsg());
  });
  client.on("event", (l) => {
    try {
      // counts: the store's true count, so the console's Events count is never the list's fetch limit (defect 5)
      if (store.upsertEvent(l.event) !== "unchanged") broadcast({ kind: "event", event: l.event, counts: store.countEvents() });
    } catch (e) {
      log(`dropped invalid event line: ${(e as Error).message}`);
    }
  });
  // wave lines: batched and throttled; never passed through as kind:"line"
  let wavePending: WaveLine[] = [];
  let waveTimer: NodeJS.Timeout | undefined;
  const flushWaves = () => {
    waveTimer = undefined;
    if (wavePending.length === 0) return;
    const waves = wavePending;
    wavePending = [];
    broadcast({ kind: "wave", waves });
  };
  // latest process line per name, replayed to every new console connection (the priority map, Processes & drills)
  const processes = new Map<string, ProcessLine>();
  client.on("hello", () => processes.clear());
  // drills: tracked from start to end line, persisted, sent as kind:"drill" (never as raw lines)
  const drills = new DrillTracker({
    store,
    processes: () => processes,
    devFixture: () => client.lastHello?.source === "dev-fixture",
    onChange: (d: DrillRecord) => broadcast({ kind: "drill", drill: d }),
    log,
    drillDurationS: opts.drillDurationS,
  });
  client.on("line", (l: Line) => {
    if (l.type === "wave") {
      const w = waveOf(l);
      if (!w) return;
      wavePending.push(w);
      if (wavePending.length > WAVE_MAX_PENDING) wavePending.splice(0, wavePending.length - WAVE_MAX_PENDING);
      waveTimer ??= setTimeout(flushWaves, WAVE_FLUSH_MS);
      return;
    }
    if (l.type === "process") {
      const p = processOf(l);
      if (!p) return log("dropped malformed process line");
      if (!processes.has(p.name) && processes.size >= MAX_PROCESSES) return;
      drills.onProcess(p);
      processes.set(p.name, p);
      if (p.name === "replayer") checkReplayOver();
      broadcast({ kind: "line", line: p });
      return;
    }
    if (l.type === "drill") {
      const d = drillOf(l);
      if (!d) return log("dropped malformed drill line");
      drills.onDrill(d);
      return;
    }
    if (l.type === "replay") {
      if (l.phase === "start") {
        replaying = true;
        replayStartT = l.t;
        idleSince = undefined;
      } else if (l.phase === "end") replaying = false;
      drills.onReplay(l);
    }
    if (l.type === "health") drills.onHealth(l);
    if (!["hello", "state", "event", "reply", "settings"].includes(l.type)) broadcast({ kind: "line", line: l });
  });

  let current: Promise<unknown> = Promise.resolve();
  let runStop: StopSignal | undefined;
  /** Starts a validation run; resolves once the run has an id. `done` settles when it finishes. */
  async function launch(setId: string, classes?: string[]): Promise<{ runId: string; done: Promise<ValidationRun> }> {
    if (validating) throw new Error("validation already running");
    validating = true;
    let onFirst!: (id: string) => void;
    const first = new Promise<string>((r) => (onFirst = r));
    let seen = false;
    const stop: StopSignal = { stopped: false };
    runStop = stop;
    const done = runSet({
      client, store, setId, classes, corpusDir: opts.corpusDir ?? DEFAULT_CORPUS_DIR, timeoutMs: opts.validationTimeoutMs, graceMs: opts.graceMs, stop,
      onProgress: (run) => {
        broadcast({ kind: "run", run });
        if (!seen) {
          seen = true;
          onFirst(run.id);
        }
      },
    });
    const settle = () => {
      validating = false;
      if (runStop === stop) runStop = undefined;
    };
    current = done.then(settle, settle);
    const runId = await Promise.race([first, done.then(() => first)]);
    return { runId, done };
  }
  async function runValidation(setId: string, classes?: string[]): Promise<ValidationRun> {
    return (await launch(setId, classes)).done;
  }

  // ---- HTTP ----
  let boundPort = 0;
  const hostOk = (h: string | undefined) => h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;

  const send = (res: http.ServerResponse, status: number, body?: unknown, origin?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", ...FRAME_HEADERS };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["access-control-allow-credentials"] = "true";
      headers["vary"] = "Origin";
    }
    res.writeHead(status, headers);
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };

  function readBody(req: http.IncomingMessage): Promise<string | "too_large"> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > MAX_LINE) {
          chunks.length = 0;
          resolve("too_large");
          req.pause();
          req.removeAllListeners("data");
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  const STATUS_FOR: Record<string, number> = { E_CMD: 400, E_ARG: 400, E_SIZE: 413, E_BUSY: 409, E_AUTH: 502 };

  async function handleCommand(req: http.IncomingMessage, res: http.ServerResponse, origin: string) {
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { ok: false, error: "E_CMD" }, origin);
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_LINE) {
      res.setHeader("connection", "close");
      return send(res, 413, { ok: false, error: "E_SIZE" }, origin);
    }
    const raw = await readBody(req);
    if (raw === "too_large") {
      res.setHeader("connection", "close");
      return send(res, 413, { ok: false, error: "E_SIZE" }, origin);
    }
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { ok: false, error: "E_ARG" }, origin);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return send(res, 400, { ok: false, error: "E_ARG" }, origin);
    const v = validateCommand(body.cmd, body.args === undefined ? [] : body.args, raw);
    if (!v.ok) return send(res, STATUS_FOR[v.error] ?? 400, { ok: false, error: v.error, ...(v.detail ? { detail: v.detail } : {}) }, origin);
    if (!client.connected) return send(res, 503, { ok: false, error: "statusd not connected" }, origin);
    // H2b: vote_k is 1..n, n = the stations the target reports (statusd re-checks it on the merged settings)
    if (v.cmd === "settings") {
      const k = (v.args[0] as Record<string, unknown>).vote_k;
      const n = Array.isArray(client.lastHello?.stations) ? client.lastHello!.stations.length : 0;
      if (typeof k === "number" && n > 0 && k > n) return send(res, 400, { ok: false, error: "E_ARG", detail: "vote_k is above the number of stations" }, origin);
    }

    if (v.cmd === "validate") {
      // Run by the bridge itself (replay each corpus event, collect results).
      if (validating) return send(res, 409, { ok: false, error: "E_BUSY" }, origin);
      try {
        const { runId, done } = await launch(v.args[0] as string, v.args[1] as string[] | undefined);
        done.catch(() => {});
        return send(res, 202, { ok: true, run_id: runId }, origin);
      } catch (e) {
        // L8: generic to the client; the reason goes to the bridge log
        log(`validate refused: ${(e as Error).message}`);
        return send(res, 400, { ok: false, error: "E_ARG", detail: "the validation set could not be loaded" }, origin);
      }
    }

    // `stop` during a validation run also ends the run (the event in progress is left unscored), then stops the replay
    if (v.cmd === "stop" && validating && runStop && !runStop.stopped) {
      runStop.stopped = true;
      runStop.onStop?.();
    }

    try {
      const reply = await client.sendCommand(v.cmd, v.args);
      return send(res, reply.ok ? 200 : STATUS_FOR[reply.error ?? ""] ?? 400, reply, origin);
    } catch (e) {
      log(`command not delivered: ${(e as Error).message}`);
      return send(res, 503, { ok: false, error: "statusd unavailable" }, origin);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostOk(req.headers.host)) return send(res, 403, { error: "bad host" });
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) return send(res, 403, { error: "origin not allowed" });
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (method === "OPTIONS") {
        if (!origin) return send(res, 403, { error: "origin required" });
        res.writeHead(204, {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "600",
          vary: "Origin",
          ...FRAME_HEADERS,
        });
        return res.end();
      }

      // M1: the launch secret for a session cookie (once), and a session check for a reload
      if (path === "/api/session") {
        if (method === "GET") return sessions.valid(req.headers.cookie) ? send(res, 200, { ok: true }, origin) : send(res, 401, { ok: false, error: "E_AUTH" }, origin);
        if (method !== "POST") return send(res, 405, { error: "method not allowed" }, origin);
        if (!origin) return send(res, 403, { error: "origin required" });
        if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return send(res, 415, { ok: false, error: "E_ARG" }, origin);
        const raw = await readBody(req);
        let secret: unknown;
        try {
          secret = raw === "too_large" ? undefined : JSON.parse(raw)?.secret;
        } catch {
          secret = undefined;
        }
        const value = sessions.exchange(secret);
        if (!value) return send(res, 401, { ok: false, error: "E_AUTH", detail: "launch link not valid or already used" }, origin);
        res.setHeader("set-cookie", setCookie(value));
        return send(res, 200, { ok: true }, origin);
      }
      if (path.startsWith("/api/") && !sessions.valid(req.headers.cookie)) return send(res, 401, { ok: false, error: "E_AUTH", detail: "session required" }, origin);

      if (path === "/api/commands") {
        if (method !== "POST") return send(res, 405, { error: "method not allowed" }, origin);
        if (!origin) return send(res, 403, { error: "origin required" });
        return await handleCommand(req, res, origin);
      }
      if (method !== "GET") return send(res, 405, { error: "method not allowed" }, origin);

      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
      if (path === "/api/events") {
        // offset: an older page of the newest-first list (the console's Show older); anything else is 0
        const offset = Math.min(1_000_000, Math.max(0, Math.floor(Number(url.searchParams.get("offset"))) || 0));
        return send(res, 200, store.listEvents(limit, offset), origin);
      }
      if (path === "/api/event-counts") return send(res, 200, store.countEvents(), origin);
      if (path === "/api/runs") return send(res, 200, store.listRuns(limit), origin);
      if (path === "/api/drills") return send(res, 200, store.listDrills(limit), origin);
      if (path === "/api/state") return send(res, 200, { conn: lastConn, ...stateMsg(), validating }, origin);
      if (path === "/api/corpus") return send(res, 200, listCorpus(opts.corpusDir ?? DEFAULT_CORPUS_DIR), origin);
      const cm = /^\/api\/corpus\/([^/]*)\/waves$/.exec(path);
      if (cm) {
        const corpusId = cm[1];
        const station = url.searchParams.get("station") ?? "";
        if (!CORPUS_ID_RE.test(corpusId) || !STATION_RE.test(station)) return send(res, 400, { error: "bad corpus id or station" }, origin);
        const file = findQsr(opts.corpusDir ?? DEFAULT_CORPUS_DIR, corpusId, station);
        if (!file) return send(res, 404, { error: "not found" }, origin);
        try {
          const t = await readTraceCached(file);
          return send(res, 200, { corpus_id: corpusId, station, net: t.net, sta: t.sta, rate_hz: t.rate_hz, t0_ns: t.t0_ns, link_delay_ms: t.link_delay_ms, n: t.n, z: t.z }, origin);
        } catch (e) {
          if (e instanceof QsrError) {
            log(`unreadable recording ${corpusId}/${station}: ${e.message}`);
            return send(res, 422, { error: "unreadable recording" }, origin);
          }
          throw e;
        }
      }
      const sm = /^\/api\/sets\/([^/]*)$/.exec(path);
      if (sm) {
        let setId: string;
        try {
          setId = decodeURIComponent(sm[1]);
        } catch {
          return send(res, 400, { error: "bad set id" }, origin);
        }
        if (!ID_RE.test(setId)) return send(res, 400, { error: "bad set id" }, origin);
        try {
          return send(res, 200, { set_id: setId, events: loadSet(opts.corpusDir ?? DEFAULT_CORPUS_DIR, setId) }, origin);
        } catch (e) {
          log(`set ${setId}: ${(e as Error).message}`);
          return send(res, 404, { error: "set not found" }, origin);
        }
      }
      const wm = /^\/api\/events\/([^/]*)\/waves$/.exec(path);
      if (wm) return await sendEventWaves(res, wm[1], origin);
      const m = /^\/api\/(events|runs|drills)\/([^/]{1,128})$/.exec(path);
      if (m) {
        let id: string;
        try {
          id = decodeURIComponent(m[2]);
        } catch {
          return send(res, 400, { error: "bad id" }, origin);
        }
        const found = m[1] === "events" ? store.getEvent(id) : m[1] === "runs" ? store.getRun(id) : store.getDrill(id);
        return found ? send(res, 200, found, origin) : send(res, 404, { error: "not found" }, origin);
      }
      return send(res, 404, { error: "not found" }, origin);
    } catch (e) {
      log(`request error: ${(e as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  });

  /** Z traces of an event's recording with each station's source citation (Event review). Bounded, ids validated. */
  async function sendEventWaves(res: http.ServerResponse, raw: string, origin: string | undefined) {
    let id: string;
    try {
      id = decodeURIComponent(raw);
    } catch {
      return send(res, 400, { error: "bad event id" }, origin);
    }
    if (!EVENT_ID_RE.test(id)) return send(res, 400, { error: "bad event id" }, origin);
    const ev = store.getEvent(id);
    if (!ev) return send(res, 404, { error: "not found" }, origin);
    const corpusId = typeof ev.corpus_id === "string" && CORPUS_ID_RE.test(ev.corpus_id) ? ev.corpus_id : null;
    if (!corpusId) return send(res, 200, { event_id: id, corpus_id: null, stations: [] }, origin);
    const dir = opts.corpusDir ?? DEFAULT_CORPUS_DIR;
    const meta = corpusDetail(dir, corpusId);
    const picked = Array.isArray(ev.picks) ? (ev.picks as { station?: unknown }[]).map((p) => p?.station).filter((x): x is string => typeof x === "string" && STATION_RE.test(x)) : [];
    const cites = meta?.citations ?? [...new Set(picked)].map((station) => ({ station, net: station.split(".")[0], sta: station.split(".")[1] }));
    const stations = await Promise.all(cites.slice(0, MAX_WAVE_STATIONS).map(async (c) => {
      const file = findQsr(dir, corpusId, c.station);
      if (!file) return { ...c, missing: true };
      try {
        const t = await readTraceCached(file);
        return { ...c, rate_hz: t.rate_hz, t0_ns: t.t0_ns, link_delay_ms: t.link_delay_ms, n: t.n, z: t.z };
      } catch (e) {
        if (e instanceof QsrError) {
          log(`unreadable recording ${corpusId}/${c.station}: ${e.message}`);
          return { ...c, error: "unreadable recording" };
        }
        throw e;
      }
    }));
    const body: Record<string, unknown> = { event_id: id, corpus_id: corpusId, stations };
    if (meta) {
      const { citations: _c, stations: _s, id: _i, ...rest } = meta;
      for (const [k, v] of Object.entries(rest)) if (v !== undefined) body[k] = v;
    }
    return send(res, 200, body, origin);
  }

  // ---- WebSocket upgrade: same-origin only ----
  server.on("upgrade", (req, socket, head) => {
    const deny = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path !== "/ws") return deny(404, "Not Found");
    if (!hostOk(req.headers.host)) return deny(403, "Forbidden");
    const origin = req.headers.origin;
    if (origin === undefined || !allowedOrigins.has(origin)) return deny(403, "Forbidden");
    if (!sessions.valid(req.headers.cookie)) return deny(401, "Unauthorized");
    if (wss.clients.size >= MAX_WS_CLIENTS) return deny(503, "Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {});
      ws.on("message", () => {}); // read-only channel; commands go through POST /api/commands
      ws.send(JSON.stringify({ kind: "conn", ...(client.connected ? { status: "connected", last_seen: client.lastSeen, since: client.connectedAt } : lastConn) }));
      ws.send(JSON.stringify(stateMsg()));
      if (lastSettings) ws.send(JSON.stringify(lastSettings));
      for (const p of processes.values()) ws.send(JSON.stringify({ kind: "line", line: p }));
      const lastDrill = drills.active ?? store.listDrills(1)[0];
      if (lastDrill) ws.send(JSON.stringify({ kind: "drill", drill: lastDrill }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, HOST, resolve);
  });
  boundPort = (server.address() as import("node:net").AddressInfo).port;
  client.start();

  return {
    port: boundPort,
    client,
    store,
    get validating() {
      return validating;
    },
    runValidation,
    async close() {
      clearTimeout(waveTimer);
      drills.close();
      client.stop(); // emits disconnect: a running validation aborts and saves its error state
      await current; // ...and must finish before the DB closes
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    },
  };
}
