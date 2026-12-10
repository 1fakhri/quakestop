// W3: warning time against distance, for every scored stop-labelled event a run stopped. All numbers are computed
// from the run's results and the corpus manifest; nothing here is a constant from the README.
// x: the epicentral distance of the site station (the first-listed station: where the label's strong shaking, and so
//    the warning time, is measured; for "epicentral"-mode events the protected site is the epicentre itself).
// y: warning_s = strong shaking at the site - the level-2 decision (statusd budget). <= 0: the blind zone.
import type { CorpusEvent, ValidationRunView } from "./types";

export interface WarnPoint {
  event_id: string;
  dist_km: number;
  warning_s: number;
  site_mode?: "fixed" | "epicentral";
  station?: string;
}

/** Fewer scored stops than this: the chart shows its empty state rather than a line through two dots. */
export const MIN_WARN_POINTS = 3;

/** Stop-labelled events the run stopped, with a warning time and a known site-station distance. */
export function warningPoints(run: ValidationRunView | undefined, corpus: CorpusEvent[]): WarnPoint[] {
  if (!run) return [];
  const meta = new Map(corpus.map((c) => [c.id, c]));
  const out: WarnPoint[] = [];
  for (const r of run.results) {
    if (r.expected !== "stop" || r.got !== "stop" || typeof r.warning_s !== "number" || !Number.isFinite(r.warning_s)) continue;
    const m = meta.get(r.event_id);
    const d = m?.site_station_km;
    if (typeof d !== "number" || !Number.isFinite(d)) continue;
    out.push({ event_id: r.event_id, dist_km: d, warning_s: r.warning_s, site_mode: m?.site_mode, station: m?.site_station });
  }
  return out.sort((a, b) => a.dist_km - b.dist_km || a.event_id.localeCompare(b.event_id));
}

/** Median (mean of the two middle values for an even count). */
export function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** "−0.9 s" / "+2.3 s": signed, one decimal (warning times are measured from 100 ms packets). */
export function fmtWarn(s: number, digits = 1): string {
  const r = Number(s.toFixed(digits));
  return `${r < 0 ? "−" : r > 0 ? "+" : ""}${Math.abs(r).toFixed(digits)} s`;
}

export interface WarnHeadline {
  n: number;
  median: number;
  /** points with warning > 0 */
  warned: number;
  /** the farthest distance that still had no warning (the blind zone's observed edge); undefined: every stop warned */
  edgeKm?: number;
  /** the stops beyond that edge: all of them warned, by construction */
  beyond?: { n: number; median: number };
  text: string;
}

export function warningHeadline(points: WarnPoint[]): WarnHeadline | null {
  if (points.length < MIN_WARN_POINTS) return null;
  const n = points.length;
  const med = median(points.map((p) => p.warning_s))!;
  const warned = points.filter((p) => p.warning_s > 0).length;
  const blind = points.filter((p) => p.warning_s <= 0);
  const stops = `${n} scored stops`;
  if (blind.length === 0) return { n, median: med, warned, text: `All ${stops} warned before strong shaking; median ${fmtWarn(med)}` };
  const edgeKm = Math.max(...blind.map((p) => p.dist_km));
  const far = points.filter((p) => p.dist_km > edgeKm);
  const lead = `Median warning ${fmtWarn(med)} over ${stops}`;
  if (warned === 0) return { n, median: med, warned, edgeKm, text: `${lead}; none warned before strong shaking` };
  if (far.length === 0) return { n, median: med, warned, edgeKm, text: `${lead}; ${warned} warned, but the farthest (${edgeKm.toFixed(1)} km) did not` };
  const fm = median(far.map((p) => p.warning_s))!;
  return {
    n, median: med, warned, edgeKm, beyond: { n: far.length, median: fm },
    text: `${lead}; beyond ${edgeKm.toFixed(1)} km, ${far.length} of ${far.length} warned (median ${fmtWarn(fm)})`,
  };
}

/** Round axis bounds and ticks for a span (inclusive). */
export function niceTicks(lo: number, hi: number, target = 5): { lo: number; hi: number; ticks: number[] } {
  const span = Math.max(1e-9, hi - lo);
  const raw = span / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
  const a = Math.floor(lo / step) * step;
  const b = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = a; v <= b + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
  return { lo: a, hi: b, ticks };
}
