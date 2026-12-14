"use client";
// Isolated rAF layer: trains are glyphs on their own track (v2: a 3-car body with its ID inside, a nose toward the
// direction of travel), moved by transform from the simulation state (pos_km + speed), dead-reckoned between 10 Hz
// state lines. React renders the glyphs' content; only transforms change per frame. The lanes are the track centres.
import { memo, useEffect, useRef } from "react";
import type { AssetView } from "@/lib/types";
import { assetLabel, assetStatus } from "@/lib/status";

export interface TrainGeometry {
  orientation: "horizontal" | "vertical";
  lengthKm: number;
  /** px inset of km 0 / km L from the layer's start and end edges */
  inset: number;
  /** lane offsets (px, cross-axis) for dir +1 and dir -1 */
  laneFwd: number;
  laneBack: number;
  /** the track's cross-axis coordinate (px): each chip's stem ends on it, at the train's position (M7) */
  track: number;
  /** the running rail's drawn width (px); a horizontal label's knock-out is flush with its inner edge */
  trackW?: number;
}

export interface TrainLayerProps {
  trains: AssetView[];
  geometry: TrainGeometry;
  /** freeze extrapolation (last-known data) */
  stale?: boolean;
  compact?: boolean;
}

// ruling 1 after UI review 5: trains ≈ 128 × 32 on the desktop mimic
const CHIP = { w: 128, h: 32, cw: 26 };
/** label text: 16 px, its knock-out patch exactly the text height (ruling 5 after UI review 5) */
const LABEL_H = 16;

function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** km position now: anchor + v·dt (stops at the ends; never extrapolates past 0.5 s of silence). */
export function positionKm(t: AssetView, nowMs: number, lengthKm: number, extrapolate: boolean): number {
  const p0 = t.pos_km ?? 0;
  if (!extrapolate || !t.speed_kmh) return Math.min(lengthKm, Math.max(0, p0));
  const dt = Math.min(0.5, Math.max(0, (nowMs - t.at) / 1000));
  const p = p0 + (t.dir ?? 1) * (t.speed_kmh / 3600) * dt;
  return Math.min(lengthKm, Math.max(0, p));
}

