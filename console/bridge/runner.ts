import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StatusdClient } from "./statusd-client.ts";
import type { Store } from "./db.ts";
import type { ConnInfo, Line, RunResult, RunSummary, ValidationRun } from "./types.ts";
import { ID_RE } from "./validate.ts";

export const DEFAULT_CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "corpus");

export interface RunOptions {
  client: StatusdClient;
  store: Store;
  setId: string;
  corpusDir?: string;
  /** per-event timeout override (tests); default eventTimeoutMs(the recording's length) */
  timeoutMs?: number;
  graceMs?: number; // wait for budget/event after `replay end`, default 2000
  /** run only the set's events of these corpus classes (manifest `class`); absent = all */
  classes?: string[];
  onProgress?: (run: ValidationRun) => void;
  /** operator stop (the `stop` command during a run): the event in progress gets no score and the run ends */
  stop?: StopSignal;
}

export interface StopSignal {
  stopped: boolean;
  /** set by the runner while an event replays: ends it at once */
  onStop?: () => void;
}

export const STOPPED_BY_OPERATOR = "stopped by the operator";

interface SetEvent {
  id: string;
  expected: "stop" | "no_stop";
  /** corpus manifest class (local_stop, local_no_stop, teleseism, glitch) */
  class?: string;
  /** recording length (manifest n_samples at 100 Hz): a replay runs this long at 1x */
  duration_s?: number;
}

/** The corpus's recording length when the manifest does not give one (150 s at 100 Hz). */
export const DEFAULT_RECORDING_S = 150;

