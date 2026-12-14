"use client";
// Decision -> command across runs (our path only), on a µs axis fitted to the data (ruling 4 after UI review 5: the
// first round step at or above 1.25 × the worst, ticks at round values, one unit: µs). Up to a few dozen samples it is
// a beeswarm with one dot radius and a 1 px gap, as tall as its tallest stack needs; when that stack would not fit
// (n ≈ 400 piles into a few columns, review 5 #14) it is a histogram of round µs bins instead. Worst and p99 are
// labelled above the plot and the median below its axis, each on a leader to its own marker (layoutAxisLabels).
// The selected event's samples are in primary ink, the rest in track grey. No colour: nothing here is abnormal.
import { useEffect, useRef, useState } from "react";
import type { D2cSample } from "@/lib/timing";
import { fmtMicros } from "@/lib/format";
import { T } from "@/lib/tokens";
import { fitTicks, layoutAxisLabels, ticksUnderLeaders, usAxisMax, usTickStep, type AxisLabel } from "@/lib/budget";
import { textWidth } from "@/lib/canvas";

export interface DistributionProps {
  samples: D2cSample[];
  selected?: string;
  median?: number;
  p99?: number;
  worst?: number;
}

/** dot radius and centre-to-centre spacing (a 1 px gap) */
const R = 3;
const D = 2 * R + 1;
/** the tallest beeswarm band before the chart switches to a histogram, px */
const SWARM_MAX = 168;
/** the histogram's band height, px */
const HIST_H = 140;
/** label rows: 20 px text, 2 px apart; chart text 14 px (taste test 7: no 11-13 px chart text) */
const ROW = 22;
const TXT = 14;
const TEXT_STYLE = { fontFamily: "var(--font-sans)", fontVariantNumeric: "tabular-nums" } as const;

/**
 * Deterministic beeswarm: samples sorted by value (ties by identity) are placed one by one at the free slot closest
 * to the centre line, alternating above and below. Same samples, same picture, every render. With a band tall enough
 * every dot finds a free slot, so dots never pile into a bar.
 */
export function beeswarm(samples: D2cSample[], x: (us: number) => number, r: number, bandH: number): number[] {
  const order = samples.map((s, i) => i).sort((a, b) => samples[a].us - samples[b].us || (samples[a].event_id + samples[a].asset).localeCompare(samples[b].event_id + samples[b].asset));
  const placed: { x: number; y: number }[] = [];
  const out = new Array<number>(samples.length).fill(0);
  const d = 2 * r + 1;
  const maxK = Math.max(0, Math.floor(bandH / 2 / d));
  for (const i of order) {
    const xi = x(samples[i].us);
    // placed is in x order: only the dots within one spacing to the left can collide
    const near: { x: number; y: number }[] = [];
    for (let j = placed.length - 1; j >= 0 && placed[j].x > xi - d; j--) near.push(placed[j]);
    let y = 0;
    for (let k = 0; k <= 2 * maxK; k++) {
      const cand = k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * d;
      y = cand;
      if (!near.some((p) => Math.abs(p.x - xi) < d && Math.abs(p.y - cand) < d)) break;
    }
    placed.push({ x: xi, y });
    out[i] = y;
  }
  return out;
}

/** The histogram's bin, µs: the smallest round width that divides the tick step and is at least `minPx` wide. */
export function histBin(max: number, plotW: number, minPx = 8): number {
  const step = usTickStep(max);
  const cands: number[] = [];
  for (let k = 1; k <= step; k *= 10) for (const f of [1, 2, 2.5, 5]) if (f * k <= step && Number.isInteger(step / (f * k))) cands.push(f * k);
  return cands.sort((a, b) => a - b).find((b) => (b / max) * plotW >= minPx) ?? step;
}

/** Dots at these x (px) stacked in levels from the axis: each takes the lowest level where it touches no other dot. */
export function stackDots(xs: number[]): { x: number; level: number }[] {
  const out: { x: number; level: number }[] = [];
  for (const x of [...xs].sort((a, b) => a - b)) {
    let level = 0;
    while (out.some((d) => d.level === level && Math.abs(d.x - x) < D)) level++;
    out.push({ x, level });
  }
  return out;
}

