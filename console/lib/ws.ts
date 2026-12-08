// Bridge client: one WebSocket (read-only stream) + HTTP for history and commands.
// The reducer is pure (tested); waveforms live in ring buffers outside React state and are drawn by rAF.
import type {
  AssetView, BridgeMsg, ConnInfo, CorpusEvent, Hello, LiveEvent, ProcessLine, StateLine, StoredEvent, WaveChunk, WireLine,
} from "./types";
import { nsToMs } from "./format";

export interface ConsoleState {
  /** WebSocket to the bridge */
  bridge: "connecting" | "open" | "closed";
  bridgeRetryAt?: number;
  /** statusd connection as reported by the bridge */
  conn: ConnInfo | null;
  /** client ms when the last conn message arrived (retry countdown anchor) */
  connAt?: number;
  connSince?: number;
  /** client ms when live data stopped (bridge or target lost) */
  staleSince?: number;
  /** client ms of the last data line, for "last known" timestamps */
  lastDataAt?: number;
  everConnected: boolean;
  hello: Hello | null;
  state: StateLine | null;
  stateAt?: number;
  assets: Record<string, AssetView>;
  assetOrder: string[];
  health: Record<string, number>;
  live: LiveEvent | null;
  bannerDismissed: boolean;
  processes: Record<string, ProcessLine>;
  events: StoredEvent[];
  eventsLoaded: boolean;
  corpus: CorpusEvent[];
  corpusLoaded: boolean;
  httpError?: string;
}

export const initialState: ConsoleState = {
  bridge: "connecting",
  conn: null,
  everConnected: false,
  hello: null,
  state: null,
  assets: {},
  assetOrder: [],
  health: {},
  live: null,
  bannerDismissed: false,
  processes: {},
  events: [],
  eventsLoaded: false,
  corpus: [],
  corpusLoaded: false,
};

export type Action =
  | { type: "msg"; msg: BridgeMsg; now: number }
  | { type: "bridge"; status: ConsoleState["bridge"]; retryAt?: number; now: number }
  | { type: "events"; events: StoredEvent[] }
  | { type: "corpus"; corpus: CorpusEvent[] }
  | { type: "httpError"; error?: string }
  | { type: "dismissBanner" };

const str = (x: unknown): string | undefined => (typeof x === "string" ? x : typeof x === "number" ? String(x) : undefined);
const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);

function assetsFromHello(h: Hello, prev: Record<string, AssetView>, now: number) {
  const assets: Record<string, AssetView> = {};
  for (const a of h.assets ?? []) {
    const p = prev[a.id];
    assets[a.id] = { ...(p ?? { state: "unknown", at: now }), id: a.id, kind: a.kind, station: a.station, name: a.name };
  }
  return { assets, assetOrder: (h.assets ?? []).map((a) => a.id) };
}

function upsertEvent(list: StoredEvent[], ev: StoredEvent): StoredEvent[] {
  const out = list.filter((e) => e.id !== ev.id);
  out.push(ev);
  out.sort((a, b) => Number(b.started_at ?? 0) - Number(a.started_at ?? 0));
  return out;
}

function newLive(eventId: string | undefined, corpusId: string | undefined, t: string): LiveEvent {
  return { event_id: eventId, corpus_id: corpusId, phase: "running", started_wall_ns: t, triggers: [], commands: {} };
}

