import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { assertToken, consoleKeyFromToken, keyMatches } from "./token.ts";
import { Store } from "./db.ts";
import { StatusdClient } from "./statusd-client.ts";
import { MAX_LINE, validateCommand } from "./validate.ts";
import { runValidation as runSet, DEFAULT_CORPUS_DIR } from "./runner.ts";
import { CORPUS_ID_RE, STATION_RE, QsrError, findQsr, listCorpus, readQsrZ50, roundTrace } from "./corpus.ts";
import type { ConnInfo, Hello, Line, StateLine, ValidationRun } from "./types.ts";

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
}

export interface Bridge {
  port: number;
  client: StatusdClient;
  store: Store;
  readonly validating: boolean;
  runValidation(setId: string): Promise<ValidationRun>;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const DEFAULT_DB = join(dirname(fileURLToPath(import.meta.url)), "..", ".data", "bridge.sqlite");
const MAX_WS_CLIENTS = 32;
/** wave lines are batched into one WS message per WAVE_FLUSH_MS; at most WAVE_MAX_PENDING are buffered (oldest dropped). */
const WAVE_FLUSH_MS = 100;
const WAVE_MAX_PENDING = 600;
const MAX_PROCESSES = 64;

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
  const client = new StatusdClient({ addr: opts.statusdAddr, token, backoffMinMs: opts.backoffMinMs, backoffMaxMs: opts.backoffMaxMs, connectTimeoutMs: opts.connectTimeoutMs, log });
  const consoleKey = consoleKeyFromToken(token);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_LINE,
    // browsers require the server to echo one offered subprotocol
    handleProtocols: (protocols) => [...protocols].find((p) => p.startsWith("qs-key.")) ?? false,
  });

  let lastConn: ConnInfo = { status: "disconnected" };
  let validating = false;

  const broadcast = (msg: Record<string, unknown>) => {
    const data = JSON.stringify(msg);
    for (const ws of wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(data);
  };
  const stateMsg = () => ({ kind: "state", state: client.lastState ?? null, hello: client.lastHello ?? null });

  client.on("conn", (c) => {
    lastConn = c;
    broadcast({ kind: "conn", ...c });
  });
  client.on("hello", () => broadcast(stateMsg()));
  client.on("state", () => broadcast(stateMsg()));
  client.on("event", (l) => {
    try {
      if (store.upsertEvent(l.event) !== "unchanged") broadcast({ kind: "event", event: l.event });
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
  // latest process line per name, replayed to every new console connection (the priority map)
  const processes = new Map<string, Line>();
  client.on("hello", () => processes.clear());
  client.on("line", (l: Line) => {
    if (l.type === "wave") {
      const w = waveOf(l);
      if (!w) return;
      wavePending.push(w);
      if (wavePending.length > WAVE_MAX_PENDING) wavePending.splice(0, wavePending.length - WAVE_MAX_PENDING);
      waveTimer ??= setTimeout(flushWaves, WAVE_FLUSH_MS);
      return;
    }
    if (l.type === "process" && typeof l.name === "string" && (processes.has(l.name) || processes.size < MAX_PROCESSES)) processes.set(l.name, l);
    if (!["hello", "state", "event", "reply"].includes(l.type)) broadcast({ kind: "line", line: l });
  });

  let current: Promise<unknown> = Promise.resolve();
  /** Starts a validation run; resolves once the run has an id. `done` settles when it finishes. */
  async function launch(setId: string): Promise<{ runId: string; done: Promise<ValidationRun> }> {
    if (validating) throw new Error("validation already running");
    validating = true;
    let onFirst!: (id: string) => void;
    const first = new Promise<string>((r) => (onFirst = r));
    let seen = false;
    const done = runSet({
      client, store, setId, corpusDir: opts.corpusDir ?? DEFAULT_CORPUS_DIR, timeoutMs: opts.validationTimeoutMs, graceMs: opts.graceMs,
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
    };
    current = done.then(settle, settle);
    const runId = await Promise.race([first, done.then(() => first)]);
    return { runId, done };
  }
  async function runValidation(setId: string): Promise<ValidationRun> {
    return (await launch(setId)).done;
  }

  // ---- HTTP ----
  let boundPort = 0;
  const hostOk = (h: string | undefined) => h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;

  const send = (res: http.ServerResponse, status: number, body?: unknown, origin?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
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
    if (!v.ok) return send(res, STATUS_FOR[v.error] ?? 400, { ok: false, error: v.error }, origin);
    if (!client.connected) return send(res, 503, { ok: false, error: "statusd not connected" }, origin);

    if (v.cmd === "validate") {
      // Run by the bridge itself (replay each corpus event, collect results).
      if (validating) return send(res, 409, { ok: false, error: "E_BUSY" }, origin);
      try {
        const { runId, done } = await launch(v.args[0] as string);
        done.catch(() => {});
        return send(res, 202, { ok: true, run_id: runId }, origin);
      } catch (e) {
        return send(res, 400, { ok: false, error: "E_ARG", detail: (e as Error).message }, origin);
      }
    }

    try {
      const reply = await client.sendCommand(v.cmd, v.args);
      return send(res, reply.ok ? 200 : STATUS_FOR[reply.error ?? ""] ?? 400, reply, origin);
    } catch (e) {
      return send(res, 503, { ok: false, error: (e as Error).message }, origin);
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
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type, x-qs-key",
          "access-control-max-age": "600",
          vary: "Origin",
        });
        return res.end();
      }

      if (path === "/api/commands") {
        if (method !== "POST") return send(res, 405, { error: "method not allowed" }, origin);
        if (!origin) return send(res, 403, { error: "origin required" });
        if (!keyMatches(req.headers["x-qs-key"], consoleKey)) return send(res, 401, { ok: false, error: "console key required" }, origin);
        return await handleCommand(req, res, origin);
      }
      if (method !== "GET") return send(res, 405, { error: "method not allowed" }, origin);

      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
      if (path === "/api/events") return send(res, 200, store.listEvents(limit), origin);
      if (path === "/api/runs") return send(res, 200, store.listRuns(limit), origin);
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
          const t = readQsrZ50(file);
          return send(res, 200, { corpus_id: corpusId, station, net: t.net, sta: t.sta, rate_hz: t.rate_hz, t0_ns: t.t0_ns, link_delay_ms: t.link_delay_ms, n: t.z.length, z: roundTrace(t.z) }, origin);
        } catch (e) {
          if (e instanceof QsrError) return send(res, 422, { error: e.message }, origin);
          throw e;
        }
      }
      const m = /^\/api\/(events|runs)\/([^/]{1,128})$/.exec(path);
      if (m) {
        let id: string;
        try {
          id = decodeURIComponent(m[2]);
        } catch {
          return send(res, 400, { error: "bad id" }, origin);
        }
        const found = m[1] === "events" ? store.getEvent(id) : store.getRun(id);
        return found ? send(res, 200, found, origin) : send(res, 404, { error: "not found" }, origin);
      }
      return send(res, 404, { error: "not found" }, origin);
    } catch (e) {
      log(`request error: ${(e as Error).message}`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  });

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
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((x) => x.trim());
    const keyProto = offered.find((x) => x.startsWith("qs-key."));
    if (!keyProto || !keyMatches(keyProto.slice("qs-key.".length), consoleKey)) return deny(401, "Unauthorized");
    if (wss.clients.size >= MAX_WS_CLIENTS) return deny(503, "Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {});
      ws.on("message", () => {}); // read-only channel; commands go through POST /api/commands
      ws.send(JSON.stringify({ kind: "conn", ...(client.connected ? { status: "connected", last_seen: client.lastSeen } : lastConn) }));
      ws.send(JSON.stringify(stateMsg()));
      for (const p of processes.values()) ws.send(JSON.stringify({ kind: "line", line: p }));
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
