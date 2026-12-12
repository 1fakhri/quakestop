"use client";
// Timing budget: physics we don't control in greys; decision -> command (our software) in primary ink.
// That slice is a hair of the bar (µs of seconds), so it carries a zoom inset on a 0-1000 µs scale (B4, ruling 8):
// worst case, median and every asset's sample, a mono hero figure and its share of the budget.
// The inset's caption and title follow the record's source (N2): "our software on QNX" only for QNX-sourced
// budgets; a dev-fixture budget says "dev fixture · synthetic". Every value comes from the budget record.
import { useEffect, useRef, useState } from "react";
import { fmtMs, fmtS, fmtUs, percentile } from "@/lib/format";
import { decisionSinceOrigin } from "@/lib/budget";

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
      : { key: "command", label: "Decision → command", seconds: b.decide_to_cmd_us / 1e6, value: fmtUs(b.decide_to_cmd_us), tone: "primary", cls: "bg-ink" },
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

/** The inset's µs scale: 0-1000, widened in round steps if the worst case is beyond it. */
export function insetScale(worstUs: number): number {
  if (worstUs <= 1000) return 1000;
  for (const m of [1500, 2000, 2500, 5000, 10000, 20000, 50000]) if (worstUs <= m) return m;
  return Math.ceil(worstUs / 10000) * 10000;
}

/** advance of the inset's 12 px Geist Mono labels (0.6 em), px per character */
export const INSET_CH_PX = 7.2;
/** gap between a lower-row label and its own marker, px (pl-1.5 / pr-1.5) */
const LOWER_GAP = 6;
/** a lower-row label keeps this far from the upper row's marker line (2 px wide), px */
const LINE_CLEAR = 3;

export interface LabelBox {
  /** 0: top row; 1: second row. A marker runs from the bottom of its label's row to the track. */
  row: 0 | 1;
  anchor: "start" | "center" | "end";
  /** the marker's x, px */
  x: number;
  /** the label's left edge and width, px */
  left: number;
  width: number;
}

/**
 * Places the inset's worst-case and median labels so that neither marker line crosses the other's label (final
 * captures, defect 2: with worst and median close, the worst bar cut through "median"). Each label sits on a row of
 * its own, its marker running from the bottom of that row to the track; so the upper row's marker crosses the lower
 * row, and the lower label must keep clear of it. The worst case takes the top row when the median fits beside it,
 * else the two swap rows. Widths come from the 12 px mono advance.
 */
