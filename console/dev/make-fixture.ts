// DEV ONLY. Builds console/fixtures/dev-ridgecrest.jsonl for the dev fake target (dev/fake-target.ts).
//
// What is real: the `wave` lines (Z acceleration of the 2019 M7.1 Ridgecrest recordings CI.SRT, CI.WBM,
// CI.LRL from SCEDC, read from the git-ignored corpus/out/hero-ridgecrest-38457511/*.qsr), and the
// trigger times, computed here from those waveforms with STA/LTA (0.2 s / 10 s, ratio 5).
// What is synthetic: decision / forecast / asset / budget / state lines. They follow the asset physics of
// target/conf/policy.conf (train stop decel, elevator speed / floor height / door-open time, escalator speed and
// stop decel, doors actuation) on the line and assets of target/conf/line.conf, but are NOT made by QNX. The console shows
// "Dev fixture · not from QNX" whenever this file is playing.
//
// Usage: pnpm dev:fixture  (writes fixtures/dev-ridgecrest.jsonl)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LINE, ASSETS, INITIAL, POLICY, SETTINGS, type FixtureHeader } from "./line-def.ts";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..", "..");
const CORPUS_ID = "hero-ridgecrest-38457511";
const STATIONS = ["CI.SRT", "CI.WBM", "CI.LRL"]; // series order: SRT (nearest) first
const dirs = [join(appDir, "corpus", "out", CORPUS_ID), join(appDir, "corpus", "out", "hero", CORPUS_ID)];
const dir = dirs.find((d) => existsSync(join(d, `${STATIONS[0]}.qsr`)));
if (!dir) throw new Error(`hero recording not found under corpus/out (${CORPUS_ID}); build the corpus first`);

const manifestPath = [join(appDir, "corpus", "out", "hero", "manifest.json"), join(appDir, "corpus", "out", "manifest.json")].find((p) => existsSync(p))!;
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const meta = manifest.events.find((e: any) => e.event_id === CORPUS_ID);
if (!meta) throw new Error(`${CORPUS_ID} not in ${manifestPath}`);

// ---------------------------------------------------------------- read QSR1 (100 Hz Z,N,E float32)
interface Rec { id: string; z: Float64Array; t0ns: bigint }
function readZ(id: string): Rec {
  const raw = readFileSync(join(dir!, `${id}.qsr`));
  if (raw.toString("latin1", 0, 4) !== "QSR1") throw new Error(`${id}: not QSR1`);
  const n = raw.readUInt32LE(22);
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) z[i] = raw.readFloatLE(38 + i * 12);
  return { id, z, t0ns: raw.readBigUInt64LE(26) };
}
const recs = STATIONS.map(readZ);
const FS = 100;
const t0ns = recs[0].t0ns;
const originS = Number(BigInt(Date.parse(meta.origin_time)) * 1_000_000n - t0ns) / 1e9; // s after t0

// ---------------------------------------------------------------- STA/LTA (detrended), as the detector would
function staLta(z: Float64Array): Float64Array {
  const out = new Float64Array(z.length);
  const aHp = 1 - Math.exp(-1 / (FS * 1.6)); // ~0.1 Hz detrend
  const aSta = 1 / (0.2 * FS);
  const aLta = 1 / (10 * FS);
  let mean = z[0], sta = 0, lta = 0;
  for (let i = 0; i < z.length; i++) {
    mean += aHp * (z[i] - mean);
    const x = z[i] - mean;
    const e = x * x;
    sta += aSta * (e - sta);
    lta += aLta * (e - lta);
    out[i] = i < 10 * FS || lta <= 0 ? 1 : sta / lta;
  }
  return out;
}
const ratios = recs.map((r) => staLta(r.z));
const THRESH = SETTINGS.trigger_ratio;

// replay window: 5 s before the origin .. end of the line's response. The record also holds small
// aftershocks of the 4 July M6.4 before the M7.1 origin; the fixture covers the mainshock only.
const START_S = Math.floor(originS) - 5; // s after t0
// A crossing counts only after the earliest physically possible mainshock P (epicentral distance / 8 km/s),
// so residual aftershock energy just after the origin is not taken for the mainshock.
const distKm = STATIONS.map((id) => meta.stations.find((s: any) => `${s.net}.${s.sta}` === id)?.dist_km ?? 0);
const trigS = ratios.map((r, k) => {
  for (let i = Math.ceil((originS + distKm[k] / 8) * FS); i < r.length; i++) if (r[i - 1] < THRESH && r[i] >= THRESH) return i / FS;
  return undefined;
});
const order = STATIONS.map((id, k) => ({ id, t: trigS[k] })).filter((x) => x.t !== undefined).sort((a, b) => a.t! - b.t!) as { id: string; t: number }[];
// 2-of-3 vote inside the 3 s window
const VOTE_WINDOW_S = 3.0;
if (order.length < 2 || order[1].t - order[0].t > VOTE_WINDOW_S) throw new Error("no 2-of-3 vote inside the window");
const rel = (sAfterT0: number) => Math.round((sAfterT0 - START_S) * 1000 * 1000) / 1000; // ms after replay start

