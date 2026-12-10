// One time base for every event time on Line, Event review and Timing (UI gate 2, N1 ruling): seconds after the
// first trigger, "t+1.87 s"; the quake's origin sits before it, "t−2.32 s". The banner, the decision timeline strip,
// the strip clock, the Decision panel and the command log all read their times from the functions below, so one
// fact never shows two numbers.
//   origin         t − wave_s                        (budget: first trigger's sample time − origin)
//   first trigger  t + 0
//   decision       decision wall time − first trigger (else budget vote_s, which is the same span)
//   commands       + worst decision → command, µs after the decision (budget decide_to_cmd_us)
//   all safe       last t_safe − first trigger        (each commanded asset's safe-state confirmation)
// The strip fills in as the data lands (W1/N5): the first trigger when it happens, later steps as dashed placeholders.
import { fmtRel, fmtUs, nsDiffS } from "./format";
import type { Budget, LiveEvent, StoredEvent } from "./types";

export type StepKey = "origin" | "trigger" | "decision" | "commands" | "safe";
export interface TimelineStep {
  key: StepKey;
  label: string;
  /** "t+1.87 s", "+501 µs after decision", "3 of 5", or "—" while the step has not happened */
  value: string;
  /** s after the first trigger (commands: µs after the decision, in `us`) */
  t_s?: number;
  us?: number;
  /** the step has not happened yet (dashed placeholder) */
  pending?: boolean;
  /** some of it has happened (e.g. 3 of 5 safe): a count, not a placeholder */
  partial?: boolean;
}
export interface DecisionTimeline {
  steps: TimelineStep[];
  /** commanded assets confirmed safe / commanded */
  safe: number;
  commanded: number;
  level?: 1 | 2;
}

