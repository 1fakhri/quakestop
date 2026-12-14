"use client";
// The decision timeline strip under the Line banner (W1), on the event's one time base: seconds after the first
// trigger, the origin before it (N1). It fills in as the data lands (N5): the first trigger when it happens, the
// later steps as dashed placeholders ("—") until their data arrives on the wire, so the build-up is visible and
// nothing moves. Entry is a 200 ms opacity/transform fade (none under prefers-reduced-motion). Between events it
// shows the last closed event as history (neutral). Phones: a 2 × 2 grid, label above value, nothing truncated;
// the origin moves into the header line.
import { ArrowRightIcon } from "@/components/Glyphs";
import type { DecisionTimeline as Timeline, TimelineStep } from "@/lib/timeline";
import { StatusIcon, iconWeight } from "./Status";

export interface DecisionTimelineProps {
  timeline: Timeline | null;
  /** the timeline is the last closed event's, not the live one */
  history?: boolean;
  stale?: boolean;
}

export function DecisionTimeline({ timeline, history = false, stale = false }: DecisionTimelineProps) {
  const origin = timeline?.steps.find((s) => s.key === "origin");
  const rest = timeline?.steps.filter((s) => s.key !== "origin") ?? [];
  return (
    <section
      aria-label="Decision timeline"
      data-testid="decision-timeline"
      data-history={history || undefined}
      className={`flex flex-col gap-x-5 gap-y-2 border-b border-divider py-3 md:flex-row md:items-baseline ${stale ? "stale-hatch" : ""}`}
    >
      <p className="flex shrink-0 flex-wrap items-baseline gap-x-2">
        <span className="text-em font-semibold text-ink">{history ? "Last event" : "Sequence"}</span>
        <span className="text-body text-ink-2">s after the first trigger</span>
        {origin && !origin.pending && (
          <span className="text-body text-ink-2 md:hidden">
            · origin <span className="text-ink">{origin.value}</span>
          </span>
        )}
      </p>
      {timeline ? (
        <ol className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-2 md:flex md:flex-wrap md:items-center md:gap-x-4 md:gap-y-1">
          {origin && <Step step={origin} first live={!history && !stale} className="hidden md:flex" />}
          {rest.map((s) => (
            <Step key={s.key} step={s} first={false} live={!history && !stale} />
          ))}
        </ol>
      ) : (
        <p className="min-w-0 text-body text-ink-2">
          Fills in from the next first trigger: origin, first trigger, decision, commands out and all assets safe, in seconds after the first trigger.
        </p>
      )}
    </section>
  );
}

function Step({ step, first, live, className = "" }: { step: TimelineStep; first: boolean; live: boolean; className?: string }) {
  const ours = step.key === "commands" && !step.pending;
  const done = step.key === "safe" && !step.pending && !step.partial;
  return (
    <li
      data-testid={`tl-${step.key}`}
      data-pending={step.pending || undefined}
      data-partial={step.partial || undefined}
      className={`min-w-0 items-center gap-3 ${className || "flex"}`}
    >
      {!first && <ArrowRightIcon size={14} weight={iconWeight(14)} className="hidden shrink-0 text-ink-2 md:block" aria-hidden />}
      <span
        className={`flex min-w-0 flex-col gap-0.5 md:flex-row md:items-baseline md:gap-1.5 ${step.pending ? "border-b border-dashed border-control-border pb-0.5" : "qs-step-in"}`}
      >
        <span className="flex items-center gap-1.5">
          {done && live && <StatusIcon kind="safe" size={14} className="!text-ink" />}
          <span className="whitespace-nowrap text-body text-ink-2">{step.label}</span>
        </span>
        {/* re-keyed when it settles, so the final value fades in once */}
        <span key={step.pending ? "p" : step.partial ? "c" : "v"} className={`text-em ${step.pending ? "text-ink-2" : `qs-step-in text-ink ${ours ? "font-semibold" : "font-medium"}`}`}>
          {/* "+501 µs after decision" may wrap between its two halves in a phone cell, never inside one */}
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
      </span>
    </li>
  );
}