// ---------------------------------------------------------------- decision and commands (synthetic)
const decisionS = order[1].t + 0.0031; // 2-of-3 vote at the second trigger, + detector compute
const forecastS = order[0].t + 3.0 + 0.042; // forecaster: first 3 s after the first trigger
const EST_MMI = 6.8;
// decision -> command per asset, µs (synthetic, ordered: trains, doors, escalators, elevators)
const D2C: Record<string, number> = {};
let k = 0;
for (const a of ASSETS) {
  const base = a.kind === "train" ? 196 : a.kind === "doors" ? 262 : a.kind === "escalator" ? 371 : 488;
  D2C[a.id] = base + ((k++ * 37) % 61);
}
const tCmdS = (id: string) => decisionS + D2C[id] / 1e6;

const KMH = 1 / 3.6;
/** The floor an elevator parks at: the next floor in its direction of travel (nearest when it is standing). */
function parkFloor(id: string): number {
  const e = INITIAL.elevators[id];
  const f = e.height_m / POLICY.floor_h_m;
  return e.dir > 0 ? Math.ceil(f) : e.dir < 0 ? Math.floor(f) : Math.round(f);
}
const BRAKE = POLICY.stop_decel_ms2; // m/s^2, level 2 (policy train.stop_decel_ms2)
interface TrainSim { id: string; pos_km: number; dir: 1 | -1; v: number }
const trains: TrainSim[] = INITIAL.trains.map((t) => ({ ...t, v: t.speed_kmh * KMH }));
const safeAt: Record<string, number> = {};
for (const a of ASSETS) {
  const c = tCmdS(a.id);
  if (a.kind === "train") {
    const t = trains.find((x) => x.id === a.id)!;
    safeAt[a.id] = c + t.v / BRAKE;
  } else if (a.kind === "elevator") {
    const e = INITIAL.elevators[a.id];
    const toFloor = Math.abs(e.height_m - parkFloor(a.id) * POLICY.floor_h_m);
    safeAt[a.id] = c + toFloor / POLICY.elevator_speed_ms + POLICY.door_open_s;
  } else if (a.kind === "escalator") safeAt[a.id] = c + POLICY.escalator_speed_ms / POLICY.escalator_decel_ms2;
  else safeAt[a.id] = c + POLICY.doors_actuation_s;
}
const END_S = Math.max(...Object.values(safeAt)) + 3.0;

function assetStateAt(id: string, s: number): { state: string; speed_kmh?: number; floor?: number; pos_km?: number; dir?: 1 | -1 } {
  const a = ASSETS.find((x) => x.id === id)!;
  const c = tCmdS(id);
  const commanded = s >= c;
  const safe = s >= safeAt[id];
  if (a.kind === "train") {
    const t = trains.find((x) => x.id === id)!;
    // cruise until command, then brake to a stop
    const sStart = START_S;
    const cruiseEnd = Math.min(s, c);
    let pos = t.pos_km + (t.dir * t.v * (cruiseEnd - sStart)) / 1000;
    let v = t.v;
    if (commanded) {
      const tb = Math.min(s, safeAt[id]) - c;
      pos += (t.dir * (t.v * tb - 0.5 * BRAKE * tb * tb)) / 1000;
      v = Math.max(0, t.v - BRAKE * tb);
    }
    return { state: safe ? "stopped" : commanded ? "braking" : "running", speed_kmh: Math.round((v / KMH) * 10) / 10, pos_km: Math.round(pos * 10000) / 10000, dir: t.dir };
  }
  if (a.kind === "elevator") {
    const e = INITIAL.elevators[id];
    // the floor it is at or passing until it parks
    const floor = safe ? parkFloor(id) : e.dir > 0 ? Math.floor(e.height_m / POLICY.floor_h_m) : e.dir < 0 ? Math.ceil(e.height_m / POLICY.floor_h_m) : Math.round(e.height_m / POLICY.floor_h_m);
    return { state: safe ? "parked" : commanded ? "parking" : "in_service", floor };
  }
  if (a.kind === "escalator") return { state: safe ? "stopped" : commanded ? "stopping" : "running" };
  return { state: safe ? "held" : commanded ? "holding" : "normal" };
}

// ---------------------------------------------------------------- emit
type Out = { at_ms: number; line: Record<string, unknown> };
const out: Out[] = [];
const push = (sAfterT0: number, line: Record<string, unknown>) => out.push({ at_ms: rel(sAfterT0), line });

push(START_S, { type: "replay", phase: "start", event_id: "$EVENT", corpus_id: CORPUS_ID });