/** Per-event replay timeout: 1.2 x the recording + 30 s (statusd replays at 1x, then closes the event). */
export function eventTimeoutMs(durationS: number | undefined): number {
  const d = typeof durationS === "number" && Number.isFinite(durationS) && durationS > 0 ? durationS : DEFAULT_RECORDING_S;
  return Math.round((1.2 * d + 30) * 1000);
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

export function settingsHash(settings: unknown): string {
  return settings === undefined || settings === null ? "default" : createHash("sha256").update(canonicalJson(settings)).digest("hex");
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadSet(corpusDir: string, setId: string): SetEvent[] {
  if (!ID_RE.test(setId)) throw new Error("invalid set id");
  const setPath = join(corpusDir, "sets", `${setId}.json`);
  if (!existsSync(setPath)) throw new Error(`unknown set: ${setId}`);
  const set = readJson(setPath);
  const manPath = join(corpusDir, "out", "manifest.json");
  const manifest = existsSync(manPath) ? readJson(manPath) : undefined;
  const labels = new Map<string, string>();
  const classes = new Map<string, string>();
  const durations = new Map<string, number>();
  if (manifest?.set_id === setId)
    for (const e of manifest.events ?? []) {
      labels.set(e.event_id, e.expected);
      if (typeof e.class === "string") classes.set(e.event_id, e.class);
      if (typeof e.n_samples === "number" && e.n_samples > 0) durations.set(e.event_id, e.n_samples / 100);
    }
  const out: SetEvent[] = [];
  for (const e of set.events ?? []) {
    const id = e.event_id ?? e.id;
    const expected = e.expected ?? labels.get(id);
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error(`set ${setId}: invalid event id`);
    if (expected !== "stop" && expected !== "no_stop") throw new Error(`set ${setId}: no expected label for ${id} (build the corpus manifest)`);
    out.push({ id, expected, class: classes.get(id), duration_s: durations.get(id) });
  }
  if (out.length === 0) throw new Error(`set ${setId} has no events`);
  return out;
}

export function summarise(results: RunResult[]): RunSummary {
  const s: RunSummary = { total: results.length, correct_stops: 0, correct_no_stops: 0, false_stops: 0, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: null };
  for (const r of results) {
    if (r.got === "timeout") s.timeouts++;
    else if (r.got === "error") s.errors++;
    else if (r.expected === "stop") r.got === "stop" ? s.correct_stops++ : s.misses++;
    else r.got === "stop" ? s.false_stops++ : s.correct_no_stops++;
    if (r.decide_to_cmd_us !== null && (s.worst_decide_to_cmd_us === null || r.decide_to_cmd_us > s.worst_decide_to_cmd_us)) s.worst_decide_to_cmd_us = r.decide_to_cmd_us;
  }
  return s;
}

type Outcome = RunResult["got"] | "disconnected" | "end" | "stopped";

/** A budget's worst decide-to-command time: worst_us, else the largest per-asset value (event objects: decide_to_cmd_us_worst). */
function worstOf(l: Line): number | null {
  const b = l as any;
  if (typeof b.worst_us === "number") return b.worst_us;
  const per = b.decide_to_cmd_us && typeof b.decide_to_cmd_us === "object" ? Object.values(b.decide_to_cmd_us as object).filter((x): x is number => typeof x === "number") : [];
  if (per.length) return Math.max(...per);
  return typeof b.decide_to_cmd_us_worst === "number" ? b.decide_to_cmd_us_worst : null;
}

async function replayOne(client: StatusdClient, ev: SetEvent, timeoutMs: number, graceMs: number, stop?: StopSignal): Promise<{ result: RunResult; aborted: boolean; stopped?: boolean }> {
  return new Promise((resolve) => {
    let maxLevel = 0;
    let reviewId: string | undefined;
    let detail: string | undefined;
    let worstUs: number | null = null;
    let budget: Line | undefined;
    /** a replay can hold several statusd events (a late trigger after the stop opens a second one, and
     * the replay end names the last): the result links the event that reached the highest level first,
     * with that event's budget */
    let decidedEventId: string | undefined;
    const budgets = new Map<string, Line>();
    let startEventId: string | undefined;
    let finished = false;
    let ended = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: Outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      client.off("line", onLine);
      client.off("conn", onConn);
      if (stop) stop.onStop = undefined;
      const got: RunResult["got"] = outcome === "end" ? "no_stop" : outcome === "disconnected" || outcome === "stopped" ? "error" : outcome;
      const decided: RunResult["got"] = outcome === "end" ? (maxLevel === 2 ? "stop" : "no_stop") : got;
      // A decided replay: warning_s and the decide-to-command time are the deciding event's own, never
      // another event's (null when its budget never came).
      const own = decidedEventId !== undefined ? budgets.get(decidedEventId) : undefined;
      if (decidedEventId !== undefined) worstUs = own ? worstOf(own) : null;
      let warning: number | null = null;
      const bud = decidedEventId !== undefined ? own : budget;
      if (decided === "stop" && bud) {
        const b = bud as any;
        // protocol: budget.warning_s = strong shaking at the site - the level-2 decision (null: never strong).
        // Absent: unknown, recorded as null (never derived from the other budget terms).
        if (typeof b.warning_s === "number" && Number.isFinite(b.warning_s)) warning = b.warning_s;
      }
      if (outcome === "timeout") detail = `no replay end within ${Math.round(timeoutMs / 1000)} s`;
      else if (outcome === "disconnected") detail = "statusd disconnected";
      else if (outcome === "stopped") detail = STOPPED_BY_OPERATOR;
      const result: RunResult = { event_id: ev.id, expected: ev.expected, got: decided, warning_s: warning, decide_to_cmd_us: worstUs };
      const rid = decidedEventId ?? reviewId ?? startEventId;
      if (rid !== undefined) result.review_id = rid;
      if (detail !== undefined) result.detail = detail;
      const out = { result, aborted: outcome === "disconnected", stopped: outcome === "stopped" };
      // After a timeout, best-effort `stop` so statusd is not left busy for the next event.
      if (outcome === "timeout") client.sendCommand("stop", []).then(() => {}, () => {}).then(() => resolve(out));
      else resolve(out);
    };

    // A provisional budget (`final:false`, see "Budget timing") is replaced by the final one; wait for that.
    const haveBudget = () => budget !== undefined && (budget as { final?: unknown }).final !== false;
    const maybeFinish = () => {
      if (ended && haveBudget()) finish("end");
    };
    const mine = (l: Line) => startEventId === undefined || l.event_id === startEventId;
    const onLine = (l: Line) => {
      if (l.type === "replay" && l.corpus_id === ev.id) {
        if (l.phase === "start") startEventId = typeof l.event_id === "string" ? l.event_id : undefined;
        else if (l.phase === "end") {
          // the run never got to replay, or the replayer aborted (docs/statusd-protocol.md "replay"): no result,
          // never a replay that ran and decided nothing
          if (l.aborted === true) {
            detail = "replay aborted on target";
            return finish("error");
          }
          ended = true;
          if (typeof l.event_id === "string") reviewId = l.event_id;
          // Protocol order is budget -> event -> end; tolerate other orders for up to graceMs.
          if (haveBudget()) finish("end");
          else graceTimer = setTimeout(() => finish("end"), graceMs);
        }
      } else if (l.type === "decision" && mine(l) && typeof l.level === "number") {
        if (l.level > maxLevel && typeof l.event_id === "string") decidedEventId = l.event_id;
        maxLevel = Math.max(maxLevel, l.level);
      } else if (l.type === "budget" && mine(l)) {
        budget = l;
        if (typeof l.event_id === "string") budgets.set(l.event_id, l);
        const w = worstOf(l);
        if (w !== null) worstUs = w;
        maybeFinish();
      } else if (l.type === "event") {
        const e = (l as any).event;
        if (e?.corpus_id === ev.id && e.budget && typeof e.budget === "object") {
          if (typeof e.budget.decide_to_cmd_us_worst === "number" && worstUs === null) worstUs = e.budget.decide_to_cmd_us_worst;
          if (typeof e.id === "string" && budgets.get(e.id)?.final !== true) budgets.set(e.id, { ...e.budget, final: true } as unknown as Line);
          if (!haveBudget()) budget = { ...e.budget, final: true } as unknown as Line;
          maybeFinish();
        }
      }
    };
    const onConn = (c: ConnInfo) => {
      if (c.status !== "connected") finish("disconnected");
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    if (stop) stop.onStop = () => finish("stopped");
    client.on("line", onLine);
    client.on("conn", onConn);
    client.sendCommand("replay", [ev.id]).then(
      (r) => {
        if (!r.ok) {
          detail = `replay refused (${r.error ?? "error"}${typeof (r as any).detail === "string" ? `: ${(r as any).detail}` : ""})`;
          finish("error");
        }
      },
      () => finish("disconnected"),
    );
  });
}

export async function runValidation(opts: RunOptions): Promise<ValidationRun> {
  const { client, store, setId } = opts;
  const all = loadSet(opts.corpusDir ?? DEFAULT_CORPUS_DIR, setId);
  const events = opts.classes ? all.filter((e) => e.class !== undefined && opts.classes!.includes(e.class)) : all;
  if (events.length === 0) throw new Error(`set ${setId} has no events of class ${opts.classes?.join(", ")}`);
  const run: ValidationRun = {
    id: `run-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
    set_id: setId,
    settings_hash: settingsHash(client.lastSettings),
    started_at: Date.now(),
    status: "running",
    planned: events.length,
    results: [],
    summary: summarise([]),
  };
  if (opts.classes) run.classes = [...opts.classes];
  if (client.lastHello?.source === "dev-fixture") run.dev_fixture = true;
  const publish = () => {
    run.summary = summarise(run.results);
    store.saveRun(run);
    opts.onProgress?.(structuredClone(run));
  };
  publish();
  for (const ev of events) {
    if (opts.stop?.stopped) {
      run.status = "error";
      run.error = STOPPED_BY_OPERATOR;
      break;
    }
    run.current = ev.id;
    publish();
    const { result, aborted, stopped } = await replayOne(client, ev, opts.timeoutMs ?? eventTimeoutMs(ev.duration_s), opts.graceMs ?? 2000, opts.stop);
    if (stopped) {
      // the interrupted event is not scored: it never got to finish
      run.status = "error";
      run.error = STOPPED_BY_OPERATOR;
      break;
    }
    run.results.push(result);
    if (aborted) {
      run.status = "error";
      run.error = "statusd disconnected during run";
      break;
    }
    publish();
  }
  if (run.status === "running") run.status = "done";
  delete run.current;
  run.finished_at = Date.now();
  publish();
  return run;
}
