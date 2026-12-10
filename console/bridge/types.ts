// Shared types. Wire lines follow docs/statusd-protocol.md.
export type ErrorCode = "E_AUTH" | "E_CMD" | "E_ARG" | "E_SIZE" | "E_BUSY";

export interface Line {
  type: string;
  seq: number;
  t: string;
  [k: string]: unknown;
}
export interface Hello extends Line {
  type: "hello";
  version: number;
  boot_id: string;
  mode: "dense" | "sparse";
  stations: unknown[];
  assets: unknown[];
  settings?: unknown;
  /** "dev-fixture" from the dev fake target only (console extension) */
  source?: string;
}
export interface StateLine extends Line {
  type: "state";
  level: 0 | 1 | 2;
  detecting: boolean;
  settings?: unknown;
}
export interface EventLine extends Line {
  type: "event";
  id: string;
  event: StoredEvent;
}
export interface Reply extends Line {
  type: "reply";
  ok: boolean;
  error?: ErrorCode;
  req?: string;
}

/** Event as stored; statusd owns the full shape (spec data model). Only `id` is required here. */
export interface StoredEvent {
  id: string;
  source?: "replay" | "live";
  corpus_id?: string;
  started_at?: number | string;
  [k: string]: unknown;
}

/** A `process` line after the bridge's shape check (docs/statusd-protocol.md). */
export interface ProcessLine extends Line {
  type: "process";
  name: string;
  pid: number;
  prio: number;
  policy: "FIFO" | "RR" | "OTHER";
  state: "running" | "dead" | "restarting" | "backoff" | "stalled";
  restarts: number;
  last_restart?: string;
  backoff_ms?: number;
  storm?: true;
  optional?: true;
  missing?: true;
}

export type DrillName = "cpu_hog" | "kill_forecaster" | "flatline_station" | "kill_asset" | "all";
export type FaultName = Exclude<DrillName, "all">;

/** A `drill` line after the bridge's shape check. */
export interface DrillLine extends Line {
  type: "drill";
  phase: "start" | "end";
  name: DrillName;
  result?: "pass" | "fail";
  detail?: string;
}

/** One replay the supervisor ran inside a drill (from `replay` lines between the drill's start and end). */
export interface DrillReplay {
  corpus_id?: string;
  /** wall ns of the `replay start` line */
  started_t: string;
  ended_t?: string;
  /** statusd's event id for this replay (from `replay end`) */
  event_id?: string;
  aborted?: true;
}

/** A fault seen in the target's own lines while the faulted run was going (process restarts, health flags). */
export interface DrillObservation {
  fault: FaultName;
  /** wall ns of the line that showed it */
  t: string;
  what: string;
}

/**
 * One drill as the bridge saw it. The supervisor's verdict (`status` pass/fail, `detail`) is authoritative;
 * `link` names the two event records (clean baseline, drilled run) the console compares, or why it could not.
 * "lost": no end line ever came (the bridge stopped, or a new drill started first).
 */
export interface DrillRecord {
  id: string;
  name: DrillName;
  status: "running" | "pass" | "fail" | "lost";
  /** unix ms of the start line (target clock); absent when the bridge saw only the end line */
  started_at?: number;
  t_start?: string;
  /** the start line's detail: "baseline: clean replay first" or "baseline: reused (clean replay N s ago)" */
  start_detail?: string;
  baseline: "first" | "reused" | "unknown";
  baseline_age_s?: number;
  ended_at?: number;
  t_end?: string;
  /** the end line's detail: numbers first, then the first failed check */
  detail?: string;
  /** why a "lost" drill has no verdict */
  lost_reason?: string;
  replays: DrillReplay[];
  observed: DrillObservation[];
  link?: { baseline_id: string; drilled_id: string } | { error: string };
  dev_fixture?: true;
}

export interface ConnInfo {
  status: "connected" | "disconnected" | "auth_failed" | "identity_failed";
  retry_in_ms?: number;
  last_seen?: number;
  /** bridge ms when this statusd connection authenticated (connected only) */
  since?: number;
}

export interface RunResult {
  event_id: string;
  expected: "stop" | "no_stop";
  got: "stop" | "no_stop" | "timeout" | "error";
  warning_s: number | null;
  decide_to_cmd_us: number | null;
  /** statusd's event id for this replay (from `replay end`), for Event review; absent when no event was produced */
  review_id?: string;
  /** why the row is an error / timeout (e.g. "replay refused (E_ARG)") */
  detail?: string;
}
export interface RunSummary {
  total: number;
  correct_stops: number;
  correct_no_stops: number;
  false_stops: number;
  misses: number;
  timeouts: number;
  errors: number;
  worst_decide_to_cmd_us: number | null;
}
export interface ValidationRun {
  id: string;
  set_id: string;
  settings_hash: string;
  started_at: number;
  finished_at?: number;
  status: "running" | "done" | "error";
  error?: string;
  planned: number;
  results: RunResult[];
  summary: RunSummary;
  /** the class subset this run covers; absent = the whole set */
  classes?: string[];
  /** corpus id being replayed right now (status "running" only) */
  current?: string;
  /** run against the dev fake target (hello.source "dev-fixture"): never shown as a QNX run */
  dev_fixture?: true;
}
