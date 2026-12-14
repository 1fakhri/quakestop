"use client";
// Line twin (v2): a rail schematic of one metro line. Two running tracks (one per direction, chevrons for the
// direction of travel), an island platform per station between them, trains as glyphs on their track (TrainLayer),
// and each station's assets (lift, escalator, platform doors) hanging from its platform as open-stroke glyphs.
// State is on the object, colour + shape + word (ISA-101): words only for abnormal or acting states (M7).
// Stale data is shown hatched and neutral, never a safe claim (B1).
import { DoorIcon, ElevatorIcon, EscalatorUpIcon, type Icon } from "@/components/Glyphs";
import type { AssetKind, AssetView, LineStation } from "@/lib/types";
import { assetLabel, assetStatus, KIND_LABEL } from "@/lib/status";
import { iconWeight } from "./Status";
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

// horizontal geometry (px): station names, the two running tracks (64 px apart, island platforms between them),
// station code + km under the lower track, then the station assets hanging from the platform
const H = { gutter: 112, inset: 64, trackA: 66, trackB: 132, code: 150, assets: 186, row: 30 };
// vertical geometry (px): words for the left train | left track | platform | right track | words | station info
const V = { inset: 40, labelW: 72, gap: 40, minGap: 84, infoBelow: 8 };
const TRACK = 7;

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

/** Direction-of-travel chevrons cut into a track, midway between stations. */
function Chevrons({ stations, lengthKm, inset, horiz, at, forward }: { stations: LineStation[]; lengthKm: number; inset: number; horiz: boolean; at: number; forward: boolean }) {
  const mids = stations.slice(1).map((s, i) => (s.km + stations[i].km) / 2);
  return (
    <>
      {mids.map((km) => {
        const pos = along(km, lengthKm, inset);
        const d = horiz ? (forward ? "M1 1 L5 4 L1 7" : "M5 1 L1 4 L5 7") : forward ? "M1 1 L4 5 L7 1" : "M1 5 L4 1 L7 5";
        return (
          <svg key={km} aria-hidden width={horiz ? 6 : 8} height={horiz ? 8 : 6} viewBox={horiz ? "0 0 6 8" : "0 0 8 6"} className="absolute text-page"
            style={horiz ? { left: `calc(${pos} - 3px)`, top: at - 4 } : { top: `calc(${pos} - 3px)`, left: at - 4 }}>
            <path d={d} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="square" />
          </svg>
        );
      })}
    </>
  );
}

