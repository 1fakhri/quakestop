// Asset state vocabulary (docs/statusd-protocol.md, "Asset states") -> status class + plain-language label.
import type { AssetKind, Level, StatusKind } from "./types";

export const SAFE_STATES = new Set(["stopped", "parked", "held"]);
export const COMMANDED_STATES = new Set(["slowing", "braking", "parking", "stopping", "holding"]);
export const NORMAL_STATES = new Set(["running", "in_service", "normal", "idle"]);
export const FAULT_STATES = new Set(["fault", "stale", "unknown", "lost"]);

const LABELS: Record<string, string> = {
  running: "Running",
  in_service: "In service",
  normal: "Normal",
  idle: "Idle",
  slowing: "Slowing",
  braking: "Braking",
  stopped: "Stopped · safe",
  parking: "Parking",
  parked: "Parked · open",
  stopping: "Stopping",
  holding: "Holding",
  held: "Held · safe",
  fault: "Fault",
  stale: "Stale",
  unknown: "Unknown",
  lost: "No data",
  protection_degraded: "Protection degraded",
  offline: "Offline",
};

export function assetStatus(state: string | undefined): StatusKind {
  if (!state) return "fault";
  if (SAFE_STATES.has(state)) return "safe";
  if (COMMANDED_STATES.has(state)) return "decision";
  if (NORMAL_STATES.has(state)) return "normal";
  if (state === "protection_degraded") return "degraded";
  return "fault";
}

export function assetLabel(state: string | undefined): string {
  if (!state) return "No data";
  return LABELS[state] ?? state.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export const KIND_LABEL: Record<AssetKind, string> = {
  train: "Train",
  elevator: "Elevator",
  escalator: "Escalator",
  doors: "Platform doors",
};

export const STATUS_LABEL: Record<StatusKind, string> = {
  normal: "Normal",
  detecting: "Detecting",
  decision: "Decision",
  safe: "Safe state",
  fault: "Fault",
  degraded: "Protection degraded",
  unknown: "Unknown",
};

export const LEVEL_LABEL: Record<Level, string> = { 0: "No action", 1: "Slow", 2: "Stop" };

/** System status for the strip pill. */
export function systemStatus(opts: { level?: Level; detecting?: boolean; allSafe?: boolean; fault?: boolean }): StatusKind {
  if (opts.fault) return "fault";
  if ((opts.level ?? 0) >= 1) return opts.allSafe ? "safe" : "decision";
  if (opts.detecting) return "detecting";
  return "normal";
}
