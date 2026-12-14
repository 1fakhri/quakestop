"use client";
// Station waveforms (v2): up to 3 stacked strips, one neutral trace each (colour only on the amber trigger and red
// decision marks), STA/LTA ratio trace under each with the trigger threshold. Canvas redraws only when data arrives.
// UI review 5 (#12, #21; ruling 8; taste test 7): an 8 s window so the event fills the frame; the marker labels sit
// in a gutter above the plot, never on the trace; the amplitude scale is in the strip's header; when the window no
// longer holds the trigger, the header says "live · no trigger in view", not the old trigger time. Chart text ≥ 14 px.
import { useCallback, useEffect, useRef, useState } from "react";
import type { HelloStation } from "@/lib/types";
import { WAVE_WINDOW_S, ratioAt, sampleAt, type WaveBuffers, type WaveTrack } from "@/lib/ws";
import { fmtRel, nsDiffS, nsToMs } from "@/lib/format";
import { T } from "@/lib/tokens";
import { canvasSans } from "@/lib/canvas";

export interface WaveformsProps {
  stations: HelloStation[];
  waves: WaveBuffers;
  triggers: { station: string; t_trigger: string }[];
  /** wall ns of the decision, if any */
  decisionT?: string;
  /** STA/LTA trigger threshold */
  threshold: number;
  stale?: boolean;
}

/** the label gutter above the plot (marker labels live here, off the data) */
const GUTTER_H = 20;
const WAVE_H = 56;
const RATIO_H = 18;
const GAP = 4;
const LABEL_PX = 14;
/** time ticks under the strips: every 2 s back from now */
const TICK_STEP_S = 2;

/** What a strip's canvas found in its window: the amplitude scale and whether the trigger is in view. */
interface StripView {
  scale?: string;
  trigInView: boolean;
}

export function Waveforms({ stations, waves, triggers, decisionT, threshold, stale = false }: WaveformsProps) {
  const shown = stations.slice(0, 3);
  const [hasData, setHasData] = useState(() => waves.tracks.size > 0);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const [views, setViews] = useState<Record<string, StripView>>({});
  useEffect(() => {
    const update = () => {
      setHasData(waves.tracks.size > 0);
      const r: Record<string, number> = {};
      for (const [id, tr] of waves.tracks) if (tr.rn > 0) r[id] = ratioAt(tr, tr.rn - 1)[1];
      setRatios(r);
    };
    update();
    return waves.onChange(update);
  }, [waves]);
  const onView = useCallback((id: string, v: StripView) => {
    setViews((cur) => (cur[id]?.scale === v.scale && cur[id]?.trigInView === v.trigInView ? cur : { ...cur, [id]: v }));
  }, []);

  const firstTrig = triggers[0]?.t_trigger;
  const ticks: number[] = [];
  for (let t = WAVE_WINDOW_S; t > 0; t -= TICK_STEP_S) ticks.push(t);

  return (
    <div data-stale={stale || undefined}>
      <ol className="flex flex-col gap-3">
        {shown.map((s) => {
          const id = `${s.net}.${s.sta}`;
          // v2: one neutral trace for every station; colour only on the marks (amber trigger, red decision)
          const color = stale ? T.inkOff : T.trace;
          const trig = triggers.find((t) => t.station === id || t.station === s.id);
          const r = ratios[id] ?? ratios[s.id];
          const view = views[id];
          // a trigger the window has scrolled past is not "triggered t+…" on a plot that no longer shows it
          const outOfView = !!trig && !!view && !view.trigInView;
          return (
            <li key={id} data-testid={`wave-${id}`}>
              <div className="flex items-baseline gap-2" data-color={color}>
                <span className="text-em font-semibold text-ink">{id}</span>
                {trig && !outOfView ? (
                  <span data-testid={`strip-${id}-state`} className="text-body text-ink-2">
                    triggered <span className="font-medium text-ink">{fmtRel(nsDiffS(firstTrig, trig.t_trigger))}</span>
                  </span>
                ) : (
                  <span data-testid={`strip-${id}-state`} className="text-body text-ink-2">{outOfView ? "live · no trigger in view" : "no trigger"}</span>
                )}
                <span className="ml-auto flex items-baseline gap-4 whitespace-nowrap text-body text-ink-2">
                  {view?.scale && <span data-testid={`strip-${id}-scale`} title="Amplitude scale: the strip's full height">{view.scale}</span>}
                  <span>
                    STA/LTA <span className={r !== undefined && r >= threshold ? "font-semibold text-ink" : "text-ink"}>{r !== undefined ? r.toFixed(1) : "–"}</span>
                  </span>
                </span>
              </div>
              <Strip
                waves={waves}
                stationKey={id}
                altKey={s.id}
                color={color}
                trigMs={trig ? nsToMs(trig.t_trigger) : undefined}
                decisionMs={nsToMs(decisionT)}
                threshold={threshold}
                onView={onView}
              />
            </li>
          );
        })}
      </ol>
      <div className="relative mt-1.5 h-5 text-[14px] leading-5 text-ink-2" aria-hidden>
        {ticks.map((t) => (
          <span key={t} className="absolute" style={{ left: `${((WAVE_WINDOW_S - t) / WAVE_WINDOW_S) * 100}%`, transform: t === WAVE_WINDOW_S ? undefined : "translateX(-50%)" }}>
            −{t} s
          </span>
        ))}
        <span className="absolute right-0">now</span>
      </div>
      {!hasData && <p className="mt-2 text-body text-ink-2">No live feed. The target streams waveforms only while a replay runs.</p>}
    </div>
  );
}

