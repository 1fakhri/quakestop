// Settings form model. The schema (keys, kinds, ranges) is bridge/validate.ts SETTINGS_SCHEMA, which mirrors
// statusd (target/statusd/cmd.c) and the detector (qs_det_settings_validate). The cross-key rules are statusd's,
// checked here too so the operator sees them inline before anything is sent.
import { SETTINGS_SCHEMA } from "@/bridge/validate";

export type SettingKey = keyof typeof SETTINGS_SCHEMA;
export type FormValues = Record<string, string | boolean>;

export interface FieldDef {
  key: SettingKey;
  label: string;
  unit?: string;
  helper: string;
  step: number;
}

export interface FieldGroup {
  id: string;
  title: string;
  note?: string;
  fields: FieldDef[];
}

export const GROUPS: FieldGroup[] = [
  {
    id: "trigger",
    title: "Station trigger (STA/LTA)",
    fields: [
      { key: "sta_s", label: "Short-term window (STA)", unit: "s", step: 0.05, helper: "Energy averaged over this window is compared with the background." },
      { key: "lta_s", label: "Long-term window (LTA)", unit: "s", step: 1, helper: "Background energy window. At least 5 × the STA window." },
      { key: "trigger_ratio", label: "Trigger ratio", step: 0.5, helper: "A station triggers when STA/LTA rises above this." },
      { key: "detrig_ratio", label: "De-trigger ratio", step: 0.5, helper: "The trigger releases when STA/LTA falls below this. Below the trigger ratio." },
    ],
  },
  {
    id: "vote",
    title: "Vote",
    fields: [
      { key: "vote_k", label: "Stations that must agree (k)", step: 1, helper: "Triggered, healthy stations needed inside the window to decide." },
      { key: "vote_window_s", label: "Vote window", unit: "s", step: 0.5, helper: "The k triggers must fall within this time of each other." },
    ],
  },
  {
    id: "response",
    title: "Response thresholds",
    note: "Estimated intensity at the line (on-site τc–Pd estimate, Worden et al. 2012 MMI).",
    fields: [
      { key: "mmi_slow", label: "Slow trains at MMI", step: 0.5, helper: "Level 1: trains slow to the slow-order speed." },
      { key: "mmi_stop", label: "Stop the line at MMI", step: 0.5, helper: "Level 2: every asset goes to its safe state. At least the slow threshold." },
    ],
  },
  {
    id: "event",
    title: "Event",
    fields: [{ key: "event_close_s", label: "Close the event after", unit: "s", step: 5, helper: "Quiet time with no station triggered before the event closes." }],
  },
];

export const VETOES: { key: SettingKey; label: string; helper: string }[] = [
  { key: "glitch_veto", label: "Glitch veto", helper: "A pick whose energy sits in a few samples (a sensor glitch) may neither decide nor vote." },
  { key: "spike_veto", label: "Spike veto", helper: "A pick on a station flagged for spikes may neither decide nor vote. Off by default: it also vetoes real near-field P onsets." },
];

export const FIELD_LABEL: Record<string, string> = Object.fromEntries([
  ...GROUPS.flatMap((g) => g.fields.map((f) => [f.key, f.label])),
  ...VETOES.map((v) => [v.key, v.label]),
]);
export const FIELD_UNIT: Record<string, string | undefined> = Object.fromEntries(GROUPS.flatMap((g) => g.fields.map((f) => [f.key, f.unit])));

const isBoolKey = (k: string) => SETTINGS_SCHEMA[k as SettingKey]?.kind === "bool";
/** 6 significant digits: the detector stores floats (0.200000003 -> "0.2"). */
export const trimNum = (x: number) => String(Number(x.toPrecision(6)));
const asBool = (x: unknown) => x === true || x === 1;

export function formFrom(active: Record<string, unknown> | null | undefined): FormValues {
  const out: FormValues = {};
  for (const [k, def] of Object.entries(SETTINGS_SCHEMA)) {
    const v = active?.[k];
    if (def.kind === "bool") out[k] = asBool(v);
    else out[k] = typeof v === "number" && Number.isFinite(v) ? trimNum(v) : "";
  }
  return out;
}

const fmtBound = (x: number) => String(x);

/** Inline errors by key ({} = the form can be sent). `stations`: number of seismic stations (vote_k <= n). */
export function validateForm(v: FormValues, ctx: { stations: number }): Record<string, string> {
  const err: Record<string, string> = {};
  const num: Record<string, number> = {};
  for (const [k, def] of Object.entries(SETTINGS_SCHEMA)) {
    if (def.kind === "bool") continue;
    const raw = String(v[k] ?? "").trim();
    if (raw === "") {
      err[k] = "Enter a value.";
      continue;
    }
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) {
      err[k] = "Enter a number.";
      continue;
    }
    const x = Number(raw);
    if (def.kind === "int" && !Number.isInteger(x)) {
      err[k] = "Enter a whole number.";
      continue;
    }
    const [lo, hi] = def.range;
    if (x < lo || x > hi) {
      const unit = FIELD_UNIT[k] ? ` ${FIELD_UNIT[k]}` : "";
      err[k] = `Must be between ${fmtBound(lo)} and ${fmtBound(hi)}${unit}.`;
      continue;
    }
    num[k] = x;
  }
  // statusd's cross-key rules, reported on the field that has to change
  if (num.sta_s !== undefined && num.lta_s !== undefined && num.lta_s < 5 * num.sta_s) err.lta_s = `Must be at least 5 × STA (${trimNum(5 * num.sta_s)} s).`;
  if (num.trigger_ratio !== undefined && num.detrig_ratio !== undefined && num.detrig_ratio >= num.trigger_ratio)
    err.detrig_ratio = `Must be below the trigger ratio (${trimNum(num.trigger_ratio)}).`;
  if (num.mmi_slow !== undefined && num.mmi_stop !== undefined && num.mmi_stop < num.mmi_slow) err.mmi_stop = `Must be at least the slow threshold (MMI ${trimNum(num.mmi_slow)}).`;
  if (num.vote_k !== undefined && ctx.stations > 0 && num.vote_k > ctx.stations)
    err.vote_k = `At most the number of stations (${ctx.stations} stations).`;
  return err;
}

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/** The keys that differ from the active settings, typed for the wire (statusd merges a patch). */
export function patchOf(v: FormValues, active: Record<string, unknown> | null | undefined): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  for (const k of Object.keys(SETTINGS_SCHEMA)) {
    if (isBoolKey(k)) {
      const b = v[k] === true;
      if (active?.[k] === undefined || asBool(active[k]) !== b) out[k] = b;
      continue;
    }
    const raw = String(v[k] ?? "").trim();
    if (raw === "") continue;
    const x = Number(raw);
    const a = active?.[k];
    if (typeof a !== "number" || !same(a, x)) out[k] = x;
  }
  return out;
}

/** Display of an active value: "0.2 s", "On". */
export function fmtSetting(k: string, v: unknown): string {
  if (isBoolKey(k)) return v === undefined ? "–" : asBool(v) ? "On" : "Off";
  if (typeof v !== "number" || !Number.isFinite(v)) return "–";
  return `${trimNum(v)}${FIELD_UNIT[k] ? ` ${FIELD_UNIT[k]}` : ""}`;
}

export const shortHash = (h: string | undefined) => (!h ? "–" : h === "default" ? "default" : h.slice(0, 12));
