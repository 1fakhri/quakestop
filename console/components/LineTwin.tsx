"use client";
// Line twin: a schematic of one metro line. Stations as nodes, trains as moving chips (TrainLayer),
// station assets (elevator, escalator, platform doors) as state glyphs: icon + label, never color alone.
import { DoorIcon, ElevatorIcon, EscalatorUpIcon, type Icon } from "@phosphor-icons/react";
import type { AssetKind, AssetView, LineStation } from "@/lib/types";
import { assetLabel, assetStatus, KIND_LABEL } from "@/lib/status";
import { StatusIcon, STATUS_TINT, iconWeight } from "./Status";
import { TrainLayer, type TrainGeometry } from "./TrainLayer";

export interface LineTwinProps {
  line: { name: string; stations: LineStation[] };
  assets: AssetView[];
  orientation?: "horizontal" | "vertical";
  /** last-known data: greyed, trains frozen */
  stale?: boolean;
}

const STATION_KINDS: AssetKind[] = ["elevator", "escalator", "doors"];
const KIND_ICON: Record<Exclude<AssetKind, "train">, Icon> = { elevator: ElevatorIcon, escalator: EscalatorUpIcon, doors: DoorIcon };
const ROW_LABEL: Record<Exclude<AssetKind, "train">, string> = { elevator: "Elevators", escalator: "Escalators", doors: "Doors" };

// horizontal geometry (px)
const H = { gutter: 88, inset: 72, names: 0, laneFwd: 62, track: 98, laneBack: 134, assets: 168, row: 30 };
// vertical geometry (px)
const V = { inset: 36, laneW: 76, trackW: 16, minGap: 112, infoBelow: 84 };

export function LineTwin({ line, assets, orientation = "horizontal", stale = false }: LineTwinProps) {
  const stations = [...line.stations].sort((a, b) => a.km - b.km);
  const lengthKm = Math.max(0.1, stations.at(-1)?.km ?? 1);
  const trains = assets.filter((a) => a.kind === "train");
  const byStation = new Map<string, Partial<Record<AssetKind, AssetView>>>();
  for (const a of assets) {
    if (!a.station || a.kind === "train") continue;
    const m = byStation.get(a.station) ?? {};
    m[a.kind] = a;
    byStation.set(a.station, m);
  }
  return orientation === "horizontal" ? (
    <Horizontal stations={stations} lengthKm={lengthKm} trains={trains} byStation={byStation} stale={stale} />
  ) : (
    <Vertical stations={stations} lengthKm={lengthKm} trains={trains} byStation={byStation} stale={stale} />
  );
}

interface ViewProps {
  stations: LineStation[];
  lengthKm: number;
  trains: AssetView[];
  byStation: Map<string, Partial<Record<AssetKind, AssetView>>>;
  stale: boolean;
}

/** CSS position of km along the track area (static layout; trains move by transform instead). */
const along = (km: number, L: number, inset: number) => `calc(${inset}px + (100% - ${2 * inset}px) * ${(km / L).toFixed(5)})`;

function Horizontal({ stations, lengthKm, trains, byStation, stale }: ViewProps) {
  const geometry: TrainGeometry = { orientation: "horizontal", lengthKm, inset: H.inset, laneFwd: H.laneFwd, laneBack: H.laneBack };
  const height = H.assets + STATION_KINDS.length * H.row + 4;
  // glyph cells never wider than the closest station spacing allows
  const minGapFrac = stations.slice(1).reduce((m, s, i) => Math.min(m, (s.km - stations[i].km) / lengthKm), 1);
  return (
    <div className={`relative ${stale ? "opacity-60 grayscale" : ""}`} style={{ height }} data-orientation="horizontal">
      {/* row headers */}
      <div className="absolute left-0 top-0 h-full" style={{ width: H.gutter }} aria-hidden>
        <RowHead y={H.laneFwd} text="Eastbound" />
        <RowHead y={H.laneBack} text="Westbound" />
        {STATION_KINDS.map((k, i) => (
          <RowHead key={k} y={H.assets + i * H.row + 12} text={ROW_LABEL[k as Exclude<AssetKind, "train">]} />
        ))}
      </div>

      <div className="absolute inset-y-0 right-0" style={{ left: H.gutter }}>
        {/* track */}
        <div className="absolute h-[2px] bg-ink-off" style={{ top: H.track - 1, left: H.inset, right: H.inset }} aria-hidden />
        {/* row rules */}
        {STATION_KINDS.map((k, i) => (
          <div key={k} className="absolute inset-x-0 border-t border-divider" style={{ top: H.assets + i * H.row - 3 }} aria-hidden />
        ))}

        {stations.map((s) => {
          const x = along(s.km, lengthKm, H.inset);
          const cell = `min(144px, calc((100% - ${2 * H.inset}px) * ${minGapFrac.toFixed(5)} - 8px))`;
          const group = byStation.get(s.id) ?? {};
          return (
            <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={`${s.name} station`}>
              <div className="absolute top-0 flex -translate-x-1/2 flex-col items-center text-center" style={{ left: x, width: cell }}>
                <span className="w-full truncate text-body font-medium text-ink">{s.name}</span>
                <span className="font-mono text-micro text-ink-3">{s.id}</span>
              </div>
              <div className="absolute h-3 w-3 -translate-x-1/2 rounded-full border-2 border-ink-2 bg-panel" style={{ left: x, top: H.track - 6 }} aria-hidden />
              <div className="absolute h-[38px] w-px -translate-x-1/2 bg-divider" style={{ left: x, top: H.laneBack + 26 }} aria-hidden />
              {STATION_KINDS.map((k, i) => (
                <div key={k} className="absolute -translate-x-1/2" style={{ left: x, top: H.assets + i * H.row, width: cell }}>
                  <AssetGlyph asset={group[k]} kind={k as Exclude<AssetKind, "train">} showKind={false} />
                </div>
              ))}
            </div>
          );
        })}

        <TrainLayer trains={trains} geometry={geometry} stale={stale} />
      </div>
    </div>
  );
}

