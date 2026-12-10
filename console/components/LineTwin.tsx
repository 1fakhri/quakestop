"use client";
// Line twin: a schematic of one metro line. Stations as nodes, trains as moving chips (TrainLayer),
// station assets (elevator, escalator, platform doors) as state glyphs. Normal assets collapse to a quiet kind icon;
// text appears only for abnormal or acting states (ISA-101, M7). Stale data is shown neutral, never green (B1).
// N4: each asset cell is centred on its station's x, like the node; a station without an asset of a kind renders
// nothing in that row (its group's name says "no assets"); chips never truncate.
import { DoorIcon, ElevatorIcon, EscalatorUpIcon, type Icon } from "@phosphor-icons/react";
import type { AssetKind, AssetView, LineStation } from "@/lib/types";
import { assetLabel, assetStatus, KIND_LABEL } from "@/lib/status";
import { StatusIcon, STATUS_TINT, iconWeight } from "./Status";
import { TrainLayer, type TrainGeometry } from "./TrainLayer";

export interface LineTwinProps {
  line: { name: string; stations: LineStation[] };
  assets: AssetView[];
  orientation?: "horizontal" | "vertical";
  /** last-known data: neutral (no state colour), trains frozen */
  stale?: boolean;
  /** assets whose controller process is down (B3): shown as a fault */
  faulted?: Set<string>;
}

const STATION_KINDS: AssetKind[] = ["elevator", "escalator", "doors"];
const KIND_ICON: Record<Exclude<AssetKind, "train">, Icon> = { elevator: ElevatorIcon, escalator: EscalatorUpIcon, doors: DoorIcon };
const ROW_LABEL: Record<Exclude<AssetKind, "train">, string> = { elevator: "Elevators", escalator: "Escalators", doors: "Doors" };

// horizontal geometry (px)
const H = { gutter: 96, inset: 72, names: 0, laneFwd: 62, track: 98, laneBack: 134, assets: 168, row: 30 };
// vertical geometry (px)
const V = { inset: 48, laneW: 76, trackW: 16, minGap: 112, infoBelow: 84 };

export function LineTwin({ line, assets, orientation = "horizontal", stale = false, faulted }: LineTwinProps) {
  const stations = [...line.stations].sort((a, b) => a.km - b.km);
  const lengthKm = Math.max(0.1, stations.at(-1)?.km ?? 1);
  // a dead controller: whatever the asset last reported, it is a fault now
  const shown = faulted?.size ? assets.map((a) => (faulted.has(a.id) ? { ...a, state: "fault" } : a)) : assets;
  const trains = shown.filter((a) => a.kind === "train");
  const byStation = new Map<string, Partial<Record<AssetKind, AssetView>>>();
  for (const a of shown) {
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

/** M9: one pair of direction labels, by terminal (line.conf's first and last stations). */
const toward = (s: LineStation | undefined) => s?.name ?? "the end";

/** CSS position of km along the track area (static layout; trains move by transform instead). */
const along = (km: number, L: number, inset: number) => `calc(${inset}px + (100% - ${2 * inset}px) * ${(km / L).toFixed(5)})`;

function Horizontal({ stations, lengthKm, trains, byStation, stale }: ViewProps) {
  const geometry: TrainGeometry = { orientation: "horizontal", lengthKm, inset: H.inset, laneFwd: H.laneFwd, laneBack: H.laneBack, track: H.track };
  const height = H.assets + STATION_KINDS.length * H.row + 4;
  // glyph cells never wider than the closest station spacing allows
  const minGapFrac = stations.slice(1).reduce((m, s, i) => Math.min(m, (s.km - stations[i].km) / lengthKm), 1);
  return (
    <div className="relative" style={{ height }} data-orientation="horizontal" data-stale={stale || undefined}>
      {/* row headers */}
      <div className="absolute left-0 top-0 h-full" style={{ width: H.gutter }} aria-hidden>
        <Toward y={H.laneFwd} name={toward(stations.at(-1))} />
        <Toward y={H.laneBack} name={toward(stations[0])} />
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
          const nameCell = `min(144px, calc((100% - ${2 * H.inset}px) * ${minGapFrac.toFixed(5)} - 8px))`;
          const group = byStation.get(s.id) ?? {};
          const none = STATION_KINDS.every((k) => !group[k]);
          return (
            <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={none ? `${s.name}: no assets` : `${s.name} station`}>
              <div className="absolute top-0 flex -translate-x-1/2 flex-col items-center text-center" style={{ left: x, width: nameCell }}>
                <span className="w-full truncate text-body font-medium text-ink">{s.name}</span>
                <span className="font-mono text-micro text-ink-3">{s.id}</span>
              </div>
              <div className="absolute h-3 w-3 -translate-x-1/2 rounded-full border-2 border-ink-2 bg-panel" style={{ left: x, top: H.track - 6 }} aria-hidden />
              {STATION_KINDS.map((k, i) =>
                group[k] ? (
                  <div key={k} className="absolute flex w-max -translate-x-1/2 justify-center" style={{ left: x, top: H.assets + i * H.row }}>
                    <AssetGlyph asset={group[k]} kind={k as Exclude<AssetKind, "train">} showKind={false} stale={stale} />
                  </div>
                ) : null,
              )}
            </div>
          );
        })}

        <TrainLayer trains={trains} geometry={geometry} stale={stale} />
      </div>
    </div>
  );
}

