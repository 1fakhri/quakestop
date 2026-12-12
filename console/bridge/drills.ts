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
const PROC_STATES = ["running", "dead", "restarting", "backoff", "stalled"] as const;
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
/** drill_duration_s as shipped (target/conf/procs.conf); the deployed value may differ (30..600 s) */
export const DEFAULT_DRILL_DURATION_S = 70;
/** the supervisor's preparation before each replay (planned restarts, asset check within 6 s) and the verdict, generously */
export const DRILL_PREP_MARGIN_S = 40;

/**
 * Every event any drill ran with its fault: the linked drilled run, and the replays recorded inside a drill that are
 * not its clean baseline (the first replay of a "clean replay first" drill). Never a baseline candidate.
 */
export function faultedEvents(drills: DrillRecord[]): Set<string> {
  const out = new Set<string>();
  for (const x of drills) {
    if (x.link && "drilled_id" in x.link) out.add(x.link.drilled_id);
    x.replays.forEach((r, i) => {
      if (r.event_id && !(x.baseline === "first" && i === 0)) out.add(r.event_id);
    });
  }
  return out;
}

/** an event's decided level: final_level (escalations included), else its decision's level; 0 = none */
function eventLevel(e: StoredEvent): number {
  const d = e.decision as { level?: unknown } | undefined;
  const l = typeof e.final_level === "number" ? e.final_level : d?.level;
  return l === 1 || l === 2 ? l : 0;
}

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
  /** drill_duration_s (default the shipped 70 s): bounds how long a drill may go without its end line */
  drillDurationS?: number;
  /** Date.now, replaceable in tests */
  now?: () => number;
}

export class DrillTracker {
  active?: DrillRecord;
  /** the last drill marked lost for a missing end line (time bound or connection gap); its late end line completes it */
  private orphan?: DrillRecord;
  private restarts0 = new Map<string, number>();
  /** bridge clock: when the active drill started here, and the deadline for its end line */
  private startedHere = 0;
  private deadline = 0;
  private timer?: NodeJS.Timeout;
  private readonly durS: number;
  private readonly now: () => number;
  constructor(private deps: TrackerDeps) {
    this.durS = deps.drillDurationS ?? DEFAULT_DRILL_DURATION_S;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Longest a drill may go without its end line: baseline + faulted replay and their preparation
   * (2 x drill_duration_s + margin = 180 s for the shipped 70 s). Each replay start inside the drill also pushes it
   * to at least one replay + margin from then, so a slow preparation never times out a drill that is still running.
   */
  get boundMs(): number {
    return (2 * this.durS + DRILL_PREP_MARGIN_S) * 1000;
  }

  private arm(at: number) {
    this.deadline = Math.max(this.deadline, at);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.expire(), Math.max(0, this.deadline - this.now()));
    this.timer.unref?.();
  }

  /** the timer fired: drop the drill if it is still waiting past its deadline */
  expire() {
    if (!this.active) return;
    if (this.now() < this.deadline) return this.arm(this.deadline);
    this.orphanActive(`no end line after ${Math.round((this.now() - this.startedHere) / 1000)} s`);
  }

  /** statusd's connection dropped: lines sent meanwhile are gone (statusd does not resend them), the end line too. */
  onGap() {
    if (this.active) this.orphanActive("no end line (connection gap)");
  }

  close() {
    clearTimeout(this.timer);
  }

