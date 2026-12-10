// The decision timeline strip under the Line banner (W1): seconds since the quake's origin (catalogue), every value from the
// event's own record, never a staged delay or a hard-coded number:
//   first trigger  + wave_s                         (budget: first trigger - origin)
//   decision       + wave_s + vote_s                (budget: first decision - first trigger)
//   commands       + worst decision -> command, µs, after the decision (budget decide_to_cmd_us; pending until one lands)
//   all safe       + wave_s + (last t_safe - first trigger)   (each commanded asset's safe-state confirmation)
// A step is present only once its data has arrived; the strip renders each step as it appears.
import { fmtUs, nsDiffS } from "./format";
import type { Budget, LiveEvent, StoredEvent } from "./types";
import { decisionSinceOrigin } from "./budget";

export type StepKey = "trigger" | "decision" | "commands" | "safe";
export interface TimelineStep {
  key: StepKey;
  label: string;
  /** "+3.24 s" (since the origin), "+212 µs later" (after the decision), or a count while pending */
  value: string;
  /** s after the origin (commands: µs after the decision, in `us`) */
  t_s?: number;
  us?: number;
  /** data still arriving: the value is a count or "pending" */
  pending?: boolean;
}
export interface DecisionTimeline {
  steps: TimelineStep[];
  /** commanded assets confirmed safe / commanded */
  safe: number;
  commanded: number;
  level: 1 | 2;
}

export interface TimelineInput {
  level?: number;
  budget?: Pick<Budget, "wave_s" | "vote_s" | "worst_us" | "decide_to_cmd_us_worst" | "decide_to_cmd_us"> | null;
  /** wall ns of the event's first trigger */
  firstTriggerNs?: string;
  /** commanded assets: wall ns of each safe-state confirmation, when there is one */
  commands: { t_safe?: string; safe?: boolean }[];
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/**
 * Seconds since the quake's origin, "+4.19 s". Deliberately not the "t+" form: on Line, "t+" counts from the first
 * trigger (banner, waveforms), so the strip, which counts from the origin, uses its own form under its own header.
 */
export function fmtSince(s: number, digits = 2): string {
  return `${s < 0 ? "−" : "+"}${Math.abs(s).toFixed(digits)} s`;
}

function worstUs(b: NonNullable<TimelineInput["budget"]>): number | undefined {
  if (finite(b.worst_us)) return b.worst_us;
  if (finite(b.decide_to_cmd_us_worst)) return b.decide_to_cmd_us_worst;
  const per = b.decide_to_cmd_us ? Object.values(b.decide_to_cmd_us).filter(finite) : [];
  return per.length ? Math.max(...per) : undefined;
}

/** The strip's steps, or null when there is no slow/stop decision or no budget timing to place it. */
export function decisionTimeline(input: TimelineInput): DecisionTimeline | null {
  const level = input.level;
  const b = input.budget;
  if ((level !== 1 && level !== 2) || !b || !finite(b.wave_s) || !finite(b.vote_s)) return null;
  const steps: TimelineStep[] = [];
  const trig = b.wave_s;
  const dec = decisionSinceOrigin({ wave_s: b.wave_s, vote_s: b.vote_s });
  steps.push({ key: "trigger", label: "First trigger", value: fmtSince(trig), t_s: trig });
  steps.push({ key: "decision", label: level === 2 ? "Stop decided" : "Slow decided", value: fmtSince(dec), t_s: dec });
  const w = worstUs(b);
  steps.push(
    w === undefined
      ? { key: "commands", label: "Commands out", value: "pending", pending: true }
      : { key: "commands", label: "Commands out", value: `+${fmtUs(w)} later`, us: w },
  );
  const commanded = input.commands.length;
  const safe = input.commands.filter((c) => c.safe || !!c.t_safe).length;
  const times = input.commands.map((c) => (c.t_safe && input.firstTriggerNs ? nsDiffS(input.firstTriggerNs, c.t_safe) : undefined));
  if (commanded > 0 && safe === commanded && times.every(finite)) {
    const last = trig + Math.max(...(times as number[]));
    steps.push({ key: "safe", label: `All ${commanded} safe`, value: fmtSince(last), t_s: last });
  } else {
    steps.push({ key: "safe", label: "Assets safe", value: `${safe} of ${commanded}`, pending: true });
  }
  return { steps, safe, commanded, level };
}

const NS_RE = /^\d+$/;
const nsStr = (v: unknown): string | undefined =>
  typeof v === "string" && NS_RE.test(v) ? v : typeof v === "number" && Number.isFinite(v) && v > 0 ? String(Math.round(v)) : undefined;

/** The live event's timeline (commanded = assets whose command landed; safe = confirmed or in a safe state now). */
export function liveTimeline(live: LiveEvent | null, safeNow: (assetId: string) => boolean): DecisionTimeline | null {
  if (!live?.decision) return null;
  // a "safe now" with no t_safe has no time: the all-safe step then stays a count
  const commands = Object.entries(live.commands)
    .filter(([, c]) => !!c.t_cmd)
    .map(([id, c]) => (c.t_safe ? { t_safe: c.t_safe } : safeNow(id) ? { safe: true } : {}));
  return decisionTimeline({ level: live.decision.level, budget: live.budget, firstTriggerNs: live.triggers[0]?.t_trigger, commands });
}

/** A closed event's timeline (for the strip between events: the last event, shown as history). */
export function storedTimeline(ev: StoredEvent | undefined): DecisionTimeline | null {
  if (!ev) return null;
  const level = ev.final_level ?? ev.decision?.level;
  const picks = Array.isArray(ev.picks) ? ev.picks.map((p) => nsStr(p?.t)).filter((x): x is string => !!x) : [];
  const first = picks.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))[0];
  const commands = (Array.isArray(ev.commands) ? ev.commands : []).filter((c) => nsStr(c.t_cmd)).map((c) => ({ t_safe: nsStr(c.t_safe) }));
  return decisionTimeline({ level, budget: ev.budget, firstTriggerNs: first, commands });
}
