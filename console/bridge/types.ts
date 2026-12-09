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

export interface ConnInfo {
  status: "connected" | "disconnected" | "auth_failed";
  retry_in_ms?: number;
  last_seen?: number;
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
