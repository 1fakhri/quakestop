"use client";
// Station waveforms: up to 3 stacked strips (station series colors, direct-labeled), STA/LTA ratio trace
// under each with the trigger threshold, trigger and decision markers. Canvas redraws only when data arrives.
import { useEffect, useRef, useState } from "react";
import type { HelloStation } from "@/lib/types";
import { WAVE_WINDOW_S, ratioAt, sampleAt, type WaveBuffers, type WaveTrack } from "@/lib/ws";
import { fmtRel, nsDiffS, nsToMs } from "@/lib/format";
import { T } from "@/lib/tokens";
import { canvasMono, placeMarkerLabel } from "@/lib/canvas";
import { stationColor } from "@/lib/stations";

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

const WAVE_H = 46;
const RATIO_H = 18;
const GAP = 4;

export function Waveforms({ stations, waves, triggers, decisionT, threshold, stale = false }: WaveformsProps) {
  const shown = stations.slice(0, 3);
  const [hasData, setHasData] = useState(() => waves.tracks.size > 0);
  const [ratios, setRatios] = useState<Record<string, number>>({});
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

  const firstTrig = triggers[0]?.t_trigger;
  const codes = shown.map((s) => `${s.net}.${s.sta}`);

  return (
    <div data-stale={stale || undefined}>
      <ol className="flex flex-col gap-3">
        {shown.map((s) => {
          const id = `${s.net}.${s.sta}`;
          const color = stale ? T.ink3 : stationColor(id, codes);
          const trig = triggers.find((t) => t.station === id || t.station === s.id);
          const r = ratios[id] ?? ratios[s.id];
          return (
            <li key={id} data-testid={`wave-${id}`}>
              <div className="flex items-baseline gap-2">
                <span aria-hidden data-color={color} className="inline-block h-2 w-2 self-center rounded-[2px]" style={{ background: color }} />
                <span className="font-mono text-body font-medium text-ink">{id}</span>
                {trig ? (
                  <span className="text-body text-ink-2">
                    triggered <span className="font-mono text-ink">{fmtRel(nsDiffS(firstTrig, trig.t_trigger))}</span>
                  </span>
                ) : null}
                <span className="ml-auto whitespace-nowrap text-body text-ink-3">
                  STA/LTA <span className={`font-mono ${r !== undefined && r >= threshold ? "text-ink" : "text-ink-2"}`}>{r !== undefined ? r.toFixed(1) : "–"}</span>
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
              />
            </li>
          );
        })}
      </ol>
      <div className="mt-1.5 flex justify-between font-mono text-[12px] leading-4 text-ink-3" aria-hidden>
        <span>−{WAVE_WINDOW_S} s</span>
        <span>−15 s</span>
        <span>−10 s</span>
        <span>−5 s</span>
        <span>now</span>
      </div>
      {!hasData && (
        <p className="mt-2 text-body text-ink-2">No live feed. The target streams waveforms only while a replay runs.</p>
      )}
    </div>
  );
}