function Toward({ y, name, x = 0, width }: { y: number; name: string; x?: number; width?: number }) {
  return (
    <span data-testid="toward" className="absolute flex -translate-y-1/2 flex-col" style={{ top: y, left: x, width }}>
      <span className="label-micro">Toward</span>
      <span className="truncate text-body text-ink-2">{name}</span>
    </span>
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
  const geometry: TrainGeometry = { orientation: "vertical", lengthKm, inset: V.inset, laneFwd: V.laneW / 2, laneBack: V.laneW + V.trackW + V.laneW / 2, track: trackX };
  const infoLeft = 2 * V.laneW + V.trackW + 12;
  return (
    <div className="relative" style={{ height }} data-orientation="vertical" data-stale={stale || undefined}>
      <div className="absolute w-[2px] bg-ink-off" style={{ left: trackX - 1, top: V.inset, bottom: V.inset + V.infoBelow }} aria-hidden />
      <div aria-hidden>
        <Toward y={14} name={toward(stations.at(-1))} width={V.laneW} />
        <Toward y={14} name={toward(stations[0])} x={V.laneW + V.trackW} width={V.laneW} />
      </div>
      {stations.map((s) => {
        const y = `calc(${V.inset}px + ${span}px * ${(s.km / lengthKm).toFixed(5)})`;
        const group = byStation.get(s.id) ?? {};
        return (
          <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={STATION_KINDS.every((k) => !group[k]) ? `${s.name}: no assets` : `${s.name} station`}>
            <div className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink-2 bg-panel" style={{ left: trackX, top: y }} aria-hidden />
            <div className="absolute border-t border-divider" style={{ left: trackX + 8, width: infoLeft - trackX - 12, top: y }} aria-hidden />
            <div className="absolute right-0 -translate-y-[9px]" style={{ left: infoLeft, top: y }}>
              <div className="flex items-baseline gap-2">
                <span className="truncate text-body font-medium text-ink">{s.name}</span>
                <span className="font-mono text-micro text-ink-3">{s.id}</span>
              </div>
              <div className="mt-1.5 flex flex-col items-start gap-1">
                {STATION_KINDS.map((k) => (group[k] ? <AssetGlyph key={k} asset={group[k]} kind={k as Exclude<AssetKind, "train">} stale={stale} /> : null))}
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

function AssetGlyph({ asset, kind, showKind = true, stale = false }: { asset: AssetView; kind: Exclude<AssetKind, "train">; showKind?: boolean; stale?: boolean }) {
  const KindIcon = KIND_ICON[kind];
  const live = assetStatus(asset.state);
  // stale: the state word only, neutral; never a green or "safe" claim on last-known data
  const status = stale ? "unknown" : live;
  const label = stale ? assetLabel(asset.state).split(" · ")[0] : assetLabel(asset.state);
  // the elevator's floor sits inside its own cell, beside the glyph, in every state (N4)
  const floor = kind === "elevator" && asset.floor !== undefined ? <span data-testid={`floor-${asset.id}`} className="shrink-0 font-mono text-ink-2">F{asset.floor}</span> : null;
  if (status === "normal") {
    // quiet: the kind icon only; the state stays in the accessible name and the tooltip
    return (
      <div data-testid={`asset-${asset.id}`} data-status={status} title={`${KIND_LABEL[kind]} ${asset.id} · ${label}`} className="flex h-6 items-center gap-1.5 whitespace-nowrap px-1.5 text-body text-ink-3">
        <KindIcon size={14} weight={iconWeight(14)} className="shrink-0" aria-hidden />
        <span className="sr-only">{KIND_LABEL[kind]} {asset.id}: {label}</span>
        {floor}
      </div>
    );
  }
  return (
    <div
      data-testid={`asset-${asset.id}`}
      data-status={status}
      title={`${KIND_LABEL[kind]} ${asset.id} · ${label}${stale ? " (last known)" : ""}`}
      className={`flex h-6 min-w-[136px] items-center gap-1.5 whitespace-nowrap rounded-control px-1.5 text-body transition-colors duration-150 ${stale ? "text-ink-2" : `${STATUS_TINT[status]} text-ink`}`}
    >
      {showKind ? <KindIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-label={KIND_LABEL[kind]} /> : <span className="sr-only">{KIND_LABEL[kind]}</span>}
      {stale ? (showKind ? null : <KindIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-hidden />) : <StatusIcon kind={status} size={14} />}
      <span>{label}</span>
      {floor}
    </div>
  );
}