function applyLine(s: ConsoleState, l: WireLine, now: number): ConsoleState {
  const eid = str(l.event_id);
  const sameEvent = (live: LiveEvent | null) => !!live && (eid === undefined || live.event_id === undefined || live.event_id === eid);
  switch (l.type) {
    case "replay": {
      if (l.phase === "start") {
        const assets: Record<string, AssetView> = {};
        for (const [id, a] of Object.entries(s.assets)) assets[id] = { ...a, t_cmd: undefined, t_safe: undefined };
        return { ...s, assets, live: newLive(eid, str(l.corpus_id), l.t), bannerDismissed: false };
      }
      if (l.phase === "end" && s.live && sameEvent(s.live)) return { ...s, live: { ...s.live, phase: "ended" } };
      return s;
    }
    case "trigger": {
      let live = s.live;
      let bannerDismissed = s.bannerDismissed;
      if (!live || (live.phase === "ended" && live.event_id !== eid) || (eid && live.event_id && live.event_id !== eid)) {
        live = newLive(eid, undefined, l.t);
        bannerDismissed = false;
      }
      const station = str(l.station) ?? "?";
      const t_trigger = str(l.t_trigger) ?? l.t;
      if (live.triggers.some((x) => x.station === station)) return { ...s, live };
      return { ...s, bannerDismissed, live: { ...live, event_id: live.event_id ?? eid, triggers: [...live.triggers, { station, t_trigger }] } };
    }
    case "decision": {
      const live = s.live && sameEvent(s.live) ? s.live : newLive(eid, undefined, l.t);
      const level = (num(l.level) ?? 0) as 0 | 1 | 2;
      return { ...s, live: { ...live, event_id: live.event_id ?? eid, decision: { level, mode: str(l.mode) ?? "vote", est_mmi: num(l.est_mmi), t: str(l.t_decision) ?? l.t } } };
    }
    case "forecast": {
      if (!s.live || !sameEvent(s.live)) return s;
      return { ...s, live: { ...s.live, forecast: { est_mmi: num(l.est_mmi), model: str(l.model), changed: l.changed === true, t: l.t } } };
    }
    case "asset": {
      const id = str(l.asset);
      if (!id) return s;
      const prev = s.assets[id];
      const t_cmd = str(l.t_cmd) ?? prev?.t_cmd;
      const t_safe = str(l.t_safe) ?? prev?.t_safe;
      const next: AssetView = {
        ...(prev ?? { id, kind: "train", state: "unknown", at: now }),
        state: str(l.state) ?? prev?.state ?? "unknown",
        speed_kmh: num(l.speed_kmh) ?? prev?.speed_kmh,
        floor: num(l.floor) ?? prev?.floor,
        pos_km: num(l.pos_km) ?? prev?.pos_km,
        t_cmd,
        t_safe,
        at: now,
      };
      const assets = { ...s.assets, [id]: next };
      const assetOrder = s.assetOrder.includes(id) ? s.assetOrder : [...s.assetOrder, id];
      let live = s.live;
      if (live && sameEvent(live) && (t_cmd || t_safe)) {
        const d2c_us = num(l.decide_to_cmd_us) ?? live.commands[id]?.d2c_us;
        live = { ...live, commands: { ...live.commands, [id]: { t_cmd, t_safe, d2c_us } } };
      }
      return { ...s, assets, assetOrder, live };
    }
    case "budget": {
      if (!s.live || !sameEvent(s.live)) return s;
      const b = l as unknown as Record<string, unknown>;
      const wave_s = num(b.wave_s), link_ms = num(b.link_ms), vote_s = num(b.vote_s);
      if (wave_s === undefined || link_ms === undefined || vote_s === undefined) return s;
      return {
        ...s,
        live: {
          ...s.live,
          budget: { wave_s, link_ms, vote_s, worst_us: num(b.worst_us), decide_to_cmd_us: (b.decide_to_cmd_us as Record<string, number>) ?? undefined },
        },
      };
    }
    case "process": {
      const p = l as ProcessLine;
      if (typeof p.name !== "string") return s;
      return { ...s, processes: { ...s.processes, [p.name]: p } };
    }
    case "health": {
      const st = str(l.station);
      const flags = num(l.flags);
      if (!st || flags === undefined) return s;
      return { ...s, health: { ...s.health, [st]: flags } };
    }
    default:
      return s;
  }
}