/** Marker labels in the gutter: each beside its own line (the trigger to the left when the decision is to its right),
 * clamped to the strip, then pushed apart if they would touch. */
/**
 * Gutter labels for the marker lines (taste test 9: leaders crossing text and labels swapping order read as
 * hand-assembled). Each label sits beside its own line, ending at it (or starting at it when there is no room to its
 * left), never pushed away with a leader. If the trigger's and the decision's labels would touch, the trigger's word is
 * left out: its amber line is the same on every strip, and the strip header already says "triggered t+N.NN s".
 * Returns each label's x, or undefined for a label left out. Marks: [trigger?, decision?] in any order, by `kind`.
 */
export function gutterLabels(marks: { x: number; tw: number; kind: "trigger" | "decision" }[], w: number): (number | undefined)[] {
  const pos: (number | undefined)[] = marks.map((m) => {
    const left = m.x - 6 - m.tw;
    return Math.max(0, Math.min(w - m.tw, left >= 0 ? left : m.x + 6));
  });
  if (marks.length === 2) {
    const [a, b] = [0, 1];
    const pa = pos[a]!, pb = pos[b]!;
    const touch = pa < pb + marks[b].tw + 16 && pb < pa + marks[a].tw + 16;
    if (touch) pos[marks[a].kind === "trigger" ? a : b] = undefined;
  }
  return pos;
}

