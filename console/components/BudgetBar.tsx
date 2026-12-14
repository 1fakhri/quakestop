"use client";
// Timing budget: physics we don't control in greys; decision -> command (our software) in primary ink.
// That slice is a hair of the bar (µs of seconds), so it is restated at its own scale (design-direction.md, rulings 3
// and 4 after UI review 5 and taste test 7):
// - md (Line, Event review): one sentence row at body size, "Commands out +96 µs after the decision · worst of 5,
//   median 51 µs", and its share of the budget. No second hero number, no dot strip.
// - lg (Timing, its hero screen): the readout (the screen's one primary number) beside a µs strip whose axis fits the
//   data (the first round step at or above 1.25 × the worst), worst labelled above the axis and median below, each on
//   a leader to its own marker; the 1 ms budget for this step is stated in words.
// The caption and title follow the record's source (N2): "our software on QNX" only for QNX-sourced budgets; a
// dev-fixture budget says "dev fixture · synthetic". Every value comes from the budget record.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { fmtMicros, fmtMs, fmtS, percentile } from "@/lib/format";
import { D2C_BUDGET_US, decisionSinceOrigin, fitTicks, layoutAxisLabels, ticksUnderLeaders, usAxisMax } from "@/lib/budget";
import { textWidth } from "@/lib/canvas";

export interface BudgetValues {
  wave_s: number;
  link_ms: number;
  vote_s: number;
  /** worst case across assets, µs; null while provisional and no command has landed yet */
  decide_to_cmd_us: number | null;
  /** false: provisional budget (from the decision on, protocol "Budget timing"); absent/true: final */
  final?: boolean;
  /** each commanded asset's decision -> command, µs (the budget's decide_to_cmd_us map) */
  per_us?: number[];
}

export interface BudgetBarProps {
  budget: BudgetValues | null;
  /** md: Line screen (legend grid); lg: Timing screen (labels placed at each segment, inset as the hero) */
  size?: "md" | "lg";
  /** fill segment by segment when a new budget arrives */
  animate?: boolean;
  /** last-known data: neutral, no fill animation */
  stale?: boolean;
  /** show the µs zoom inset (default true) */
  inset?: boolean;
  /** where the budget came from: the QNX target (statusd), or the dev fixture player (synthetic timings) */
  source: BudgetSource;
}

export type BudgetSource = "qnx" | "dev-fixture";
/** N2: the inset's words for its source. Never "on QNX" for numbers that are not from QNX. */
export const SOURCE_CAPTION: Record<BudgetSource, string> = { qnx: "our software on QNX", "dev-fixture": "dev fixture · synthetic" };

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

/**
 * The bar's segments, origin to command. wave_s ends at the first trigger's sample time and vote_s runs from there to
 * the decision on the target's clock, so the link delay (the first station's packets reaching the target) is the
 * first part of vote_s: link, then the rest of the vote window. Nothing is counted twice, and the decision falls at
 * wave_s + vote_s, where the Line strip places it (decisionSinceOrigin).
 */
export function segmentsOf(b: BudgetValues): Seg[] {
  const link = Math.min(Math.max(0, b.link_ms / 1000), Math.max(0, b.vote_s));
  const rest = Math.max(0, b.vote_s - link);
  return [
    { key: "wave", label: "Wave travel", seconds: b.wave_s, value: fmtS(b.wave_s), tone: "physics", cls: "bg-seg-wave" },
    { key: "link", label: "Link delay", seconds: link, value: fmtMs(b.link_ms), tone: "physics", cls: "bg-seg-link" },
    { key: "vote", label: "Vote window", seconds: rest, value: fmtS(rest), tone: "physics", cls: "bg-seg-vote" },
    b.decide_to_cmd_us === null
      ? { key: "command", label: "Decision → command", seconds: 0, value: "pending", tone: "primary", cls: "bg-ink/40", pending: true }
      : { key: "command", label: "Decision → command", seconds: b.decide_to_cmd_us / 1e6, value: fmtMicros(b.decide_to_cmd_us), tone: "primary", cls: "bg-ink" },
  ];
}

/** Origin to the last command: the decision (wave_s + vote_s, link included) plus the worst decision -> command. */
export function budgetTotal(b: BudgetValues): number {
  return decisionSinceOrigin(b) + (b.decide_to_cmd_us ?? 0) / 1e6;
}

