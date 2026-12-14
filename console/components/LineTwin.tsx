"use client";
// Line twin (v2): a rail schematic of one metro line. Two running tracks (one per direction, chevrons for the
// direction of travel), an island platform per station filling the gap between them (touching both, a lighter
// platform-edge line along each track side), trains as glyphs on their track (TrainLayer), and each station's assets
// (lift, escalator, platform doors) as one compact row of open-stroke glyphs + state word under its label.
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

// horizontal geometry (px; ruling 1 after UI review 5): station names (19 px) above, the two running tracks (7 px,
// a 64 px gap between them that the island platforms fill exactly), station code + km under the lower track, then
// each station's assets as one row, then the legend
const TRACK = 7;
const GAP = 64;
const H = { gutter: 116, inset: 72, name: 10, trackA: 100, trackB: 100 + TRACK + GAP, code: 206, assets: 244, legend: 298, height: 324 };
// vertical geometry (px): words for the left train | left track | platform | right track | words | station info
const V = { inset: 40, labelW: 72, gap: 40, minGap: 84, infoBelow: 8, track: 5 };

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
  const geometry: TrainGeometry = { orientation: "horizontal", lengthKm, inset: H.inset, laneFwd: H.trackA, laneBack: H.trackB, track: (H.trackA + H.trackB) / 2, trackW: TRACK };
  // name cells and platforms never wider than the closest station spacing allows
  const minGapFrac = stations.slice(1).reduce((m, s, i) => Math.min(m, (s.km - stations[i].km) / lengthKm), 1);
  const cell = (max: number) => `min(${max}px, calc((100% - ${2 * H.inset}px) * ${minGapFrac.toFixed(5)} - 12px))`;
  const anyAssets = stations.some((s) => STATION_KINDS.some((k) => byStation.get(s.id)?.[k]));
  const height = anyAssets ? H.height : H.height - (H.legend - H.assets);
  const platTop = H.trackA + TRACK / 2;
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
              {/* island platform: fills the gap between the two tracks exactly, touching both; a 2 px platform-edge
                  line along each track side is the rail-drawing finish (no outline box, no gradient) */}
              <div className="absolute -translate-x-1/2 bg-platform" style={{ left: x, width: cell(112), top: platTop, height: GAP }} aria-hidden>
                <span className="absolute inset-x-0 top-[3px] h-[2px] bg-platform-edge" />
                <span className="absolute inset-x-0 bottom-[3px] h-[2px] bg-platform-edge" />
              </div>
              <div className="absolute flex -translate-x-1/2 justify-center text-center" style={{ left: x, top: H.name, width: cell(170) }}>
                <span className="w-full truncate text-[19px] font-semibold leading-[26px] text-ink">{s.name}</span>
              </div>
              <div className="absolute flex -translate-x-1/2 justify-center gap-1 whitespace-nowrap text-[16px] leading-[22px] text-ink-2" style={{ left: x, top: H.code }}>
                <span className="font-semibold text-ink">{s.id}</span>
                <span>· {s.km.toFixed(1)} km</span>
              </div>
              {present.length > 0 && (
                <div className="absolute flex -translate-x-1/2 items-center gap-5" style={{ left: x, top: H.assets }}>
                  {present.map((k) => (
                    <AssetGlyph key={k} asset={group[k]!} kind={k as Exclude<AssetKind, "train">} stale={stale} />
                  ))}
                </div>
              )}
            </div>
          );
        })}

        <TrainLayer trains={trains} geometry={geometry} stale={stale} />
      </div>
      {anyAssets && <Legend top={H.legend} left={H.gutter} />}
    </div>
  );
}

/** The state vocabulary, stated once under the mimic (v2 tokens: "stated in the Line legend"); shape + word. */
function Legend({ top, left }: { top: number; left: number }) {
  const item = "flex items-center gap-2 whitespace-nowrap";
  const body = (cls: string, blunt = false) => (
    <span aria-hidden className={`inline-block h-3 w-7 ${cls}`} style={blunt ? undefined : { clipPath: "polygon(0 0, calc(100% - 5px) 0, 100% 50%, calc(100% - 5px) 100%, 0 100%)" }} />
  );
  return (
    <ul aria-label="Legend" className="absolute right-0 flex flex-wrap items-center gap-x-7 gap-y-1 text-body text-ink-2" style={{ top, left: left + H.inset }}>
      <li className={item}>{body("bg-train")}Running</li>
      <li className={item}>{body("bg-[#fbb315]")}Acting on a command</li>
      <li className={item}>
        <span aria-hidden className="flex items-center gap-1">{body("bg-ink-2", true)}<span className="inline-block h-4 w-[3px] bg-ink" /></span>
        Held in its safe state
      </li>
      <li className={item}><span aria-hidden className="inline-block h-4 w-[3px] bg-[#ff5a52]" />Stop commanded</li>
      <li className={item}>{body("stale-hatch border border-ink-2", true)}No data</li>
    </ul>
  );
}

