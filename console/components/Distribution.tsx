"use client";
// Decision -> command across runs (our path only): every sample as a dot on a µs axis,
// median / p99 / worst direct-labeled. The selected event's samples in primary ink.
import { useEffect, useRef, useState } from "react";
import type { D2cSample } from "@/lib/timing";
import { fmtUs } from "@/lib/format";
import { T } from "@/lib/tokens";

export interface DistributionProps {
  samples: D2cSample[];
  selected?: string;
  median?: number;
  p99?: number;
  worst?: number;
}

const H = 150;
const PAD = { l: 8, r: 8, top: 46, axis: 22 };

function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** deterministic jitter from the sample's identity (stable between renders) */
function jitter(s: D2cSample): number {
  let h = 2166136261;
  for (const ch of s.event_id + s.asset) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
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
    return <p className="text-body text-ink-3">No decision → command samples yet. Each closed event adds one per commanded asset.</p>;
  }
  const max = niceMax((worst ?? 1) * 1.08);
  const x = (us: number) => PAD.l + (us / max) * (W - PAD.l - PAD.r);
  const bandTop = PAD.top;
  const bandH = H - PAD.top - PAD.axis - 6;
  const ticks = W < 420 ? [0, max / 2, max] : [0, max / 4, max / 2, (3 * max) / 4, max];
  // one label row each; p99 equal to worst shares its label
  const markers: [string, number | undefined, boolean, number][] =
    p99 !== undefined && p99 === worst
      ? [["p99 = worst", worst, true, 12], ["median", median, false, 26]]
      : [["worst", worst, true, 12], ["p99", p99, false, 26], ["median", median, false, 40]];
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" aria-label={`Decision to command, ${samples.length} samples: median ${fmtUs(median)}, p99 ${fmtUs(p99)}, worst ${fmtUs(worst)}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={x(t)} x2={x(t)} y1={bandTop - 4} y2={H - PAD.axis} stroke={T.divider} />
          <text x={x(t)} y={H - 6} fill={T.ink3} fontSize={11} fontFamily="var(--font-geist-mono)" textAnchor={t === 0 ? "start" : t === max ? "end" : "middle"}>
            {fmtUs(t)}
          </text>
        </g>
      ))}
      {samples.map((s, i) => {
        const sel = s.event_id === selected;
        return (
          <circle key={`${s.event_id}-${s.asset}-${i}`} cx={x(s.us)} cy={bandTop + 4 + jitter(s) * (bandH - 8)} r={sel ? 3.5 : 2.5}
            fill={sel ? T.ink : T.ink2} fillOpacity={sel ? 1 : 0.45} />
        );
      })}
      {markers.map(([label, v, strong, ty]) =>
        v === undefined ? null : (
          <g key={label}>
            <line x1={x(v)} x2={x(v)} y1={bandTop - 6} y2={bandTop + bandH} stroke={strong ? T.ink : T.ink2} strokeWidth={strong ? 1.5 : 1} strokeDasharray={strong ? undefined : "3 3"} />
            <text
              x={x(v)}
              y={ty}
              fill={strong ? T.ink : T.ink2}
              fontSize={11}
              fontFamily="var(--font-geist-mono)"
              textAnchor={x(v) > W - 90 ? "end" : x(v) < 90 ? "start" : "middle"}
            >
              {label} {fmtUs(v)}
            </text>
          </g>
        ),
      )}
    </svg>
  );
}