export function Distribution(props: DistributionProps) {
  const host = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(600);
  const [, setFonts] = useState(false);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    if (el.clientWidth) setW(Math.max(240, Math.round(el.clientWidth)));
    const ro = new ResizeObserver(() => setW(Math.max(240, Math.round(el.clientWidth))));
    ro.observe(el);
    let live = true;
    document.fonts?.ready.then(() => live && setFonts(true)).catch(() => {});
    return () => {
      live = false;
      ro.disconnect();
    };
  }, []);
  return (
    <div ref={host}>
      <Chart {...props} W={W} />
    </div>
  );
}

function Chart({ samples, selected, median, p99, worst, W }: DistributionProps & { W: number }) {
  if (samples.length === 0) {
    return <p className="text-[15px] leading-[22px] text-ink-2">No decision → command samples yet. Each closed event adds one per commanded asset.</p>;
  }
  const n = samples.length;
  const max = usAxisMax(Math.max(worst ?? 0, ...samples.map((s) => s.us)));
  const PADX = R + 1;
  const plotW = W - 2 * PADX;
  const x = (us: number) => PADX + (Math.min(max, Math.max(0, us)) / max) * plotW;
  const anySel = selected !== undefined && samples.some((s) => s.event_id === selected);

  // p99 only from 100 samples on (ruling 7); worst is "max of n" below that
  const showP99 = n >= 100 && p99 !== undefined;
  const worstLabel = showP99 ? "worst" : `max of ${n}`;
  const marks: { key: string; text: string; v: number; strong: boolean; side: "above" | "below" }[] = [];
  // a p99 marker within a few px of the worst shares its label ("p99 990 µs · worst 1000 µs"): two leaders that close
  // would read as one
  const p99Apart = showP99 && worst !== undefined && p99 !== worst && Math.abs(x(p99!) - x(worst)) >= 8;
  const worstText = !showP99 ? `${worstLabel}: ${fmtMicros(worst)}` : p99 === worst ? `p99 = worst ${fmtMicros(worst)}` : p99Apart ? `worst ${fmtMicros(worst)}` : `p99 ${fmtMicros(p99)} · worst ${fmtMicros(worst)}`;
  if (worst !== undefined) marks.push({ key: "worst", text: worstText, v: worst, strong: true, side: "above" });
  if (p99Apart) marks.push({ key: "p99", text: `p99 ${fmtMicros(p99)}`, v: p99!, strong: false, side: "above" });
  if (median !== undefined) marks.push({ key: "median", text: `median ${fmtMicros(median)}`, v: median, strong: false, side: "below" });
  const placed = layoutAxisLabels(
    marks.map((m): AxisLabel => ({ key: m.key, x: x(m.v), width: textWidth(m.text, TXT, m.strong ? 600 : 400), side: m.side })),
    W,
  );
  const above = placed.filter((p) => p.side === "above");
  const aboveRows = above.length ? Math.max(...above.map((p) => p.row)) + 1 : 0;

  // the data band: a beeswarm as tall as it needs, or a histogram when that is taller than SWARM_MAX
  const ys = beeswarm(samples, x, R, 10_000);
  const half = Math.max(0, ...ys.map(Math.abs)) + R;
  const swarm = 2 * half + 8 <= SWARM_MAX;
  const bandH = swarm ? Math.max(40, 2 * half + 8) : HIST_H;
  const bandTop = aboveRows * ROW + 10;
  const base = bandTop + bandH;
  const tickTop = base + 9;
  const belowTop = tickTop + 20 + 8;
  const below = placed.filter((p) => p.side === "below");
  const H = below.length ? belowTop + Math.max(...below.map((p) => p.row)) * ROW + 22 : tickTop + 22;

  const ticks = fitTicks(max, plotW, x, (t) => textWidth(t, TXT), W);
  const hidden = ticksUnderLeaders(ticks, below.map((p) => p.x));

  // histogram bins
  const bin = swarm ? 0 : histBin(max, plotW);
  const bins = swarm ? [] : Array.from({ length: Math.round(max / bin) }, () => 0);
  if (!swarm) for (const s of samples) bins[Math.min(bins.length - 1, Math.max(0, Math.floor(s.us / bin)))]++;
  const tallest = Math.max(1, ...bins);
  // a bin of one sample still reads as a bar (3 px), so the rare slow commands stay visible
  const hOf = (c: number) => (c === 0 ? 0 : Math.max(3, (c / tallest) * (bandH - 4)));
  // histogram: the selected event's commands as white dots on the bars, stacked from the axis where they would touch
  const selDots = swarm || !anySel ? [] : stackDots(samples.filter((s) => s.event_id === selected).map((s) => x(s.us)));

  const label = `Decision to command, ${n} samples: median ${fmtMicros(median)}, ${showP99 ? `p99 ${fmtMicros(p99)}, ` : ""}${worstLabel} ${fmtMicros(worst)}`;
  return (
    <>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" aria-label={label} data-mode={swarm ? "swarm" : "histogram"} data-max={max}>
        {ticks.map((t) => (
          <g key={t.t}>
            <line x1={t.x} x2={t.x} y1={bandTop - 4} y2={base} stroke={T.divider} />
            <line x1={t.x} x2={t.x} y1={base} y2={base + 5} stroke={T.track} />
          </g>
        ))}
        <line x1={x(0)} x2={x(max)} y1={base} y2={base} stroke={T.track} />
        {swarm
          ? samples.map((s, i) => {
              const sel = anySel && s.event_id === selected;
              return <circle key={`${s.event_id}-${s.asset}-${i}`} data-selected={sel || undefined} cx={x(s.us)} cy={bandTop + bandH / 2 + ys[i]} r={R} fill={sel ? T.ink : anySel ? T.track : T.ink2} />;
            })
          : bins.map((c, i) => {
              if (!c) return null;
              const x0 = x(i * bin) + 0.5;
              const w = Math.max(1, x((i + 1) * bin) - x(i * bin) - 1);
              const h = hOf(c);
              return <rect key={i} data-testid="dist-bin" data-count={c} x={x0} y={base - h} width={w} height={h} fill={anySel ? T.track : T.ink2} />;
            })}
        {selDots.map((d, i) => (
          <circle key={`sel${i}`} data-selected cx={d.x} cy={base - R - 2 - d.level * D} r={R} fill={T.ink} stroke={T.page} strokeWidth={1.5} />
        ))}
        {placed.map((p) => {
          const m = marks.find((k) => k.key === p.key)!;
          const top = p.side === "above" ? (aboveRows - 1 - p.row) * ROW : belowTop + p.row * ROW;
          // leaders: above, from the label down to the axis; below, from the top of the band down to the label
          const y1 = p.side === "above" ? top + 22 : bandTop;
          const y2 = p.side === "above" ? base : top - 2;
          return (
            <g key={p.key} data-testid={`dist-mark-${p.key}`} data-row={p.row}>
              <line x1={p.x} x2={p.x} y1={y1} y2={y2} stroke={m.strong ? T.ink : T.ink2} strokeWidth={m.strong ? 1.5 : 1} strokeDasharray={m.strong ? undefined : "3 3"} />
              <text x={p.left} y={top + 15} fill={m.strong ? T.ink : T.ink2} fontSize={TXT} fontWeight={m.strong ? 600 : 400} style={TEXT_STYLE}>
                {m.text}
              </text>
            </g>
          );
        })}
        {ticks.map((t, i) =>
          hidden.has(i) ? null : (
            <text key={t.t} data-testid="dist-tick" x={t.anchor === "start" ? 0 : t.anchor === "end" ? W : t.x} y={tickTop + 15} fill={T.ink2} fontSize={TXT} style={TEXT_STYLE} textAnchor={t.anchor}>
              {t.text}
            </text>
          ),
        )}
      </svg>
      <p data-testid="dist-caption" className="mt-2 text-[14px] leading-5 text-ink-2">
        {swarm ? "Each dot is one asset’s command." : <>Each bar counts the commands in a {fmtMicros(bin)} bin; the tallest holds {tallest}.</>}
        {anySel && <> The selected event’s commands are the white dots.</>}
      </p>
    </>
  );
}