export function reduce(s: ConsoleState, a: Action): ConsoleState {
  switch (a.type) {
    case "bridge": {
      const lost = a.status === "closed" && s.bridge === "open";
      return { ...s, bridge: a.status, bridgeRetryAt: a.retryAt, staleSince: lost ? (s.staleSince ?? a.now) : s.staleSince };
    }
    case "events":
      return { ...s, events: [...a.events].sort((x, y) => Number(y.started_at ?? 0) - Number(x.started_at ?? 0)), eventsLoaded: true };
    case "corpus":
      return { ...s, corpus: a.corpus, corpusLoaded: true };
    case "httpError":
      return { ...s, httpError: a.error };
    case "dismissBanner":
      return { ...s, bannerDismissed: true };
    case "msg":
      break;
  }
  const { msg, now } = a;
  switch (msg.kind) {
    case "conn": {
      const { kind: _k, ...info } = msg;
      if (info.status === "connected") {
        return { ...s, conn: info, connAt: now, connSince: s.conn?.status === "connected" ? s.connSince : now, staleSince: undefined, everConnected: true };
      }
      return { ...s, conn: info, connAt: now, connSince: undefined, staleSince: s.conn?.status === "connected" ? now : (s.staleSince ?? (s.everConnected ? now : undefined)) };
    }
    case "state": {
      let next = s;
      if (msg.hello && msg.hello.boot_id !== s.hello?.boot_id) {
        next = { ...next, hello: msg.hello, ...assetsFromHello(msg.hello, s.assets, now) };
      } else if (msg.hello) next = { ...next, hello: msg.hello };
      if (msg.state) {
        const assets = { ...next.assets };
        for (const a of msg.state.assets ?? []) {
          const p = assets[a.id];
          assets[a.id] = {
            ...(p ?? { id: a.id, kind: "train", at: now }),
            state: a.state,
            speed_kmh: num(a.speed_kmh) ?? (a.speed_kmh === undefined ? p?.speed_kmh : undefined),
            floor: num(a.floor) ?? p?.floor,
            pos_km: num(a.pos_km) ?? p?.pos_km,
            dir: a.dir ?? p?.dir,
            at: now,
          };
        }
        next = { ...next, state: msg.state, stateAt: now, lastDataAt: now, assets };
      }
      if (next.hello) next = { ...next, everConnected: true };
      return next;
    }
    case "event":
      return msg.event && typeof msg.event.id === "string" ? { ...s, events: upsertEvent(s.events, msg.event) } : s;
    case "line":
      return msg.line && typeof msg.line.type === "string" ? { ...applyLine(s, msg.line, now), lastDataAt: now } : s;
    default:
      return s;
  }
}

// ---------------------------------------------------------------- waveforms

export const WAVE_WINDOW_S = 20;
const WAVE_CAP = 50 * 48; // 48 s at 50 Hz
const RATIO_CAP = 10 * 48;

export interface WaveTrack {
  station: string;
  rate: number;
  z: Float32Array; // ring
  n: number; // valid samples (<= cap)
  head: number; // next write index
  endMs: number; // wall ms just after the newest sample
  ratioT: Float64Array;
  ratioV: Float32Array;
  rn: number;
  rhead: number;
}

/** Per-station ring buffers fed by `wave` chunks; listeners redraw on change (no React state). */
export class WaveBuffers {
  tracks = new Map<string, WaveTrack>();
  version = 0;
  private listeners = new Set<() => void>();

  onChange(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  private emit() {
    this.version++;
    for (const f of this.listeners) f();
  }
  clear() {
    this.tracks.clear();
    this.emit();
  }
  push(chunks: WaveChunk[]) {
    for (const c of chunks) {
      const t0 = nsToMs(c.t0);
      if (t0 === undefined || !(c.rate_hz > 0)) continue;
      let tr = this.tracks.get(c.station);
      const dtMs = 1000 / c.rate_hz;
      // a jump of more than 1 s (new replay, long gap) starts the track afresh
      if (!tr || tr.rate !== c.rate_hz || Math.abs(t0 - tr.endMs) > 1000) {
        tr = {
          station: c.station, rate: c.rate_hz, z: new Float32Array(WAVE_CAP), n: 0, head: 0, endMs: t0,
          ratioT: new Float64Array(RATIO_CAP), ratioV: new Float32Array(RATIO_CAP), rn: 0, rhead: 0,
        };
        this.tracks.set(c.station, tr);
      }
      for (const v of c.z) {
        tr.z[tr.head] = v === null ? Number.NaN : v;
        tr.head = (tr.head + 1) % WAVE_CAP;
        tr.n = Math.min(WAVE_CAP, tr.n + 1);
      }
      tr.endMs = t0 + c.z.length * dtMs;
      if (c.ratio !== null && Number.isFinite(c.ratio)) {
        tr.ratioT[tr.rhead] = tr.endMs;
        tr.ratioV[tr.rhead] = c.ratio;
        tr.rhead = (tr.rhead + 1) % RATIO_CAP;
        tr.rn = Math.min(RATIO_CAP, tr.rn + 1);
      }
    }
    if (chunks.length) this.emit();
  }
}

/** Sample i (0 = oldest) of a track's ring. */
export const sampleAt = (tr: WaveTrack, i: number) => tr.z[(tr.head - tr.n + i + WAVE_CAP) % WAVE_CAP];
export const ratioAt = (tr: WaveTrack, i: number): [number, number] => {
  const k = (tr.rhead - tr.rn + i + RATIO_CAP) % RATIO_CAP;
  return [tr.ratioT[k], tr.ratioV[k]];
};

// ---------------------------------------------------------------- store

export interface StoreOptions {
  bridgePort: number;
  consoleKey: string;
  host?: string;
}

export class ConsoleStore {
  state: ConsoleState = initialState;
  waves = new WaveBuffers();
  private listeners = new Set<() => void>();
  private ws?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private disposed = false;
  readonly base: string;
  readonly wsUrl: string;

