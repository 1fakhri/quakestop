"use client";
// Timing budget: physics we don't control in greys; decision -> command (our software on QNX) in primary ink.
import { useEffect, useState } from "react";
import { fmtMs, fmtS, fmtUs } from "@/lib/format";

export interface BudgetValues {
  wave_s: number;
  link_ms: number;
  vote_s: number;
  /** worst case across assets, µs; null while provisional and no command has landed yet */
  decide_to_cmd_us: number | null;
  /** false: provisional budget (from the decision on, protocol "Budget timing"); absent/true: final */
  final?: boolean;
}

export interface BudgetBarProps {
  budget: BudgetValues | null;
  /** md: Line screen (legend grid); lg: Timing screen (labels placed at each segment) */
  size?: "md" | "lg";
  /** fill segment by segment when a new budget arrives */
  animate?: boolean;
  /** greyed, last-known */
  stale?: boolean;
}

type Key = "wave" | "link" | "vote" | "command";
interface Seg {
  key: Key;
  label: string;
  seconds: number;
  value: string;
  tone: "physics" | "primary";
  cls: string;
  pending?: boolean;
}

export function segmentsOf(b: BudgetValues): Seg[] {
  return [
    { key: "wave", label: "Wave travel", seconds: b.wave_s, value: fmtS(b.wave_s), tone: "physics", cls: "bg-seg-wave" },
    { key: "link", label: "Link delay", seconds: b.link_ms / 1000, value: fmtMs(b.link_ms), tone: "physics", cls: "bg-seg-link" },
    { key: "vote", label: "Vote window", seconds: b.vote_s, value: fmtS(b.vote_s), tone: "physics", cls: "bg-seg-vote" },
    b.decide_to_cmd_us === null
      ? { key: "command", label: "Decision → command", seconds: 0, value: "pending", tone: "primary", cls: "bg-ink/40", pending: true }
      : { key: "command", label: "Decision → command", seconds: b.decide_to_cmd_us / 1e6, value: fmtUs(b.decide_to_cmd_us), tone: "primary", cls: "bg-ink" },
  ];
}

export function budgetTotal(b: BudgetValues): number {
  return b.wave_s + b.link_ms / 1000 + b.vote_s + (b.decide_to_cmd_us ?? 0) / 1e6;
}

const STEP_MS = 180;

