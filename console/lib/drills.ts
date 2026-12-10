// Processes & drills: what the screen shows, derived from the bridge's drill records, the two event records a drill
// links (clean baseline, drilled run), and the supervisor's `process` lines. The supervisor's verdict is
// authoritative (docs/procs-conf.md "Drills"); the console checks level and timing itself and never shows the
// green claim unless both agree.
import type { DrillName, DrillView, FaultName, Level, ProcessLine, StatusKind, StoredEvent } from "./types";
import type { ProcConf } from "./procs";
import { nsDiffS } from "./format";
import { finalLevel } from "./review";
import { ns } from "./ws";

/** |Δt| bound of the supervisor's check (QS_DRILL_DT_MAX_NS), inclusive */
export const DT_LIMIT_MS = 20;

export const DRILLS: { id: DrillName; label: string; fault: string }[] = [
  { id: "cpu_hog", label: "CPU hog", fault: "qs_hog runs 4 busy threads at priority 15 for 20 s, from 3 s before the first trigger." },
  { id: "kill_forecaster", label: "Kill forecaster", fault: "SIGKILL to the forecaster 0.5 s after the first trigger." },
  { id: "flatline_station", label: "Flat-line station", fault: "The station that triggered second goes flat from 3 s before the first trigger." },
  { id: "kill_asset", label: "Kill asset controller", fault: "SIGKILL to the drill asset's controller 2 s after the decision, mid-braking." },
  { id: "all", label: "All four", fault: "All four faults in one replay." },
];
export const DRILL_LABEL = Object.fromEntries(DRILLS.map((d) => [d.id, d.label])) as Record<DrillName, string>;
export const FAULTS: FaultName[] = ["cpu_hog", "kill_forecaster", "flatline_station", "kill_asset"];
export const faultsOf = (name: DrillName): FaultName[] => (name === "all" ? FAULTS : [name]);

// ---------------------------------------------------------------- the supervisor's end-line detail

export interface DrillDetail {
  levelRun?: number;
  levelBase?: number;
  dtMs?: number;
  safe?: number;
  total?: number;
  /** "rst fc=1 T2=1": restarts of each killed process during the drill (fc = the forecaster) */
  restarts: { name: string; k: number }[];
  /** the first failed check (after "; "), or the whole detail when it carries no numbers */
  reason?: string;
}

/** `level <run>=<base>, dt <±x.x> ms, <n>/<N> safe[, rst <name>=<k> ...][; <reason>]`; any part may be missing. */
export function parseDetail(detail: string | undefined): DrillDetail {
  const out: DrillDetail = { restarts: [] };
  if (!detail) return out;
  const semi = detail.indexOf("; ");
  const head = semi >= 0 ? detail.slice(0, semi) : detail;
  if (semi >= 0) out.reason = detail.slice(semi + 2).trim() || undefined;
  const lv = /^level (\d)=(\d)(?:,|$)/.exec(head);
  if (!lv) {
    // no numbers: the whole detail is the reason ("no forecaster", "baseline: no decision", "stopped by operator")
    if (semi < 0) out.reason = detail.trim() || undefined;
    return out;
  }
  out.levelRun = Number(lv[1]);
  out.levelBase = Number(lv[2]);
  const dt = /, dt ([+-]?\d+(?:\.\d+)?) ms/.exec(head);
  if (dt) out.dtMs = Number(dt[1]);
  const safe = /, (\d+)\/(\d+) safe/.exec(head);
  if (safe) {
    out.safe = Number(safe[1]);
    out.total = Number(safe[2]);
  }
  const rst = /, rst ((?:[A-Za-z0-9_.-]+=\d+ ?)+)/.exec(head);
  if (rst) for (const m of rst[1].trim().split(" ")) {
    const [name, k] = m.split("=");
    out.restarts.push({ name: name === "fc" ? "forecaster" : name, k: Number(k) });
  }
  return out;
}

// ---------------------------------------------------------------- baseline vs drilled, from the two event records

