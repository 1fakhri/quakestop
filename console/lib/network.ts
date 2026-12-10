// W2: the seismic network behind one event, as Event review explains it: which stations recorded it, how far each is
// from the protected site (corpus manifest site_dist_km), which ones triggered, and what that meant for the vote.
// Every number is computed from the event record and the manifest.
import type { EventWaves } from "./types";

/** Radius for "stations near the site". 50 km: a P wave covers it in about 8 s at 6 km/s. */
export const NEAR_KM = 50;

export interface NetStation {
  station: string;
  /** station -> protected site, km */
  site_km?: number;
  /** epicentre -> station, km */
  epi_km?: number;
  /** s after the event's first trigger, when this station triggered */
  rel?: number;
}
export interface NetworkView {
  stations: NetStation[];
  n: number;
  triggered: number;
  nearestKm?: number;
  near: number;
  voteK: number;
  /** fewer stations within NEAR_KM of the site than the vote needs */
  sparse: boolean;
}

export function networkOf(waves: EventWaves | null | undefined, picks: { station: string; rel: number }[], voteK: number): NetworkView | null {
  const ws = waves?.stations ?? [];
  if (ws.length === 0) return null;
  const firstRel = new Map<string, number>();
  for (const p of picks) if (!firstRel.has(p.station) || p.rel < firstRel.get(p.station)!) firstRel.set(p.station, p.rel);
  const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  const stations: NetStation[] = ws
    .map((s) => ({ station: s.station, site_km: fin(s.site_dist_km) ? s.site_dist_km : undefined, epi_km: fin(s.dist_km) ? s.dist_km : undefined, rel: firstRel.get(s.station) }))
    .sort((a, b) => (a.site_km ?? Infinity) - (b.site_km ?? Infinity) || a.station.localeCompare(b.station));
  const dists = stations.map((s) => s.site_km).filter(fin);
  const near = dists.filter((d) => d <= NEAR_KM).length;
  return {
    stations,
    n: stations.length,
    triggered: stations.filter((s) => s.rel !== undefined).length,
    nearestKm: dists.length ? Math.min(...dists) : undefined,
    near,
    voteK,
    sparse: dists.length > 0 && near < voteK,
  };
}

/** Why a dense-mode event made no decision, when the vote never had enough stations. */
export function noVoteReason(net: NetworkView | null, windowS: number): string | undefined {
  if (!net || net.triggered >= net.voteK) return undefined;
  const t = net.triggered;
  return `Only ${t} of ${net.n} stations triggered, and the vote needs ${net.voteK} within ${windowS} s, so the detector never voted.`;
}

/**
 * Plain reason for a "no stop" label: the site station's measured shaking. When that station is far from the site,
 * say that the label describes the station, not the site itself.
 */
export function labelReason(w: EventWaves | null | undefined, mmiStop: number): string | undefined {
  if (!w || w.expected !== "no_stop" || typeof w.site_mmi !== "number" || !w.site_station) return undefined;
  const st = w.stations.find((s) => s.station === w.site_station);
  const km = st?.site_dist_km;
  const where = typeof km === "number" && w.site ? ` (${km.toFixed(1)} km from ${w.site})` : "";
  let text = `The label is no stop: the site’s station, ${w.site_station}${where}, recorded shaking of MMI ${w.site_mmi.toFixed(1)}, below the stop threshold of MMI ${mmiStop.toFixed(1)}.`;
  if (typeof km === "number" && km > NEAR_KM && w.site) text += ` That describes shaking at the station, not in ${w.site} itself, which no station in this recording covers.`;
  return text;
}
