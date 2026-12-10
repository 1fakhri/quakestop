"use client";
// The decision timeline strip under the Line banner (W1), in seconds since the quake's origin. Each step mounts when its data
// arrives on the wire (budget at the decision, each command's µs, each asset's safe-state confirmation), so the
// sequence plays at the event's real pace: never a staged delay. Entry is a 200 ms opacity/transform fade
// (none under prefers-reduced-motion). Between events it shows the last closed event as history (neutral).
import { ArrowRightIcon } from "@phosphor-icons/react";
import type { DecisionTimeline as Timeline, TimelineStep } from "@/lib/timeline";
import { StatusIcon, iconWeight } from "./Status";

export interface DecisionTimelineProps {
  timeline: Timeline | null;
  /** the timeline is the last closed event's, not the live one */
  history?: boolean;
  stale?: boolean;
}

export function DecisionTimeline({ timeline, history = false, stale = false }: DecisionTimelineProps) {
  return (
    <section
      aria-label="Decision timeline"
      data-testid="decision-timeline"
      data-history={history || undefined}
      className={`flex min-h-[88px] flex-col md:min-h-[52px] gap-x-4 gap-y-1.5 rounded-panel border border-hairline bg-panel px-4 py-2.5 md:flex-row md:items-center md:px-5 ${stale ? "stale-hatch" : ""}`}
    >
      <p className="flex shrink-0 items-baseline gap-2">
        <span className="label-micro">{history ? "Last event" : "Decision timeline"}</span>
        <span className="text-[12px] leading-4 text-ink-3">since the quake’s origin</span>
      </p>
      {timeline ? (
        <ol className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-1.5 md:flex md:items-center md:gap-3">
          {timeline.steps.map((s, i) => (
            <Step key={s.key} step={s} first={i === 0} live={!history && !stale} />
          ))}
        </ol>
      ) : (
        <p className="min-w-0 text-body text-ink-2">
          Appears at the next slow or stop decision: first trigger, decision, commands out, all assets safe, timed from the quake’s origin.
        </p>
      )}
    </section>
  );
}

function Step({ step, first, live }: { step: TimelineStep; first: boolean; live: boolean }) {
  const ours = step.key === "commands" && !step.pending;
  const done = step.key === "safe" && !step.pending;
  return (
    <li data-testid={`tl-${step.key}`} data-pending={step.pending || undefined} className="qs-step-in flex min-w-0 items-center gap-3">
      {!first && <ArrowRightIcon size={14} weight={iconWeight(14)} className="hidden shrink-0 text-ink-3 md:block" aria-hidden />}
      <span className="flex min-w-0 items-baseline gap-1.5">
        {done && live && <StatusIcon kind="safe" size={14} className="self-center" />}
        <span className={`truncate text-body ${ours ? "font-medium text-ink" : "text-ink-2"}`}>{step.label}</span>
        {/* re-keyed when it settles, so the final value fades in once */}
        <span key={step.pending ? "p" : "v"} className={`qs-step-in whitespace-nowrap font-mono text-em ${step.pending ? "text-ink-2" : "text-ink"}`}>
          {step.value}
        </span>
      </span>
    </li>
  );
}