export interface TimelineInput {
  /** decision level (absent until the decision) */
  level?: number;
  budget?: Pick<Budget, "wave_s" | "vote_s" | "worst_us" | "decide_to_cmd_us_worst" | "decide_to_cmd_us"> | null;
  /** wall ns of the event's first trigger (absent before it) */
  firstTriggerNs?: string;
  /** wall ns of the first slow/stop decision */
  decisionNs?: string;
  /** commanded assets: wall ns of each safe-state confirmation, when there is one */
  commands: { t_safe?: string; safe?: boolean }[];
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const PENDING = "—";

/** The origin on the event's axis: t − wave_s (undefined until the budget carries wave_s). */
export function originRel(budget: { wave_s?: number | null } | null | undefined): number | undefined {
  return budget && finite(budget.wave_s) ? -budget.wave_s : undefined;
}

/** The decision on the event's axis: its wall time after the first trigger, else the budget's vote_s (the same span). */
export function decisionRel(firstTriggerNs: string | undefined, decisionNs: string | undefined, budget?: { vote_s?: number | null } | null): number | undefined {
  const wall = nsDiffS(firstTriggerNs, decisionNs);
  if (finite(wall)) return wall;
  return budget && finite(budget.vote_s) ? budget.vote_s : undefined;
}

/** The latest safe-state confirmation after the first trigger, when every commanded asset has one. */
export function allSafeRel(firstTriggerNs: string | undefined, commands: { t_safe?: string; safe?: boolean }[]): number | undefined {
  if (commands.length === 0) return undefined;
  const times = commands.map((c) => (c.t_safe ? nsDiffS(firstTriggerNs, c.t_safe) : undefined));
  return times.every(finite) ? Math.max(...(times as number[])) : undefined;
}

function worstUs(b: NonNullable<TimelineInput["budget"]>): number | undefined {
  if (finite(b.worst_us)) return b.worst_us;
  if (finite(b.decide_to_cmd_us_worst)) return b.decide_to_cmd_us_worst;
  const per = b.decide_to_cmd_us ? Object.values(b.decide_to_cmd_us).filter(finite) : [];
  return per.length ? Math.max(...per) : undefined;
}

/**
 * The strip's five steps, or null before the first trigger. Every step is present from the first trigger on; the
 * ones that have not happened are placeholders ("—"), so the strip fills in without moving.
 */
export function decisionTimeline(input: TimelineInput): DecisionTimeline | null {
  if (!input.firstTriggerNs && !(input.level === 1 || input.level === 2)) return null;
  const level = input.level === 1 || input.level === 2 ? input.level : undefined;
  const b = input.budget ?? undefined;
  const steps: TimelineStep[] = [];
  const o = originRel(b);
  steps.push(o === undefined ? { key: "origin", label: "Origin", value: PENDING, pending: true } : { key: "origin", label: "Origin", value: fmtRel(o), t_s: o });
  steps.push(input.firstTriggerNs || level ? { key: "trigger", label: "First trigger", value: fmtRel(0), t_s: 0 } : { key: "trigger", label: "First trigger", value: PENDING, pending: true });
  const d = level ? decisionRel(input.firstTriggerNs, input.decisionNs, b) : undefined;
  steps.push(
    level && d !== undefined
      ? { key: "decision", label: level === 2 ? "Stop decided" : "Slow decided", value: fmtRel(d), t_s: d }
      : { key: "decision", label: "Decision", value: PENDING, pending: true },
  );
  const w = level && b ? worstUs(b) : undefined;
  steps.push(w === undefined ? { key: "commands", label: "Commands out", value: PENDING, pending: true } : { key: "commands", label: "Commands out", value: `+${fmtUs(w)} after decision`, us: w });
  const commanded = input.commands.length;
  const safe = input.commands.filter((c) => c.safe || !!c.t_safe).length;
  const last = level && safe === commanded ? allSafeRel(input.firstTriggerNs, input.commands) : undefined;
  if (last !== undefined) steps.push({ key: "safe", label: `All ${commanded} safe`, value: fmtRel(last), t_s: last });
  else if (level && commanded > 0) steps.push({ key: "safe", label: "Assets safe", value: `${safe} of ${commanded}`, partial: true });
  else steps.push({ key: "safe", label: "All safe", value: PENDING, pending: true });
  return { steps, safe, commanded, level };
}

const NS_RE = /^\d+$/;
const nsStr = (v: unknown): string | undefined =>
  typeof v === "string" && NS_RE.test(v) ? v : typeof v === "number" && Number.isFinite(v) && v > 0 ? String(Math.round(v)) : undefined;

/** The live event's commanded assets (command landed) with their safe confirmations; a "safe now" has no time. */
export function liveCommands(live: LiveEvent, safeNow: (assetId: string) => boolean): { t_safe?: string; safe?: boolean }[] {
  return Object.entries(live.commands)
    .filter(([, c]) => !!c.t_cmd)
    .map(([id, c]) => (c.t_safe ? { t_safe: c.t_safe } : safeNow(id) ? { safe: true } : {}));
}

/** The live event's timeline: from its first trigger (running), or its decision. Null before either. */
export function liveTimeline(live: LiveEvent | null, safeNow: (assetId: string) => boolean): DecisionTimeline | null {
  if (!live) return null;
  const level = live.decision && live.decision.level >= 1 ? live.decision.level : undefined;
  // an ended event that never decided is not worth a strip; a running one shows its progress from the first trigger
  if (!level && (live.phase !== "running" || live.triggers.length === 0)) return null;
  return decisionTimeline({ level, budget: live.budget, firstTriggerNs: live.triggers[0]?.t_trigger, decisionNs: live.decision?.t, commands: liveCommands(live, safeNow) });
}

/** First trigger (earliest pick) of a stored event, wall ns. */
export function firstPickNs(ev: StoredEvent): string | undefined {
  const picks = Array.isArray(ev.picks) ? ev.picks.map((p) => nsStr(p?.t)).filter((x): x is string => !!x) : [];
  return picks.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))[0];
}

/** A closed event's timeline (for the strip between events: the last event, shown as history). Needs a decision. */
export function storedTimeline(ev: StoredEvent | undefined): DecisionTimeline | null {
  if (!ev) return null;
  const level = ev.final_level ?? ev.decision?.level;
  if (level !== 1 && level !== 2) return null;
  const commands = (Array.isArray(ev.commands) ? ev.commands : []).filter((c) => nsStr(c.t_cmd)).map((c) => ({ t_safe: nsStr(c.t_safe) }));
  return decisionTimeline({ level, budget: ev.budget, firstTriggerNs: firstPickNs(ev), decisionNs: nsStr(ev.decision?.t), commands });
}

/** The live event's clock for the status strip: time after the first trigger, or into the replay before it. */
export function liveClock(live: LiveEvent | null, nowNs: string | undefined): { rel: number; base: "trigger" | "replay" } | undefined {
  if (!live || live.phase === "ended") return undefined;
  const trig = live.triggers[0]?.t_trigger;
  const rel = nsDiffS(trig ?? live.started_wall_ns, nowNs);
  if (!finite(rel)) return undefined;
  return { rel, base: trig ? "trigger" : "replay" };
}
