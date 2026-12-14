// Number and time formatting. All numerals render in Geist Mono at the call site.

/** Wall-clock ns (decimal string or number) -> epoch ms with µs precision. */
export function nsToMs(ns: string | number | bigint | undefined | null): number | undefined {
  if (ns === undefined || ns === null || ns === "") return undefined;
  try {
    const b = typeof ns === "bigint" ? ns : BigInt(typeof ns === "number" ? Math.round(ns) : ns);
    return Number(b / 1000n) / 1000;
  } catch {
    return undefined;
  }
}

/** Seconds between two ns timestamps (b - a). */
export function nsDiffS(a: string | undefined, b: string | undefined): number | undefined {
  if (!a || !b) return undefined;
  try {
    return Number(BigInt(b) - BigInt(a)) / 1e9;
  } catch {
    return undefined;
  }
}

/** Microseconds between two ns timestamps (b - a). */
export function nsDiffUs(a: string | undefined, b: string | undefined): number | undefined {
  if (!a || !b) return undefined;
  try {
    return Number(BigInt(b) - BigInt(a)) / 1e3;
  } catch {
    return undefined;
  }
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** A duration given in microseconds, in the unit that keeps 3 significant digits. */
export function fmtUs(us: number | undefined | null): string {
  if (!finite(us)) return "–";
  const a = Math.abs(us);
  if (a < 1000) return `${Math.round(us)} µs`;
  if (a < 1_000_000) return `${(us / 1000).toFixed(a < 10_000 ? 2 : 1)} ms`;
  return `${(us / 1e6).toFixed(2)} s`;
}

export function fmtS(s: number | undefined | null, digits = 2): string {
  return finite(s) ? `${s.toFixed(digits)} s` : "–";
}

export function fmtMs(ms: number | undefined | null): string {
  return finite(ms) ? `${Math.round(ms)} ms` : "–";
}

/** Event-relative time, e.g. "t+3.80 s". */
export function fmtRel(s: number | undefined | null, digits = 2): string {
  if (!finite(s)) return "t+–";
  return `t${s < 0 ? "−" : "+"}${Math.abs(s).toFixed(digits)} s`;
}

export function fmtKmh(v: number | undefined | null): string {
  return finite(v) ? `${Math.round(v)} km/h` : "– km/h";
}

/** Local wall-clock time HH:MM:SS (24 h). */
export function fmtClock(ms: number | undefined | null): string {
  if (!finite(ms)) return "–";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Uptime at a glance: "47 s", "12 min", "2 h 05 min" (M4; N16: minutes are "min"). */
export function fmtUptime(ms: number | undefined | null): string {
  if (!finite(ms) || ms < 0) return "–";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

/** Nearest-rank percentile (p in 0..100) of a non-empty list. */
export function percentile(xs: number[], p: number): number | undefined {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * s.length));
  return s[Math.min(s.length, rank) - 1];
}

/** "CI.SRT" -> "SRT" (display short code); full code stays available for labels. */
export const staCode = (id: string) => id.split(".").pop() ?? id;

/** Compare two wall-ns strings without throwing (non-decimal input sorts as equal). */
export function nsCmp(a: string | undefined, b: string | undefined): number {
  if (!a || !b || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return 0;
  const x = BigInt(a), y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A past moment as its age: "12 s ago", "4 min ago", "2 h 05 min ago" (stamps without a zone read as ambiguous). */
export function fmtAgo(ms: number | undefined | null, now: number): string {
  if (!finite(ms)) return "–";
  return `${fmtUptime(Math.max(0, now - ms))} ago`;
}

/** Local date and time with the zone named: "2026-12-11 00:28:43 local (UTC+07:00)". */
export function fmtLocalFull(ms: number | undefined | null): string {
  if (!finite(ms)) return "–";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off >= 0 ? "+" : "−"}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} local (${zone})`;
}

/**
 * Decision → command and other µs metrics, always in µs (UI review 5 #23: one unit for this metric across Timing, so
 * "Worst 1000 µs", never "1.00 ms"). Rounded to whole µs; from 10 000 on, thousands are grouped with a narrow
 * no-break space so the figure never breaks.
 */
export function fmtMicros(us: number | undefined | null): string {
  if (!finite(us)) return "–";
  const n = Math.round(us);
  const digits = String(Math.abs(n));
  const grouped = Math.abs(n) >= 10_000 ? digits.replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f") : digits;
  return `${n < 0 ? "−" : ""}${grouped} µs`;
}
