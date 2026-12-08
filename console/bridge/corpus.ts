// Reads corpus recordings (QSR1) for event review. Read-only; inputs validated by the caller.
import { existsSync, readFileSync } from "node:fs";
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
  const raw = readFileSync(path);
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
}

/** Replayable events from `out/manifest.json` and `out/hero/manifest.json` (hero first, deduped by id). */
export function listCorpus(corpusDir: string): CorpusEntry[] {
  const out = new Map<string, CorpusEntry>();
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
      out.set(id, {
        id,
        mag: typeof e.mag === "number" ? e.mag : undefined,
        origin_time: typeof e.origin_time === "string" ? e.origin_time : undefined,
        site: typeof e.site?.name === "string" ? e.site.name : undefined,
        class: typeof e.class === "string" ? e.class : undefined,
        expected: e.expected === "stop" || e.expected === "no_stop" ? e.expected : undefined,
        stations: Array.isArray(e.stations) ? e.stations.map((s: any) => `${s.net}.${s.sta}`).filter((s: string) => STATION_RE.test(s)) : [],
        data_centre: typeof e.data_centre === "string" ? e.data_centre : undefined,
      });
    }
  }
  return [...out.values()];
}