function Toward({ y, name, x = 0, width, align = "left", arrow }: { y: number; name: string; x?: number; width?: number; align?: "left" | "right"; arrow?: "up" | "down" }) {
  // phones: "↓ Ridgeway" / "↑ Harbour", never wrapped (UI review 5 #33)
  return (
    <span data-testid="toward" className={`absolute -translate-y-1/2 whitespace-nowrap text-body leading-[18px] text-ink-2 ${align === "right" ? "text-right" : ""}`} style={{ top: y, left: x, width }}>
      {arrow ? <span aria-hidden>{arrow === "up" ? "↑" : "↓"}</span> : "to"} <span className="text-ink">{name}</span>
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
  const geometry: TrainGeometry = { orientation: "vertical", lengthKm, inset: V.inset, laneFwd: xA, laneBack: xB, track: (xA + xB) / 2, trackW: V.track };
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
        <div key={x} className="absolute bg-track" style={{ left: x - V.track / 2, width: V.track, top: 24, bottom: 0 }} aria-hidden />
      ))}
      <div className="absolute inset-x-0 top-0" style={{ height: height - V.infoBelow }}>
        <Chevrons stations={even} lengthKm={lengthKm} inset={V.inset} horiz={false} at={xA} forward />
        <Chevrons stations={even} lengthKm={lengthKm} inset={V.inset} horiz={false} at={xB} forward={false} />
      </div>
      <div aria-hidden>
        <Toward y={10} name={toward(stations.at(-1))} x={xA - V.labelW - 4} width={V.labelW} align="right" arrow="down" />
        <Toward y={10} name={toward(stations[0])} x={xB - 4} width={V.labelW + 60} arrow="up" />
      </div>
      {even.map((s) => {
        const y = `calc(${V.inset}px + ${span}px * ${(s.km / lengthKm).toFixed(5)})`;
        const group = byStation.get(s.id) ?? {};
        const real = stations.find((x) => x.id === s.id)!;
        return (
          <div key={s.id} data-testid={`station-${s.id}`} role="group" aria-label={STATION_KINDS.every((k) => !group[k]) ? `${s.name}: no assets` : `${s.name} station`}>
            {/* island platform: fills the gap between the tracks exactly, a platform-edge line along each track */}
            <div className="absolute -translate-y-1/2 bg-platform" style={{ left: xA + V.track / 2, width: V.gap - V.track, top: y, height: 40 }} aria-hidden>
              <span className="absolute inset-y-0 left-[3px] w-[2px] bg-platform-edge" />
              <span className="absolute inset-y-0 right-[3px] w-[2px] bg-platform-edge" />
            </div>
            <div className="absolute right-0 -translate-y-[11px] pr-[2px]" style={{ left: infoLeft, top: y }}>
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
  const floor = kind === "elevator" && asset.floor !== undefined ? (
    <span data-testid={`floor-${asset.id}`} className={`shrink-0 text-ink-2 ${compact ? "basis-full pl-[28px]" : ""}`}>floor {asset.floor}</span>
  ) : null;
  // v2: an open-stroke glyph of the asset itself; the glyph takes the state colour (amber acting or faulted, ink held
  // safe), the word is always in ink. Normal: the glyph only, quiet. The asset's ID is in its accessible name only
  // (ruling 1 after UI review 5: one compact row of glyph + state word per station).
  const glyphCls = status === "decision" || status === "fault" || status === "degraded" ? "text-[#fbb315]" : status === "safe" ? "text-ink" : "text-ink-2";
  return (
    <div
      data-testid={`asset-${asset.id}`}
      data-status={status}
      title={`${KIND_LABEL[kind]} ${asset.id} · ${label}${stale ? " (last known)" : ""}`}
      className={`flex items-center gap-x-2 ${compact ? "min-h-[26px] flex-wrap text-[15px]" : "h-[28px] whitespace-nowrap text-[16px]"} ${stale ? "stale-hatch" : ""}`}
    >
      <KindIcon size={20} weight={iconWeight(20)} className={`shrink-0 ${glyphCls}`} aria-label={KIND_LABEL[kind]} />
      {status === "normal" ? <span className="sr-only">{label}</span> : <span className="font-semibold text-ink">{label}</span>}
      {floor}
      <span className="sr-only">{asset.id}</span>
    </div>
  );
}
