// Bridge client: one WebSocket (read-only stream) + HTTP for history and commands.
// The reducer is pure (tested); waveforms live in ring buffers outside React state and are drawn by rAF.
import type {
  AssetView, BridgeMsg, ConnInfo, CorpusEvent, DrillView, EventCounts, Hello, LiveEvent, ProcessLine, SettingsInfo, StateLine, StoredEvent, ValidationRunView, WaveChunk, WireLine,
} from "./types";
import { nsDiffS, nsToMs } from "./format";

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
  /**
   * The latest state line's lag, as the bridge measured it against its estimate of the host − target clock offset
   * (bridge/clock-offset.ts), and that offset. Never host time minus a target stamp: the clocks need not agree.
   */
  stateLagMs?: number;
  clockOffsetMs?: number;
  assets: Record<string, AssetView>;
  assetOrder: string[];
  health: Record<string, number>;
  live: LiveEvent | null;
  bannerDismissed: boolean;
  processes: Record<string, ProcessLine>;
  events: StoredEvent[];
  eventsLoaded: boolean;
  /** the last page fetched came back full (EVENTS_LIMIT): the store may hold more than the list */
  eventsTruncated?: boolean;
  /** how many events the pages fetched so far covered: the next older page starts here (Show older) */
  eventsOffset?: number;
  /** an older page is loading / failed to load */
  olderLoading?: boolean;
  olderError?: string;
  /** the bridge store's count of events (GET /api/event-counts, then each `event` message); undefined if unknown */
  eventCounts?: EventCounts;
  corpus: CorpusEvent[];
  corpusLoaded: boolean;
  /** last history load failed (events/corpus); "loaded" is still true so nothing waits forever */
  eventsError?: string;
  corpusError?: string;
  /** validation runs (GET /api/runs, then kind "run" progress), newest first */
  runs: ValidationRunView[];
  runsLoaded: boolean;
  runsError?: string;
  /** active settings, from the bridge's kind "settings" (hello, then every `settings` line) */
  settings: SettingsInfo | null;
  /** drills (GET /api/drills, then kind "drill" records), newest first */
  drills: DrillView[];
  drillsLoaded: boolean;
  drillsError?: string;
  /** the bridge saw a `replay start` without its end yet (from its state message; survives a console reload) */
  replaying: boolean;
  /**
   * the last replay ended `aborted:true` (no result); cleared by the next replay or event. `byOperator`: the console
   * sent `stop` during that replay (N12), so it was the operator's stop, not a failure on the target. `rel`/`base`:
   * when it ended, after the first trigger (or into the replay, before any trigger); `decided`: a decision came first.
   */
  replayAborted?: { corpus_id?: string; at: number; byOperator?: boolean; rel?: number; base?: "trigger" | "replay"; decided?: boolean };
  /** client ms when this console's `stop` was accepted (cleared by the next replay start) */
  stopRequestedAt?: number;
  /**
   * M1: the bridge session. "checking" until the bridge answers; "ok" with a session cookie; "needs_link" when there
   * is no session and no launch link in the URL; "link_used" when the link's secret was refused (used or wrong).
   */
  session: "checking" | "ok" | "needs_link" | "link_used";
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
  runs: [],
  runsLoaded: false,
  settings: null,
  drills: [],
  drillsLoaded: false,
  replaying: false,
  session: "checking",
};

export type Action =
  | { type: "msg"; msg: BridgeMsg; now: number }
  | { type: "bridge"; status: ConsoleState["bridge"]; retryAt?: number; now: number }
  | { type: "events"; events?: StoredEvent[]; error?: string }
  | { type: "eventCounts"; counts: EventCounts }
  | { type: "olderEvents"; phase: "start" }
  | { type: "olderEvents"; phase: "done"; events?: StoredEvent[]; error?: string }
  | { type: "corpus"; corpus?: CorpusEvent[]; error?: string }
  | { type: "runs"; runs?: ValidationRunView[]; error?: string }
  | { type: "drills"; drills?: DrillView[]; error?: string }
  | { type: "dismissBanner" }
  | { type: "stopRequested"; now: number | undefined }
  | { type: "session"; session: ConsoleState["session"] };

