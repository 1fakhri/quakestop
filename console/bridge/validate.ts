// Command validation shared by the bridge (before forwarding) and mirrored by statusd.
// Exact validation: reject, never sanitise.
import type { ErrorCode } from "./types.ts";

export const MAX_LINE = 16 * 1024;
export const ID_RE = /^[a-z0-9_-]{1,64}$/;
export const DRILLS = ["cpu_hog", "kill_forecaster", "flatline_station", "kill_asset", "all"] as const;
export const COMMANDS = ["replay", "drill", "settings", "validate", "stop"] as const;

// Numeric ranges for known settings keys. Reconcile with statusd's schema (Tasks 6/11).
export const SETTINGS_RANGES: Record<string, [number, number]> = {
  vote_k: [1, 16],
  sta_s: [0.01, 10],
  lta_s: [1, 600],
  trigger_ratio: [1, 50],
  mmi_stop: [1, 10],
};
const SETTINGS_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const GENERIC_RANGE: [number, number] = [-1e6, 1e6];

export type Validated = { ok: true; cmd: string; args: unknown[] } | { ok: false; error: ErrorCode };
const bad = (error: ErrorCode): Validated => ({ ok: false, error });

function validSettings(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  if (keys.length < 1 || keys.length > 32) return false;
  for (const k of keys) {
    if (!SETTINGS_KEY_RE.test(k)) return false;
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === "boolean") continue;
    if (typeof x !== "number" || !Number.isFinite(x)) return false;
    const [lo, hi] = SETTINGS_RANGES[k] ?? GENERIC_RANGE;
    if (x < lo || x > hi) return false;
  }
  return true;
}

/** `rawLine` (optional) is the serialised request, checked against the 16 KB cap. */
export function validateCommand(cmd: unknown, args: unknown, rawLine?: string): Validated {
  if (rawLine !== undefined && Buffer.byteLength(rawLine, "utf8") > MAX_LINE) return bad("E_SIZE");
  if (typeof cmd !== "string" || !(COMMANDS as readonly string[]).includes(cmd)) return bad("E_CMD");
  if (!Array.isArray(args)) return bad("E_ARG");
  switch (cmd) {
    case "stop":
      return args.length === 0 ? { ok: true, cmd, args } : bad("E_ARG");
    case "replay":
    case "validate":
      return args.length === 1 && typeof args[0] === "string" && ID_RE.test(args[0]) ? { ok: true, cmd, args } : bad("E_ARG");
    case "drill":
      return args.length === 1 && typeof args[0] === "string" && (DRILLS as readonly string[]).includes(args[0])
        ? { ok: true, cmd, args }
        : bad("E_ARG");
    case "settings":
      return args.length === 1 && validSettings(args[0]) ? { ok: true, cmd, args } : bad("E_ARG");
  }
  return bad("E_CMD");
}
