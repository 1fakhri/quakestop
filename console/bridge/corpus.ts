// Reads corpus recordings (QSR1) for event review. Read-only; inputs validated by the caller.
import { existsSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** QSR1 header: <4s8s8sHIQI little endian (magic, net, sta, rate_hz, n_samples, t0_ns, link_delay_ms). */
export const QSR_HEADER = 38;
export const CORPUS_ID_RE = /^[a-z0-9_-]{1,64}$/;
export const STATION_RE = /^[A-Z0-9]{1,8}\.[A-Z0-9]{1,8}$/;

export interface ZTrace {
  net: string;
  sta: string;
  rate_hz: number; // output rate (50)
  t0_ns: string;
  link_delay_ms: number;
  z: Float32Array; // NaN marks an injected gap
}

export class QsrError extends Error {}

const cstr = (b: Buffer) => {
  const i = b.indexOf(0);
  return b.subarray(0, i < 0 ? b.length : i).toString("latin1");
};

/** Z component decimated 100 -> 50 Hz by averaging sample pairs (a 2-tap low-pass, display only). */
export function readQsrZ50(path: string): ZTrace {
  return parseQsrZ50(readFileSync(path));
}

export function parseQsrZ50(raw: Buffer): ZTrace {
  if (raw.length < QSR_HEADER || raw.toString("latin1", 0, 4) !== "QSR1") throw new QsrError("not a QSR1 file");
  const rate = raw.readUInt16LE(20);
  const n = raw.readUInt32LE(22);
  if (rate !== 100) throw new QsrError(`unexpected rate ${rate}`);
  if (raw.length < QSR_HEADER + n * 12) throw new QsrError("truncated QSR1 file");
  const out = new Float32Array(Math.floor(n / 2));
  for (let i = 0; i < out.length; i++) {
    const a = raw.readFloatLE(QSR_HEADER + 2 * i * 12);
    const b = raw.readFloatLE(QSR_HEADER + (2 * i + 1) * 12);
    out[i] = (a + b) / 2;
  }
  return {
    net: cstr(raw.subarray(4, 12)),
    sta: cstr(raw.subarray(12, 20)),
    rate_hz: 50,
    t0_ns: raw.readBigUInt64LE(26).toString(),
    link_delay_ms: raw.readUInt32LE(34),
    z: out,
  };
}

/**
 * L3: the waves routes read traces asynchronously and keep the rounded result in a small cache keyed by path,
 * size and mtime, so repeated Event review loads don't re-read and re-decimate the same files.
 */
export interface CachedTrace extends Omit<ZTrace, "z"> {
  n: number;
  z: (number | null)[];
}
const TRACE_CACHE_MAX = 48;
const traceCache = new Map<string, { key: string; t: CachedTrace }>();
export async function readTraceCached(path: string): Promise<CachedTrace> {
  const st = await stat(path);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = traceCache.get(path);
  if (hit && hit.key === key) {
    traceCache.delete(path); // LRU: move to the end
    traceCache.set(path, hit);
    return hit.t;
  }
  const z = parseQsrZ50(await readFile(path));
  const t: CachedTrace = { net: z.net, sta: z.sta, rate_hz: z.rate_hz, t0_ns: z.t0_ns, link_delay_ms: z.link_delay_ms, n: z.z.length, z: roundTrace(z.z) };
  traceCache.set(path, { key, t });
  while (traceCache.size > TRACE_CACHE_MAX) traceCache.delete(traceCache.keys().next().value!);
  return t;
}

/**
 * Path of `<corpusDir>/out/<corpusId>/<station>.qsr` (or under `out/hero/`), or undefined.
 * Both parts must already match CORPUS_ID_RE / STATION_RE, so no separator can reach `join`.
 */
export function findQsr(corpusDir: string, corpusId: string, station: string): string | undefined {
  if (!CORPUS_ID_RE.test(corpusId) || !STATION_RE.test(station)) return undefined;
  for (const p of [join(corpusDir, "out", corpusId, `${station}.qsr`), join(corpusDir, "out", "hero", corpusId, `${station}.qsr`)]) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** JSON-friendly numbers: 6 significant digits, NaN -> null. */
export function roundTrace(z: Float32Array): (number | null)[] {
  const out: (number | null)[] = new Array(z.length);
  for (let i = 0; i < z.length; i++) out[i] = Number.isFinite(z[i]) ? Number(z[i].toPrecision(6)) : null;
  return out;
}

export interface CorpusEntry {
  id: string;
  mag?: number;
  origin_time?: string;
  site?: string;
  class?: string;
  expected?: "stop" | "no_stop";
  stations: string[];
  data_centre?: string;
  /** seismic networks of the recording stations, e.g. "BK,NC" */
  networks?: string;
  /** epicentre -> protected site, great-circle km (absent for injected glitches) */
  dist_km?: number;
  /** recording length (n_samples at 100 Hz): a replay runs this long at 1x */
  duration_s?: number;
  /** observed intensity at the site (the label's basis) */
  site_mmi?: number;
  /** "epicentral": the protected site is placed at the epicentre (distance ~0 by construction) */
  site_mode?: "fixed" | "epicentral";
  /** the site station (first-listed, where the label's shaking is measured): epicentral distance, km */
  site_station?: string;
  site_station_km?: number;
  /** epicentre place name from the issuing catalogue (`out/places.json`, P1); absent: the title falls back */
  place?: string;
  place_source_url?: string;
  place_retrieved?: string;
  /** magnitude type ("Mw"), from the manifest's mag_type or stated beside the same value in its catalog note */
  mag_type?: string;
  /** the catalogue the magnitude comes from (manifest `catalog`: "SCEDC", or the source named in a manual note) */
  mag_catalog?: string;
}

const MAG_TYPE_RE = /^M[a-zA-Z]{1,3}$/;
const CATALOG_RE = /^[A-Z][A-Za-z0-9-]{1,15}$/;

/**
 * Magnitude type and catalogue of a manifest event, only as the manifest states them (UI gate 2, N10: never retyped
 * from memory). The type comes from `mag_type`, or from the catalog note when it names a type beside this event's
 * own magnitude ("… Mw 5.49 …"); the catalogue is `catalog` when it is a name, or the first name in its parentheses.
 */
export function magMeta(e: { mag?: unknown; mag_type?: unknown; catalog?: unknown }): { mag_type?: string; mag_catalog?: string } {
  const mag = num(e.mag);
  const cat = typeof e.catalog === "string" && e.catalog.length <= 256 ? e.catalog : undefined;
  let type = typeof e.mag_type === "string" && MAG_TYPE_RE.test(e.mag_type) ? e.mag_type : undefined;
  if (!type && cat && mag !== undefined) {
    for (const m of cat.matchAll(/\b(M[a-zA-Z]{1,3})\s+(\d+(?:\.\d+)?)\b/g)) {
      if (MAG_TYPE_RE.test(m[1]) && Math.abs(Number(m[2]) - mag) < 0.005) {
        type = m[1];
        break;
      }
    }
  }
  const catalog = cat && CATALOG_RE.test(cat) ? cat : cat ? /\(([A-Z][A-Za-z0-9-]{1,15})\b/.exec(cat)?.[1] : undefined;
  return { ...(type ? { mag_type: type } : {}), ...(catalog ? { mag_catalog: catalog } : {}) };
}

const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);

/** Great-circle distance, km (haversine, R = 6371 km). */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Manifest events from `out/hero/manifest.json` then `out/manifest.json` (hero first, deduped, ids validated). */
function manifestEvents(corpusDir: string): any[] {
  const out = new Map<string, any>();
  for (const rel of [["out", "hero", "manifest.json"], ["out", "manifest.json"]]) {
    const p = join(corpusDir, ...rel);
    if (!existsSync(p)) continue;
    let m: any;
    try {
      m = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      continue;
    }
    for (const e of Array.isArray(m?.events) ? m.events : []) {
      const id = e?.event_id;
      if (typeof id !== "string" || !CORPUS_ID_RE.test(id) || out.has(id)) continue;
      out.set(id, e);
    }
  }
  return [...out.values()];
}

export interface PlaceEntry {
  place: string;
  source_url: string;
  retrieved?: string;
}

const PLACE_RE = /^[^\u0000-\u001f\u007f]{1,96}$/;
/** KL-4: C1 controls and bidi / format characters (display spoofing of a third-party label), also in the untrimmed value */
const PLACE_REFUSED_RE = /[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/**
 * `out/places.json` ({event_id: {place, source_url, retrieved}}, written by corpus/quakestop_corpus/places.py).
 * Entries that are not a printable place of at most 96 characters with an https source are dropped, so a title
 * falls back to the magnitude and site rather than show something unchecked. A missing or broken file: no places.
 */
export function loadPlaces(corpusDir: string): Map<string, PlaceEntry> {
  const out = new Map<string, PlaceEntry>();
  const p = join(corpusDir, "out", "places.json");
  if (!existsSync(p)) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return out;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  for (const [id, v] of Object.entries(doc as Record<string, any>)) {
    if (!CORPUS_ID_RE.test(id) || !v || typeof v !== "object") continue;
    const place = typeof v.place === "string" ? v.place.trim() : "";
    const url = typeof v.source_url === "string" && v.source_url.length <= 1024 && /^https:\/\//.test(v.source_url) ? v.source_url : undefined;
    if (!PLACE_RE.test(place) || PLACE_REFUSED_RE.test(v.place) || !url) continue;
    out.set(id, { place, source_url: url, retrieved: typeof v.retrieved === "string" && v.retrieved.length <= 32 ? v.retrieved : undefined });
  }
  return out;
}

function entryOf(e: any, places?: Map<string, PlaceEntry>): CorpusEntry {
  const stations: string[] = Array.isArray(e.stations) ? e.stations.map((s: any) => `${s?.net}.${s?.sta}`).filter((s: string) => STATION_RE.test(s)) : [];
  const nets = [...new Set(stations.map((s) => s.split(".")[0]))].sort().join(",");
  const lat = num(e.lat), lon = num(e.lon), slat = num(e.site?.lat), slon = num(e.site?.lon);
  const n = num(e.n_samples);
  const st0 = Array.isArray(e.stations) ? e.stations[0] : undefined;
  const st0Id = st0 ? `${st0?.net}.${st0?.sta}` : "";
  const place = places?.get(e.event_id);
  return {
    id: e.event_id,
    mag: num(e.mag),
    origin_time: typeof e.origin_time === "string" ? e.origin_time : undefined,
    site: typeof e.site?.name === "string" ? e.site.name : undefined,
    class: typeof e.class === "string" ? e.class : undefined,
    expected: e.expected === "stop" || e.expected === "no_stop" ? e.expected : undefined,
    stations,
    data_centre: typeof e.data_centre === "string" ? e.data_centre : undefined,
    networks: typeof e.networks === "string" && /^[A-Z0-9,]{1,64}$/.test(e.networks) ? e.networks : nets || undefined,
    dist_km: lat !== undefined && lon !== undefined && slat !== undefined && slon !== undefined ? Math.round(haversineKm(lat, lon, slat, slon) * 10) / 10 : undefined,
    duration_s: n !== undefined && n > 0 ? n / 100 : undefined,
    site_mmi: num(e.site_mmi),
    site_mode: e.site_mode === "fixed" || e.site_mode === "epicentral" ? e.site_mode : undefined,
    site_station: STATION_RE.test(st0Id) ? st0Id : undefined,
    site_station_km: STATION_RE.test(st0Id) ? num(st0?.dist_km) : undefined,
    ...(place ? { place: place.place, place_source_url: place.source_url, place_retrieved: place.retrieved } : {}),
    ...magMeta(e),
  };
}

export interface StationCitation {
  station: string;
  net: string;
  sta: string;
  dist_km?: number;
  /** station -> protected site, km (manifest `site_dist_km`) */
  site_dist_km?: number;
  source_url?: string;
  licence?: string;
  retrieved?: string;
}

/** One manifest event with each station's source citation (for Event review), or undefined. */
export function corpusDetail(corpusDir: string, corpusId: string): (CorpusEntry & { citations: StationCitation[] }) | undefined {
  if (!CORPUS_ID_RE.test(corpusId)) return undefined;
  const e = manifestEvents(corpusDir).find((x) => x.event_id === corpusId);
  if (!e) return undefined;
  const str = (x: unknown, max = 512) => (typeof x === "string" && x.length <= max ? x : undefined);
  const citations: StationCitation[] = [];
  for (const s of Array.isArray(e.stations) ? e.stations : []) {
    const station = `${s?.net}.${s?.sta}`;
    if (!STATION_RE.test(station) || citations.some((c) => c.station === station)) continue;
    const url = str(s.source_url, 1024);
    citations.push({
      station, net: s.net, sta: s.sta, dist_km: num(s.dist_km), site_dist_km: num(s.site_dist_km),
      source_url: url && /^https:\/\//.test(url) ? url : undefined,
      licence: str(s.licence), retrieved: str(s.retrieved, 32),
    });
  }
  return { ...entryOf(e, loadPlaces(corpusDir)), citations };
}

/** Replayable events from `out/manifest.json` and `out/hero/manifest.json` (hero first, deduped by id). */
export function listCorpus(corpusDir: string): CorpusEntry[] {
  const places = loadPlaces(corpusDir);
  return manifestEvents(corpusDir).map((e) => entryOf(e, places));
}
