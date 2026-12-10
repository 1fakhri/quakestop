// Validation report model: rows of a run (results, the event in flight, the queue), class filter, outcome, ETA.
import type { CorpusEvent, RunResultView, SetEventView, ValidationRunView } from "./types";

export const CLASSES = [
  { id: "local_stop", label: "Local stop", hint: "Nearby quakes strong enough at the line to stop it" },
  { id: "local_no_stop", label: "Local no-stop", hint: "Nearby quakes too weak at the line to act on" },
  { id: "teleseism", label: "Teleseism", hint: "Large distant quakes: felt by the stations, harmless at the line" },
  { id: "glitch", label: "Glitch", hint: "Injected sensor faults: spikes, gaps, flat-lines" },
] as const;
export type ClassId = (typeof CLASSES)[number]["id"];
export const CLASS_LABEL: Record<string, string> = Object.fromEntries(CLASSES.map((c) => [c.id, c.label]));

/** Each corpus record is 150 s (15000 samples at 100 Hz); a replay runs at 1x. */
export const DEFAULT_RECORD_S = 150;

export type Outcome = "correct" | "false_stop" | "miss" | "timeout" | "error" | "running" | "queued";

export function outcomeOf(r: RunResultView): Outcome {
  if (r.got === "timeout") return "timeout";
  if (r.got === "error") return "error";
  if (r.expected === "stop") return r.got === "stop" ? "correct" : "miss";
  return r.got === "stop" ? "false_stop" : "correct";
}

export interface Row {
  id: string;
  class?: string;
  expected: "stop" | "no_stop";
  outcome: Outcome;
  result?: RunResultView;
  meta?: CorpusEvent;
}

/** Results in run order, then the event being replayed, then the events still queued (from the set). */
export function rowsOf(run: ValidationRunView, set: SetEventView[] | undefined, corpus: CorpusEvent[]): Row[] {
  const meta = new Map(corpus.map((c) => [c.id, c]));
  const setBy = new Map((set ?? []).map((e) => [e.id, e]));
  const done = new Set<string>();
  const rows: Row[] = run.results.map((r) => {
    done.add(r.event_id);
    const m = meta.get(r.event_id);
    return { id: r.event_id, class: setBy.get(r.event_id)?.class ?? m?.class, expected: r.expected, outcome: outcomeOf(r), result: r, meta: m };
  });
  if (run.status !== "running") return rows;
  const planned = (set ?? []).filter((e) => !run.classes || (e.class !== undefined && run.classes.includes(e.class)));
  const pending = planned.filter((e) => !done.has(e.id));
  const current = run.current && !done.has(run.current) ? run.current : undefined;
  if (current && !pending.some((e) => e.id === current)) {
    const m = meta.get(current);
    rows.push({ id: current, class: m?.class, expected: m?.expected ?? "no_stop", outcome: "running", meta: m });
  }
  for (const e of pending) rows.push({ id: e.id, class: e.class, expected: e.expected, outcome: e.id === current ? "running" : "queued", meta: meta.get(e.id) });
  return rows;
}

export function filterRows(rows: Row[], cls: string): Row[] {
  return cls === "all" ? rows : rows.filter((r) => r.class === cls);
}

/**
 * ms left in a running run, weighted by recording length (a replay runs its recording at 1x): the queued
 * recordings in full, plus what is left of the one in flight. Time into the one in flight = elapsed minus the
 * recordings already played (refused events took no replay time).
 */
export function etaMs(run: ValidationRunView, rows: Row[], now: number): number | undefined {
  if (run.status !== "running") return undefined;
  const dur = (r: Row) => (r.meta?.duration_s ?? DEFAULT_RECORD_S) * 1000;
  const elapsed = Math.max(0, now - run.started_at);
  const played = rows.filter((r) => r.result && r.result.got !== "error").reduce((a, r) => a + dur(r), 0);
  const queued = rows.filter((r) => r.outcome === "queued").reduce((a, r) => a + dur(r), 0);
  const cur = rows.find((r) => r.outcome === "running");
  const curLeft = cur ? Math.max(0, dur(cur) - Math.max(0, elapsed - played)) : 0;
  return Math.round(queued + curLeft);
}

/** "3 h 08 min", "12 min", "< 1 min" (N16: minutes are "min"; "m" is metres in a product full of distances). */
export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "–";
  const m = Math.round(ms / 60_000);
  if (m < 1) return "< 1 min";
  const h = Math.floor(m / 60);
  return h > 0 ? `${h} h ${String(m % 60).padStart(2, "0")} min` : `${m} min`;
}

/** Total replay time of a list of set events at 1x. */
export function setDurationMs(events: SetEventView[], corpus: CorpusEvent[]): number {
  const meta = new Map(corpus.map((c) => [c.id, c]));
  return events.reduce((acc, e) => acc + (e.duration_s ?? meta.get(e.id)?.duration_s ?? DEFAULT_RECORD_S) * 1000, 0);
}

/** Local date-time "2026-12-10 04:31". */
export function fmtWhen(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "–";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function classesLabel(classes: string[] | undefined): string {
  if (!classes || classes.length === 0 || classes.length === CLASSES.length) return "all classes";
  return classes.map((c) => CLASS_LABEL[c] ?? c).join(", ");
}