const str = (x: unknown): string | undefined => (typeof x === "string" ? x : typeof x === "number" ? String(x) : undefined);
const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
/** Wall-clock ns: a decimal string (or a safe non-negative integer); anything else is dropped so BigInt() can't throw. */
export const ns = (x: unknown): string | undefined =>
  typeof x === "string" ? (/^\d{1,20}$/.test(x) ? x : undefined) : typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? String(x) : undefined;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function assetsFromHello(h: Hello, prev: Record<string, AssetView>, now: number) {
  const assets: Record<string, AssetView> = {};
  const list = Array.isArray(h.assets) ? h.assets.filter((a) => isObj(a) && typeof a.id === "string") : [];
  for (const a of list) {
    const p = prev[a.id];
    assets[a.id] = { ...(p ?? { state: "unknown", at: now }), id: a.id, kind: a.kind, station: a.station, name: a.name };
  }
  return { assets, assetOrder: list.map((a) => a.id) };
}

/** GET /api/events?limit= of the history load: the Events list shows at most this many of the stored events */
export const EVENTS_LIMIT = 200;

function isCounts(c: unknown): c is EventCounts {
  if (!c || typeof c !== "object") return false;
  const { total, dev_fixture } = c as Record<string, unknown>;
  const n = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x >= 0;
  return n(total) && n(dev_fixture) && (dev_fixture as number) <= (total as number);
}

function upsertEvent(list: StoredEvent[], ev: StoredEvent): StoredEvent[] {
  const out = list.filter((e) => e.id !== ev.id);
  out.push(ev);
  out.sort((a, b) => Number(b.started_at ?? 0) - Number(a.started_at ?? 0));
  return out;
}

const byNewest = (a: ValidationRunView, b: ValidationRunView) => (Number(b.started_at) || 0) - (Number(a.started_at) || 0);
const isRun = (x: unknown): x is ValidationRunView =>
  isObj(x) && typeof x.id === "string" && typeof x.status === "string" && Array.isArray(x.results ?? []);
const DRILL_STATUS = ["running", "pass", "fail", "lost"];
const isDrill = (x: unknown): x is DrillView =>
  isObj(x) && typeof x.id === "string" && typeof x.name === "string" && DRILL_STATUS.includes(x.status as string) && Array.isArray(x.replays) && Array.isArray(x.observed);
const drillTime = (d: DrillView) => d.started_at ?? d.ended_at ?? 0;
const drillsByNewest = (a: DrillView, b: DrillView) => drillTime(b) - drillTime(a);

function newLive(eventId: string | undefined, corpusId: string | undefined, t: unknown): LiveEvent {
  return { event_id: eventId, corpus_id: corpusId, phase: "running", started_wall_ns: ns(t), triggers: [], commands: {} };
}