function RowHead({ y, text }: { y: number; text: string }) {
  return (
    <span className="label-micro absolute left-0 -translate-y-1/2 whitespace-nowrap" style={{ top: y }}>
      {text}
    </span>
  );
}

function Vertical({ stations, lengthKm, trains, byStation, stale }: ViewProps) {
  const minGapFrac = stations.slice(1).reduce((m, s, i) => Math.min(m, (s.km - stations[i].km) / lengthKm), 1);
  const span = Math.round(V.minGap / Math.max(0.05, minGapFrac));
  const height = 2 * V.inset + span + V.infoBelow;
  const trackX = V.laneW + V.trackW / 2;
  const geometry: TrainGeometry = { orientation: "vertical", lengthKm, inset: V.inset, laneFwd: V.laneW / 2, laneBack: V.laneW + V.trackW + V.laneW / 2 };
  const infoLeft = 2 * V.laneW + V.trackW + 12;
  return (
    <div className={`relative ${stale ? "opacity-60 grayscale" : ""}`} style={{ height }} data-orientation="vertical">
      <div className="absolute w-[2px] bg-ink-off" style={{ left: trackX - 1, top: V.inset, bottom: V.inset + V.infoBelow }} aria-hidden />
      <span className="label-micro absolute top-0" style={{ left: 0 }} aria-hidden>Southbound</span>
      <span className="label-micro absolute top-0" style={{ left: V.laneW + V.trackW }} aria-hidden>Northbound</span>
      {stations.map((s) => {
        const y = `calc(${V.inset}px + ${span}px * ${(s.km / lengthKm).toFixed(5)})`;
        const group = byStation.get(s.id) ?? {};
        return (
          <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={`${s.name} station`}>
            <div className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-2 bg-panel" style={{ left: trackX, top: y }} aria-hidden />
            <div className="absolute border-t border-divider" style={{ left: trackX + 8, width: infoLeft - trackX - 12, top: y }} aria-hidden />
            <div className="absolute right-0 -translate-y-[9px]" style={{ left: infoLeft, top: y }}>
              <div className="flex items-baseline gap-2">
                <span className="truncate text-body font-medium text-ink">{s.name}</span>
                <span className="font-mono text-micro text-ink-3">{s.id}</span>
              </div>
              <div className="mt-1.5 flex flex-col gap-1">
                {STATION_KINDS.map((k) => (
                  <AssetGlyph key={k} asset={group[k]} kind={k as Exclude<AssetKind, "train">} />
                ))}
              </div>
            </div>
          </div>
        );
      })}
      <div className="absolute inset-x-0 top-0" style={{ height: height - V.infoBelow }}>
        <TrainLayer trains={trains} geometry={geometry} stale={stale} compact />
      </div>
    </div>
  );
}

function AssetGlyph({ asset, kind, showKind = true }: { asset?: AssetView; kind: Exclude<AssetKind, "train">; showKind?: boolean }) {
  const KindIcon = KIND_ICON[kind];
  if (!asset) {
    return (
      <div className="flex h-6 items-center gap-1.5 px-1.5 text-body text-ink-off" aria-label={`No ${KIND_LABEL[kind].toLowerCase()}`}>
        <KindIcon size={14} weight={iconWeight(14)} aria-hidden />
        <span>–</span>
      </div>
    );
  }
  const status = assetStatus(asset.state);
  const label = assetLabel(asset.state);
  return (
    <div
      data-testid={`asset-${asset.id}`}
      data-status={status}
      title={`${KIND_LABEL[kind]} ${asset.id} · ${label}`}
      className={`flex h-6 min-w-0 items-center gap-1.5 rounded-control px-1.5 text-body transition-colors duration-150 ${STATUS_TINT[status]} ${status === "normal" ? "text-ink-2" : "text-ink"}`}
    >
      {showKind ? <KindIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-label={KIND_LABEL[kind]} /> : <span className="sr-only">{KIND_LABEL[kind]}</span>}
      <StatusIcon kind={status} size={14} />
      <span className="min-w-0 truncate">{label}</span>
      {kind === "elevator" && asset.floor !== undefined && <span className="ml-auto shrink-0 font-mono text-ink-2">F{asset.floor}</span>}
    </div>
  );
}
