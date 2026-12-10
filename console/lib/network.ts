// W2: the seismic network behind one event, as Event review explains it: which stations recorded it, how far each is
// from the protected site (corpus manifest site_dist_km), which ones triggered, and what that meant for the vote.
// Every number is computed from the event record and the manifest.
import type { EventWaves, StoredEvent } from "./types";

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

/** Why a dense-mode event made no decision, when the vote never had enough stations. Scoped to this event: a replay
 *  can open more than one (see siblingEvents). */
export function noVoteReason(net: NetworkView | null, windowS: number): string | undefined {
  if (!net || net.triggered >= net.voteK) return undefined;
  const t = net.triggered;
  const who = net.stations.filter((s) => s.rel !== undefined).map((s) => s.station);
  const only = t === 0 ? "no station triggered" : `only ${who.join(", ")} triggered (${t} of ${net.n} stations)`;
  return `In this event ${only}, and the vote needs ${net.voteK} within ${windowS} s, so the detector never voted.`;
}

export interface SiblingEvent {
  id: string;
  /** its first triggering station(s) */
  stations: string[];
  /** its first trigger, s after the origin (when this event's wave_s is known), else s after this event's first trigger */
  t_s: number;
  fromOrigin: boolean;
  level: number;
}

const nsOf = (v: unknown): bigint | undefined => {
  try {
    if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return BigInt(Math.round(v));
  } catch {
    /* not a time */
  }
  return undefined;
};
const firstPick = (e: StoredEvent): { t: bigint; stations: string[] } | undefined => {
  const ps = (Array.isArray(e.picks) ? e.picks : []).map((p) => ({ st: p?.station, t: nsOf(p?.t) })).filter((p): p is { st: string; t: bigint } => typeof p.st === "string" && p.t !== undefined);
  if (!ps.length) return undefined;
  const t = ps.reduce((m, p) => (p.t < m ? p.t : m), ps[0].t);
  return { t, stations: [...new Set(ps.map((p) => p.st))] };
};

/**
 * Other events the same replay of this recording opened (the detector closes an event and opens a new one for a
 * later, separate trigger): same corpus id, first trigger within the recording's length of this one's. Sorted by time.
 */
export function siblingEvents(ev: StoredEvent, events: StoredEvent[], durationS: number | undefined): SiblingEvent[] {
  if (!ev.corpus_id) return [];
  const me = firstPick(ev);
  if (!me) return [];
  const span = BigInt(Math.round((durationS && durationS > 0 ? durationS : 150) * 1e9));
  const wave = typeof ev.budget?.wave_s === "number" && Number.isFinite(ev.budget.wave_s) ? ev.budget.wave_s : undefined;
  const out: SiblingEvent[] = [];
  for (const o of events) {
    if (o.id === ev.id || o.corpus_id !== ev.corpus_id || !!o.dev_fixture !== !!ev.dev_fixture) continue;
    const f = firstPick(o);
    if (!f) continue;
    const d = f.t - me.t;
    if (d <= -span || d >= span) continue;
    const rel = Number(d) / 1e9;
    out.push({ id: o.id, stations: f.stations, t_s: wave !== undefined ? rel + wave : rel, fromOrigin: wave !== undefined, level: (o.final_level ?? o.decision?.level ?? 0) as number });
  }
  return out.sort((a, b) => a.t_s - b.t_s);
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

export interface SparseLead {
  /** "No warning possible here: 0 of 3 stations within 50 km of Cianjur. The nearest, GE.BBJI (90.7 km from the site), saw the P wave 14.5 s after origin." */
  lead: string;
  /** "Labelled no-stop for this site (MMI 1.5 at GE.BBJI). A network this sparse cannot protect Cianjur." */
  label?: string;
}

/**
 * N14: the lead for a sparse network (fewer stations near the site than the vote needs), every number computed from
 * the record: the near count, the nearest station and its distance from the site, and when it saw the P wave (its
 * first trigger after the origin, the origin being t − wave_s). Undefined when the network is not sparse.
 */
export function sparseLead(net: NetworkView | null, originRel: number | undefined, w: EventWaves | null | undefined): SparseLead | undefined {
  if (!net || !net.sparse) return undefined;
  const site = w?.site ?? "the site";
  const nearest = net.stations.find((s) => s.site_km !== undefined);
  let lead = `No warning possible here: ${net.near} of ${net.n} stations within ${NEAR_KM} km of ${site}.`;
  if (nearest && nearest.site_km !== undefined) {
    const km = `${nearest.site_km.toFixed(1)} km from the site`;
    const saw =
      nearest.rel !== undefined && originRel !== undefined
        ? `saw the P wave ${(nearest.rel - originRel).toFixed(1)} s after origin`
        : nearest.rel !== undefined
          ? "triggered first"
          : "did not trigger in this event";
    lead += ` The nearest, ${nearest.station} (${km}), ${saw}.`;
  }
  let label: string | undefined;
  if (w?.expected === "no_stop" && typeof w.site_mmi === "number" && w.site_station) {
    label = `Labelled no-stop for this site (MMI ${w.site_mmi.toFixed(1)} at ${w.site_station}). A network this sparse cannot protect ${site}.`;
  }
  return { lead, label };
}

/** The detector lane's trigger count, naming the station when one station made them all: "2 triggers, both GE.BBJI". */
export function triggerCountText(picks: { station: string; rel: number }[]): string {
  const n = picks.length;
  if (n === 0) return "";
  const first = [...picks].sort((a, b) => a.rel - b.rel)[0];
  if (n === 1) return `1 trigger, ${first.station}`;
  const stations = new Set(picks.map((p) => p.station));
  if (stations.size === 1) return `${n} triggers, ${n === 2 ? "both" : "all"} ${first.station}`;
  return `${n} triggers, the first ${first.station}`;
}