export function BudgetBar({ budget, size = "md", animate = false, stale = false }: BudgetBarProps) {
  // fill: 0 = empty, 4 = all segments shown. Keyed on the physics only: the bar fills once at the decision
  // (provisional), and later command / final updates change values in place without replaying the fill.
  const key = budget ? `${budget.wave_s}|${budget.link_ms}|${budget.vote_s}` : "";
  const provisional = budget?.final === false;
  const [filled, setFilled] = useState(animate ? 0 : 4);
  useEffect(() => {
    if (!animate || !key) {
      setFilled(4);
      return;
    }
    setFilled(0);
    const id = requestAnimationFrame(() => setFilled(4));
    return () => cancelAnimationFrame(id);
  }, [key, animate]);

  if (!budget) {
    return (
      <div className={size === "lg" ? "py-6" : "py-2"}>
        <div className="flex h-3 items-center rounded-sm border border-dashed border-hairline" aria-hidden />
        <p className="mt-3 text-body text-ink-3">The budget appears at the decision: wave travel, link delay, vote window and decision → command.</p>
      </div>
    );
  }

  const segs = segmentsOf(budget);
  const total = budgetTotal(budget);
  const lg = size === "lg";
  const barH = lg ? "h-7" : "h-3";
  // cumulative start fraction of each segment (for placed labels)
  let acc = 0;
  const starts = segs.map((s) => {
    const x = acc / total;
    acc += s.seconds;
    return x;
  });

  return (
    <figure className={`m-0 ${stale ? "opacity-60 grayscale" : ""}`} aria-label={`Timing budget, origin to command ${total.toFixed(2)} seconds`}>
      <div className="flex items-baseline justify-between gap-4">
        <span className="flex items-baseline gap-2">
          <span className="label-micro">Origin → command</span>
          {provisional && (
            <span data-testid="budget-provisional" className="text-micro text-ink-3" title="Provisional until the event closes; statusd sends the final budget at replay end">
              provisional
            </span>
          )}
        </span>
        <span
          data-testid="budget-total"
          data-seconds={total}
          className={`font-mono text-ink ${lg ? "text-hero" : "text-em"}`}
        >
          {total.toFixed(2)} s
        </span>
      </div>

      {lg && (
        // top row: the narrow segments, labelled at their position
        <div className="relative mt-3 hidden h-10 md:block">
          <PlacedLabel seg={segs[1]} at={starts[1] + segs[1].seconds / total / 2} align="center" testId />
          <PlacedLabel seg={segs[3]} at={1} align="end" testId />
        </div>
      )}

      <div className={`mt-2 flex w-full gap-[2px] ${barH}`} role="img" aria-label={segs.map((s) => `${s.label} ${s.value}`).join(", ")}>
        {segs.map((s, i) => (
          <div
            key={s.key}
            data-testid={`budget-seg-${s.key}`}
            data-tone={s.tone}
            data-pending={s.pending ? "true" : undefined}
            title={`${s.label} · ${s.value}`}
            className={`${s.cls} ${barH} origin-left rounded-[2px] transition-transform duration-[180ms] ease-out`}
            style={{
              flexGrow: s.seconds,
              flexBasis: 0,
              minWidth: s.key === "command" ? 3 : 2,
              transform: `scaleX(${filled > i ? 1 : 0})`,
              transitionDelay: animate ? `${i * STEP_MS}ms` : undefined,
            }}
          />
        ))}
      </div>

      {lg ? (
        <>
          {/* bottom row (md+): wide segments labelled at their start */}
          <div className="relative mt-2 hidden h-10 md:block">
            <PlacedLabel seg={segs[0]} at={0} align="start" testId />
            <PlacedLabel seg={segs[2]} at={starts[2]} align="start" testId />
          </div>
          {/* below md: the same four labels as a list, in bar order */}
          <Legend segs={segs} className="mt-3 md:hidden" testIds={false} />
        </>
      ) : (
        <Legend segs={segs} className="mt-3" testIds cols2 />
      )}
    </figure>
  );
}

function Swatch({ seg }: { seg: Seg }) {
  return <span aria-hidden className={`${seg.cls} inline-block h-2 w-2 shrink-0 rounded-[2px]`} />;
}

function Value({ seg }: { seg: Seg }) {
  if (seg.pending) return <span className="text-ink-3">{seg.value}</span>;
  return <span className={`font-mono ${seg.tone === "primary" ? "text-ink" : "text-ink-2"}`}>{seg.value}</span>;
}

function Legend({ segs, className = "", testIds, cols2 = false }: { segs: Seg[]; className?: string; testIds: boolean; cols2?: boolean }) {
  return (
    <dl className={`grid grid-cols-2 gap-x-4 gap-y-2 ${cols2 ? "" : "sm:grid-cols-4"} ${className}`}>
      {segs.map((s) => (
        <div key={s.key} data-testid={testIds ? `budget-label-${s.key}` : undefined} className="min-w-0">
          <dt className="flex items-center gap-1.5 text-body text-ink-2">
            <Swatch seg={s} />
            <span className={`truncate ${s.tone === "primary" ? "font-medium text-ink" : ""}`}>{s.label}</span>
          </dt>
          <dd className="mt-0.5 pl-3.5 text-body">
            <Value seg={s} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Label anchored at fraction `at` of the bar (lg, md+ only; below md the Legend list is shown instead). */
function PlacedLabel({ seg, at, align, testId }: { seg: Seg; at: number; align: "start" | "center" | "end"; testId?: boolean }) {
  const pct = `${(at * 100).toFixed(3)}%`;
  const pos =
    align === "start" ? { left: pct } : align === "end" ? { right: 0 } : { left: pct, transform: "translateX(-50%)" };
  return (
    <div data-testid={testId ? `budget-label-${seg.key}` : undefined} className={`absolute top-0 whitespace-nowrap ${align === "end" ? "text-right" : align === "center" ? "text-center" : ""}`} style={pos}>
      <div className={`text-body ${seg.tone === "primary" ? "font-medium text-ink" : "text-ink-2"}`}>{seg.label}</div>
      <div className="text-em"><Value seg={seg} /></div>
    </div>
  );
}