function Horizontal({ stations, lengthKm, trains, byStation, stale }: ViewProps) {
  const geometry: TrainGeometry = { orientation: "horizontal", lengthKm, inset: H.inset, laneFwd: H.trackA, laneBack: H.trackB, track: (H.trackA + H.trackB) / 2 };
  const rows = Math.max(1, ...stations.map((s) => STATION_KINDS.filter((k) => byStation.get(s.id)?.[k]).length));
  const height = H.assets + rows * H.row + 4;
  // name cells and platforms never wider than the closest station spacing allows
  const minGapFrac = stations.slice(1).reduce((m, s, i) => Math.min(m, (s.km - stations[i].km) / lengthKm), 1);
  const cell = (max: number) => `min(${max}px, calc((100% - ${2 * H.inset}px) * ${minGapFrac.toFixed(5)} - 12px))`;
  return (
    <div className="relative" style={{ height }} data-orientation="horizontal" data-stale={stale || undefined}>
      <div className="absolute left-0 top-0 h-full" style={{ width: H.gutter }} aria-hidden>
        <Toward y={H.trackA} name={toward(stations.at(-1))} />
        <Toward y={H.trackB} name={toward(stations[0])} />
      </div>

      <div className="absolute inset-y-0 right-0" style={{ left: H.gutter }}>
        {[H.trackA, H.trackB].map((y) => (
          <div key={y} className="absolute bg-track" style={{ top: y - TRACK / 2, height: TRACK, left: 0, right: 0 }} aria-hidden />
        ))}
        <Chevrons stations={stations} lengthKm={lengthKm} inset={H.inset} horiz at={H.trackA} forward />
        <Chevrons stations={stations} lengthKm={lengthKm} inset={H.inset} horiz at={H.trackB} forward={false} />

        {stations.map((s) => {
          const x = along(s.km, lengthKm, H.inset);
          const group = byStation.get(s.id) ?? {};
          const present = STATION_KINDS.filter((k) => group[k]);
          return (
            <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={present.length ? `${s.name} station` : `${s.name}: no assets`}>
              {/* island platform: fills the gap between the two tracks */}
              <div className="absolute -translate-x-1/2 bg-platform" style={{ left: x, width: cell(112), top: H.trackA + TRACK / 2 + 3, height: H.trackB - H.trackA - TRACK - 6 }} aria-hidden />
              <div className="absolute top-[14px] flex -translate-x-1/2 justify-center text-center" style={{ left: x, width: cell(150) }}>
                <span className="w-full truncate text-[17px] font-semibold leading-[22px] text-ink">{s.name}</span>
              </div>
              <div className="absolute flex -translate-x-1/2 justify-center gap-1 whitespace-nowrap text-body text-ink-2" style={{ left: x, top: H.code }}>
                <span className="font-semibold text-ink">{s.id}</span>
                <span>· {s.km.toFixed(1)} km</span>
              </div>
              {present.length > 0 && (
                <>
                  <div className="absolute w-px bg-platform-edge" style={{ left: x, top: H.code + 22, height: H.assets - H.code - 22 + (present.length - 1) * H.row + 12 }} aria-hidden />
                  {present.map((k, i) => (
                    <div key={k} className="absolute flex items-center" style={{ left: `calc(${x} - 0.5px)`, top: H.assets + i * H.row }}>
                      <span className="h-px w-3 bg-platform-edge" aria-hidden />
                      <AssetGlyph asset={group[k]!} kind={k as Exclude<AssetKind, "train">} stale={stale} />
                    </div>
                  ))}
                </>
              )}
            </div>
          );
        })}

        <TrainLayer trains={trains} geometry={geometry} stale={stale} />
      </div>
    </div>
  );
}

function Toward({ y, name, x = 0, width, align = "left" }: { y: number; name: string; x?: number; width?: number; align?: "left" | "right" }) {
  return (
    <span data-testid="toward" className={`absolute -translate-y-1/2 text-body leading-[18px] text-ink-2 ${align === "right" ? "text-right" : ""}`} style={{ top: y, left: x, width }}>
      to <span className="text-ink">{name}</span>
    </span>
  );
}