/** Share of the budget, with 2 significant digits ("0.013 %"). */
export function fmtShare(part: number, total: number): string {
  if (!(total > 0) || !Number.isFinite(part)) return "–";
  const pct = (part / total) * 100;
  if (pct === 0) return "0 %";
  const digits = Math.max(0, 1 - Math.floor(Math.log10(Math.abs(pct))));
  return `${pct.toFixed(Math.min(4, digits))} %`;
}


/** A box's width in px, from a ResizeObserver; `fallback` until it is measured (server render, jsdom). */
function useWidth(ref: RefObject<HTMLElement | null>, fallback: number, dep?: unknown): number {
  const [w, setW] = useState<number>();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setW(el.clientWidth || undefined);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, dep]);
  return w ?? fallback;
}

/** Re-render once the web fonts have loaded, so label widths are measured in Barlow, not its fallback. */
function useFontsReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    if (typeof document !== "undefined" && document.fonts) document.fonts.ready.then(() => live && setReady(true)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return ready;
}

export function BudgetBar({ budget, size = "md", animate = false, stale = false, inset = true, source }: BudgetBarProps) {
  // fill: 0 = empty, 4 = all segments shown. Keyed on the physics only: the bar fills once, when the decision's
  // budget arrives (W1: when its data lands, all at once, never on a staged per-segment delay); later command / final
  // updates change values in place without replaying the fill.
  const key = budget ? `${budget.wave_s}|${budget.link_ms}|${budget.vote_s}` : "";
  const provisional = budget?.final === false;
  const anim = animate && !stale;
  const [filled, setFilled] = useState(anim ? 0 : 4);
  useEffect(() => {
    if (!anim || !key) {
      setFilled(4);
      return;
    }
    setFilled(0);
    const id = requestAnimationFrame(() => setFilled(4));
    return () => cancelAnimationFrame(id);
  }, [key, anim]);
  const barRef = useRef<HTMLDivElement>(null);
  const barW = useWidth(barRef, 1000, !!budget);

  if (!budget) {
    return (
      <div className={size === "lg" ? "py-6" : "py-2"}>
        <div className="flex h-3 items-center border border-dashed border-control-border" aria-hidden />
        <p className="mt-3 text-body text-ink-2">The budget appears at the decision: wave travel, link delay, vote window and decision → command.</p>
      </div>
    );
  }

  const segs = segmentsOf(budget);
  const total = budgetTotal(budget);
  const lg = size === "lg";
  const barH = lg ? "h-7" : "h-3";

  return (
    <figure className="m-0" data-stale={stale || undefined} data-source={source} data-decision-s={decisionSinceOrigin(budget)} aria-label={`Timing budget, origin to command ${total.toFixed(2)} seconds`}>
      {lg && inset && (
        <p data-testid="budget-explain" className="mb-4 max-w-[90ch] text-body text-ink-2">
          Grey is physics no software controls: the wave reaching the stations, the link, the vote window. White is ours: the
          decision in <span className="font-mono text-ink">detector</span> to the command pulse at each asset controller, measured on its own scale below.
        </p>
      )}
      <div className="flex items-baseline justify-between gap-4">
        <span className="flex items-baseline gap-2">
          <span className="text-body font-medium text-ink-2">Origin → command</span>
          {provisional && (
            <span data-testid="budget-provisional" className="text-body text-ink-2" title="Provisional until the event closes; statusd sends the final budget at replay end">
              provisional
            </span>
          )}
        </span>
        <span data-testid="budget-total" data-seconds={total} className={`font-semibold text-ink ${lg ? "text-hero" : "text-em"}`}>
          {total.toFixed(2)} s
        </span>
      </div>

      {/* lg, md+: each physics segment labelled at its own start; the link slice's label rides above on a leader */}
      {lg && <BarLabels segs={segs} total={total} width={barW} />}

      <div ref={barRef} className={`${lg ? "mt-2 md:mt-1" : "mt-2"} flex w-full gap-[2px] ${barH}`} role="img" aria-label={segs.map((s) => `${s.label} ${s.value}`).join(", ")}>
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
            }}
          />
        ))}
      </div>

      {lg ? (
        <>
          {/* below md: the physics labels as a list, in bar order (the command value is in the readout) */}
          <Legend segs={inset ? segs.slice(0, 3) : segs} className="mt-3 md:hidden" testIds={false} />
          {inset && <ZoomRow budget={budget} total={total} source={source} />}
          {!inset && <span data-testid="budget-label-command" className="sr-only">{segs[3].label} {segs[3].value}</span>}
        </>
      ) : (
        <>
          <Legend segs={inset ? segs.slice(0, 3) : segs} className="mt-3" testIds cols3={inset} />
          {inset && <CommandSentence budget={budget} total={total} source={source} />}
        </>
      )}
    </figure>
  );
}

