import type { BudgetValues } from "@/components/BudgetBar";
import type { Budget } from "./types";
import { fmtMicros } from "./format";

/**
 * Budget line/event budget -> bar values (worst decision -> command across assets).
 * A provisional budget (final:false) with no command yet gives decide_to_cmd_us: null (the bar shows it pending).
 */
export function budgetValues(b: Budget | undefined): BudgetValues | null {
  if (!b || ![b.wave_s, b.link_ms, b.vote_s].every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const per = b.decide_to_cmd_us ? Object.values(b.decide_to_cmd_us).filter((x) => typeof x === "number" && Number.isFinite(x)) : [];
  const worst = typeof b.worst_us === "number" ? b.worst_us : typeof b.decide_to_cmd_us_worst === "number" ? b.decide_to_cmd_us_worst : per.length ? Math.max(...per) : undefined;
  const final = b.final !== false;
  if (worst === undefined && final) return null;
  return { wave_s: b.wave_s, link_ms: b.link_ms, vote_s: b.vote_s, decide_to_cmd_us: worst ?? null, final, per_us: per };
}

/**
 * Seconds from the quake's origin to the first decision: wave_s + vote_s. statusd (state.c budget_fields) takes
 * wave_s = first trigger - origin and vote_s = first decision - first trigger, where the trigger time is the
 * triggering SAMPLE's time (detector_core.c on_trigger: t_origin_ns of the sample) and the decision time is the wall
 * clock when the detector decided (after the packet arrived). So the link delay lies inside vote_s, never on top of
 * it. The Line strip and the budget bar both place the decision here.
 */
export function decisionSinceOrigin(b: { wave_s: number; vote_s: number }): number {
  return b.wave_s + b.vote_s;
}

// ---------------------------------------------------------------- µs axes (design-direction.md, ruling 4 after UI
// review 5 and taste test 7: "µs strips fit their data"; it overrules the fixed 0-1000 µs inset of B4 / ruling 8)

/** The decision → command budget, µs: stated in words beside the strips, never forced onto their scale. */
export const D2C_BUDGET_US = 1000;

/** Where a µs axis may end, in order (ruling 4); past the list it goes on 1 · 2 · 2.5 · 5 × 10^k. */
export const US_AXIS_STEPS = [100, 200, 250, 500, 1000, 1500, 2000, 2500, 5000] as const;

const NICE = [1, 2, 2.5, 5];
/** 1, 2, 2.5, 5, 10, 20, 25, 50, … up to `upTo` */
function niceSeries(upTo: number): number[] {
  const out: number[] = [];
  for (let k = 1; k <= upTo * 10; k *= 10) for (const f of NICE) if (f * k <= upTo) out.push(f * k);
  return out;
}

/** The axis end for a µs strip: the first round step at or above 1.25 × the worst sample. */
export function usAxisMax(worstUs: number): number {
  const need = Math.max(0, Number.isFinite(worstUs) ? worstUs : 0) * 1.25;
  for (const m of US_AXIS_STEPS) if (m >= need) return m;
  for (let k = 10_000; ; k *= 10) for (const f of NICE) if (f * k >= need) return f * k;
}

/** The tick step for a µs axis: the largest round step (1 · 2 · 2.5 · 5 × 10^k) that divides `max` at least 4 times. */
export function usTickStep(max: number): number {
  const steps = niceSeries(max).filter((s) => Number.isInteger(max / s) && max / s >= 4);
  return steps.length ? steps[steps.length - 1] : max;
}

export interface TickLabel {
  t: number;
  text: string;
  /** the tick's x and its label's box, px */
  x: number;
  left: number;
  width: number;
  anchor: "start" | "middle" | "end";
}

/**
 * The ticks of a µs axis with their labels, at round values only: the densest round step from usTickStep up that divides `max` whose
 * labels keep `gap` px apart, given each label's width. The first label starts at the plot's left edge, the last ends
 * at its right edge (ruling 9 after taste test 1: never clipped) and carries the unit ("1500 µs").
 */
export function fitTicks(max: number, plotW: number, x: (us: number) => number, widthOf: (text: string) => number, totalW = plotW, gap = 12): TickLabel[] {
  const base = usTickStep(max);
  const steps = [...niceSeries(max).filter((s) => s >= base && Number.isInteger(max / s)), max];
  let out: TickLabel[] = [];
  for (const step of steps) {
    const n = Math.round(max / step);
    out = Array.from({ length: n + 1 }, (_, i) => {
      const t = i * step;
      const text = i === n ? fmtMicros(t) : String(t);
      const width = widthOf(text);
      const anchor: TickLabel["anchor"] = i === 0 ? "start" : i === n ? "end" : "middle";
      const left = anchor === "start" ? 0 : anchor === "end" ? totalW - width : x(t) - width / 2;
      return { t, text, x: x(t), left, width, anchor };
    });
    if (out.every((l, i) => i === 0 || out[i - 1].left + out[i - 1].width + gap <= l.left)) return out;
  }
  return out;
}

/** A marker label on a µs axis: its marker's x and its text width, px; above the axis or below its tick labels. */
export interface AxisLabel {
  key: string;
  x: number;
  width: number;
  side: "above" | "below";
}
export interface PlacedAxisLabel extends AxisLabel {
  /** 0: the row nearest the axis on its side; 1, 2: further out */
  row: number;
  /** the label's left edge, px (the marker's x always lies within [left, left + width]) */
  left: number;
}

/** a leader keeps this far from another label's box, px */
const LEADER_CLEAR = 3;
/** two labels on one row keep this gap, px */
const LABEL_GAP = 8;

/**
 * Places marker labels so none overlaps another or sits across another's leader (ruling 4: labels anchored to their
 * own markers with leaders, worst above the axis, median below). Each label tries the row nearest the axis first, then
 * further out; on a row it tries centred on its marker, then starting at it, then ending at it, always clamped inside
 * the plot, so its marker stays under its box. A leader runs from the label's box to the axis at the marker's x, so it
 * crosses every nearer row on its side: a label never covers a leader there. Earlier labels get the nearer rows and
 * the centred spots; a later label that cannot fit moves an earlier one (a small backtracking search, ≤ 4 labels).
 * If nothing fits, each label takes its first choice.
 */
export function layoutAxisLabels(labels: AxisLabel[], plotW: number, maxRows = 3): PlacedAxisLabel[] {
  const W = Math.max(1, plotW);
  const clamp = (left: number, width: number) => Math.min(Math.max(0, left), Math.max(0, W - width));
  const covers = (p: { left: number; width: number }, x: number) => x >= p.left - LEADER_CLEAR && x <= p.left + p.width + LEADER_CLEAR;
  const options = labels.map((l) => {
    const x = Math.min(W, Math.max(0, l.x));
    const lefts = [...new Set([clamp(x - l.width / 2, l.width), clamp(x - 2, l.width), clamp(x - l.width + 2, l.width)])];
    const out: PlacedAxisLabel[] = [];
    for (let row = 0; row < maxRows; row++) for (const left of lefts) out.push({ ...l, x, row, left });
    return out;
  });
  const fits = (c: PlacedAxisLabel, placed: PlacedAxisLabel[]) =>
    placed.every((p) => {
      if (p.side !== c.side) return true;
      if (p.row === c.row) return c.left + c.width + LABEL_GAP <= p.left || p.left + p.width + LABEL_GAP <= c.left;
      // a nearer label must not sit on this leader; a further label's leader must not cross this box
      return p.row < c.row ? !covers(p, c.x) : !covers(c, p.x);
    });
  const solve = (i: number, placed: PlacedAxisLabel[]): PlacedAxisLabel[] | undefined => {
    if (i === labels.length) return placed;
    for (const c of options[i]) if (fits(c, placed)) {
      const done = solve(i + 1, [...placed, c]);
      if (done) return done;
    }
    return undefined;
  };
  return (labels.length <= 4 && solve(0, [])) || options.map((o) => o[0]);
}

/** The tick labels a below-axis leader would cut through (its x inside a tick label's box), to leave out. */
export function ticksUnderLeaders(ticks: { x: number; left: number; width: number }[], leadersX: number[]): Set<number> {
  const hide = new Set<number>();
  ticks.forEach((t, i) => {
    if (leadersX.some((x) => x >= t.left - LEADER_CLEAR && x <= t.left + t.width + LEADER_CLEAR)) hide.add(i);
  });
  return hide;
}