function Strip(props: { waves: WaveBuffers; stationKey: string; altKey: string; color: string; trigMs?: number; decisionMs?: number; threshold: number }) {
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
      const { waves, stationKey, altKey, color, trigMs, decisionMs, threshold } = p.current;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = WAVE_H + GAP + RATIO_H;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      // frames
      ctx.fillStyle = "rgba(255,255,255,0.025)";
      ctx.fillRect(0, 0, w, WAVE_H);
      ctx.fillRect(0, WAVE_H + GAP, w, RATIO_H);
      ctx.strokeStyle = T.divider;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, WAVE_H / 2 + 0.5);
      ctx.lineTo(w, WAVE_H / 2 + 0.5);
      ctx.stroke();
      for (let k = 1; k < 4; k++) {
        const x = Math.round((w * k) / 4) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      const tr: WaveTrack | undefined = waves.tracks.get(stationKey) ?? waves.tracks.get(altKey);
      if (!tr || tr.n === 0) return;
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
        const y1 = WAVE_H / 2 - (hi / scale) * (WAVE_H / 2 - 2);
        const y2 = WAVE_H / 2 - (lo / scale) * (WAVE_H / 2 - 2);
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
      // amplitude scale (direct label): top-left, the oldest data, because the newest samples (and so the trigger and
      // decision markers of a live replay) arrive at the right edge; drawn last, on an opaque chip, so no marker line
      // or label ever runs over it (final captures, defect 3)
      // 12/16 Geist Mono for every annotation on the strip (UI review 3, M2): resolved from the CSS variable, since a
      // canvas font string cannot hold var(...)
      ctx.font = canvasMono(c, 12);
      const ampText = `±${scale.toFixed(scale < 1 ? 3 : 2)} m/s²`;
      const ampW = ctx.measureText(ampText).width;
      /** the chip's right edge, px */
      const ampRight = ampW + 7;
      // STA/LTA ratio, log-ish scale 0..max(2·threshold)
      const top = WAVE_H + GAP;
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
      // markers: trigger (warning, label at the top), decision (critical, label at the foot), so two close markers'
      // chips sit at different heights. Each chip goes beside its line, away from the other marker, and never over
      // any marker line: when both sides of its own line are blocked (a line near the edge with the other marker
      // close by: the live re-capture's CI.LRL), past the other line, with a leader back to its own (placeMarkerLabel).
      // The lines are drawn after the chips, so a chip never hides a marker (UI review 3, M3).
      const marks = [
        { ms: trigMs, c: T.warning, label: "trigger", top: true },
        { ms: decisionMs, c: T.critical, label: "decision", top: false },
      ]
        .filter((m): m is typeof m & { ms: number } => m.ms !== undefined && m.ms >= startMs && m.ms <= endMs)
        .map((m) => ({ ...m, x: Math.round(xOf(m.ms)) + 0.5 }));
      ctx.lineWidth = 1;
      ctx.textAlign = "left";
      /** each chip's box, for its leader: left, right, vertical middle */
      const leaders: { m: (typeof marks)[number]; l: number; r: number; y: number }[] = [];
      for (const m of marks) {
        ctx.textBaseline = m.top ? "top" : "bottom";
        const tw = ctx.measureText(m.label).width;
        const { lx, leader } = placeMarkerLabel(m.x, tw, w, marks.filter((o) => o !== m).map((o) => o.x));
        // a top label that would run into the amplitude scale (top left) drops one line
        const ly = m.top ? (lx - 2 < ampRight + 4 ? 19 : 2) : WAVE_H - 1;
        const boxTop = m.top ? ly - 1 : ly - 16;
        ctx.fillStyle = "rgba(21,23,26,0.85)";
        ctx.fillRect(lx - 2, boxTop, tw + 4, 16);
        ctx.fillStyle = T.ink2;
        ctx.fillText(m.label, lx, m.top ? ly + 1 : ly - 2);
        if (leader) leaders.push({ m, l: lx - 2, r: lx + tw + 2, y: Math.round(boxTop + 8) + 0.5 });
      }
      for (const m of marks) {
        ctx.strokeStyle = m.c;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(m.x, 0);
        ctx.lineTo(m.x, h);
        ctx.stroke();
      }
      // a chip set apart from its line: a leader in the line's colour from the chip's near edge to the line
      for (const { m, l, r, y } of leaders) {
        ctx.strokeStyle = m.c;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(r < m.x ? r : l, y);
        ctx.lineTo(m.x, y);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
      ctx.fillStyle = T.panel;
      ctx.fillRect(1, 1, ampW + 6, 16);
      ctx.fillStyle = T.ink3;
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.fillText(ampText, 4, 3);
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
      className="mt-1 block w-full"
      style={{ height: WAVE_H + GAP + RATIO_H }}
      role="img"
      aria-label={`${props.stationKey} vertical acceleration, last ${WAVE_WINDOW_S} seconds, with STA/LTA ratio`}
    />
  );
}