/** the worst, the median and the sample count of a budget's decision → command */
function commandStats(budget: BudgetValues) {
  const worst = budget.decide_to_cmd_us;
  const per = (budget.per_us ?? []).filter((x) => Number.isFinite(x));
  const n = per.length;
  const median = n ? percentile(per, 50) : undefined;
  const showMedian = worst !== null && median !== undefined && n > 1 && Math.round(median) !== Math.round(worst);
  return { worst, per, n, median, showMedian };
}

function ShareLine({ worst, total, source }: { worst: number; total: number; source: BudgetSource }) {
  return (
    <p className="text-body text-ink-2" data-testid="inset-share">
      <span data-testid="inset-title-source">{SOURCE_CAPTION[source]}</span>: <span className="whitespace-nowrap font-semibold text-ink">{fmtShare(worst / 1e6, total)}</span> of the budget
    </p>
  );
}

/**
 * md (Line, Event review): the decision → command slice restated as one sentence row at body size (ruling 3 after UI
 * review 5): "Commands out +96 µs after the decision · worst of 5, median 51 µs", then its share of the budget.
 * Carries data-testid budget-label-command (the slice's direct label) and zoom-inset / inset-hero for the captures.
 */
function CommandSentence({ budget, total, source }: { budget: BudgetValues; total: number; source: BudgetSource }) {
  const { worst, n, median, showMedian } = commandStats(budget);
  return (
    <div data-testid="budget-label-command" className="mt-4">
      <div data-testid="zoom-inset" data-source={source} className="flex flex-col gap-1">
        {worst === null ? (
          <p className="text-body text-ink">
            Commands out: <span className="text-ink-2">pending, the first command has not landed yet.</span>
          </p>
        ) : (
          <>
            <p className="text-body text-ink">
              Commands out <span data-testid="inset-hero" className="whitespace-nowrap font-semibold">+{fmtMicros(worst)}</span> after the decision
              {n > 1 && (
                <span className="text-ink-2">
                  {" "}· <span className="whitespace-nowrap">worst of <span className="text-ink">{n}</span>{showMedian ? "," : ""}</span>
                  {showMedian && (
                    <>
                      {" "}
                      <span className="whitespace-nowrap">
                        median <span data-testid="inset-median" className="text-ink">{fmtMicros(median)}</span>
                      </span>
                    </>
                  )}
                </span>
              )}
            </p>
            <ShareLine worst={worst} total={total} source={source} />
          </>
        )}
      </div>
    </div>
  );
}

/** "All 5 within the 1 ms budget for this step" (ruling 4: the budget in words, not forced onto the strip's scale) */
export function budgetWords(worst: number, per: number[]): string {
  const ms = `${D2C_BUDGET_US / 1000} ms`;
  const xs = per.length ? per : [worst];
  const over = xs.filter((us) => us > D2C_BUDGET_US).length;
  if (over === 0) return xs.length > 1 ? `All ${xs.length} within the ${ms} budget for this step.` : `Within the ${ms} budget for this step.`;
  return xs.length > 1 ? `${over} of ${xs.length} over the ${ms} budget for this step.` : `Over the ${ms} budget for this step.`;
}

/**
 * lg (Timing): a wedge from the slice, then the readout (the screen's one primary number) beside its µs strip
 * (review 5 #25: readout + strip in one row, so nothing under "96 µs" is empty). Below md they stack.
 */
