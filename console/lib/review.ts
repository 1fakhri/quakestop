// Event review timeline model. One time axis for the recording and everything QNX did:
// t = 0 at the first trigger (as on the Line screen); the origin sits at -budget.wave_s
// (wave_s = first trigger - origin, protocol "Events, budgets, assets"). A corpus trace is placed through the
// catalogue origin time: sample time - origin_time + origin. Without picks the origin is t = 0; without either,
// traces run in recording time and nothing is placed on them.
import type { EventWaves, Level, StoredEvent, WaveStation } from "./types";
import { ns } from "./ws";

export type Zero = "trigger" | "origin" | "recording";

export interface TimelineModel {
  zero: Zero;
  /** origin time on the axis (s), when known */
  origin?: number;
  picks: { station: string; rel: number }[];
  decision?: { rel?: number; level: Level; mode?: string; intensity?: number };
  commands: { asset_id: string; cmd?: number; safe?: number; d2c?: number; state?: string }[];
  /** axis time of a trace's first sample, or undefined when it can't be placed */
  traceStart: (st: WaveStation) => number | undefined;
  /** the event window [from, to] (s): origin - 5 s .. last action + 8 s, at least 30 s */
  window: [number, number];
}

const relOf = (anchor: string | undefined, t: unknown): number | undefined => {
  const x = ns(t);
  if (!anchor || x === undefined) return undefined;
  return Number(BigInt(x) - BigInt(anchor)) / 1e9;
};

export function finalLevel(ev: StoredEvent): Level {
  const l = typeof ev.final_level === "number" ? ev.final_level : ev.decision?.level;
  return l === 1 || l === 2 ? l : 0;
}

export function timelineOf(ev: StoredEvent, waves?: EventWaves | null): TimelineModel {
  const picksRaw = (Array.isArray(ev.picks) ? ev.picks : []).filter((p) => p && typeof p.station === "string" && ns(p.t) !== undefined);
  // first trigger = earliest pick
  const anchor = picksRaw.map((p) => ns(p.t)!).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))[0];
  const waveS = typeof ev.budget?.wave_s === "number" && Number.isFinite(ev.budget.wave_s) ? ev.budget.wave_s : undefined;
  const originMs = waves?.origin_time ? Date.parse(waves.origin_time) : Number.NaN;
  const originNs = Number.isFinite(originMs) ? BigInt(Math.round(originMs)) * 1_000_000n : undefined;

  const zero: Zero = anchor ? "trigger" : originNs !== undefined ? "origin" : "recording";
  const origin = zero === "trigger" ? (waveS !== undefined ? -waveS : undefined) : zero === "origin" ? 0 : undefined;

  const picks = picksRaw.map((p) => ({ station: p.station, rel: relOf(anchor, p.t)! }));
  const d = ev.decision;
  const level = (d?.level ?? 0) as Level;
  const decision = d && level >= 1 ? { rel: relOf(anchor, d.t), level, mode: d.mode, intensity: d.intensity } : undefined;
  const per = ev.budget?.decide_to_cmd_us ?? {};
  const commands = (Array.isArray(ev.commands) ? ev.commands : [])
    .filter((c) => c && typeof c.asset_id === "string")
    .map((c) => ({
      asset_id: c.asset_id,
      cmd: relOf(anchor, c.t_cmd),
      safe: relOf(anchor, c.t_safe),
      d2c: typeof per[c.asset_id] === "number" ? per[c.asset_id] : undefined,
      state: typeof c.state === "string" ? c.state : undefined,
    }));

  const traceStart = (st: WaveStation): number | undefined => {
    const t0 = ns(st.t0_ns);
    if (t0 === undefined) return undefined;
    if (zero === "recording") return 0;
    if (originNs === undefined || origin === undefined) return undefined;
    return origin + Number(BigInt(t0) - originNs) / 1e9;
  };

  const marks = [origin, 0, decision?.rel, ...picks.map((p) => p.rel), ...commands.flatMap((c) => [c.cmd, c.safe])].filter(
    (x): x is number => typeof x === "number" && Number.isFinite(x),
  );
  let from = Math.min(...marks, 0) - 5;
  let to = Math.max(...marks, 0) + 8;
  if (to - from < 30) {
    const pad = (30 - (to - from)) / 2;
    from -= pad / 2;
    to += pad * 1.5;
  }
  return { zero, origin, picks, decision, commands, traceStart, window: [from, to] };
}