// wave + state at 10 Hz
const r6 = (x: number) => Number(x.toPrecision(6));
for (let i = START_S * FS; i + 10 <= END_S * FS; i += 10) {
  const s = i / FS;
  for (let k2 = 0; k2 < recs.length; k2++) {
    const z: number[] = [];
    for (let j = 0; j < 10; j += 2) z.push(r6((recs[k2].z[i + j] + recs[k2].z[i + j + 1]) / 2));
    push(s, { type: "wave", station: STATIONS[k2], t0: rel(s), rate_hz: 50, z, ratio: Math.round(ratios[k2][i + 9] * 100) / 100 });
  }
  const sEnd = (i + 10) / FS;
  push(sEnd, {
    type: "state",
    level: sEnd >= decisionS ? 2 : 0,
    detecting: sEnd >= order[0].t,
    event_id: sEnd >= order[0].t ? "$EVENT" : undefined,
    stations: STATIONS.map((id, k2) => ({ id, flags: 0, ratio: Math.round(ratios[k2][i + 9] * 100) / 100 })),
    assets: ASSETS.map((a) => ({ id: a.id, ...assetStateAt(a.id, sEnd) })),
    settings_rev: 0,
  });
}
for (const o of order) push(o.t, { type: "trigger", event_id: "$EVENT", station: o.id, t_trigger: rel(o.t) });
push(decisionS, { type: "decision", event_id: "$EVENT", level: 2, mode: "vote", est_mmi: EST_MMI, t_decision: rel(decisionS) });
for (const a of ASSETS) {
  const c = tCmdS(a.id);
  push(c, { type: "asset", event_id: "$EVENT", asset: a.id, t_cmd: rel(c), decide_to_cmd_us: D2C[a.id], ...assetStateAt(a.id, c) });
  push(safeAt[a.id], { type: "asset", event_id: "$EVENT", asset: a.id, t_cmd: rel(c), t_safe: rel(safeAt[a.id]), ...assetStateAt(a.id, safeAt[a.id]) });
}
push(forecastS, { type: "forecast", event_id: "$EVENT", est_mmi: 7.1, model: "gbm-c v1", changed: false });
const LINK_MS = 120; // synthetic: the recordings carry link_delay_ms = 0
const worst = Math.max(...Object.values(D2C));
const physics = { wave_s: Math.round((order[0].t - originS) * 1000) / 1000, link_ms: LINK_MS, vote_s: Math.round((decisionS - order[0].t) * 1000) / 1000 };
// protocol "Budget timing": provisional at the decision, updated as each command lands, final at replay end
push(decisionS, { type: "budget", event_id: "$EVENT", final: false, ...physics, decide_to_cmd_us: {} });
const landed: Record<string, number> = {};
for (const a of [...ASSETS].sort((x, y) => tCmdS(x.id) - tCmdS(y.id))) {
  landed[a.id] = D2C[a.id];
  push(tCmdS(a.id), { type: "budget", event_id: "$EVENT", final: false, ...physics, decide_to_cmd_us: { ...landed }, worst_us: Math.max(...Object.values(landed)) });
}
push(END_S, { type: "budget", event_id: "$EVENT", final: true, ...physics, decide_to_cmd_us: D2C, worst_us: worst });
push(END_S, { type: "$event" }); // the player builds the closed Event object here
push(END_S, { type: "replay", phase: "end", event_id: "$EVENT", corpus_id: CORPUS_ID });

out.sort((a, b) => a.at_ms - b.at_ms);
// keep protocol order at the end: budget -> event -> replay end
const header: FixtureHeader = {
  fixture: "dev-ridgecrest",
  dev_only: true,
  note: "DEV FIXTURE, NOT FROM QNX. wave lines and trigger times are real (SCEDC CI.SRT/WBM/LRL, 2019-07-06 M7.1 Ridgecrest); decision, forecast, asset, budget and state lines are synthetic, per the plan's asset physics.",
  corpus_id: CORPUS_ID,
  source: { manifest: "corpus/out/hero/manifest.json", stations: meta.stations.map((s: any) => ({ id: `${s.net}.${s.sta}`, source_url: s.source_url, licence: s.licence })) },
  time_fields: ["t0", "t_trigger", "t_decision", "t_cmd", "t_safe"],
  duration_ms: rel(END_S),
  origin_ms: rel(originS),
  line: LINE,
  assets: ASSETS,
  stations: STATIONS.map((id) => ({ id, net: id.split(".")[0], sta: id.split(".")[1] })),
  settings: SETTINGS,
  initial: INITIAL,
};
const target = join(here, "..", "fixtures", "dev-ridgecrest.jsonl");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, [JSON.stringify(header), ...out.map((o) => JSON.stringify(o))].join("\n") + "\n");
console.error(
  `[fixture] ${out.length} lines, ${(rel(END_S) / 1000).toFixed(1)} s; origin at replay +${(originS - START_S).toFixed(2)} s; ` +
    `triggers ${order.map((o) => `${o.id}@${(o.t - originS).toFixed(2)}s`).join(", ")}; decision origin+${(decisionS - originS).toFixed(2)} s -> ${target}`,
);
