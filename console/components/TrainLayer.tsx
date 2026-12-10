"use client";
// Isolated rAF layer: train chips move by transform from the simulation state (pos_km + speed),
// dead-reckoned between 10 Hz state lines. React renders the chips' content; only transforms change per frame.
import { memo, useEffect, useRef } from "react";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon } from "@phosphor-icons/react";
import type { AssetView } from "@/lib/types";
import { assetLabel, assetStatus } from "@/lib/status";
import { StatusIcon, STATUS_BORDER, STATUS_TINT, iconWeight } from "./Status";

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
}

export interface TrainLayerProps {
  trains: AssetView[];
  geometry: TrainGeometry;
  /** freeze extrapolation (last-known data) */
  stale?: boolean;
  compact?: boolean;
}

const CHIP = { w: 108, h: 40, cw: 72 };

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
      const w = c ? CHIP.cw : CHIP.w;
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
            ? `translate3d(${(along - w / 2).toFixed(1)}px, ${(lane - CHIP.h / 2).toFixed(1)}px, 0)`
            : `translate3d(${(lane - w / 2).toFixed(1)}px, ${(along - CHIP.h / 2).toFixed(1)}px, 0)`;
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
        const Arrow = horiz ? (fwd ? ArrowRightIcon : ArrowLeftIcon) : fwd ? ArrowDownIcon : ArrowUpIcon;
        const label = assetLabel(t.state).split(" · ")[0];
        const w = compact ? CHIP.cw : CHIP.w;
        const lane = fwd ? geometry.laneFwd : geometry.laneBack;
        // stem from the chip's near edge to the track; the marker sits on the track at the train's position
        const half = horiz ? CHIP.h / 2 : w / 2;
        const before = lane < geometry.track; // chip above (horizontal) / left of (vertical) the track
        const stem = Math.max(0, Math.abs(geometry.track - lane) - half);
        const quiet = status === "normal";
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
            aria-label={`Train ${t.id}, ${stale ? `last known ${label}` : assetLabel(t.state)}, ${Math.round(t.speed_kmh ?? 0)} km/h`}
            className={`pointer-events-auto absolute left-0 top-0 flex flex-col justify-center rounded-control border bg-raised px-2 will-change-transform ${quiet ? "border-control-border" : STATUS_BORDER[status]} ${quiet || stale ? "" : STATUS_TINT[status]}`}
            style={{ width: w, height: CHIP.h, visibility: "hidden" }}
          >
            <span
              aria-hidden
              className="absolute bg-ink-2"
              style={
                horiz
                  ? { left: "50%", width: 1, height: stem, ...(before ? { top: "100%" } : { bottom: "100%" }) }
                  : { top: "50%", height: 1, width: stem, ...(before ? { left: "100%" } : { right: "100%" }) }
              }
            />
            <span
              aria-hidden
              className={`absolute h-2 w-2 rotate-45 border ${quiet || stale ? "border-ink-2 bg-panel" : `${STATUS_BORDER[status]} bg-raised`}`}
              style={
                horiz
                  ? { left: "calc(50% - 4px)", ...(before ? { top: `calc(100% + ${stem - 4}px)` } : { bottom: `calc(100% + ${stem - 4}px)` }) }
                  : { top: "calc(50% - 4px)", ...(before ? { left: `calc(100% + ${stem - 4}px)` } : { right: `calc(100% + ${stem - 4}px)` }) }
              }
            />
            {quiet && compact ? (
              <>
                <div className="flex items-center gap-1 text-[12px] leading-[14px]">
                  <span className="font-mono text-ink">{t.id}</span>
                  <Arrow size={12} weight={iconWeight(12)} className="ml-auto shrink-0 text-ink-3" aria-hidden />
                </div>
                <span className="whitespace-nowrap font-mono text-body text-ink-2">{`${Math.round(t.speed_kmh ?? 0)} km/h`}</span>
              </>
            ) : quiet ? (
              <div className="flex items-baseline gap-1.5 whitespace-nowrap">
                <span className="font-mono text-body text-ink">{t.id}</span>
                <span className="font-mono text-body text-ink-2">{`${Math.round(t.speed_kmh ?? 0)} km/h`}</span>
                <Arrow size={12} weight={iconWeight(12)} className="ml-auto shrink-0 self-center text-ink-3" aria-hidden />
              </div>
            ) : (
              <>
                <div className={`flex items-center gap-1 text-[12px] leading-[14px] ${stale ? "text-ink-2" : "text-ink"}`}>
                  <StatusIcon kind={status} size={12} />
                  {compact ? <span className="font-mono">{t.id}</span> : <span className="truncate">{label}</span>}
                  <Arrow size={12} weight={iconWeight(12)} className="ml-auto shrink-0 text-ink-3" aria-hidden />
                </div>
                <div className="flex items-baseline gap-1.5 whitespace-nowrap">
                  {!compact && <span className="font-mono text-[12px] text-ink-2">{t.id}</span>}
                  <span className="font-mono text-body text-ink">{`${Math.round(t.speed_kmh ?? 0)} km/h`}</span>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

export const TrainLayer = memo(TrainLayerImpl);
export const TRAIN_CHIP = CHIP;
