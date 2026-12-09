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
  timeoutMs?: number; // per event, default 120 s
  graceMs?: number; // wait for budget/event after `replay end`, default 2000
  /** run only the set's events of these corpus classes (manifest `class`); absent = all */
  classes?: string[];
  onProgress?: (run: ValidationRun) => void;
}

interface SetEvent {
  id: string;
  expected: "stop" | "no_stop";
  /** corpus manifest class (local_stop, local_no_stop, teleseism, glitch) */
  class?: string;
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
  if (manifest?.set_id === setId)
    for (const e of manifest.events ?? []) {
      labels.set(e.event_id, e.expected);
      if (typeof e.class === "string") classes.set(e.event_id, e.class);
    }
  const out: SetEvent[] = [];
  for (const e of set.events ?? []) {
    const id = e.event_id ?? e.id;
    const expected = e.expected ?? labels.get(id);
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error(`set ${setId}: invalid event id`);
    if (expected !== "stop" && expected !== "no_stop") throw new Error(`set ${setId}: no expected label for ${id} (build the corpus manifest)`);
    out.push({ id, expected, class: classes.get(id) });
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

type Outcome = RunResult["got"] | "disconnected" | "end";

async function replayOne(client: StatusdClient, ev: SetEvent, timeoutMs: number, graceMs: number): Promise<{ result: RunResult; aborted: boolean }> {
  return new Promise((resolve) => {
    let maxLevel = 0;
    let reviewId: string | undefined;
    let detail: string | undefined;
    let worstUs: number | null = null;
    let budget: Line | undefined;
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
      const got: RunResult["got"] = outcome === "end" ? "no_stop" : outcome === "disconnected" ? "error" : outcome;
      const decided: RunResult["got"] = outcome === "end" ? (maxLevel === 2 ? "stop" : "no_stop") : got;
      let warning: number | null = null;
      if (decided === "stop" && budget) {
        const b = budget as any;
        // protocol: budget.warning_s = strong shaking at the site - the level-2 decision (null: never strong)
        if ("warning_s" in b) warning = typeof b.warning_s === "number" && Number.isFinite(b.warning_s) ? b.warning_s : null;
        else if ([b.wave_s, b.vote_s, b.link_ms].every((x) => typeof x === "number")) warning = b.wave_s - b.vote_s - b.link_ms / 1000 - (worstUs ?? 0) / 1e6;
      }
      if (outcome === "timeout") detail = `no replay end within ${Math.round(timeoutMs / 1000)} s`;
      else if (outcome === "disconnected") detail = "statusd disconnected";
      const result: RunResult = { event_id: ev.id, expected: ev.expected, got: decided, warning_s: warning, decide_to_cmd_us: worstUs };
      const rid = reviewId ?? startEventId;
      if (rid !== undefined) result.review_id = rid;
      if (detail !== undefined) result.detail = detail;
      const out = { result, aborted: outcome === "disconnected" };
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
          ended = true;
          if (typeof l.event_id === "string") reviewId = l.event_id;
          // Protocol order is budget -> event -> end; tolerate other orders for up to graceMs.
          if (haveBudget()) finish("end");
          else graceTimer = setTimeout(() => finish("end"), graceMs);
        }
      } else if (l.type === "decision" && mine(l) && typeof l.level === "number") {
        maxLevel = Math.max(maxLevel, l.level);
      } else if (l.type === "budget" && mine(l)) {
        budget = l;
        const per = l.decide_to_cmd_us && typeof l.decide_to_cmd_us === "object" ? Object.values(l.decide_to_cmd_us as object).filter((x): x is number => typeof x === "number") : [];
        const w = typeof l.worst_us === "number" ? l.worst_us : per.length ? Math.max(...per) : null;
        if (w !== null) worstUs = w;
        maybeFinish();
      } else if (l.type === "event") {
        const e = (l as any).event;
        if (e?.corpus_id === ev.id && e.budget && typeof e.budget === "object") {
          if (typeof e.budget.decide_to_cmd_us_worst === "number" && worstUs === null) worstUs = e.budget.decide_to_cmd_us_worst;
          if (!haveBudget()) budget = { ...e.budget, final: true } as unknown as Line;
          maybeFinish();
        }
      }
    };
    const onConn = (c: ConnInfo) => {
      if (c.status !== "connected") finish("disconnected");
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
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
  const timeoutMs = opts.timeoutMs ?? 120_000;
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
    run.current = ev.id;
    publish();
    const { result, aborted } = await replayOne(client, ev, timeoutMs, opts.graceMs ?? 2000);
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