export interface RunSide {
  level: Level;
  /** first trigger -> decision, ms (undefined: no decision or no picks) */
  latencyMs?: number;
  /** commanded assets that confirmed their safe state */
  safe: number;
  commanded: number;
}
export interface AssetDelta {
  id: string;
  /** first trigger -> command, ms */
  baseMs?: number;
  runMs?: number;
  deltaMs?: number;
}
export interface Comparison {
  base: RunSide;
  run: RunSide;
  /** drilled minus baseline decision latency, ms */
  dtMs?: number;
  assets: AssetDelta[];
  /** the console's own check: same level and |Δt| <= 20 ms */
  levelSame: boolean;
  timeSame: boolean;
}

function firstTrigger(ev: StoredEvent): string | undefined {
  const ts = (Array.isArray(ev.picks) ? ev.picks : []).map((p) => ns(p?.t)).filter((x): x is string => x !== undefined);
  return ts.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))[0];
}
const ms = (a: string | undefined, b: unknown) => {
  const s = nsDiffS(a, ns(b));
  return s === undefined ? undefined : s * 1000;
};

function side(ev: StoredEvent): { side: RunSide; cmd: Map<string, number | undefined> } {
  const t0 = firstTrigger(ev);
  const cmds = Array.isArray(ev.commands) ? ev.commands.filter((c) => c && typeof c.asset_id === "string" && ns(c.t_cmd) !== undefined) : [];
  const cmd = new Map(cmds.map((c) => [c.asset_id, ms(t0, c.t_cmd)] as const));
  return {
    side: {
      level: finalLevel(ev),
      latencyMs: ev.decision ? ms(t0, ev.decision.t) : undefined,
      safe: cmds.filter((c) => ns(c.t_safe) !== undefined).length,
      commanded: cmds.length,
    },
    cmd,
  };
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export function compareRuns(baseEv: StoredEvent, runEv: StoredEvent): Comparison {
  const b = side(baseEv);
  const r = side(runEv);
  const dtMs = b.side.latencyMs !== undefined && r.side.latencyMs !== undefined ? round3(r.side.latencyMs - b.side.latencyMs) : undefined;
  const ids = [...new Set([...b.cmd.keys(), ...r.cmd.keys()])];
  const assets = ids.map((id) => {
    const baseMs = b.cmd.get(id), runMs = r.cmd.get(id);
    return { id, baseMs, runMs, deltaMs: baseMs !== undefined && runMs !== undefined ? round3(runMs - baseMs) : undefined };
  });
  const levelSame = b.side.level === r.side.level;
  return { base: b.side, run: r.side, dtMs, assets, levelSame, timeSame: dtMs !== undefined && Math.abs(dtMs) <= DT_LIMIT_MS };
}

// ---------------------------------------------------------------- the verdict the screen shows

export type Verdict =
  | { k: "running" }
  | { k: "lost"; reason: string }
  /** supervisor pass AND the console's own check agrees: the only case with the green claim */
  | { k: "same" }
  /** the supervisor's level/time check and the console's disagree */
  | { k: "disagree"; why: string }
  | { k: "fail"; check: string }
  /** supervisor pass, but the console could not match the two runs, so it cannot check */
  | { k: "pass-unchecked" };

export function verdictOf(d: DrillView, cmp: Comparison | undefined): Verdict {
  if (d.status === "running") return { k: "running" };
  if (d.status === "lost") return { k: "lost", reason: d.lost_reason ?? "no end line from the target" };
  const det = parseDetail(d.detail);
  const consoleOk = cmp ? cmp.levelSame && cmp.timeSame : undefined;
  const supNumbers = det.levelRun !== undefined && det.levelBase !== undefined && det.dtMs !== undefined;
  const supOk = supNumbers ? det.levelRun === det.levelBase && Math.abs(det.dtMs!) <= DT_LIMIT_MS : undefined;
  if (d.status === "pass") {
    if (supOk === false) return { k: "disagree", why: "The target reports a pass, but its own numbers are outside the limits." };
    if (consoleOk === undefined) return { k: "pass-unchecked" };
    if (consoleOk) return { k: "same" };
    return { k: "disagree", why: "The target reports a pass; the console measures a different decision or time." };
  }
  if (consoleOk !== undefined && supOk !== undefined && consoleOk !== supOk) {
    return { k: "disagree", why: supOk ? "The target's numbers are within the limits; the console's are not." : "The console's numbers are within the limits; the target's are not." };
  }
  return { k: "fail", check: det.reason ?? "the target sent no reason" };
}

/**
 * The drill log's mark: the supervisor's verdict, except that a pass the console disputes (its own check on the two
 * runs, or the target's own numbers, outside the limits) is never green.
 */
export function logResult(d: DrillView, cmp: Comparison | undefined): { kind: StatusKind; label: string } {
  if (d.status === "running") return { kind: "normal", label: "Running" };
  if (d.status === "lost") return { kind: "fault", label: "No result" };
  if (d.status === "fail") return { kind: "fault", label: "Fail" };
  return verdictOf(d, cmp).k === "disagree" ? { kind: "normal", label: "Pass · disputed by the console" } : { kind: "safe", label: "Pass" };
}

// ---------------------------------------------------------------- progress of a running drill

export type StepState = "reused" | "waiting" | "preparing" | "running" | "done" | "aborted";
export interface Progress {
  baseline: { state: StepState; ageS?: number };
  faulted: { state: StepState };
  /** the one-line status: what the target is doing now */
  now: string;
  /** seconds into the replay that is running (target clock) */
  elapsedS?: number;
  corpusId?: string;
}

/** `nowT`: the target's latest wall ns (the 10 Hz state line), so elapsed time never mixes clocks. */
export function progressOf(d: DrillView, nowT: string | undefined): Progress {
  const step = (i: number, prevDone: boolean): StepState => {
    const r = d.replays[i];
    if (!r) return prevDone ? "preparing" : "waiting";
    if (r.aborted) return "aborted";
    return r.ended_t ? "done" : "running";
  };
  const reused = d.baseline === "reused";
  const baseline: Progress["baseline"] = reused ? { state: "reused", ageS: d.baseline_age_s } : { state: step(0, true) };
  const fi = reused ? 0 : 1;
  const faulted = { state: step(fi, reused || baseline.state === "done") };
  const cur = d.replays.find((r) => !r.ended_t);
  const elapsedS = cur ? nsDiffS(cur.started_t, nowT) : undefined;
  const corpusId = d.replays[0]?.corpus_id;
  let now: string;
  if (d.status !== "running") now = "Finished";
  else if (baseline.state === "preparing") now = "Preparing the baseline replay";
  else if (baseline.state === "running") now = "Baseline replay running (no fault)";
  else if (faulted.state === "preparing") now = "Preparing the faulted replay";
  else if (faulted.state === "running") now = "Faulted replay running";
  else now = "Waiting for the supervisor's verdict";
  return { baseline, faulted, now, elapsedS: elapsedS !== undefined && elapsedS >= 0 ? elapsedS : undefined, corpusId };
}

/** What happened to each requested fault: seen in the target's lines, named in the verdict, or not reported. */
export interface FaultRow {
  fault: FaultName;
  /** seen: in the target's own lines; inferred: not seen, but a pass implies it was applied */
  state: "scheduled" | "seen" | "inferred" | "failed" | "not-seen";
  text: string;
}
export function faultRows(d: DrillView): FaultRow[] {
  const det = parseDetail(d.detail);
  const reason = det.reason ?? "";
  return faultsOf(d.name).map((fault) => {
    const seen = d.observed.find((o) => o.fault === fault);
    const named =
      reason.includes(fault) ||
      (fault === "cpu_hog" && /qs_hog/.test(reason)) ||
      (fault === "kill_forecaster" && /forecaster|^fc not restarted/.test(reason)) ||
      (fault === "kill_asset" && (/drill asset|drill_asset/.test(reason) || /^(?!fc )\S+ not restarted$/.test(reason)));
    if (d.status !== "running" && named) return { fault, state: "failed", text: reason };
    if (seen) return { fault, state: "seen", text: seen.what };
    if (d.status === "running") return { fault, state: "scheduled", text: "not seen yet" };
    if (d.status === "pass") return { fault, state: "inferred", text: "not seen here; a pass means the supervisor applied it" };
    return { fault, state: "not-seen", text: "not reported: the verdict names only the first failed check" };
  });
}

// ---------------------------------------------------------------- the process table

export interface ProcRow {
  p: ProcessLine;
  conf?: ProcConf;
  kind: StatusKind;
  label: string;
  /** extra state words ("restart storm", "optional") */
  tags: string[];
  /** a second line: what the state means for the line (N20) */
  detail?: string;
}

/** What procRow needs besides the line: the console's clock and the asset's own state (for a stalled controller). */
export interface ProcContext {
  /** client ms now (a stall's silence ticks from its report) */
  now?: number;
  /** the state the process's asset last reported, when it is an asset controller */
  assetState?: string;
}

const LATCHED = new Set(["stopped", "parked", "held", "slowing", "braking", "parking", "stopping", "holding"]);

export function procRow(p: ProcessLine, conf?: ProcConf, ctx: ProcContext = {}): ProcRow {
  const tags: string[] = [];
  if (p.optional && !p.missing) tags.push("optional");
  if (p.storm) tags.push("restart storm · 5 in 30 s");
  const backoff = typeof p.backoff_ms === "number" ? ` · restart in ${p.backoff_ms} ms` : "";
  let kind: StatusKind;
  let label: string;
  let detail: string | undefined;
  if (p.missing) {
    kind = "normal";
    label = "Not installed";
  } else if (p.state === "running") {
    kind = p.storm ? "fault" : "normal";
    label = "Running";
  } else if (p.state === "restarting" && p.backoff_ms === undefined) {
    // the supervisor's planned restart before a replay (station drivers, detector): it carries no backoff and is
    // not counted as a restart; a crash restart always has one (100 ms or more)
    kind = "normal";
    label = "Restarting · planned, before a replay";
  } else if (p.state === "restarting") {
    kind = "fault";
    label = `Restart in ${p.backoff_ms} ms`;
  } else if (p.state === "stalled") {
    // security gate 1 M4 / N20: an asset alive but silent for over 1 s (docs/procs-conf.md "Stalled asset"). The
    // silence ticks from the report; still silent 2 s after it, the supervisor kills and restarts it, unless its last
    // pulse said a level is latched: then it stays stalled and is never killed.
    kind = "fault";
    const since = ctx.now !== undefined && p.rx !== undefined ? Math.max(0, (ctx.now - p.rx) / 1000) : undefined;
    label = since === undefined ? "Stalled · silent over 1 s" : `Stalled · silent over ${(1 + since).toFixed(1)} s`;
    if (ctx.assetState && LATCHED.has(ctx.assetState)) detail = "holds its latched level · the supervisor will not kill it (kill -9 by hand)";
    else if (since !== undefined && since < 2) detail = `killed and restarted in ${(2 - since).toFixed(1)} s unless it reports`;
    else detail = "killed and restarted 2 s after the stall unless it reports";
  } else if (p.state === "backoff") {
    kind = "fault";
    label = `Backoff${backoff}`;
  } else if (conf?.restart === "never") {
    // replayer and qs_hog run once per replay / drill and are never restarted: not running is their idle state
    kind = "normal";
    label = conf.role === "hog" ? "Not running · starts with a CPU hog drill" : "Not running · starts with each replay";
  } else {
    kind = "fault";
    // N20: a death with no restart says so (the supervisor reported none; procs.conf has no other reason to give)
    label = p.restarts === 0 ? "Dead · not restarted" : "Dead";
  }
  return { p, conf, kind, label, tags, detail };
}

const ROLE_LABEL: Record<string, string> = {
  statusd: "status stream",
  asset: "asset controller",
  forecaster: "AI forecaster",
  station_rm: "station drivers",
  detector: "detector",
  replayer: "replayer",
  hog: "CPU hog (drills)",
  other: "other",
};
export function roleLabel(name: string, conf?: ProcConf): string | undefined {
  if (name === "supervisor") return "supervisor";
  if (!conf) return undefined;
  return conf.role === "asset" && conf.asset ? `asset controller ${conf.asset}` : ROLE_LABEL[conf.role] ?? conf.role;
}

/** supervisor first, then by priority (high first), then name */
export function sortProcs(ps: ProcessLine[]): ProcessLine[] {
  return [...ps].sort((a, b) => Number(b.name === "supervisor") - Number(a.name === "supervisor") || b.prio - a.prio || a.name.localeCompare(b.name));
}

/** Signed ms with one decimal, e.g. "+3.2 ms", "−0.4 ms", "0.0 ms". */
export function fmtDeltaMs(x: number | undefined): string {
  if (x === undefined || !Number.isFinite(x)) return "–";
  const r = Math.round(x * 10) / 10;
  if (r === 0) return "0.0 ms";
  return `${r > 0 ? "+" : "−"}${Math.abs(r).toFixed(1)} ms`;
}