function Vertical({ stations, lengthKm, trains, byStation, stale }: ViewProps) {
  // schematic: stations spaced by what they hold, not by km (ruling 7 after taste test 2), so km is in each
  // station's label; each gap fits the station's name line and its asset rows
  const need = (st: LineStation) => 40 + STATION_KINDS.filter((k) => byStation.get(st.id)?.[k]).length * 28 + 20;
  const gaps = stations.slice(0, -1).map((st) => Math.max(V.minGap, need(st)));
  const cum = gaps.reduce<number[]>((acc, g) => [...acc, acc[acc.length - 1] + g], [0]);
  const span = Math.max(1, cum[cum.length - 1]);
  const even = stations.map((s, i) => ({ ...s, km: (cum[i] / span) * lengthKm }));
  const height = 2 * V.inset + span + V.infoBelow;
  const xA = V.labelW + 10;
  const xB = xA + V.gap;
  const geometry: TrainGeometry = { orientation: "vertical", lengthKm, inset: V.inset, laneFwd: xA, laneBack: xB, track: (xA + xB) / 2 };
  const infoLeft = xB + V.labelW + 10;
  // trains keep their real km, mapped onto the even schematic between their neighbouring stations
  const mapKm = (km: number) => {
    const i = stations.findIndex((s, j) => j < stations.length - 1 && km >= s.km && km <= stations[j + 1].km);
    if (i < 0) return km <= 0 ? 0 : lengthKm;
    const a = stations[i], b = stations[i + 1];
    const f = b.km > a.km ? (km - a.km) / (b.km - a.km) : 0;
    return even[i].km + f * (even[i + 1].km - even[i].km);
  };
  const shownTrains = trains.map((t) => (t.pos_km === undefined ? t : { ...t, pos_km: mapKm(t.pos_km), speed_kmh: t.speed_kmh }));
  return (
    <div className="relative" style={{ height }} data-orientation="vertical" data-stale={stale || undefined}>
      {[xA, xB].map((x) => (
        <div key={x} className="absolute bg-track" style={{ left: x - 2.5, width: 5, top: 24, bottom: 0 }} aria-hidden />
      ))}
      <div className="absolute inset-x-0 top-0" style={{ height: height - V.infoBelow }}>
        <Chevrons stations={even} lengthKm={lengthKm} inset={V.inset} horiz={false} at={xA} forward />
        <Chevrons stations={even} lengthKm={lengthKm} inset={V.inset} horiz={false} at={xB} forward={false} />
      </div>
      <div aria-hidden>
        <Toward y={10} name={toward(stations.at(-1))} width={V.labelW} align="right" />
        <Toward y={10} name={toward(stations[0])} x={xB + 12} width={V.labelW + 60} />
      </div>
      {even.map((s) => {
        const y = `calc(${V.inset}px + ${span}px * ${(s.km / lengthKm).toFixed(5)})`;
        const group = byStation.get(s.id) ?? {};
        const real = stations.find((x) => x.id === s.id)!;
        return (
          <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={STATION_KINDS.every((k) => !group[k]) ? `${s.name}: no assets` : `${s.name} station`}>
            <div className="absolute -translate-y-1/2 bg-platform" style={{ left: xA + 5, width: V.gap - 10, top: y, height: 40 }} aria-hidden />
            <div className="absolute right-0 -translate-y-[11px]" style={{ left: infoLeft, top: y }}>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="truncate text-[17px] font-semibold leading-[22px] text-ink">{s.name}</span>
                <span className="whitespace-nowrap text-body text-ink-2"><span className="font-semibold text-ink">{s.id}</span> · {real.km.toFixed(1)} km</span>
              </div>
              <div className="mt-1 flex flex-col items-start gap-0.5">
                {STATION_KINDS.map((k) => (group[k] ? <AssetGlyph key={k} asset={group[k]} kind={k as Exclude<AssetKind, "train">} stale={stale} compact /> : null))}
              </div>
            </div>
          </div>
        );
      })}
      <div className="absolute inset-x-0 top-0" style={{ height: height - V.infoBelow }}>
        <TrainLayer trains={shownTrains} geometry={geometry} stale={stale} compact />
      </div>
    </div>
  );
}

function AssetGlyph({ asset, kind, stale = false, compact = false }: { asset: AssetView; kind: Exclude<AssetKind, "train">; stale?: boolean; compact?: boolean }) {
  const KindIcon = KIND_ICON[kind];
  const live = assetStatus(asset.state);
  // stale: the state word only, neutral; never a safe claim on last-known data
  const status = stale ? "unknown" : live;
  const label = stale ? assetLabel(asset.state).split(" · ")[0] : assetLabel(asset.state);
  const floor = kind === "elevator" && asset.floor !== undefined ? <span data-testid={`floor-${asset.id}`} className="shrink-0 text-ink-2">floor {asset.floor}</span> : null;
  // v2: an open-stroke glyph of the asset itself; the glyph takes the state colour (amber acting, ink held safe,
  // amber fault), the word is always in ink, the ID in ink-2. Normal: the glyph and ID only, quiet.
  const glyphCls = status === "decision" || status === "fault" || status === "degraded" ? "text-[#fbb315]" : status === "safe" ? "text-ink" : "text-ink-2";
  return (
    <div
      data-testid={`asset-${asset.id}`}
      data-status={status}
      title={`${KIND_LABEL[kind]} ${asset.id} · ${label}${stale ? " (last known)" : ""}`}
      className={`flex h-[26px] items-center gap-2 whitespace-nowrap pl-1.5 text-[15px] ${stale ? "stale-hatch" : ""}`}
    >
      <KindIcon size={18} weight={iconWeight(18)} className={`shrink-0 ${glyphCls}`} aria-label={KIND_LABEL[kind]} />
      {status === "normal" ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span className="font-semibold text-ink">{label}</span>
      )}
      {floor}
      {/* phones: an acting asset's ID moves to its title, so the row fits beside the track */}
      <span className={compact && status !== "normal" ? "sr-only" : "text-ink-2"}>{asset.id}</span>
    </div>
  );
}