function applyLine(s: ConsoleState, l: WireLine, now: number): ConsoleState {
  const eid = str(l.event_id);
  const sameEvent = (live: LiveEvent | null) => !!live && (eid === undefined || live.event_id === undefined || live.event_id === eid);
  switch (l.type) {
    case "replay": {
      if (l.phase === "start") {
        const assets: Record<string, AssetView> = {};
        for (const [id, a] of Object.entries(s.assets)) assets[id] = { ...a, t_cmd: undefined, t_safe: undefined };
        return { ...s, assets, live: newLive(eid, str(l.corpus_id), l.t), bannerDismissed: false, replayAborted: undefined, stopRequestedAt: undefined };
      }
      if (l.phase === "end" && l.aborted === true) {
        // the run never got to replay, or the replayer aborted: no result (docs/statusd-protocol.md "replay")
        const running = !!s.live && s.live.phase === "running" && sameEvent(s.live);
        const live = running ? { ...s.live!, phase: "ended" as const } : s.live;
        const ab: NonNullable<ConsoleState["replayAborted"]> = { corpus_id: str(l.corpus_id), at: now };
        if (s.stopRequestedAt !== undefined && now - s.stopRequestedAt < 60_000) ab.byOperator = true;
        if (running) {
          const trig = s.live!.triggers[0]?.t_trigger;
          const rel = nsDiffS(trig ?? s.live!.started_wall_ns, ns(l.t));
          if (rel !== undefined && Number.isFinite(rel)) {
            ab.rel = rel;
            ab.base = trig ? "trigger" : "replay";
          }
          if ((s.live!.decision?.level ?? 0) >= 1) ab.decided = true;
        }
        return { ...s, live, replayAborted: ab, stopRequestedAt: undefined };
      }
      if (l.phase === "end" && s.live && sameEvent(s.live)) return { ...s, live: { ...s.live, phase: "ended" } };
      return s;
    }
    case "trigger": {
      let live = s.live;
      let bannerDismissed = s.bannerDismissed;
      if (!live || (live.phase === "ended" && live.event_id !== eid) || (eid && live.event_id && live.event_id !== eid)) {
        // a replay can close an early event (a lone station trigger the vote ignored) before the one that decides: the
        // next event of the same replay keeps the replay's corpus id, so the top bar and the bands can name it
        live = newLive(eid, s.replaying ? s.live?.corpus_id : undefined, l.t);
        bannerDismissed = false;
        if (s.replayAborted) s = { ...s, replayAborted: undefined };
      }
      const station = str(l.station) ?? "?";
      const t_trigger = ns(l.t_trigger) ?? ns(l.t);
      if (t_trigger === undefined) return { ...s, live, bannerDismissed };
      if (live.triggers.some((x) => x.station === station)) return { ...s, live };
      return { ...s, bannerDismissed, live: { ...live, event_id: live.event_id ?? eid, triggers: [...live.triggers, { station, t_trigger }] } };
    }
    case "decision": {
      const live = s.live && sameEvent(s.live) ? s.live : newLive(eid, s.replaying ? s.live?.corpus_id : undefined, l.t);
      const level = (num(l.level) ?? 0) as 0 | 1 | 2;
      return { ...s, live: { ...live, event_id: live.event_id ?? eid, decision: { level, mode: str(l.mode) ?? "vote", est_mmi: num(l.est_mmi), t: ns(l.t_decision) ?? ns(l.t) } } };
    }
    case "forecast": {
      if (!s.live || !sameEvent(s.live)) return s;
      return { ...s, live: { ...s.live, forecast: { est_mmi: num(l.est_mmi), model: str(l.model), changed: l.changed === true, t: ns(l.t) } } };
    }
    case "asset": {
      const id = str(l.asset);
      if (!id) return s;
      const prev = s.assets[id];
      const t_cmd = ns(l.t_cmd) ?? prev?.t_cmd;
      const t_safe = ns(l.t_safe) ?? prev?.t_safe;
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
      // "Budget timing": provisional lines (final:false) from the decision on, then final:true; upsert by event_id,
      // and a final budget is never replaced by a late provisional one.
      if (!s.live || !sameEvent(s.live)) return s;
      if (s.live.budget?.final === true && l.final === false) return s;
      const wave_s = num(l.wave_s), link_ms = num(l.link_ms), vote_s = num(l.vote_s);
      if (wave_s === undefined || link_ms === undefined || vote_s === undefined) return s;
      const per: Record<string, number> = {};
      if (isObj(l.decide_to_cmd_us)) for (const [k, v] of Object.entries(l.decide_to_cmd_us)) if (num(v) !== undefined) per[k] = v as number;
      return {
        ...s,
        live: { ...s.live, budget: { wave_s, link_ms, vote_s, worst_us: num(l.worst_us), decide_to_cmd_us: per, final: l.final !== false } },
      };
    }
    case "process": {
      const p = l as ProcessLine;
      if (typeof p.name !== "string") return s;
      return { ...s, processes: { ...s.processes, [p.name]: { ...p, rx: now } } };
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
      if (a.error !== undefined || !a.events) return { ...s, eventsLoaded: true, eventsError: a.error ?? "no data" };
      return { ...s, events: [...a.events].sort((x, y) => Number(y.started_at ?? 0) - Number(x.started_at ?? 0)), eventsLoaded: true, eventsError: undefined, eventsTruncated: a.events.length >= EVENTS_LIMIT, eventsOffset: a.events.length };
    case "olderEvents": {
      if (a.phase === "start") return { ...s, olderLoading: true, olderError: undefined };
      if (a.error !== undefined || !a.events) return { ...s, olderLoading: false, olderError: a.error ?? "no data" };
      // merged by id: a new event shifts the pages by one, so a page may repeat a row it already has, never skip one
      const byId = new Map(s.events.map((e) => [e.id, e]));
      for (const e of a.events) if (isObj(e) && typeof e.id === "string" && !byId.has(e.id)) byId.set(e.id, e);
      const events = [...byId.values()].sort((x, y) => Number(y.started_at ?? 0) - Number(x.started_at ?? 0));
      return { ...s, events, olderLoading: false, olderError: undefined, eventsTruncated: a.events.length >= EVENTS_LIMIT, eventsOffset: (s.eventsOffset ?? 0) + a.events.length };
    }
    case "eventCounts":
      return isCounts(a.counts) ? { ...s, eventCounts: { total: a.counts.total, dev_fixture: a.counts.dev_fixture } } : s;
    case "corpus":
      if (a.error !== undefined || !a.corpus) return { ...s, corpusLoaded: true, corpusError: a.error ?? "no data" };
      return { ...s, corpus: a.corpus, corpusLoaded: true, corpusError: undefined };
    case "runs":
      if (a.error !== undefined || !a.runs) return { ...s, runsLoaded: true, runsError: a.error ?? "no data" };
      return { ...s, runs: a.runs.filter(isRun).map((r) => ({ ...r, results: r.results ?? [] })).sort(byNewest), runsLoaded: true, runsError: undefined };
    case "drills":
      if (a.error !== undefined || !a.drills) return { ...s, drillsLoaded: true, drillsError: a.error ?? "no data" };
      return { ...s, drills: a.drills.filter(isDrill).sort(drillsByNewest), drillsLoaded: true, drillsError: undefined };
    case "dismissBanner":
      return { ...s, bannerDismissed: true };
    case "stopRequested":
      return { ...s, stopRequestedAt: a.now };
    case "session":
      return s.session === a.session ? s : { ...s, session: a.session };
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
      let next = typeof msg.replaying === "boolean" && msg.replaying !== s.replaying ? { ...s, replaying: msg.replaying } : s;
      const hello = isObj(msg.hello) ? msg.hello : undefined;
      if (hello && hello.boot_id !== s.hello?.boot_id) {
        next = { ...next, hello, ...assetsFromHello(hello, s.assets, now) };
      } else if (hello) next = { ...next, hello };
      if (isObj(msg.state)) {
        const assets = { ...next.assets };
        const list = Array.isArray(msg.state.assets) ? msg.state.assets : [];
        for (const a of list) {
          if (!isObj(a) || typeof a.id !== "string") continue;
          const p = assets[a.id];
          assets[a.id] = {
            ...(p ?? { id: a.id, kind: "train", at: now }),
            state: typeof a.state === "string" ? a.state : "unknown",
            speed_kmh: num(a.speed_kmh) ?? (a.speed_kmh === undefined ? p?.speed_kmh : undefined),
            floor: num(a.floor) ?? p?.floor,
            pos_km: num(a.pos_km) ?? p?.pos_km,
            dir: a.dir ?? p?.dir,
            at: now,
          };
        }
        const lag = num(msg.lag_ms);
        next = { ...next, state: msg.state, stateAt: now, lastDataAt: now, assets, stateLagMs: lag !== undefined && lag >= 0 ? lag : undefined, clockOffsetMs: num(msg.clock_offset_ms) };
      }
      if (next.hello) next = { ...next, everConnected: true };
      return next;
    }
    case "event":
      if (!msg.event || typeof msg.event.id !== "string") return s;
      return { ...s, events: upsertEvent(s.events, msg.event), ...(isCounts(msg.counts) ? { eventCounts: { total: msg.counts.total, dev_fixture: msg.counts.dev_fixture } } : {}) };
    case "drill": {
      if (!isDrill(msg.drill)) return s;
      const d = msg.drill;
      return { ...s, drills: [...s.drills.filter((x) => x.id !== d.id), d].sort(drillsByNewest) };
    }
    case "run": {
      if (!isRun(msg.run)) return s;
      const run = { ...msg.run, results: msg.run.results ?? [] };
      return { ...s, runs: [...s.runs.filter((r) => r.id !== run.id), run].sort(byNewest) };
    }
    case "settings": {
      if (typeof msg.settings_hash !== "string") return s;
      const info: SettingsInfo = { values: isObj(msg.settings) ? msg.settings : null, hash: msg.settings_hash, n: (s.settings?.n ?? 0) + 1 };
      if (num(msg.settings_rev) !== undefined) info.rev = msg.settings_rev;
      if (num(msg.rejected_rev) !== undefined) info.rejectedRev = msg.rejected_rev;
      if (num(msg.deferred_rev) !== undefined) info.deferredRev = msg.deferred_rev;
      if (typeof msg.detail === "string") info.detail = msg.detail;
      if (msg.from_hello === true) info.fromHello = true;
      return { ...s, settings: info };
    }
    case "line":
      return msg.line && typeof msg.line.type === "string" ? { ...applyLine(s, msg.line, now), lastDataAt: now } : s;
    default:
      return s;
  }
}

