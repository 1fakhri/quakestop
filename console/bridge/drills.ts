// Process and drill lines (docs/statusd-protocol.md "process", "drill"; docs/procs-conf.md "Drills").
// Strict shape checks (anything else is dropped, never passed on), and the drill tracker: it follows a drill
// from its start line to its end line, notes the replays the supervisor ran inside it and the faults the
// target's own lines showed, persists the record, and links the drill to the two event records the console
// compares (clean baseline, drilled run) by time order. The supervisor's verdict is never recomputed here.
import type { Store } from "./db.ts";
import type { DrillLine, DrillName, DrillRecord, FaultName, Line, ProcessLine, StoredEvent } from "./types.ts";
import { DRILLS } from "./validate.ts";

/** procs.conf names (statusd drops anything else). */
export const PROC_NAME_RE = /^[A-Za-z0-9_.-]{1,31}$/;
const NS_RE = /^\d{1,20}$/;
const POLICIES = ["FIFO", "RR", "OTHER"] as const;
const PROC_STATES = ["running", "dead", "restarting", "backoff"] as const;
/** qs_drill_status_t.detail: 63 printable ASCII characters at most. */
const DETAIL_RE = /^[\x20-\x7e]{0,63}$/;
const BACKOFF_MAX_MS = 600_000;
const uint = (x: unknown, max = Number.MAX_SAFE_INTEGER): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max;
const flag = (x: unknown) => x === undefined || x === true;

/** Shape check for a `process` line; returns the forwarded line (known fields only) or undefined. */
export function processOf(l: Line): ProcessLine | undefined {
  const { name, pid, prio, policy, state, restarts, last_restart, backoff_ms, storm, optional, missing } = l as Record<string, unknown>;
  if (typeof name !== "string" || !PROC_NAME_RE.test(name)) return undefined;
  if (!uint(pid, 0x7fffffff) || !uint(prio, 255) || !uint(restarts, 0xffffffff)) return undefined;
  if (typeof policy !== "string" || !(POLICIES as readonly string[]).includes(policy)) return undefined;
  if (typeof state !== "string" || !(PROC_STATES as readonly string[]).includes(state)) return undefined;
  if (last_restart !== undefined && (typeof last_restart !== "string" || !NS_RE.test(last_restart))) return undefined;
  if (backoff_ms !== undefined && !uint(backoff_ms, BACKOFF_MAX_MS)) return undefined;
  if (!flag(storm) || !flag(optional) || !flag(missing)) return undefined;
  const out: ProcessLine = {
    type: "process", seq: l.seq, t: l.t, name, pid, prio, policy: policy as ProcessLine["policy"], state: state as ProcessLine["state"], restarts,
  };
  if (last_restart !== undefined) out.last_restart = last_restart as string;
  if (backoff_ms !== undefined) out.backoff_ms = backoff_ms;
  if (storm) out.storm = true;
  if (optional) out.optional = true;
  if (missing) out.missing = true;
  return out;
}

/** Shape check for a `drill` line. `result` only on end; names from the allow-list; detail as statusd bounds it. */
export function drillOf(l: Line): DrillLine | undefined {
  const { phase, name, result, detail, t } = l as Record<string, unknown>;
  if (phase !== "start" && phase !== "end") return undefined;
  if (typeof name !== "string" || !(DRILLS as readonly string[]).includes(name)) return undefined;
  if (result !== undefined && (phase !== "end" || (result !== "pass" && result !== "fail"))) return undefined;
  if (detail !== undefined && (typeof detail !== "string" || !DETAIL_RE.test(detail))) return undefined;
  if (typeof t !== "string" || !NS_RE.test(t)) return undefined;
  const out: DrillLine = { type: "drill", seq: l.seq, t, phase, name: name as DrillName };
  if (result !== undefined) out.result = result as "pass" | "fail";
  if (detail !== undefined) out.detail = detail as string;
  return out;
}