  private orphanActive(why: string) {
    const d = this.active!;
    this.active = undefined;
    clearTimeout(this.timer);
    this.orphan = d;
    this.deps.log?.(`drill ${d.id}: ${why}`);
    this.lose(d, why);
  }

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
      this.orphan = undefined;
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
      this.startedHere = this.now();
      this.deadline = 0;
      this.arm(this.startedHere + this.boundMs);
      this.save(d);
      return;
    }
    // end
    clearTimeout(this.timer);
    let d = this.active;
    if (!d && this.orphan && this.orphan.name === l.name && this.orphan.t_start !== undefined && BigInt(this.orphan.t_start) <= BigInt(l.t)) {
      // the end line of a drill dropped for a missing end: the supervisor's verdict still counts
      d = this.orphan;
      delete d.lost_reason;
    }
    this.orphan = undefined;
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
      this.arm(this.now() + (this.durS + DRILL_PREP_MARGIN_S) * 1000);
      this.save(d);
    } else if (l.phase === "end") {
      const r = [...d.replays].reverse().find((x) => x.ended_t === undefined);
      if (!r) {
        // a run whose preparation failed ends with no start line (docs/statusd-protocol.md "replay")
        if (l.aborted !== true) return;
        d.replays.push({ corpus_id: corpus, started_t: l.t, ended_t: l.t, aborted: true });
        return this.save(d);
      }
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
    if (HOG_PROC.test(p.name) && p.state === "running") this.observe(d, "cpu_hog", p.t, `${p.name} running (pid ${p.pid}, priority ${p.prio})`);
    // a restart is seen only against the count at the drill's start; without one there is nothing to compare
    const before = this.restarts0.get(p.name);
    if (before === undefined) return;
    if (p.name === "forecaster" && p.restarts > before) this.observe(d, "kill_forecaster", p.t, `forecaster restarted (restarts ${before} → ${p.restarts})`);
    if (ASSET_PROC.test(p.name) && p.restarts > before) this.observe(d, "kill_asset", p.t, `${p.name} restarted (restarts ${before} → ${p.restarts})`);
  }

  onHealth(l: Line) {
    const d = this.active;
    if (!d || !this.inFaultRun(d)) return;
    const { station, flags } = l as Record<string, unknown>;
    if (typeof station !== "string" || !/^[A-Z0-9]{1,8}\.[A-Z0-9]{1,8}$/.test(station) || !uint(flags, 0xffff)) return;
    if (flags & QS_H_FLAT) this.observe(d, "flatline_station", l.t, `${station} reported flat-line`);
  }

  /** Marks a record "no result" and saves it; callers decide whether it stays the active drill. */
  private lose(d: DrillRecord, why: string) {
    d.status = "lost";
    d.lost_reason = why;
    this.save(d);
  }

  /**
   * The two event records to compare, by time order around the drill's start and end lines:
   *  - "clean replay first": exactly two replays inside the drill, both with an event: baseline, then drilled.
   *  - "reused (clean replay N s ago)": one replay inside the drill (drilled); the baseline is the first event of
   *    the same recording that started after the baseline run started (N s before the drill, 1 s rounding), within
   *    one replay of it (preparation + drill_duration_s) and before the drill, and that was never any drill's faulted
   *    replay (linked or not).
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
      const to = Math.min(d.started_at, from + (DRILL_PREP_MARGIN_S + this.durS) * 1000);
      const drilledIds = faultedEvents(this.deps.store.listDrills(500));
      const cands = this.deps.store
        .listEvents(500)
        .filter((e: StoredEvent) => {
          const t = Number(e.started_at);
          return e.id !== drilled.id && e.corpus_id === drilled.corpus_id && e.source !== "live" && Number.isFinite(t) && t >= from && t < to && !drilledIds.has(e.id) && !!e.dev_fixture === !!d.dev_fixture;
        })
        // the supervisor compares the run's first decision at its highest level (sup_core.c max_level), and one replay
        // can open more than one event (Ridgecrest: a one-pick event that closes undecided, then the stop): highest
        // level first, then the earliest
        .sort((a, b) => eventLevel(b) - eventLevel(a) || Number(a.started_at) - Number(b.started_at));
      if (cands.length === 0) return { error: `the baseline replay (${age} s before the drill) is not in the bridge's store` };
      return { baseline_id: cands[0].id, drilled_id: drilled.id };
    }
    return { error: "the start line did not say which baseline the supervisor used" };
  }
}