// ---------------------------------------------------------------- waveforms

// the visible strip window: short enough that an event fills the frame (UI review 5 #12, taste test 7: "every chart fills its frame with signal")
export const WAVE_WINDOW_S = 8;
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
  push(chunks: unknown) {
    if (!Array.isArray(chunks)) return;
    let changed = false;
    for (const c of chunks as WaveChunk[]) {
      if (!isObj(c) || typeof c.station !== "string" || !Array.isArray(c.z) || typeof c.rate_hz !== "number" || !(c.rate_hz > 0) || ns(c.t0) === undefined) continue;
      const t0 = nsToMs(c.t0);
      if (t0 === undefined) continue;
      changed = true;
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
        tr.z[tr.head] = typeof v === "number" ? v : Number.NaN;
        tr.head = (tr.head + 1) % WAVE_CAP;
        tr.n = Math.min(WAVE_CAP, tr.n + 1);
      }
      tr.endMs = t0 + c.z.length * dtMs;
      if (typeof c.ratio === "number" && Number.isFinite(c.ratio)) {
        tr.ratioT[tr.rhead] = tr.endMs;
        tr.ratioV[tr.rhead] = c.ratio;
        tr.rhead = (tr.rhead + 1) % RATIO_CAP;
        tr.rn = Math.min(RATIO_CAP, tr.rn + 1);
      }
    }
    if (changed) this.emit();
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
  /** default: the page's own host (127.0.0.1 or localhost), so the session cookie is same-site */
  host?: string;
}