const nsMs = (t: string) => Number(BigInt(t) / 1_000_000n);
const START_FIRST = /^baseline: clean replay first$/;
const START_REUSED = /^baseline: reused \(clean replay (\d{1,9}) s ago\)$/;
/** the asset controllers' process names (procs.conf `asset-<id>`) and the hog's (`qs_hog`) */
const ASSET_PROC = /^asset-/;
const HOG_PROC = /hog/i;
const QS_H_FLAT = 4;
/** a baseline run's event starts within this long after the run started (drill_duration_s is at most 600 s) */
const BASELINE_WINDOW_MS = 610_000;

export const faultsOf = (name: DrillName): FaultName[] =>
  name === "all" ? ["cpu_hog", "kill_forecaster", "flatline_station", "kill_asset"] : [name];

export interface TrackerDeps {
  store: Store;
  /** latest process line per name (the bridge's cache) */
  processes: () => Map<string, ProcessLine>;
  /** hello.source === "dev-fixture" */
  devFixture: () => boolean;
  /** called with every changed record (persisted already) */
  onChange: (d: DrillRecord) => void;
  log?: (m: string) => void;
}

export class DrillTracker {
  active?: DrillRecord;
  private restarts0 = new Map<string, number>();
  constructor(private deps: TrackerDeps) {}

  private save(d: DrillRecord) {
    this.deps.store.saveDrill(d);
    this.deps.onChange(d);
  }

  /** the faulted run has begun: from the start when the baseline is reused, after the baseline replay otherwise */
  private inFaultRun(d: DrillRecord): boolean {
    if (d.baseline !== "first") return true;
    return d.replays.length > 0 && d.replays[0].ended_t !== undefined;
  }

  private observe(d: DrillRecord, fault: FaultName, t: string, what: string) {
    if (!faultsOf(d.name).includes(fault) || d.observed.some((o) => o.fault === fault)) return;
    d.observed.push({ fault, t, what });
    this.save(d);
  }

  onDrill(l: DrillLine) {
    if (l.phase === "start") {
      if (this.active) this.lose(this.active, "no end line: a new drill started");
      const started_at = nsMs(l.t);
      const reused = l.detail ? START_REUSED.exec(l.detail) : null;
      const d: DrillRecord = {
        id: `dr-${started_at}-${l.name}`,
        name: l.name,
        status: "running",
        started_at,
        t_start: l.t,
        baseline: reused ? "reused" : l.detail && START_FIRST.test(l.detail) ? "first" : "unknown",
        replays: [],
        observed: [],
      };
      if (l.detail) d.start_detail = l.detail;
      if (reused) d.baseline_age_s = Number(reused[1]);
      if (this.deps.devFixture()) d.dev_fixture = true;
      this.restarts0 = new Map([...this.deps.processes()].map(([n, p]) => [n, p.restarts]));
      this.active = d;
      this.save(d);
      return;
    }
    // end
    let d = this.active;
    if (!d || d.name !== l.name) {
      if (d) this.lose(d, "no end line: another drill's end arrived");
      const ended = nsMs(l.t);
      d = { id: `dr-${ended}-${l.name}-end`, name: l.name, status: "running", baseline: "unknown", replays: [], observed: [] };
      if (this.deps.devFixture()) d.dev_fixture = true;
    }
    this.active = undefined;
    d.ended_at = nsMs(l.t);
    d.t_end = l.t;
    if (l.detail !== undefined) d.detail = l.detail;
    if (l.result) d.status = l.result;
    else {
      d.status = "lost";
      d.lost_reason = "the end line carried no result";
    }
    d.link = this.link(d);
    this.save(d);
  }

  onReplay(l: Line) {
    const d = this.active;
    if (!d) return;
    const corpus = typeof l.corpus_id === "string" && /^[a-z0-9_-]{1,64}$/.test(l.corpus_id) ? l.corpus_id : undefined;
    const eid = typeof l.event_id === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(l.event_id) ? l.event_id : undefined;
    if (l.phase === "start") {
      d.replays.push({ corpus_id: corpus, started_t: l.t });
      this.save(d);
    } else if (l.phase === "end") {
      const r = [...d.replays].reverse().find((x) => x.ended_t === undefined);
      if (!r) return;
      r.ended_t = l.t;
      if (eid) r.event_id = eid;
      if (l.aborted === true) r.aborted = true;
      this.save(d);
    }
  }

