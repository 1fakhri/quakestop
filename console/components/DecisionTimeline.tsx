"use client";
// The decision sequence (W1), on the event's one time base: seconds after the first trigger, the origin before it
// (N1). It fills in as the data lands (N5): the first trigger when it happens, the later steps as dashed placeholders
// ("—") until their data arrives on the wire, so the build-up is visible and nothing moves. Entry is a 200 ms
// opacity/transform fade (none under prefers-reduced-motion). Between events it shows the last closed event as
// history (neutral).
// Ruling 2 after UI review 5: the sequence left the top of Line. It is a quiet ruled list in the right column (and on
// phones the same list, read top to bottom; no 2 × 2 grid): one step per line, label left, time right.
import type { DecisionTimeline as Timeline, TimelineStep } from "@/lib/timeline";
import { StatusIcon } from "./Status";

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
      className={`flex min-w-0 flex-col border-t border-divider ${stale ? "stale-hatch" : ""}`}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 pt-3.5">
        <h2 className="text-[19px] font-semibold leading-6 text-ink">{history ? "Last event" : "Sequence"}</h2>
        <span className="text-body text-ink-2">s after the first trigger</span>
      </div>
      {timeline ? (
        <ol className="flex flex-col pb-4 pt-2">
          {timeline.steps.map((s) => (
            <Step key={s.key} step={s} live={!history && !stale} />
          ))}
        </ol>
      ) : (
        <p className="pb-4 pt-3 text-body text-ink-2">
          Fills in from the next first trigger: origin, first trigger, decision, commands out and all assets safe, in seconds after the first trigger.
        </p>
      )}
    </section>
  );
}

function Step({ step, live }: { step: TimelineStep; live: boolean }) {
  const ours = step.key === "commands" && !step.pending;
  const done = step.key === "safe" && !step.pending && !step.partial;
  return (
    <li
      data-testid={`tl-${step.key}`}
      data-pending={step.pending || undefined}
      data-partial={step.partial || undefined}
      className="flex min-h-[30px] items-baseline justify-between gap-4 text-body"
    >
      <span className="flex items-center gap-1.5 self-center whitespace-nowrap text-ink-2">
        {step.label}
        {done && live && <StatusIcon kind="safe" size={14} className="!text-ink" />}
      </span>
      {/* re-keyed when it settles, so the final value fades in once */}
      <span
        key={step.pending ? "p" : step.partial ? "c" : "v"}
        className={`min-w-0 text-right text-em ${step.pending ? "border-b border-dashed border-control-border text-ink-2" : `qs-step-in text-ink ${ours ? "font-semibold" : "font-medium"}`}`}
      >
        {/* "+501 µs after decision" may wrap between its two halves, never inside one */}
        {step.value.split(" after ").map((part, i) => (
          <span key={i}>
            {i > 0 && " "}
            <span className="whitespace-nowrap">
              {i > 0 && "after "}
              {part}
            </span>
          </span>
        ))}
      </span>
    </li>
  );
}
