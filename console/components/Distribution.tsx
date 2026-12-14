"use client";
// Decision -> command across runs (our path only): every sample as a dot on a µs axis,
// median / worst (p99 from 100 samples) direct-labeled. The selected event's samples in primary ink, the rest dimmed.
// No colour: nothing here is abnormal. No boxes behind labels.
import { useEffect, useRef, useState } from "react";
import type { D2cSample } from "@/lib/timing";
import { fmtUs } from "@/lib/format";
import { T } from "@/lib/tokens";
import { insetScale } from "./BudgetBar";

export interface DistributionProps {
  samples: D2cSample[];
  selected?: string;
  median?: number;
  p99?: number;
  worst?: number;
}

const H = 196;
/** top: room for up to three stacked marker labels (18 px apart); axis: tick marks and 14 px labels under the band */
const PAD = { l: 1, r: 1, top: 64, axis: 28 };
/** v2 type: Barlow (numbers are not machine data), axis and marker labels 14 px ink-2 (taste test 5, ruling 7) */
const FONT = "var(--font-sans)";
/** Barlow at 14 px with tabular figures: average advance per character, px */
const CH = 7.1;


/**
 * Deterministic beeswarm: samples sorted by value (ties by identity) are placed one by one at the free slot closest
 * to the centre line, alternating above and below. Same samples, same picture, every render.
 */
export function beeswarm(samples: D2cSample[], x: (us: number) => number, r: number, bandH: number): number[] {
  const order = samples.map((s, i) => i).sort((a, b) => samples[a].us - samples[b].us || (samples[a].event_id + samples[a].asset).localeCompare(samples[b].event_id + samples[b].asset));
  const placed: { x: number; y: number }[] = [];
  const out = new Array<number>(samples.length).fill(0);
  const d = 2 * r + 1;
  const maxK = Math.max(0, Math.floor(bandH / 2 / d));
  for (const i of order) {
    const xi = x(samples[i].us);
    let y = 0;
    for (let k = 0; k <= 2 * maxK; k++) {
      const cand = k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * d;
      if (!placed.some((p) => Math.abs(p.x - xi) < d && Math.abs(p.y - cand) < d)) {
        y = cand;
        break;
      }
      y = cand;
    }
    placed.push({ x: xi, y });
    out[i] = y;
  }
  return out;
}

export function Distribution(props: DistributionProps) {
  const host = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(600);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(240, Math.round(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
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
  // the same 0-1000 µs scale as the budget inset above it (N13), widened in the same round steps beyond it
  const max = insetScale(Math.max(worst ?? 0, ...samples.map((x) => x.us)));
  const x = (us: number) => PAD.l + (us / max) * (W - PAD.l - PAD.r);
  const bandTop = PAD.top;
  const bandH = H - PAD.top - PAD.axis - 8;
  const mid = bandTop + bandH / 2;
  const ticks = W < 420 ? [0, max / 2, max] : [0, max / 4, max / 2, (3 * max) / 4, max];
  const ys = beeswarm(samples, x, 3, bandH - 4);
  const anySel = selected !== undefined && samples.some((s) => s.event_id === selected);
  // p99 only from 100 samples on (ruling 7); worst is "max of n" below that
  const showP99 = samples.length >= 100 && p99 !== undefined;
  const worstLabel = showP99 ? "worst" : `max of ${samples.length}`;
  const markers: [string, number | undefined, boolean, number][] =
    showP99 && p99 === worst
      ? [["p99 = worst", worst, true, 16], ["median", median, false, 34]]
      : showP99
        ? [["worst", worst, true, 16], ["p99", p99, false, 34], ["median", median, false, 52]]
        : [[worstLabel, worst, true, 16], ["median", median, false, 34]];
  const base = H - PAD.axis;
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" aria-label={`Decision to command, ${samples.length} samples: median ${fmtUs(median)}, ${showP99 ? `p99 ${fmtUs(p99)}, ` : ""}${worstLabel} ${fmtUs(worst)}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={x(t)} x2={x(t)} y1={bandTop - 4} y2={base} stroke={T.divider} />
          <line x1={x(t)} x2={x(t)} y1={base} y2={base + 5} stroke={T.track} />
          <text x={x(t)} y={H - 4} fill={T.ink2} fontSize={14} fontFamily={FONT} style={{ fontVariantNumeric: "tabular-nums" }} textAnchor={t === 0 ? "start" : t === max ? "end" : "middle"}>
            {t === max ? `${Math.round(t)} µs` : Math.round(t)}
          </text>
        </g>
      ))}
      <line x1={x(0)} x2={x(max)} y1={base} y2={base} stroke={T.track} />
      {samples.map((s, i) => {
        const sel = anySel && s.event_id === selected;
        return (
          <circle key={`${s.event_id}-${s.asset}-${i}`} data-selected={sel || undefined} cx={x(s.us)} cy={mid + ys[i]} r={sel ? 3.5 : 3}
            fill={sel ? T.ink : T.ink2} fillOpacity={sel || !anySel ? 1 : 0.45} />
        );
      })}
      {markers.map(([label, v, strong, ty]) => {
        if (v === undefined) return null;
        const text = `${label} ${fmtUs(v)}`;
        const tw = text.length * CH;
        const anchor = x(v) > W - tw / 2 - 4 ? "end" : x(v) < tw / 2 + 4 ? "start" : "middle";
        return (
          <g key={label}>
            <line x1={x(v)} x2={x(v)} y1={ty + 5} y2={bandTop + bandH} stroke={strong ? T.ink : T.ink2} strokeWidth={strong ? 1.5 : 1} strokeDasharray={strong ? undefined : "3 3"} />
            <text x={x(v)} y={ty} fill={strong ? T.ink : T.ink2} fontSize={14} fontWeight={strong ? 600 : 400} fontFamily={FONT} style={{ fontVariantNumeric: "tabular-nums" }} textAnchor={anchor}>
              {text}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