function TrainLayerImpl({ trains, geometry, stale = false, compact = false }: TrainLayerProps) {
  const host = useRef<HTMLDivElement>(null);
  const chips = useRef(new Map<string, HTMLDivElement>());
  const data = useRef({ trains, geometry, stale, compact });
  data.current = { trains, geometry, stale, compact };
  const kickRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let raf = 0;
    let extent = geometry.orientation === "horizontal" ? el.clientWidth : el.clientHeight;
    const place = () => {
      const { trains: ts, geometry: g, stale: st, compact: c } = data.current;
      const now = performance.timeOrigin + performance.now();
      const span = Math.max(1, extent - 2 * g.inset);
      const { w, h } = dims(g.orientation === "horizontal", c);
      let moving = false;
      for (const t of ts) {
        const chip = chips.current.get(t.id);
        if (!chip) continue;
        const extrapolate = !st && !reducedMotion();
        const km = positionKm(t, now, g.lengthKm, extrapolate);
        if (extrapolate && (t.speed_kmh ?? 0) > 0) moving = true;
        const along = g.inset + (km / g.lengthKm) * span;
        const lane = (t.dir ?? 1) >= 0 ? g.laneFwd : g.laneBack;
        chip.style.transform =
          g.orientation === "horizontal"
            ? `translate3d(${(along - w / 2).toFixed(1)}px, ${(lane - h / 2).toFixed(1)}px, 0)`
            : `translate3d(${(lane - w / 2).toFixed(1)}px, ${(along - h / 2).toFixed(1)}px, 0)`;
        chip.style.visibility = "visible";
      }
      return moving;
    };
    const loop = () => {
      raf = place() ? requestAnimationFrame(loop) : 0;
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(loop);
    };
    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          extent = geometry.orientation === "horizontal" ? el.clientWidth : el.clientHeight;
          kick();
        })
      : undefined;
    ro?.observe(el);
    kickRef.current = kick;
    kick();
    return () => {
      kickRef.current = () => {};
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [geometry.orientation]);

  // new data: restart the loop if it went idle
  useEffect(() => kickRef.current());

  const horiz = geometry.orientation === "horizontal";
  return (
    <div ref={host} className="pointer-events-none absolute inset-0">
      {trains.map((t) => {
        const live = assetStatus(t.state);
        const status = stale ? "unknown" : live;
        const fwd = (t.dir ?? 1) >= 0;
        const label = assetLabel(t.state).split(" · ")[0];
        const speed = `${Math.round(t.speed_kmh ?? 0)} km/h`;
        const { w, h } = dims(horiz, compact);
        // which side of the track the words go: between the two tracks (the upper/left track's train below/right of it)
        const lane = fwd ? geometry.laneFwd : geometry.laneBack;
        const otherLane = fwd ? geometry.laneBack : geometry.laneFwd;
        // vertical (phones): the words go outside, away from the other track
        const towardOther = otherLane < lane;
        // horizontal: the words sit on the train's own track, behind it (the stop bar is ahead), so two trains passing
        // never stack their words; near the start of its run they go ahead instead, clear of the track's end label
        const frac = (t.pos_km ?? 0) / Math.max(0.1, geometry.lengthKm);
        const behind = fwd ? frac > 0.14 : frac < 0.86;
        const leftOfBody = fwd ? behind : !behind;
        return (
          <div
            key={t.id}
            ref={(n) => {
              if (n) chips.current.set(t.id, n);
              else chips.current.delete(t.id);
            }}
            data-testid={`train-${t.id}`}
            data-status={status}
            role="img"
            aria-label={`Train ${t.id}, ${stale ? `last known ${label}` : assetLabel(t.state)}, ${speed}`}
            className="pointer-events-auto absolute left-0 top-0 will-change-transform"
            style={{ width: w, height: h, visibility: "hidden" }}
          >
            <TrainBody id={t.id} status={status} fwd={fwd} horiz={horiz} />
            {/* the stop bar on the track ahead of a commanded or stopped train (red = the alarm; ink = held safe) */}
            {(status === "decision" || status === "safe") && (
              <span
                aria-hidden
                className={`absolute ${status === "decision" ? "bg-[#ff5a52]" : "bg-ink"}`}
                style={
                  horiz
                    ? { top: -4, height: h + 8, width: 4, ...(fwd ? { left: w + 6 } : { right: w + 6 }) }
                    : { left: -6, width: w + 12, height: 4, ...(fwd ? { top: h + 6 } : { bottom: h + 6 }) }
                }
              />
            )}
            {/* horizontal: the words ride on the train's own track, behind it; the knock-out patch is exactly the
                text height and sits flush with the track's inner edge, so it never reaches the island platform
                between the tracks (ruling 5 after UI review 5). The state word is ink; amber lives on the body. */}
            <span
              className={`absolute flex whitespace-nowrap ${horiz ? "items-center gap-1.5 bg-page px-1.5 text-[16px]" : "flex-col text-[15px] leading-[18px]"}`}
              style={
                horiz
                  ? {
                      height: LABEL_H,
                      lineHeight: `${LABEL_H}px`,
                      top: patchTop(h, lane, otherLane, geometry.trackW ?? 7),
                      ...(leftOfBody ? { right: w + (fwd ? 8 : 20) } : { left: w + (fwd ? 20 : 8) }),
                    }
                  : { top: 0, ...(towardOther ? { left: w + 8 } : { right: w + 8, alignItems: "flex-end" }) }
              }
            >
              {status !== "normal" && <span className="font-semibold text-ink">{stale ? `Last known ${label.toLowerCase()}` : label}</span>}
              <span className={status === "normal" ? "text-ink-2" : "text-ink"}>{speed}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The label patch's top in the chip's box: flush with the track's inner edge (toward the other track), extending
 * outward, away from the platform. */
function patchTop(h: number, lane: number, otherLane: number, trackW: number): number {
  return otherLane > lane ? h / 2 + trackW / 2 - LABEL_H : h / 2 - trackW / 2;
}

/** The train glyph's box: a 3-car body along the track (horizontal 128 × 32; phones 22 × 60, compact 20 × 52). */
function dims(horiz: boolean, compact: boolean) {
  return horiz ? { w: CHIP.w, h: CHIP.h } : compact ? { w: 20, h: 52 } : { w: 22, h: 60 };
}

// body fill by state: running = train grey, pointed nose; acting on a command = amber; held safe = ink-2 with a blunt
// nose and the ink stop bar (ruling 7 after UI review 5: safe trains are quiet);
// no data = hatched outline (ISA-101: colour + shape + word, never colour alone)
const BODY: Record<string, string> = {
  normal: "bg-train",
  decision: "bg-[#fbb315]",
  safe: "bg-ink-2",
  fault: "bg-transparent border-2 border-[#fbb315]",
  degraded: "bg-transparent border-2 border-[#fbb315]",
  detecting: "bg-train",
  unknown: "stale-hatch border-2 border-ink-2",
};

function TrainBody({ id, status, fwd, horiz }: { id: string; status: string; fwd: boolean; horiz: boolean }) {
  const blunt = status === "safe" || status === "unknown" || status === "fault";
  const n = horiz ? "13px" : "10px";
  const clip = blunt
    ? undefined
    : horiz
      ? fwd
        ? `polygon(0 0, calc(100% - ${n}) 0, 100% 50%, calc(100% - ${n}) 100%, 0 100%)`
        : `polygon(${n} 0, 100% 0, 100% 100%, ${n} 100%, 0 50%)`
      : fwd
        ? `polygon(0 0, 100% 0, 100% calc(100% - ${n}), 50% 100%, 0 calc(100% - ${n}))`
        : `polygon(50% 0, 100% ${n}, 100% 100%, 0 100%, 0 ${n})`;
  const dark = status === "normal" || status === "decision" || status === "safe" || status === "detecting";
  return (
    <span aria-hidden className={`absolute inset-0 flex items-center justify-center ${BODY[status] ?? BODY.normal}`} style={{ clipPath: clip }}>
      {/* car joints */}
      {[1, 2].map((k) => (
        <span key={k} className="absolute bg-page" style={horiz ? { left: `${(k * 100) / 3}%`, top: 0, bottom: 0, width: 2 } : { top: `${(k * 100) / 3}%`, left: 0, right: 0, height: 2 }} />
      ))}
      <span className={`relative px-0.5 font-bold leading-none ${horiz ? "text-[16px]" : "text-[13px]"} ${dark ? "text-page" : "text-ink"}`}>{id}</span>
    </span>
  );
}

export const TrainLayer = memo(TrainLayerImpl);
export const TRAIN_CHIP = CHIP;
