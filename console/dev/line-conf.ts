// DEV ONLY. Reads target/conf/line.conf (docs/line-conf.md), so the dev fixture and the dev fake target show the
// same line, terminals and assets as the real statusd hello. Also reads the few policy.conf keys the fixture's
// synthetic asset physics use. A parse error throws with the offending line, like qs_line_parse().
import { readFileSync } from "node:fs";

export type Kind = "train" | "elevator" | "escalator" | "doors";
export interface ConfStation { id: string; name: string; km: number }
export interface ConfAsset { id: string; kind: Kind; station?: string }
export interface ConfTrain { id: string; pos_km: number; dir: 1 | -1; speed_kmh: number }
export interface ConfElevator { height_m: number; dir: -1 | 0 | 1 }
export interface LineConf {
  line: { id: string; name: string; stations: ConfStation[] };
  assets: ConfAsset[];
  initial: { trains: ConfTrain[]; elevators: Record<string, ConfElevator> };
}

const KINDS: Kind[] = ["train", "elevator", "escalator", "doors"];
const ID_RE = /^[A-Za-z0-9_-]+$/;
const NAME_RE = /^[\x20-\x7e]{1,47}$/;
const FIELDS: Record<Kind, string[]> = {
  train: ["station", "pos_km", "dir", "speed_kmh", "cruise_kmh"],
  elevator: ["station", "dir", "height_m", "floor"],
  escalator: ["station"],
  doors: ["station"],
};

export interface Policy {
  cruise_kmh: number;
  stop_decel_ms2: number;
  floor_h_m: number;
  elevator_speed_ms: number;
  door_open_s: number;
  escalator_speed_ms: number;
  escalator_decel_ms2: number;
  doors_actuation_s: number;
}
/** qs_asset_policy_default() (docs/line-conf.md "Policy"). */
export const POLICY_DEFAULT: Policy = {
  cruise_kmh: 80, stop_decel_ms2: 1.0, floor_h_m: 4.0, elevator_speed_ms: 1.0, door_open_s: 2.0,
  escalator_speed_ms: 0.5, escalator_decel_ms2: 0.5, doors_actuation_s: 0.5,
};

function lines(text: string): { n: number; key: string; value: string }[] {
  const out: { n: number; key: string; value: string }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith("#")) return;
    if (l.length > 159) throw new Error(`line.conf:${i + 1}: longer than 159 characters`);
    const eq = l.indexOf("=");
    if (eq <= 0) throw new Error(`line.conf:${i + 1}: expected key=value`);
    out.push({ n: i + 1, key: l.slice(0, eq).trim(), value: l.slice(eq + 1).trim() });
  });
  return out;
}

function number(s: string, where: string): number {
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`${where}: bad number "${s}"`);
  return Number(s);
}