/** The one-time launch secret in the URL fragment (#k=<hex>), printed by run-quakestop.sh. */
export const LAUNCH_RE = /(?:^#|&)k=([0-9a-f]{32,128})(?:&|$)/;

/** Reads and removes #k=<secret> from the address bar (never kept in history). */
export function takeLaunchSecret(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const m = LAUNCH_RE.exec(window.location.hash);
  if (!m) return undefined;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return m[1];
}

const pageHost = () => {
  if (typeof window === "undefined") return "127.0.0.1";
  const h = window.location.hostname;
  return h === "localhost" ? "localhost" : "127.0.0.1";
};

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
    const host = opts.host ?? pageHost();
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
    void this.begin();
  }

  /** The launch link's secret (if any) for a session cookie, then the socket. */
  private async begin() {
    const secret = takeLaunchSecret();
    if (secret) {
      const r = await this.exchange(secret);
      if (this.disposed) return;
      // refused: a reload of the tab that already holds a session still works (open() checks the cookie)
      if (r === "refused") this.linkRefused = true;
    }
    void this.open();
  }
  private linkRefused = false;

  private async exchange(secret: string): Promise<"ok" | "refused" | "down"> {
    try {
      const r = await fetch(`${this.base}/api/session`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret }),
      });
      return r.ok ? "ok" : "refused";
    } catch {
      return "down";
    }
  }

  /** GET /api/session: "ok" (a live session cookie), "none" (no session), "down" (bridge unreachable). */
  private async checkSession(): Promise<"ok" | "none" | "down"> {
    try {
      const r = await fetch(`${this.base}/api/session`, { credentials: "include", cache: "no-store" });
      return r.ok ? "ok" : r.status === 401 ? "none" : "down";
    } catch {
      return "down";
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
  }

  /** "Check again": reconnect now instead of waiting for the backoff; reload history if the socket is up. */
  retryNow() {
    clearTimeout(this.timer);
    this.attempt = 0;
    if (this.ws && this.ws.readyState <= 1) {
      this.retryHistory();
      return;
    }
    void this.open();
  }

  /** Retry the HTTP history (events + corpus) after a failed load. */
  retryHistory() {
    void this.loadHistory();
  }

  /** One WS frame. Anything that is not a well-formed message object is dropped. */
  handleMessage(raw: string) {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObj(msg) || typeof msg.kind !== "string") return;
    if (msg.kind === "wave") {
      this.waves.push(msg.waves);
      return;
    }
    if (msg.kind === "line" && (!isObj(msg.line) || typeof msg.line.type !== "string")) return;
    if ((msg.kind === "drill" && !isObj(msg.drill)) || (msg.kind === "event" && !isObj(msg.event)) || (msg.kind === "state" && msg.state !== undefined && msg.state !== null && !isObj(msg.state))) return;
    this.dispatch({ type: "msg", msg: msg as unknown as BridgeMsg, now: Date.now() });
  }

  private async open() {
    if (this.disposed) return;
    this.dispatch({ type: "bridge", status: "connecting", now: Date.now() });
    const sess = await this.checkSession();
    if (this.disposed) return;
    if (sess === "down") {
      this.scheduleRetry();
      return;
    }
    if (sess === "none") {
      // no session: the operator has to open the link run-quakestop.sh printed (a new bridge means a new link)
      this.dispatch({ type: "session", session: this.linkRefused ? "link_used" : "needs_link" });
      this.dispatch({ type: "bridge", status: "open", now: Date.now() });
      return;
    }
    this.dispatch({ type: "session", session: "ok" });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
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
    ws.onmessage = (e) => this.handleMessage(String(e.data));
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
    this.timer = setTimeout(() => void this.open(), delay);
  }

  /** GET a bridge path as JSON (screens that load their own data: event review, validation set). */
  async getJson<T>(path: string): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
    try {
      const r = await fetch(`${this.base}${path}`, { cache: "no-store", credentials: "include" });
      if (r.status === 401) this.sessionLost();
      if (!r.ok) return { ok: false, status: r.status, error: `HTTP ${r.status}` };
      return { ok: true, data: (await r.json()) as T };
    } catch (e) {
      return { ok: false, status: 0, error: e instanceof TypeError ? "bridge unreachable" : e instanceof Error ? e.message : "failed" };
    }
  }

  /** GET events + corpus. Each settles to data or an error; neither leaves a screen loading forever. */
  async loadHistory() {
    const get = async (path: string): Promise<unknown[]> => {
      const r = await fetch(`${this.base}${path}`, { cache: "no-store", credentials: "include" });
      if (r.status === 401) this.sessionLost();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json();
      if (!Array.isArray(body)) throw new Error("unexpected response");
      return body;
    };
    const why = (e: unknown) => (e instanceof TypeError ? "bridge unreachable" : e instanceof Error ? e.message : "failed");
    const [ev, corpus, runs, drills] = await Promise.allSettled([get(`/api/events?limit=${EVENTS_LIMIT}`), get("/api/corpus"), get("/api/runs?limit=100"), get("/api/drills?limit=50")]);
    // the true count beside the limited list (defect 5); without it the list says "latest N", never "N closed"
    void this.getJson<EventCounts>("/api/event-counts").then((r) => {
      if (r.ok) this.dispatch({ type: "eventCounts", counts: r.data });
    });
    if (ev.status === "fulfilled") this.dispatch({ type: "events", events: (ev.value as StoredEvent[]).filter((e) => isObj(e) && typeof e.id === "string") });
    else this.dispatch({ type: "events", error: why(ev.reason) });
    if (corpus.status === "fulfilled") this.dispatch({ type: "corpus", corpus: (corpus.value as CorpusEvent[]).filter((e) => isObj(e) && typeof e.id === "string") });
    else this.dispatch({ type: "corpus", error: why(corpus.reason) });
    if (runs.status === "fulfilled") this.dispatch({ type: "runs", runs: runs.value as ValidationRunView[] });
    else this.dispatch({ type: "runs", error: why(runs.reason) });
    if (drills.status === "fulfilled") this.dispatch({ type: "drills", drills: drills.value as DrillView[] });
    else this.dispatch({ type: "drills", error: why(drills.reason) });
  }

  /** Events: Show older (UI review 3, M8). The next page of the store's newest-first list, after those fetched so far. */
  async loadOlderEvents() {
    if (this.state.olderLoading) return;
    this.dispatch({ type: "olderEvents", phase: "start" });
    const r = await this.getJson<StoredEvent[]>(`/api/events?limit=${EVENTS_LIMIT}&offset=${this.state.eventsOffset ?? this.state.events.length}`);
    if (r.ok && Array.isArray(r.data)) this.dispatch({ type: "olderEvents", phase: "done", events: r.data });
    else this.dispatch({ type: "olderEvents", phase: "done", error: r.ok ? "unexpected response" : r.error });
  }

  /** The bridge refused the session (it restarted, so its cookies are gone): back to the launch-link screen. */
  private sessionLost() {
    if (this.state.session === "ok") this.dispatch({ type: "session", session: "needs_link" });
  }

  /** POST /api/commands with the session cookie. Never throws. */
  async command(cmd: string, args: unknown[] = []): Promise<{ ok: boolean; status: number; error?: string; detail?: string; run_id?: string }> {
    // N12: an aborted replay that follows this console's own stop is the operator's, not a target failure. Marked
    // before sending: the replay's end line can reach the socket before the command's reply.
    if (cmd === "stop") this.dispatch({ type: "stopRequested", now: Date.now() });
    try {
      const r = await fetch(`${this.base}/api/commands`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cmd, args }),
      });
      if (r.status === 401) this.sessionLost();
      const body = await r.json().catch(() => ({}));
      const ok = r.ok && body.ok !== false;
      if (!ok && cmd === "stop") this.dispatch({ type: "stopRequested", now: undefined });
      return {
        ok,
        status: r.status,
        error: typeof body.error === "string" ? body.error : undefined,
        detail: typeof body.detail === "string" ? body.detail : undefined,
        run_id: typeof body.run_id === "string" ? body.run_id : undefined,
      };
    } catch {
      if (cmd === "stop") this.dispatch({ type: "stopRequested", now: undefined });
      return { ok: false, status: 0, error: "bridge unreachable" };
    }
  }
}