  constructor(private opts: StoreOptions) {
    const host = opts.host ?? "127.0.0.1";
    this.base = `http://${host}:${opts.bridgePort}`;
    this.wsUrl = `ws://${host}:${opts.bridgePort}/ws`;
  }

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };
  getSnapshot = () => this.state;

  dispatch(a: Action) {
    const next = reduce(this.state, a);
    if (next === this.state) return;
    const prevLive = this.state.live;
    this.state = next;
    // a new replay starts the waveform window afresh
    if (next.live && next.live !== prevLive && next.live.started_wall_ns !== prevLive?.started_wall_ns && a.type === "msg" && a.msg.kind === "line" && a.msg.line.type === "replay") {
      this.waves.clear();
    }
    for (const f of this.listeners) f();
  }

  start() {
    this.disposed = false;
    this.open();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
  }

  /** "Check again": reconnect now instead of waiting for the backoff. */
  retryNow() {
    clearTimeout(this.timer);
    this.attempt = 0;
    if (this.ws && this.ws.readyState <= 1) {
      void this.loadHistory();
      return;
    }
    this.open();
  }

  private open() {
    if (this.disposed) return;
    this.dispatch({ type: "bridge", status: "connecting", now: Date.now() });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl, [`qs-key.${this.opts.consoleKey}`]);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.dispatch({ type: "bridge", status: "open", now: Date.now() });
      void this.loadHistory();
    };
    ws.onmessage = (e) => {
      let msg: BridgeMsg;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (msg.kind === "wave") this.waves.push(msg.waves ?? []);
      else this.dispatch({ type: "msg", msg, now: Date.now() });
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.scheduleRetry();
    };
    ws.onerror = () => {};
  }

  private scheduleRetry() {
    if (this.disposed) return;
    const delay = Math.min(5000, 1000 * 2 ** this.attempt++);
    this.dispatch({ type: "bridge", status: "closed", retryAt: Date.now() + delay, now: Date.now() });
    this.timer = setTimeout(() => this.open(), delay);
  }

  async loadHistory() {
    try {
      const [ev, corpus] = await Promise.all([
        fetch(`${this.base}/api/events?limit=200`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
        fetch(`${this.base}/api/corpus`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : [])),
      ]);
      this.dispatch({ type: "events", events: Array.isArray(ev) ? ev : [] });
      this.dispatch({ type: "corpus", corpus: Array.isArray(corpus) ? corpus : [] });
      this.dispatch({ type: "httpError", error: undefined });
    } catch (e) {
      this.dispatch({ type: "httpError", error: (e as Error).message });
    }
  }

  /** POST /api/commands with the console key. Never throws. */
  async command(cmd: string, args: unknown[] = []): Promise<{ ok: boolean; status: number; error?: string }> {
    try {
      const r = await fetch(`${this.base}/api/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-qs-key": this.opts.consoleKey },
        body: JSON.stringify({ cmd, args }),
      });
      const body = await r.json().catch(() => ({}));
      return { ok: r.ok && body.ok !== false, status: r.status, error: typeof body.error === "string" ? body.error : undefined };
    } catch {
      return { ok: false, status: 0, error: "bridge unreachable" };
    }
  }
}