export function parseLineConf(text: string, policy: Policy = POLICY_DEFAULT): LineConf {
  let line = { id: "line", name: "Line" };
  const stations: ConfStation[] = [];
  const assets: ConfAsset[] = [];
  const trains: ConfTrain[] = [];
  const elevators: Record<string, ConfElevator> = {};
  const pending: { n: number; id: string; kind: Kind; f: Record<string, string> }[] = [];
  for (const { n, key, value } of lines(text)) {
    const where = `line.conf:${n}`;
    const parts = value.split(",").map((x) => x.trim());
    if (key === "line") {
      if (parts.length !== 2 || !ID_RE.test(parts[0]) || !NAME_RE.test(parts[1])) throw new Error(`${where}: line=<id>,<name>`);
      line = { id: parts[0], name: parts[1] };
    } else if (key === "station") {
      if (parts.length !== 3 || !ID_RE.test(parts[0]) || parts[0].length > 15 || !NAME_RE.test(parts[1])) throw new Error(`${where}: station=<id>,<name>,<km>`);
      const km = number(parts[2], where);
      if (km < 0 || km > 1000) throw new Error(`${where}: km out of range`);
      if (stations.some((s) => s.id === parts[0])) throw new Error(`${where}: duplicate station ${parts[0]}`);
      if (stations.length && km <= stations.at(-1)!.km) throw new Error(`${where}: stations must be in strictly ascending km`);
      stations.push({ id: parts[0], name: parts[1], km });
    } else if (key === "asset") {
      const [id, kind, ...rest] = parts;
      if (!id || !ID_RE.test(id) || id.length > 31) throw new Error(`${where}: bad asset id`);
      if (!KINDS.includes(kind as Kind)) throw new Error(`${where}: unknown kind "${kind}"`);
      if (pending.some((p) => p.id === id)) throw new Error(`${where}: duplicate asset ${id}`);
      const f: Record<string, string> = {};
      for (const kv of rest) {
        const eq = kv.indexOf("=");
        const k = eq > 0 ? kv.slice(0, eq).trim() : "";
        if (!FIELDS[kind as Kind].includes(k)) throw new Error(`${where}: field "${k || kv}" does not apply to ${kind}`);
        f[k] = kv.slice(eq + 1).trim();
      }
      pending.push({ n, id, kind: kind as Kind, f });
    } else {
      throw new Error(`${where}: unknown key "${key}"`);
    }
  }
  if (stations.length < 2 || stations.length > 16) throw new Error("line.conf: 2 to 16 stations");
  if (pending.length > 32) throw new Error("line.conf: at most 32 assets");
  const end = stations.at(-1)!.km;
  for (const { n, id, kind, f } of pending) {
    const where = `line.conf:${n}`;
    const st = f.station !== undefined ? stations.find((s) => s.id === f.station) : undefined;
    if (f.station !== undefined && !st) throw new Error(`${where}: unknown station ${f.station}`);
    if (kind !== "train" && !st) throw new Error(`${where}: ${kind} needs station=`);
    assets.push({ id, kind, ...(st ? { station: st.id } : {}) });
    if (kind === "train") {
      if (!st && f.pos_km === undefined) throw new Error(`${where}: a train needs station= or pos_km=`);
      const pos = f.pos_km !== undefined ? number(f.pos_km, where) : st!.km;
      if (pos < 0 || pos > end) throw new Error(`${where}: position off the line`);
      const dir = f.dir !== undefined ? number(f.dir, where) : 1;
      if (dir !== 1 && dir !== -1) throw new Error(`${where}: train dir is 1 or -1`);
      const cruise = f.cruise_kmh !== undefined ? number(f.cruise_kmh, where) : policy.cruise_kmh;
      const speed = f.speed_kmh !== undefined ? number(f.speed_kmh, where) : cruise;
      if (speed < 0 || speed > 160) throw new Error(`${where}: speed_kmh 0 to 160`);
      trains.push({ id, pos_km: pos, dir: dir as 1 | -1, speed_kmh: speed });
    } else if (kind === "elevator") {
      const dir = f.dir !== undefined ? number(f.dir, where) : 0;
      if (dir !== 1 && dir !== -1 && dir !== 0) throw new Error(`${where}: elevator dir is 1, -1 or 0`);
      const height = f.floor !== undefined ? number(f.floor, where) * policy.floor_h_m : f.height_m !== undefined ? number(f.height_m, where) : 0;
      elevators[id] = { height_m: height, dir: dir as -1 | 0 | 1 };
    }
  }
  return { line: { ...line, stations }, assets, initial: { trains, elevators } };
}

/** The policy keys the dev fixture uses; absent keys keep the defaults. */
export function parsePolicy(text: string): Policy {
  const p = { ...POLICY_DEFAULT };
  const map: Record<string, keyof Policy> = {
    "train.cruise_kmh": "cruise_kmh", "train.stop_decel_ms2": "stop_decel_ms2", "elevator.floor_h_m": "floor_h_m",
    "elevator.speed_ms": "elevator_speed_ms", "elevator.door_open_s": "door_open_s", "escalator.speed_ms": "escalator_speed_ms",
    "escalator.stop_decel_ms2": "escalator_decel_ms2", "doors.actuation_s": "doors_actuation_s",
  };
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const [k, v] = l.split("=", 2).map((x) => x.trim());
    if (map[k] && /^\d+(\.\d+)?$/.test(v ?? "")) p[map[k]] = Number(v);
  }
  return p;
}

export function loadLineConf(path: string, policyPath?: string): LineConf & { policy: Policy } {
  const policy = policyPath ? parsePolicy(readFileSync(policyPath, "utf8")) : POLICY_DEFAULT;
  return { ...parseLineConf(readFileSync(path, "utf8"), policy), policy };
}