function ZoomRow({ budget, total, source }: { budget: BudgetValues; total: number; source: BudgetSource }) {
  const { worst, per, n, median, showMedian } = commandStats(budget);
  return (
    <div data-testid="budget-label-command">
      <svg aria-hidden className="hidden h-5 w-full md:block" viewBox="0 0 100 20" preserveAspectRatio="none">
        <polygon points="99.7,0 100,0 100,20 0,20" fill="rgba(237,237,238,0.06)" />
        <line x1="99.7" y1="0" x2="0" y2="20" stroke="#8e919a" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        <line x1="100" y1="0" x2="100" y2="20" stroke="#8e919a" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      </svg>
      <div data-testid="zoom-inset" data-source={source} className="mt-5 grid grid-cols-1 gap-x-12 gap-y-4 md:mt-3 md:grid-cols-[auto_minmax(0,1fr)] md:items-end">
        <div className="min-w-0">
          <p className="text-body">
            <span className="font-medium text-ink">Decision → command</span> <span data-testid="inset-title-source" className="text-ink-2">· {SOURCE_CAPTION[source]}</span>
          </p>
          {worst === null ? (
            <p className="mt-2 text-body text-ink-2">Pending: the first command has not landed yet.</p>
          ) : (
            <>
              <p className="mt-1 whitespace-nowrap font-semibold tracking-[-0.01em] text-ink text-hero md:text-banner" data-testid="inset-hero">{fmtMicros(worst)}</p>
              {n > 0 && <p className="mt-2 text-body text-ink-2">worst of <span className="font-medium text-ink">{n}</span> {n === 1 ? "asset" : "assets"}</p>}
              <ShareLine worst={worst} total={total} source={source} />
            </>
          )}
        </div>
        {worst !== null && (
          <div className="min-w-0">
            <UsStrip worst={worst} per={per} median={showMedian ? median : undefined} />
            <p data-testid="inset-budget" className="mt-2 text-body text-ink-2">{budgetWords(worst, per)}</p>
          </div>
        )}
      </div>
    </div>
  );
}

/** label rows of the strip: 20 px text, 2 px apart */
const ROW = 22;
const TXT = 14;

/**
 * The µs strip: every asset's sample on an axis fitted to the data (usAxisMax), ticks at round values, the worst
 * labelled above the axis and the median below its tick labels, each on a leader to its own marker
 * (layoutAxisLabels), and no tick label under the median's leader. Positions are px of the measured width.
 */
function UsStrip({ worst, per, median }: { worst: number; per: number[]; median?: number }) {
  const host = useRef<HTMLDivElement>(null);
  const W = useWidth(host, 600);
  useFontsReady();
  const max = usAxisMax(Math.max(worst, ...per));
  const x = (us: number) => Math.min(W, Math.max(0, (us / max) * W));
  const worstText = `worst ${fmtMicros(worst)}`;
  const medianText = median !== undefined ? `median ${fmtMicros(median)}` : undefined;
  const labels = layoutAxisLabels(
    [
      { key: "worst", x: x(worst), width: textWidth(worstText, TXT, 600), side: "above" },
      ...(medianText ? [{ key: "median", x: x(median!), width: textWidth(medianText, TXT), side: "below" as const }] : []),
    ],
    W,
  );
  const lw = labels[0];
  const lm = labels[1];
  const aboveRows = lw.row + 1;
  const axisY = aboveRows * ROW + 16;
  const tickTop = axisY + 9;
  const belowTop = tickTop + 20 + 8;
  const height = lm ? belowTop + lm.row * ROW + 20 : tickTop + 20;
  const ticks = fitTicks(max, W, x, (t) => textWidth(t, TXT));
  const hidden = ticksUnderLeaders(ticks, lm ? [lm.x] : []);
  const dots = per.length ? per : [worst];
  const worstTop = (aboveRows - 1 - lw.row) * ROW;
  return (
    <div
      ref={host}
      data-testid="inset-strip"
      data-max={max}
      className="relative"
      style={{ height }}
      role="img"
      aria-label={`On a 0 to ${fmtMicros(max)} scale: worst ${fmtMicros(worst)}${median !== undefined ? `, median ${fmtMicros(median)}` : ""}${per.length ? `, ${per.length} assets` : ""}`}
    >
      <span data-testid="inset-worst" data-row={lw.row} className="absolute whitespace-nowrap text-[14px] font-semibold leading-5 text-ink" style={{ left: lw.left, top: worstTop }}>
        {worstText}
      </span>
      <div data-testid="inset-worst-line" className="absolute w-0.5 -translate-x-1/2 bg-ink" style={{ left: lw.x, top: worstTop + 21, height: axisY - (worstTop + 21) }} />
      <div className="absolute inset-x-0 h-px bg-track" style={{ top: axisY }} />
      {ticks.map((t) => (
        <div key={`m${t.t}`} className="absolute w-px bg-track" style={{ left: Math.min(W - 1, t.x), top: axisY, height: 6 }} />
      ))}
      {dots.map((us, i) => (
        // each sample fades in when its asset's command lands (W1: the strip settles as the data arrives)
        <div key={i} data-testid="inset-sample" className="qs-dot-in absolute h-2 w-2 -translate-x-1/2 rounded-full bg-ink-2" style={{ left: x(us), top: axisY - 3.5 }} />
      ))}
      {lm && medianText && (
        <>
          <div data-testid="inset-median-line" className="absolute w-0 -translate-x-1/2 border-l border-dashed border-ink-2" style={{ left: lm.x, top: axisY + 5, height: belowTop + lm.row * ROW - 2 - (axisY + 5) }} />
          <span data-testid="inset-median" data-row={lm.row} className="absolute whitespace-nowrap text-[14px] leading-5 text-ink-2" style={{ left: lm.left, top: belowTop + lm.row * ROW }}>
            {medianText}
          </span>
        </>
      )}
      {ticks.map((t, i) =>
        hidden.has(i) ? null : (
          <span key={`l${t.t}`} data-testid="inset-tick" className="absolute whitespace-nowrap text-[14px] leading-5 text-ink-2" style={{ left: t.left, top: tickTop }}>
            {t.text}
          </span>
        ),
      )}
    </div>
  );
}

