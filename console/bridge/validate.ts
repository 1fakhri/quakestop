// Command validation shared by the bridge (before forwarding) and mirrored by statusd.
// Exact validation: reject, never sanitise.
import type { ErrorCode } from "./types.ts";

export const MAX_LINE = 16 * 1024;
export const ID_RE = /^[a-z0-9_-]{1,64}$/;
export const DRILLS = ["cpu_hog", "kill_forecaster", "flatline_station", "kill_asset", "all"] as const;
/** Everything POST /api/commands accepts. `validate` is run by the bridge itself (runner.ts). */
export const COMMANDS = ["replay", "drill", "settings", "validate", "reset", "stop"] as const;
/** What may be forwarded to statusd (target/statusd/cmd.c's allow-list; statusd answers validate E_CMD). */
export const STATUSD_COMMANDS = ["replay", "drill", "settings", "reset", "stop"] as const;
/** Corpus event classes (corpus manifest `class`): `validate <set> [classes]` may run a subset. */
export const VALIDATION_CLASSES = ["local_stop", "local_no_stop", "teleseism", "glitch"] as const;
export type ValidationClass = (typeof VALIDATION_CLASSES)[number];

// Settings schema: exactly statusd's (target/statusd/cmd.c), whose per-key ranges are the detector's
// (qs_det_settings_validate), tightened at security gate 1 (H2b) so no setting can disable or force a stop.
// Cross-key rules (lta_s >= 5 * sta_s, detrig_ratio < trigger_ratio, mmi_stop > mmi_slow, vote_k <= stations)
// are statusd's: it merges the patch into the active settings and answers E_ARG. The bridge also checks the ones
// a patch carries both sides of (crossKeyOk), and vote_k against the target's station count (server.ts).
type Kind = "num" | "int" | "bool";
export const SETTINGS_SCHEMA: Record<string, { kind: Kind; range: [number, number] }> = {
  sta_s: { kind: "num", range: [0.05, 2] },
  lta_s: { kind: "num", range: [2, 120] },
  trigger_ratio: { kind: "num", range: [2, 10] },
  detrig_ratio: { kind: "num", range: [1, 10] },
  vote_k: { kind: "int", range: [1, 32] },
  vote_window_s: { kind: "num", range: [0.5, 30] },
  mmi_slow: { kind: "num", range: [3, 6] },
  mmi_stop: { kind: "num", range: [4, 7] },
  event_close_s: { kind: "num", range: [5, 600] },
  spike_veto: { kind: "bool", range: [0, 1] },
  glitch_veto: { kind: "bool", range: [0, 1] },
};
export const SETTINGS_RANGES: Record<string, [number, number]> = Object.fromEntries(
  Object.entries(SETTINGS_SCHEMA).map(([k, v]) => [k, v.range]),
);

export type Validated = { ok: true; cmd: string; args: unknown[] } | { ok: false; error: ErrorCode; detail?: string };
const bad = (error: ErrorCode): Validated => ({ ok: false, error });
/** H2a: a forced reset is root-only, from qsctl on the target; neither statusd TCP nor the bridge takes it. */
export const FORCE_RESET_DETAIL = "force reset is target-local (qsctl)";

/** The cross-key rules a patch carries both sides of (statusd re-checks them on the merged settings). */
export function crossKeyOk(v: Record<string, unknown>): boolean {
  const n = (k: string) => (typeof v[k] === "number" ? (v[k] as number) : undefined);
  const sta = n("sta_s"), lta = n("lta_s"), trig = n("trigger_ratio"), detrig = n("detrig_ratio"), slow = n("mmi_slow"), stop = n("mmi_stop");
  if (sta !== undefined && lta !== undefined && lta < 5 * sta) return false;
  if (trig !== undefined && detrig !== undefined && !(detrig < trig)) return false;
  if (slow !== undefined && stop !== undefined && !(stop > slow)) return false;
  return true;
}

function validSettings(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  if (keys.length < 1 || keys.length > Object.keys(SETTINGS_SCHEMA).length) return false;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA, k)) return false;   // unknown key: E_ARG
    const { kind, range } = SETTINGS_SCHEMA[k];
    const x = (v as Record<string, unknown>)[k];
    if (kind === "bool") {
      if (typeof x === "boolean" || x === 0 || x === 1) continue;
      return false;
    }
    if (typeof x !== "number" || !Number.isFinite(x)) return false;
    if (kind === "int" && !Number.isInteger(x)) return false;
    if (x < range[0] || x > range[1]) return false;
  }
  return crossKeyOk(v as Record<string, unknown>);
}

/** `rawLine` (optional) is the serialised request, checked against the 16 KB cap. */
export function validateCommand(cmd: unknown, args: unknown, rawLine?: string): Validated {
  if (rawLine !== undefined && Buffer.byteLength(rawLine, "utf8") > MAX_LINE) return bad("E_SIZE");
  if (typeof cmd !== "string" || !(COMMANDS as readonly string[]).includes(cmd)) return bad("E_CMD");
  if (!Array.isArray(args)) return bad("E_ARG");
  switch (cmd) {
    case "stop":
      return args.length === 0 ? { ok: true, cmd, args } : bad("E_ARG");
    case "reset":
      if (args.length === 1 && args[0] === "force") return { ok: false, error: "E_ARG", detail: FORCE_RESET_DETAIL };
      return args.length === 0 ? { ok: true, cmd, args } : bad("E_ARG");
    case "replay":
      return args.length === 1 && typeof args[0] === "string" && ID_RE.test(args[0]) ? { ok: true, cmd, args } : bad("E_ARG");
    case "validate": {
      // [set_id] or [set_id, classes]: a non-empty list of distinct known classes
      if (args.length < 1 || args.length > 2 || typeof args[0] !== "string" || !ID_RE.test(args[0])) return bad("E_ARG");
      if (args.length === 1) return { ok: true, cmd, args };
      const cl = args[1];
      const known = VALIDATION_CLASSES as readonly unknown[];
      if (!Array.isArray(cl) || cl.length === 0 || cl.length > known.length || new Set(cl).size !== cl.length || !cl.every((c) => known.includes(c))) return bad("E_ARG");
      return { ok: true, cmd, args };
    }
    case "drill":
      return args.length === 1 && typeof args[0] === "string" && (DRILLS as readonly string[]).includes(args[0])
        ? { ok: true, cmd, args }
        : bad("E_ARG");
    case "settings":
      return args.length === 1 && validSettings(args[0]) ? { ok: true, cmd, args } : bad("E_ARG");
  }
  return bad("E_CMD");
}

/** validateCommand, then only what statusd itself runs (validate is the bridge's: E_CMD). */
export function validateStatusdCommand(cmd: unknown, args: unknown, rawLine?: string): Validated {
  const v = validateCommand(cmd, args, rawLine);
  if (v.ok && !(STATUSD_COMMANDS as readonly string[]).includes(v.cmd)) return bad("E_CMD");
  return v;
}