  /** called before the cache is updated with `p` */
  onProcess(p: ProcessLine) {
    const d = this.active;
    if (!d || !this.inFaultRun(d)) return;
    const before = this.restarts0.get(p.name) ?? 0;
    if (p.name === "forecaster" && p.restarts > before) this.observe(d, "kill_forecaster", p.t, `forecaster restarted (restarts ${before} → ${p.restarts})`);
    if (ASSET_PROC.test(p.name) && p.restarts > before) this.observe(d, "kill_asset", p.t, `${p.name} restarted (restarts ${before} → ${p.restarts})`);
    if (HOG_PROC.test(p.name) && p.state === "running") this.observe(d, "cpu_hog", p.t, `${p.name} running (pid ${p.pid}, priority ${p.prio})`);
  }

  onHealth(l: Line) {
    const d = this.active;
    if (!d || !this.inFaultRun(d)) return;
    const { station, flags } = l as Record<string, unknown>;
    if (typeof station !== "string" || !/^[A-Z0-9]{1,8}\.[A-Z0-9]{1,8}$/.test(station) || !uint(flags, 0xffff)) return;
    if (flags & QS_H_FLAT) this.observe(d, "flatline_station", l.t, `${station} reported flat-line`);
  }

  /** statusd went away mid-drill: keep following it (the supervisor still runs it and reports its end). */
  private lose(d: DrillRecord, why: string) {
    d.status = "lost";
    d.lost_reason = why;
    this.save(d);
  }

  /**
   * The two event records to compare, by time order around the drill's start and end lines:
   *  - "clean replay first": exactly two replays inside the drill, both with an event: baseline, then drilled.
   *  - "reused (clean replay N s ago)": one replay inside the drill (drilled); the baseline is the first event of
   *    the same recording that started after the baseline run started (N s before the drill, 1 s rounding) and
   *    before the drill, and that is not itself a drilled run.
   * Anything else is not matched, and says why.
   */
  link(d: DrillRecord): DrillRecord["link"] {
    if (d.started_at === undefined) return { error: "the bridge did not see this drill start" };
    const runs = d.replays;
    const bad = runs.find((r) => r.aborted);
    if (bad) return { error: "a replay inside the drill was aborted" };
    if (d.baseline === "first") {
      if (runs.length !== 2) return { error: `expected 2 replays inside the drill, saw ${runs.length}` };
      if (!runs[0].event_id || !runs[1].event_id) return { error: "a replay inside the drill produced no event" };
      if (!this.deps.store.getEvent(runs[0].event_id) || !this.deps.store.getEvent(runs[1].event_id)) return { error: "an event of the drill is not in the bridge's store" };
      return { baseline_id: runs[0].event_id, drilled_id: runs[1].event_id };
    }
    if (d.baseline === "reused") {
      if (runs.length !== 1) return { error: `expected 1 replay inside the drill, saw ${runs.length}` };
      const drilled = runs[0].event_id ? this.deps.store.getEvent(runs[0].event_id) : undefined;
      if (!drilled) return { error: "the drilled replay produced no stored event" };
      const age = d.baseline_age_s ?? 0;
      const from = d.started_at - (age + 1) * 1000;
      const to = Math.min(d.started_at, from + BASELINE_WINDOW_MS);
      const drilledIds = new Set(this.deps.store.listDrills(500).flatMap((x) => (x.link && "drilled_id" in x.link ? [x.link.drilled_id] : [])));
      const cands = this.deps.store
        .listEvents(500)
        .filter((e: StoredEvent) => {
          const t = Number(e.started_at);
          return e.id !== drilled.id && e.corpus_id === drilled.corpus_id && e.source !== "live" && Number.isFinite(t) && t >= from && t < to && !drilledIds.has(e.id) && !!e.dev_fixture === !!d.dev_fixture;
        })
        .sort((a, b) => Number(a.started_at) - Number(b.started_at));
      if (cands.length === 0) return { error: `the baseline replay (${age} s before the drill) is not in the bridge's store` };
      return { baseline_id: cands[0].id, drilled_id: drilled.id };
    }
    return { error: "the start line did not say which baseline the supervisor used" };
  }
}