export function insetLabelLayout(
  widthPx: number,
  max: number,
  worst: { us: number; text: string },
  median?: { us: number; text: string },
): { worst: LabelBox; median?: LabelBox } {
  const w = Math.max(1, widthPx);
  const xOf = (us: number) => Math.min(w, Math.max(0, (us / max) * w));
  const fits = (left: number, width: number) => left >= 0 && left + width <= w;
  const upper = (x: number, text: string): LabelBox => {
    const width = text.length * INSET_CH_PX;
    const opts: [LabelBox["anchor"], number][] = [["center", x - width / 2], ["start", x], ["end", x - width]];
    const [anchor, left] = opts.find(([, l]) => fits(l, width)) ?? (x < w / 2 ? ["start", 0] : ["end", w - width]);
    return { row: 0, anchor, x, left, width };
  };
  const lower = (x: number, text: string, otherX: number): LabelBox | undefined => {
    const width = text.length * INSET_CH_PX;
    const start: [LabelBox["anchor"], number] = ["start", x + LOWER_GAP];
    const end: [LabelBox["anchor"], number] = ["end", x - LOWER_GAP - width];
    // away from the other marker first
    const order = otherX >= x ? [end, start, ["center", x - width / 2] as [LabelBox["anchor"], number]] : [start, end, ["center", x - width / 2] as [LabelBox["anchor"], number]];
    const ok = order.find(([, l]) => fits(l, width) && (otherX < l - LINE_CLEAR || otherX > l + width + LINE_CLEAR));
    return ok ? { row: 1, anchor: ok[0], x, left: ok[1], width } : undefined;
  };
  const xw = xOf(worst.us);
  if (!median) return { worst: upper(xw, worst.text) };
  const xm = xOf(median.us);
  // 1. worst on top, the median beside its tick below
  const m1 = lower(xm, median.text, xw);
  if (m1) return { worst: upper(xw, worst.text), median: m1 };
  // 2. the median on top, the worst case below
  const w2 = lower(xw, worst.text, xm);
  if (w2) return { worst: w2, median: upper(xm, median.text) };
  // too narrow for either (not reached at the console's widths): the worst case on top, the median at the far side
  const mw = median.text.length * INSET_CH_PX;
  const left = xw > w / 2 ? 0 : w - mw;
  return { worst: upper(xw, worst.text), median: { row: 1, anchor: xw > w / 2 ? "start" : "end", x: xm, left, width: mw } };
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

  if (!budget) {
    return (
      <div className={size === "lg" ? "py-6" : "py-2"}>
        <div className="flex h-3 items-center rounded-sm border border-dashed border-control-border" aria-hidden />
        <p className="mt-3 text-body text-ink-2">The budget appears at the decision: wave travel, link delay, vote window and decision → command.</p>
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
  const mid = (i: number) => starts[i] + segs[i].seconds / total / 2;

  return (
    <figure className="m-0" data-stale={stale || undefined} data-source={source} data-decision-s={decisionSinceOrigin(budget)} aria-label={`Timing budget, origin to command ${total.toFixed(2)} seconds`}>
      {lg && inset && (
        <p data-testid="budget-explain" className="mb-4 max-w-[90ch] text-body text-ink-2">
          Grey is physics no software controls: the wave reaching the stations, the link, the vote window. White is ours: the
          decision in <span className="font-mono text-ink">detector</span> to the command pulse at each asset controller, zoomed in below.
        </p>
      )}
      <div className="flex items-baseline justify-between gap-4">
        <span className="flex items-baseline gap-2">
          <span className="label-micro">Origin → command</span>
          {provisional && (
            <span data-testid="budget-provisional" className="text-body text-ink-2" title="Provisional until the event closes; statusd sends the final budget at replay end">
              provisional
            </span>
          )}
        </span>
        <span data-testid="budget-total" data-seconds={total} className={`font-mono text-ink ${lg ? "text-hero" : "text-em"}`}>
          {total.toFixed(2)} s
        </span>
      </div>

      {lg && (
        // md+: the physics segments labelled at their centres (the command slice is labelled by its inset)
        <div className="relative mt-3 hidden h-10 md:block">
          <PlacedLabel seg={segs[0]} at={0} align="start" testId />
          <PlacedLabel seg={segs[1]} at={mid(1)} align="center" testId />
          <PlacedLabel seg={segs[2]} at={Math.max(mid(2), mid(1) + 0.14)} align="center" testId />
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
            }}
          />
        ))}
      </div>

      {lg ? (
        <>
          {inset && <ZoomInset budget={budget} total={total} lg source={source} />}
          {/* below md: the physics labels as a list, in bar order (the command value is in the inset) */}
          <Legend segs={inset ? segs.slice(0, 3) : segs} className="mt-3 md:hidden" testIds={false} />
          {!inset && <span data-testid="budget-label-command" className="sr-only">{segs[3].label} {segs[3].value}</span>}
        </>
      ) : (
        <>
          {inset && <ZoomInset budget={budget} total={total} source={source} />}
          <Legend segs={inset ? segs.slice(0, 3) : segs} className="mt-3" testIds cols3={inset} />
        </>
      )}
    </figure>
  );
}

/**
 * The zoom inset for the decision -> command slice: a wedge from the slice to a full-width box on a µs scale.
 * Carries data-testid budget-label-command (the slice's direct label). Phones: ticks at 0 / half / full only.
 */