function Strip(props: { waves: WaveBuffers; stationKey: string; altKey: string; color: string; trigMs?: number; decisionMs?: number; threshold: number; onView: (id: string, v: StripView) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const p = useRef(props);
  p.current = props;
  const redraw = useRef<() => void>(() => {});

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    let raf = 0;
    const draw = () => {
      raf = 0;
      const { waves, stationKey, altKey, color, trigMs, decisionMs, threshold, onView } = p.current;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = GUTTER_H + WAVE_H + GAP + RATIO_H;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const y0 = GUTTER_H;
      const mid = y0 + WAVE_H / 2;
      // v2: no frames and no grid; one baseline under each trace (the only rule, it carries the zero)
      ctx.strokeStyle = T.divider;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, mid + 0.5);
      ctx.lineTo(w, mid + 0.5);
      ctx.moveTo(0, h - 0.5);
      ctx.lineTo(w, h - 0.5);
      ctx.stroke();
      const tr: WaveTrack | undefined = waves.tracks.get(stationKey) ?? waves.tracks.get(altKey);
      if (!tr || tr.n === 0) {
        onView(stationKey, { scale: undefined, trigInView: trigMs !== undefined });
        return;
      }
      const endMs = tr.endMs;
      const startMs = endMs - WAVE_WINDOW_S * 1000;
      const xOf = (ms: number) => ((ms - startMs) / (WAVE_WINDOW_S * 1000)) * w;
      const dt = 1000 / tr.rate;
      const first = Math.max(0, tr.n - Math.ceil((WAVE_WINDOW_S * 1000) / dt));
      let peak = 0;
      for (let i = first; i < tr.n; i++) {
        const v = Math.abs(sampleAt(tr, i));
        if (v > peak) peak = v;
      }
      const scale = Math.max(peak, 0.02);
      // waveform: min/max per pixel column
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      let col = -1, lo = 0, hi = 0, started = false;
      const flush = () => {
        if (col < 0) return;
        const y1 = mid - (hi / scale) * (WAVE_H / 2 - 2);
        const y2 = mid - (lo / scale) * (WAVE_H / 2 - 2);
        if (!started) {
          ctx.moveTo(col + 0.5, y1);
          started = true;
        }
        ctx.lineTo(col + 0.5, y1);
        ctx.lineTo(col + 0.5, y2);
      };
      for (let i = first; i < tr.n; i++) {
        const v = sampleAt(tr, i);
        if (!Number.isFinite(v)) continue;
        const x = Math.floor(xOf(endMs - (tr.n - i) * dt));
        if (x !== col) {
          flush();
          col = x;
          lo = hi = v;
        } else {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      flush();
      ctx.stroke();
      // STA/LTA ratio, 0..max(2·threshold), with the threshold dashed
      const top = y0 + WAVE_H + GAP;
      const rMax = Math.max(threshold * 2, 4);
      const yR = (r: number) => top + RATIO_H - (Math.min(r, rMax) / rMax) * (RATIO_H - 2) - 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = T.ink3;
      ctx.beginPath();
      ctx.moveTo(0, Math.round(yR(threshold)) + 0.5);
      ctx.lineTo(w, Math.round(yR(threshold)) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = T.ink2;
      ctx.beginPath();
      let any = false;
      for (let i = 0; i < tr.rn; i++) {
        const [t, r] = ratioAt(tr, i);
        if (t < startMs) continue;
        const x = xOf(t);
        if (!any) ctx.moveTo(x, yR(r));
        else ctx.lineTo(x, yR(r));
        any = true;
      }
      ctx.stroke();
      // markers: the trigger (amber) and the decision (red) as lines through the plot; their labels in the gutter
      // above it, beside their own line, so no label ever sits on the trace (UI review 5 #21)
      const inView = (ms: number | undefined): ms is number => ms !== undefined && ms >= startMs && ms <= endMs;
      const marks = [
        { ms: trigMs, c: T.warning, label: "trigger" },
        { ms: decisionMs, c: "#ff5a52", label: "stop decided" },
      ]
        .filter((m): m is typeof m & { ms: number } => inView(m.ms))
        .map((m) => ({ ...m, x: Math.round(xOf(m.ms)) + 0.5 }));
      ctx.font = canvasSans(c, LABEL_PX);
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      const sized = marks.map((m) => ({ ...m, tw: ctx.measureText(m.label).width }));
      const lxs = gutterLabels(
        sized.map((m) => ({ x: m.x, tw: m.tw, kind: m.label === "trigger" ? ("trigger" as const) : ("decision" as const) })),
        w,
      );
      for (const m of sized) {
        ctx.strokeStyle = m.c;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(m.x, y0 - 6);
        ctx.lineTo(m.x, h);
        ctx.stroke();
      }
      sized.forEach((m, i) => {
        const lx = lxs[i];
        if (lx === undefined) return;
        ctx.fillStyle = T.ink2;
        ctx.fillText(m.label, lx, y0 / 2 - 1);
      });
      onView(stationKey, { scale: `±${scale.toFixed(scale < 1 ? 3 : 2)} m/s²`, trigInView: trigMs === undefined || inView(trigMs) });
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    redraw.current = schedule;
    schedule();
    const off = props.waves.onChange(schedule);
    const ro = new ResizeObserver(schedule);
    ro.observe(c);
    return () => {
      off();
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [props.waves]);

  // markers changed -> redraw
  useEffect(() => redraw.current(), [props.trigMs, props.decisionMs, props.threshold]);

  return (
    <canvas
      ref={canvas}
      className="mt-0.5 block w-full"
      style={{ height: GUTTER_H + WAVE_H + GAP + RATIO_H }}
      role="img"
      aria-label={`${props.stationKey} vertical acceleration, last ${WAVE_WINDOW_S} seconds, with STA/LTA ratio`}
    />
  );
}