function Swatch({ seg }: { seg: Seg }) {
  return <span aria-hidden className={`${seg.cls} inline-block h-2 w-2 shrink-0 rounded-[2px]`} />;
}

function Value({ seg }: { seg: Seg }) {
  if (seg.pending) return <span className="text-ink-2">{seg.value}</span>;
  return <span className={`font-medium ${seg.tone === "primary" ? "text-ink" : "text-ink-2"}`}>{seg.value}</span>;
}

function Legend({ segs, className = "", testIds, cols3 = false }: { segs: Seg[]; className?: string; testIds: boolean; cols3?: boolean }) {
  return (
    <dl className={`grid gap-x-4 gap-y-2 ${cols3 ? "grid-cols-3" : "grid-cols-2"} ${className}`}>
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

/**
 * Where the lg bar's physics labels go (review 5 #25), px of the bar's width: wave travel and the vote window on the
 * row beside the bar, each left-aligned at its own segment's start; the link delay (a hair at 1 ms) on the row above,
 * left-aligned at its slice with a leader down to it, so it never sits on the wave-travel or vote labels.
 */
export function barLabelLayout(segs: { seconds: number; label: string; value: string }[], total: number, W: number, widthOf: (s: { label: string; value: string }) => number) {
  const inner = Math.max(1, W - 2 * (segs.length - 1));
  let acc = 0;
  const starts = segs.map((s, i) => {
    const px = (acc / total) * inner + 2 * i;
    acc += s.seconds;
    return px;
  });
  const linkW = Math.max(2, (segs[1].seconds / total) * inner);
  const leaderX = Math.min(W - 1, starts[1] + linkW / 2);
  const ww = widthOf(segs[0]);
  const lw = widthOf(segs[1]);
  const vw = widthOf(segs[2]);
  const linkLeft = Math.max(0, Math.min(starts[1], W - lw));
  const voteLeft = Math.min(Math.max(starts[2], leaderX + 6, ww + 16), Math.max(0, W - vw));
  return { wave: 0, link: linkLeft, vote: voteLeft, leaderX };
}

function BarLabels({ segs, total, width }: { segs: Seg[]; total: number; width: number }) {
  useFontsReady();
  const widthOf = (s: { label: string; value: string }) => textWidth(s.label, 15) + 5 + textWidth(s.value, 15, 500);
  const L = barLabelLayout(segs, total, width, widthOf);
  const label = (seg: Seg, left: number, top: number) => (
    <div data-testid={`budget-label-${seg.key}`} className="absolute whitespace-nowrap text-body" style={{ left, top }}>
      <span className="text-ink-2">{seg.label}</span> <Value seg={seg} />
    </div>
  );
  return (
    <div className="relative mt-3 hidden h-[48px] md:block">
      {label(segs[1], L.link, 0)}
      <div aria-hidden className="absolute w-px bg-ink-2" style={{ left: L.leaderX, top: 22, height: 48 - 22 + 4 }} />
      {label(segs[0], L.wave, 24)}
      {label(segs[2], L.vote, 24)}
    </div>
  );
}