function ZoomInset({ budget, total, lg = false, source }: { budget: BudgetValues; total: number; lg?: boolean; source: BudgetSource }) {
  const worst = budget.decide_to_cmd_us;
  const per = (budget.per_us ?? []).filter((x) => Number.isFinite(x));
  const n = per.length;
  const median = n ? percentile(per, 50) : undefined;
  const max = insetScale(Math.max(worst ?? 0, ...per));
  const pct = (us: number) => `${Math.min(100, Math.max(0, (us / max) * 100)).toFixed(3)}%`;
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const caption = SOURCE_CAPTION[source];
  // the plot's width decides which row each label takes (defect 2); positions stay in % of the plot, so a label is
  // always placed against its own marker, whatever the width
  const plot = useRef<HTMLDivElement>(null);
  const [plotW, setPlotW] = useState<number>();
  const pending = worst === null;
  useEffect(() => {
    const el = plot.current;
    if (!el) return;
    setPlotW(el.clientWidth || undefined);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setPlotW(el.clientWidth || undefined));
    ro.observe(el);
    return () => ro.disconnect();
  }, [pending]);
  const showMedian = worst !== null && median !== undefined && median !== worst;
  const layout = worst === null ? undefined : insetLabelLayout(plotW ?? 300, max, { us: worst, text: `worst ${fmtUs(worst)}` }, showMedian ? { us: median!, text: `median ${fmtUs(median!)}` } : undefined);
  /** a label's classes: upper labels sit on their marker's top; lower labels keep a 6 px gap beside their marker */
  const place = (b: LabelBox) =>
    b.anchor === "center" ? "-translate-x-1/2" : b.row === 0 ? (b.anchor === "end" ? "-translate-x-full" : "") : b.anchor === "end" ? "-translate-x-full pr-1.5" : "pl-1.5";
  return (
    <div data-testid="budget-label-command" className="relative">
      <svg aria-hidden className="block h-5 w-full" viewBox="0 0 100 20" preserveAspectRatio="none">
        <polygon points="99.7,0 100,0 100,20 0,20" fill="rgba(237,237,238,0.06)" />
        <line x1="99.7" y1="0" x2="0" y2="20" stroke="#8e919a" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        <line x1="100" y1="0" x2="100" y2="20" stroke="#8e919a" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      </svg>
      <div data-testid="zoom-inset" data-source={source} className={`rounded-control border border-control-border bg-raised ${lg ? "p-4 md:p-5" : "p-3"}`}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <span className="text-body">
            <span className="font-medium text-ink">Decision → command</span> <span data-testid="inset-title-source" className="text-ink-2">· {caption}</span>
          </span>
          {worst !== null && n > 0 && <span className="text-body text-ink-2">worst of <span className="font-mono">{n}</span></span>}
        </div>
        {worst === null ? (
          <p className="mt-2 text-body text-ink-2">Pending: the first command has not landed yet.</p>
        ) : (
          <>
            <p className={`mt-1 whitespace-nowrap font-mono text-ink ${lg ? "text-hero md:text-banner" : "text-hero"}`} data-testid="inset-hero">{fmtUs(worst)}</p>
            <div ref={plot} className="relative mt-2" style={{ height: 66 }} role="img" aria-label={`On a 0 to ${fmtUs(max)} scale: worst ${fmtUs(worst)}${median !== undefined ? `, median ${fmtUs(median)}` : ""}${n ? `, ${n} assets` : ""}`}>
              {/* worst and median labels, one row each (insetLabelLayout: no marker crosses the other's label) */}
              <span data-testid="inset-worst" data-row={layout!.worst.row} className={`absolute whitespace-nowrap font-mono text-[12px] leading-4 text-ink ${place(layout!.worst)}`} style={{ left: pct(worst), top: layout!.worst.row * 16 }}>
                worst {fmtUs(worst)}
              </span>
              {showMedian && layout!.median && (
                <span data-testid="inset-median" data-row={layout!.median.row} className={`absolute whitespace-nowrap font-mono text-[12px] leading-4 text-ink-2 ${place(layout!.median)}`} style={{ left: pct(median!), top: layout!.median.row * 16 }}>
                  median {fmtUs(median!)}
                </span>
              )}
              {/* track */}
              <div className="absolute inset-x-0 h-px bg-control-border" style={{ top: 44 }} />
              {ticks.map((t, i) => (
                <div key={t} className={`absolute w-px bg-control-border ${i === 1 || i === 3 ? "hidden sm:block" : ""}`} style={{ left: pct(t), top: 41, height: 7 }} />
              ))}
              {per.map((us, i) => (
                // each sample fades in when its asset's command lands (W1: the inset settles as the data arrives)
                <div key={i} data-testid="inset-sample" className="qs-dot-in absolute h-2 w-2 -translate-x-1/2 rounded-full bg-ink-2" style={{ left: pct(us), top: 40 }} />
              ))}
              {/* each marker runs from the bottom of its label's row to the track, and stops 4 px above the axis labels */}
              {showMedian && layout!.median && (
                <div data-testid="inset-median-line" className="absolute w-0 -translate-x-1/2 border-l border-dashed border-ink-2" style={{ left: pct(median!), top: (layout!.median.row + 1) * 16, height: 46 - (layout!.median.row + 1) * 16 }} />
              )}
              <div data-testid="inset-worst-line" className="absolute w-0.5 -translate-x-1/2 bg-ink" style={{ left: pct(worst), top: (layout!.worst.row + 1) * 16, height: 46 - (layout!.worst.row + 1) * 16 }} />
              {/* axis: quarter ticks only from sm up, so labels never collide on a phone */}
              {ticks.map((t, i) => (
                <span
                  key={t}
                  data-testid="inset-tick"
                  className={`absolute whitespace-nowrap font-mono text-[12px] leading-4 text-ink-2 ${i === 0 ? "" : i === ticks.length - 1 ? "-translate-x-full" : "-translate-x-1/2"} ${i === 1 || i === 3 ? "hidden sm:inline" : ""}`}
                  style={{ left: pct(t), top: 50 }}
                >
                  {i === ticks.length - 1 ? (t <= 1000 ? `${Math.round(t)} µs` : fmtUs(t)) : Math.round(t)}
                </span>
              ))}
            </div>
            <p className="mt-2 text-body text-ink-2" data-testid="inset-share">
              {source === "qnx" ? "our software on QNX" : "decision → command (dev fixture · synthetic)"}: <span className="whitespace-nowrap font-mono text-ink">{fmtShare(worst / 1e6, total)}</span> of the budget
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function Swatch({ seg }: { seg: Seg }) {
  return <span aria-hidden className={`${seg.cls} inline-block h-2 w-2 shrink-0 rounded-[2px]`} />;
}

function Value({ seg }: { seg: Seg }) {
  if (seg.pending) return <span className="text-ink-2">{seg.value}</span>;
  return <span className={`font-mono ${seg.tone === "primary" ? "text-ink" : "text-ink-2"}`}>{seg.value}</span>;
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

/** Label anchored at fraction `at` of the bar (lg, md+ only; below md the Legend list is shown instead). */
function PlacedLabel({ seg, at, align, testId }: { seg: Seg; at: number; align: "start" | "center" | "end"; testId?: boolean }) {
  const pct = `${(Math.min(1, at) * 100).toFixed(3)}%`;
  const pos = align === "start" ? { left: pct } : align === "end" ? { right: 0 } : { left: pct, transform: "translateX(-50%)" };
  return (
    <div data-testid={testId ? `budget-label-${seg.key}` : undefined} className={`absolute top-0 whitespace-nowrap ${align === "end" ? "text-right" : align === "center" ? "text-center" : ""}`} style={pos}>
      <div className={`text-body ${seg.tone === "primary" ? "font-medium text-ink" : "text-ink-2"}`}>{seg.label}</div>
      <div className="text-em"><Value seg={seg} /></div>
    </div>
  );
}
