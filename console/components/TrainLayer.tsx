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

  return (
    <div ref={host} className="pointer-events-none absolute inset-0">
      {trains.map((t) => {
        const status = assetStatus(t.state);
        const fwd = (t.dir ?? 1) >= 0;
        const Arrow = geometry.orientation === "horizontal" ? (fwd ? ArrowRightIcon : ArrowLeftIcon) : fwd ? ArrowDownIcon : ArrowUpIcon;
        const label = assetLabel(t.state).split(" · ")[0];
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
            aria-label={`Train ${t.id}, ${assetLabel(t.state)}, ${Math.round(t.speed_kmh ?? 0)} km/h`}
            className={`pointer-events-auto absolute left-0 top-0 flex flex-col justify-center rounded-control border bg-raised px-2 will-change-transform ${STATUS_BORDER[status]} ${status === "normal" ? "" : STATUS_TINT[status]}`}
            style={{ width: compact ? CHIP.cw : CHIP.w, height: CHIP.h, visibility: "hidden" }}
          >
            <div className="flex items-center gap-1 text-micro leading-[14px] text-ink">
              <StatusIcon kind={status} size={12} />
              {compact ? <span className="font-mono">{t.id}</span> : <span className="truncate">{label}</span>}
              <Arrow size={11} weight={iconWeight(11)} className="ml-auto shrink-0 text-ink-3" aria-hidden />
            </div>
            <div className="flex items-baseline gap-1.5 whitespace-nowrap">
              {!compact && <span className="font-mono text-micro text-ink-3">{t.id}</span>}
              <span className="font-mono text-body text-ink">{`${Math.round(t.speed_kmh ?? 0)} km/h`}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export const TrainLayer = memo(TrainLayerImpl);
export const TRAIN_CHIP = CHIP;