/** Extent [from, to] (s) of the traces that can be placed on the axis. */
export function tracesExtent(m: TimelineModel, stations: WaveStation[]): [number, number] | undefined {
  let lo = Infinity, hi = -Infinity;
  for (const st of stations) {
    const s0 = m.traceStart(st);
    if (s0 === undefined || !st.z || !st.rate_hz) continue;
    lo = Math.min(lo, s0);
    hi = Math.max(hi, s0 + st.z.length / st.rate_hz);
  }
  return Number.isFinite(lo) && hi > lo ? [lo, hi] : undefined;
}

/** Forecaster model ids (protocol `forecast.model`) as shown. */
export function modelLabel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  if (model === "none") return "no estimate";
  if (/^tau_c-pd/.test(model)) return "τc–Pd fallback";
  if (/^gbm-c\b/.test(model)) return `GBM (native C)${model.replace(/^gbm-c/, "")}`;
  return model;
}
/** Why the forecaster did not use the GBM (protocol `forecast.reason`). */
export const FORECAST_REASON: Record<string, string> = {
  gap: "data gap",
  flatline: "flatlined station",
  stale: "stale data",
  warmup: "still warming up",
  invalid: "invalid window",
  timeout: "timed out",
  no_station: "no station",
  no_model: "no model loaded",
  superseded: "superseded",
};

export const ZERO_LABEL: Record<Zero, string> = {
  trigger: "s after the first trigger",
  origin: "s after the origin",
  recording: "s into the recording",
};

/** Axis ticks: at most one per ~64 px of plot width (8 when the width is not known yet). */
export function ticksOf(from: number, to: number, widthPx?: number): number[] {
  const span = to - from;
  const max = widthPx ? Math.max(2, Math.floor(widthPx / 64)) : 8;
  const step = [1, 2, 5, 10, 20, 30, 60].find((s) => span / s <= max) ?? 120;
  const out: number[] = [];
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push(t);
  return out;
}

export interface LaneMark {
  key: string;
  at: number; // percent of the plot width
  label: string;
  tone: "muted" | "warning" | "critical" | "serious";
  testId?: string;
}
/**
 * Places mark labels without overlap, in priority order (the first mark wins): each label goes right of its bar,
 * else left, else it is left out (the bar stays and carries the label as its accessible name). Widths are
 * estimated at 7 px a character, which is close for Geist at the body size.
 */
export function placeLabels(marks: LaneMark[], widthPx: number | undefined): Record<string, "right" | "left" | "none"> {
  const out: Record<string, "right" | "left" | "none"> = {};
  if (!widthPx) {
    for (const m of marks) out[m.key] = m.at > 70 ? "left" : "right";
    return out;
  }
  // every bar is reserved first, so no label is ever drawn across another mark's bar
  const taken: { r: [number, number]; key?: string }[] = marks.map((m) => ({ r: [(m.at / 100) * widthPx - 2, (m.at / 100) * widthPx + 2], key: m.key }));
  const free = (a: number, b: number, self: string) => a >= 0 && b <= widthPx && taken.every(({ r: [x, y], key }) => key === self || b + 4 <= x || a >= y + 4);
  for (const m of marks) {
    const px = (m.at / 100) * widthPx;
    const w = m.label.length * 7 + 8;
    const right: [number, number] = [px + 4, px + 4 + w];
    const left: [number, number] = [px - 4 - w, px - 4];
    const order = m.at > 70 ? [left, right] : [right, left];
    const pick = order.find(([a, b]) => free(a, b, m.key));
    if (!pick) out[m.key] = "none";
    else {
      taken.push({ r: pick });
      out[m.key] = pick === right ? "right" : "left";
    }
  }
  return out;
}

/**
 * When every commanded asset confirmed its safe state, in seconds after the first trigger; undefined when no asset
 * was commanded or a commanded asset never confirmed (Events table "All safe by", M18).
 */
export function allSafeBy(ev: StoredEvent): { rel?: number; safe: number; total: number } {
  const m = timelineOf(ev);
  const cmd = m.commands.filter((c) => c.cmd !== undefined);
  const safe = cmd.filter((c) => c.safe !== undefined);
  const rel = cmd.length > 0 && safe.length === cmd.length && m.zero === "trigger" ? Math.max(...safe.map((c) => c.safe!)) : undefined;
  return { rel, safe: safe.length, total: cmd.length };
}
