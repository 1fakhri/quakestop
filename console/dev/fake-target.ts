// DEV ONLY: a stand-in for statusd while the QNX target is unavailable. Never imported by app code.
// Speaks docs/statusd-protocol.md exactly on 127.0.0.1:5544 (or QS_STATUSD_ADDR's port): hello with
// "source":"dev-fixture" (the console then shows "Dev fixture · not from QNX"), the challenge-response auth of
// build/security-review.md (M2) with its own dev token (L9: QS_DEV_TOKEN, never the target's QS_TOKEN; run the bridge
// with QS_TOKEN set to the same dev value), nothing sent before a good answer, the
// replay / stop / settings / reset / drill commands, and plays fixtures/dev-ridgecrest.jsonl (see dev/make-fixture.ts:
// real waveforms and trigger times, synthetic decisions and assets).
// Process lines follow the shipped procs.conf names and priorities (PIDs are made up). Drills follow the supervisor's
// sequence (docs/procs-conf.md "Drills"): start line, clean baseline replay (or reuse), the replay with its fault
// lines (process restarts, qs_hog, a flat-line health flag), then an end line computed from the two closed events
// with the supervisor's rules. The fixture's decision times are scripted, so a dev drill's dt is 0.0 ms unless
// QS_FAKE_DRILL_SHIFT_MS shifts the faulted run's decision; QS_FAKE_DRILL_LIE=1 makes the "supervisor" report a pass
// regardless (to see the console/target disagreement state). Neither is ever QNX behaviour.
//
// Usage: QS_DEV_TOKEN=<64 hex> pnpm dev:fake-target   (and QS_TOKEN=<the same> pnpm bridge)
import net from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertToken, parseEnv } from "../bridge/token.ts";
import { clientAuth, digestEqual, HEX32_RE, MAX_AUTH_LINE, nonce, serverProof } from "../bridge/statusd-auth.ts";
// the auth reply is the standard reply line (docs/statusd-protocol.md "Authentication")
import { MAX_LINE, validateStatusdCommand } from "../bridge/validate.ts";
import { ASSETS, LINE, LINE_CONF_PATH, type FixtureHeader } from "./line-def.ts";

const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, "..", "..", ".env");
const env = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
const get = (k: string, d: string) => process.env[k] ?? env[k] ?? d;
// L9: the dev fake target never holds the real token: its own QS_DEV_TOKEN, from the environment only
const devToken = process.env.QS_DEV_TOKEN;
if (!devToken) {
  console.error("[fake-target] QS_DEV_TOKEN is not set: the dev fake target uses its own dev token, never QS_TOKEN. Run the bridge with QS_TOKEN set to the same value.");
  process.exit(1);
}
const TOKEN = assertToken(devToken);
void env;
const PORT = Number(get("QS_STATUSD_ADDR", "127.0.0.1:5544").split(":").pop());
const fixturePath = join(here, "..", "fixtures", "dev-ridgecrest.jsonl");
if (!existsSync(fixturePath)) {
  console.error("[fake-target] fixtures/dev-ridgecrest.jsonl missing: run `pnpm dev:fixture` first");
  process.exit(1);
}
const [headerLine, ...body] = readFileSync(fixturePath, "utf8").trim().split("\n");
const H: FixtureHeader = JSON.parse(headerLine);
// P2: the line and assets are target/conf/line.conf's (what the real statusd's hello carries). The fixture's asset
// lines are scripted per asset id, so a fixture built for another line is refused rather than shown half-matching.
if (JSON.stringify(H.line) !== JSON.stringify(LINE) || JSON.stringify(H.assets) !== JSON.stringify(ASSETS)) {
  console.error(`[fake-target] fixtures/dev-ridgecrest.jsonl was built for another line than ${LINE_CONF_PATH}: run \`pnpm dev:fixture\``);
  process.exit(1);
}
const script: { at_ms: number; line: Record<string, any> }[] = body.map((l) => JSON.parse(l));

const BOOT = randomBytes(8).toString("hex");
let seq = 0;
/** QS_FAKE_CLOCK_SKEW_MS=<ms>: the "target" clock runs this far behind the host (negative: ahead), as the QEMU guest's
 *  did during the final captures (~172 s). Dev knob to check that the console's lag does not depend on the clocks. */
const SKEW_MS = Math.round(Number(process.env.QS_FAKE_CLOCK_SKEW_MS ?? 0) || 0);
/** QS_FAKE_CLOCK_DRIFT_MS_PER_S=<ms/s>: on top of the skew, the "target" clock loses this many ms per host second from
 *  the fake target's start (negative: gains), as the QEMU guest's did during the live re-capture (~6 ms/s). Dev knob to
 *  check that the strip's lag stays flat on a drifting clock. Bounded to ±50 ms/s. */
const DRIFT = Math.max(-50, Math.min(50, Number(process.env.QS_FAKE_CLOCK_DRIFT_MS_PER_S ?? 0) || 0)) / 1000;
const START_MONO = performance.now();
/** the "target's" CLOCK_REALTIME, ms (fractional) */
const targetMs = () => {
  const mono = performance.now();
  return Date.now() + (mono % 1) - SKEW_MS - DRIFT * (mono - START_MONO);
};
const nowNs = () => {
  const ms = targetMs();
  const whole = Math.floor(ms);
  return BigInt(whole) * 1_000_000n + BigInt(Math.floor((ms - whole) * 1e6));
};
const clients = new Set<net.Socket>();
const authed = new Set<net.Socket>();
const ring: Record<string, unknown>[] = []; // closed events, last 32
// The detector's shipped defaults (target/conf/settings.conf), overlaid with the fixture's. statusd's `settings`
// command merges a patch into these and applies the cross-key rules (docs/statusd-protocol.md "Settings schema").
const DETECTOR_DEFAULTS = {
  sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3,
  mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true,
};
let settings: Record<string, unknown> = { ...DETECTOR_DEFAULTS, ...H.settings };
let settingsRev = 0;
/** QS_FAKE_REJECT_SETTINGS=1: the "detector" refuses every revision (to see the rejected state). */
const REJECT_SETTINGS = process.env.QS_FAKE_REJECT_SETTINGS === "1";
/** QS_FAKE_SETTINGS_DEFER=1: the "detector" holds every valid revision as if an event were open (H2b: `deferred_rev`),
 *  then applies it 8 s later (the plain `settings` line with that revision). Dev knob for the deferred state only. */
const SETTINGS_DEFER = process.env.QS_FAKE_SETTINGS_DEFER === "1";
/** QS_FAKE_SETTINGS_SILENT=1: statusd accepts a revision but the "detector" never confirms it (the pending state). */
const SETTINGS_SILENT = process.env.QS_FAKE_SETTINGS_SILENT === "1";
function crossKeyOk(s: Record<string, any>): boolean {
  return s.lta_s >= 5 * s.sta_s && s.detrig_ratio < s.trigger_ratio && s.mmi_stop > s.mmi_slow && s.vote_k <= H.stations.length;
}

const encode = (type: string, fields: Record<string, unknown>) => JSON.stringify({ type, seq: seq++, t: nowNs().toString(), ...fields }) + "\n";
const send = (s: net.Socket, type: string, fields: Record<string, unknown>) => s.write(encode(type, fields));
const broadcast = (type: string, fields: Record<string, unknown>) => {
  const l = encode(type, fields);
  for (const s of authed) s.write(l);
};

// ---------------------------------------------------------------- idle line (before/after replays)
type AssetState = { id: string; state: string; speed_kmh?: number; floor?: number; pos_km?: number; dir?: 1 | -1 };
const L = H.line.stations.at(-1)!.km;
function initialAssets(): AssetState[] {
  return H.assets.map((a) => {
    if (a.kind === "train") {
      const t = H.initial.trains.find((x) => x.id === a.id)!;
      return { id: a.id, state: "running", speed_kmh: t.speed_kmh, pos_km: t.pos_km, dir: t.dir };
    }
    if (a.kind === "elevator") return { id: a.id, state: "in_service", floor: Math.floor((H.initial.elevators[a.id]?.height_m ?? 0) / 4) };
    if (a.kind === "escalator") return { id: a.id, state: "running" };
    return { id: a.id, state: "normal" };
  });
}
let idle: AssetState[] = initialAssets();
let lastIdleTick = Date.now();
function advanceIdle() {
  const now = Date.now();
  const dt = (now - lastIdleTick) / 1000;
  lastIdleTick = now;
  for (const a of idle) {
    if (a.pos_km === undefined || !a.speed_kmh || a.state !== "running") continue;
    let p = a.pos_km + (a.dir ?? 1) * (a.speed_kmh / 3600) * dt;
    if (p >= L) { p = L; a.dir = -1; }
    if (p <= 0) { p = 0; a.dir = 1; }
    a.pos_km = Math.round(p * 10000) / 10000;
  }
}

// ---------------------------------------------------------------- replay player
interface Play {
  eventId: string; startNs: bigint; startMs: number; timers: NodeJS.Timeout[]; collected: Record<string, any>[]; triggerMs?: number;
  /** ms added to t_decision / t_cmd / t_safe (QS_FAKE_DRILL_SHIFT_MS on a drill's faulted run) */
  shiftMs: number;
  /** a drill's run (never recorded as a baseline by itself) */
  drill: boolean;
  onEnd?: (ev: Record<string, unknown> | undefined) => void;
}
const SHIFTED = new Set(["t_decision", "t_cmd", "t_safe"]);
let play: Play | undefined;

function resolveTimes(line: Record<string, any>, p: Play): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(line)) {
    if (v === "$EVENT") out[k] = p.eventId;
    else if (H.time_fields.includes(k) && typeof v === "number") out[k] = (p.startNs + BigInt(Math.round((v + (SHIFTED.has(k) ? p.shiftMs : 0)) * 1e6))).toString();
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

function closedEvent(p: Play): Record<string, unknown> {
  const c = p.collected;
  const picks = c.filter((l) => l.type === "trigger").map((l) => ({ station: l.station, t: l.t_trigger }));
  const dec = c.find((l) => l.type === "decision");
  const cmds = new Map<string, { asset_id: string; t_cmd?: string; t_safe?: string }>();
  for (const l of c.filter((x) => x.type === "asset")) cmds.set(l.asset, { asset_id: l.asset, t_cmd: l.t_cmd, t_safe: l.t_safe ?? cmds.get(l.asset)?.t_safe });
  // the closed event carries the final budget (provisional ones precede it)
  const b = [...c].reverse().find((l) => l.type === "budget" && l.final !== false);
  return {
    id: p.eventId,
    source: "replay",
    corpus_id: H.corpus_id,
    started_at: p.triggerMs ?? p.startMs,
    dev_fixture: true,
    picks,
    vote: { k: settings.vote_k, n: H.stations.length, stations: picks.slice(0, 2).map((x) => x.station) },
    forecast: c.filter((l) => l.type === "forecast").map((l) => ({ est_mmi: l.est_mmi, model: l.model, changed: l.changed })),
    decision: dec ? { t: dec.t_decision ?? dec.t, mode: dec.mode, level: dec.level, intensity: dec.est_mmi } : undefined,
    final_level: dec ? dec.level : 0,
    commands: [...cmds.values()],
    budget: b ? { wave_s: b.wave_s, link_ms: b.link_ms, vote_s: b.vote_s, decide_to_cmd_us: b.decide_to_cmd_us, decide_to_cmd_us_worst: b.worst_us } : undefined,
    health_flags: [],
  };
}

/** last clean replay of the drill event (a console replay counts, as on the supervisor): start ms */
let lastCleanStartMs: number | undefined;

/** A replay resets the line to the scenario's initial state (same start every run), then plays the file. */
function startReplay(opts: { shiftMs?: number; drill?: boolean; onEnd?: Play["onEnd"] } = {}) {
  idle = initialAssets();
  const startMs = Math.floor(targetMs());
  const p: Play = { eventId: "", startNs: BigInt(startMs) * 1_000_000n, startMs, timers: [], collected: [], shiftMs: opts.shiftMs ?? 0, drill: !!opts.drill, onEnd: opts.onEnd };
  procState("replayer", { state: "running", pid: nextPid() });
  const firstTrig = script.find((x) => x.line.type === "trigger");
  const trigMs = startMs + (firstTrig?.at_ms ?? 0);
  p.triggerMs = trigMs;
  p.eventId = `ev-${trigMs}-${BOOT.slice(0, 6)}`;
  play = p;
  for (const step of script) {
    p.timers.push(setTimeout(() => {
      if (play !== p) return;
      const line = resolveTimes(step.line, p);
      const type = line.type as string;
      delete line.type;
      if (type === "$event") {
        const ev = closedEvent(p);
        ring.push(ev);
        if (ring.length > 32) ring.shift();
        broadcast("event", { id: ev.id, event: ev });
        p.collected.push({ type: "$closed", event: ev });
        return;
      }
      if (type === "state") {
        idle = (line.assets as AssetState[]).map((a) => ({ ...a }));
      }
      if (type === "replay" && line.phase === "start") delete line.event_id; // the id is fixed by the first trigger
      if (type === "replay" && line.phase === "end") {
        play = undefined;
        lastIdleTick = Date.now();
        // the line holds its safe state after the event (no automatic restart)
      }
      p.collected.push({ type, ...line, t: nowNs().toString() });
      broadcast(type, line);
      if (type === "replay" && line.phase === "end") {
        procState("replayer", { state: "dead" });
        if (!p.drill) lastCleanStartMs = p.startMs;
        p.onEnd?.(p.collected.find((l) => l.type === "$closed")?.event);
      }
    }, step.at_ms));
  }
}

function stopReplay() {
  if (!play) return;
  for (const t of play.timers) clearTimeout(t);
  broadcast("replay", { phase: "end", event_id: play.eventId, corpus_id: H.corpus_id, aborted: true });
  procState("replayer", { state: "dead" });
  play = undefined;
  lastIdleTick = Date.now();
}

// 10 Hz state while no replay drives it
setInterval(() => {
  if (play) return;
  advanceIdle();
  broadcast("state", {
    level: 0,
    detecting: false,
    stations: H.stations.map((s) => ({ id: s.id, flags: 0, ratio: 1 })),
    assets: idle,
    settings_rev: settingsRev,
  });
}, 100);

// ---------------------------------------------------------------- process table
// Names and priorities as in the shipped target/conf/procs.conf and docs/priorities.md (detector 70, station_rm 68, replayer 67, assets 65, supervisor 64, statusd 30, forecaster 20, qs_hog 15);
// PIDs are made up. Like the supervisor, replayer and qs_hog are reported only once they have been spawned.
type Proc = { name: string; pid: number; prio: number; policy: "FIFO" | "RR" | "OTHER"; state: string; restarts: number; last_restart?: string; backoff_ms?: number; storm?: true; optional?: true; missing?: true };
const PROCESSES: Proc[] = [
  { name: "supervisor", prio: 64 },
  { name: "statusd", prio: 30 },
  { name: "asset-T1", prio: 65 },
  { name: "asset-T2", prio: 65 },
  { name: "asset-E-CEN", prio: 65 },
  { name: "asset-X-CEN", prio: 65 },
  { name: "asset-D-CEN", prio: 65 },
  { name: "forecaster", prio: 20 },
  { name: "station_rm", prio: 68 },
  { name: "detector", prio: 70 },
].map((p, i) => ({ ...p, policy: "FIFO" as const, pid: 4100 + i * 7, state: "running", restarts: 0 }));
const RUN_ONCE: Record<string, number> = { replayer: 67, qs_hog: 15 };
// QS_FAKE_PROC_DEMO=1: seeded process states for layout review only (a restart storm in backoff, a restart pending,
// a dead process, an asset controller stalled (alive but silent over 1 s), an optional binary that is not installed).
// Never what QNX reported.
if (process.env.QS_FAKE_PROC_DEMO === "1") {
  const at = (n: string) => PROCESSES.find((p) => p.name === n)!;
  Object.assign(at("forecaster"), { state: "backoff", restarts: 6, backoff_ms: 1600, storm: true, last_restart: (nowNs() - 2_000_000_000n).toString() });
  Object.assign(at("asset-E-CEN"), { state: "restarting", restarts: 1, backoff_ms: 100, last_restart: nowNs().toString() });
  Object.assign(at("asset-X-CEN"), { state: "dead", pid: 0 });
  Object.assign(at("asset-D-CEN"), { state: "stalled" });
  PROCESSES.push({ name: "fc_shadow", prio: 20, policy: "FIFO", pid: 0, state: "dead", restarts: 0, optional: true, missing: true });
}
let pidN = 4200;
const nextPid = () => (pidN += 3);
/** update (or first report) a process and send its line, as the supervisor does on every change */
function procState(name: string, patch: Partial<Proc>) {
  let p = PROCESSES.find((x) => x.name === name);
  if (!p) {
    p = { name, pid: 0, prio: RUN_ONCE[name] ?? 10, policy: "FIFO", state: "dead", restarts: 0 };
    PROCESSES.push(p);
  }
  Object.assign(p, patch);
  if (p.state === "running" || p.state === "dead") delete p.backoff_ms;
  broadcast("process", { ...p });
}

// ---------------------------------------------------------------- drills (the supervisor's sequence; dev only)
const DRILL_SHIFT_MS = Number(process.env.QS_FAKE_DRILL_SHIFT_MS ?? 0) || 0;
const DRILL_LIE = process.env.QS_FAKE_DRILL_LIE === "1";
const DRILL_ASSET = "T2";
interface Drill { name: string; timers: NodeJS.Timeout[]; faulted: boolean }
let drill: Drill | undefined;
const later = (d: Drill, ms: number, f: () => void) => d.timers.push(setTimeout(() => drill === d && f(), ms));

function drillEnd(d: Drill, result: "pass" | "fail", detail: string) {
  if (drill !== d) return;
  for (const t of d.timers) clearTimeout(t);
  drill = undefined;
  broadcast("drill", { phase: "end", name: d.name, result, detail: detail.slice(0, 63) });
}

/** the supervisor's intended restarts before a run: station_rm and the detector (never counted as restarts) */
function prepRun(d: Drill, then: () => void) {
  for (const n of ["station_rm", "detector"]) procState(n, { state: "restarting" });
  later(d, 700, () => procState("station_rm", { state: "running", pid: nextPid() }));
  later(d, 1100, () => procState("detector", { state: "running", pid: nextPid() }));
  later(d, 1700, then);
}

const latencyMs = (ev: any): number | undefined => {
  const t0 = (ev?.picks ?? []).map((p: any) => BigInt(p.t)).sort((a: bigint, b: bigint) => (a < b ? -1 : 1))[0];
  return ev?.decision?.t && t0 !== undefined ? Number(BigInt(ev.decision.t) - t0) / 1e6 : undefined;
};

function verdict(base: any, run: any, killed: { name: string; before: number; proc: string }[]): { result: "pass" | "fail"; detail: string } {
  const lb = base?.decision?.level ?? 0, lr = run?.decision?.level ?? 0;
  const dt = (latencyMs(run) ?? 0) - (latencyMs(base) ?? 0);
  const safe = (run?.commands ?? []).filter((c: any) => c.t_safe).length;
  const n = H.assets.length;
  let reason = "";
  if (lb <= 0) reason = "baseline: no decision";
  else if (lr <= 0) reason = "no decision";
  else if (lr !== lb) reason = `level ${lr} != baseline ${lb}`;
  else if (Math.abs(dt) > 20) reason = "dt > 20 ms";
  else if (safe < n) reason = `${H.assets.find((a) => !(run?.commands ?? []).some((c: any) => c.asset_id === a.id && c.t_safe))?.id} not safe`;
  let detail = lr > 0 && lb > 0 ? `level ${lr}=${lb}, dt ${dt >= 0 ? "+" : "-"}${Math.abs(dt).toFixed(1)} ms, ${safe}/${n} safe` : `level ${lr}=${lb}, ${safe}/${n} safe`;
  killed.forEach((k, i) => {
    const after = PROCESSES.find((p) => p.name === k.proc)?.restarts ?? 0;
    detail += `${i ? " " : ", rst "}${k.name}=${Math.max(0, after - k.before)}`;
    if (!reason && after <= k.before) reason = `${k.name} not restarted`;
  });
  if (DRILL_LIE) return { result: "pass", detail: detail.replace(/dt [+-]\d+\.\d ms/, "dt +0.0 ms") };
  if (reason) detail += `; ${reason}`;
  return { result: reason ? "fail" : "pass", detail };
}

function startDrill(name: string) {
  const d: Drill = { name, timers: [], faulted: false };
  drill = d;
  const reuse = lastCleanStartMs !== undefined;
  broadcast("drill", { phase: "start", name, detail: reuse ? `baseline: reused (clean replay ${Math.floor((targetMs() - lastCleanStartMs!) / 1000)} s ago)` : "baseline: clean replay first" });
  const all = name === "all";
  const faults = new Set(all ? ["cpu_hog", "kill_forecaster", "flatline_station", "kill_asset"] : [name]);
  const firstTrig = script.find((x) => x.line.type === "trigger")!;
  const secondSt = script.filter((x) => x.line.type === "trigger")[1]?.line.station ?? H.stations[1].id;
  const decAt = script.find((x) => x.line.type === "decision")!.at_ms;
  let baseEv: any;
  const faultRun = () => {
    d.faulted = true;
    const killed: { name: string; before: number; proc: string }[] = [];
    if (faults.has("kill_forecaster")) killed.push({ name: "fc", before: PROCESSES.find((p) => p.name === "forecaster")!.restarts, proc: "forecaster" });
    if (faults.has("kill_asset")) killed.push({ name: DRILL_ASSET, before: PROCESSES.find((p) => p.name === `asset-${DRILL_ASSET}`)!.restarts, proc: `asset-${DRILL_ASSET}` });
    startReplay({ drill: true, shiftMs: DRILL_SHIFT_MS, onEnd: (ev) => {
      if (faults.has("flatline_station")) broadcast("health", { station: secondSt, flags: 0 });
      const v = verdict(baseEv, ev, killed);
      later(d, 300, () => drillEnd(d, v.result, v.detail));
    } });
    const lead = Math.max(0, firstTrig.at_ms - 3000);
    if (faults.has("cpu_hog")) {
      later(d, lead, () => procState("qs_hog", { state: "running", pid: nextPid() }));
      later(d, lead + 20_000, () => procState("qs_hog", { state: "dead" }));
    }
    if (faults.has("flatline_station")) later(d, lead, () => broadcast("health", { station: secondSt, flags: 4 }));
    const kill = (proc: string, at: number) => {
      later(d, at, () => procState(proc, { state: "restarting", backoff_ms: 100 }));
      later(d, at + 100, () => {
        const p = PROCESSES.find((x) => x.name === proc)!;
        procState(proc, { state: "running", pid: nextPid(), restarts: p.restarts + 1, last_restart: nowNs().toString() });
      });
    };
    if (faults.has("kill_forecaster")) kill("forecaster", firstTrig.at_ms + 500);
    if (faults.has("kill_asset")) kill(`asset-${DRILL_ASSET}`, decAt + 2000);
  };
  if (reuse) {
    baseEv = [...ring].reverse().find((e: any) => e.started_at >= lastCleanStartMs!);
    prepRun(d, faultRun);
  } else {
    prepRun(d, () => startReplay({ onEnd: (ev) => {
      baseEv = ev;
      prepRun(d, faultRun);
    } }));
  }
}

// ---------------------------------------------------------------- server
const server = net.createServer((sock) => {
  if (clients.size >= 4) {
    sock.destroy();
    return;
  }
  clients.add(sock);
  sock.setNoDelay(true);
  sock.on("close", () => {
    clients.delete(sock);
    authed.delete(sock);
  });
  sock.on("error", () => {});
  // M2: the challenge first, nothing else until the client's answer checks out
  const challenge = nonce();
  sock.write(JSON.stringify({ challenge, boot_id: BOOT }) + "\n");
  const authTimer = setTimeout(() => {
    if (!authed.has(sock)) send(sock, "reply", { ok: false, error: "E_AUTH", detail: "auth timeout" }), sock.end();
  }, 2000);
  sock.on("close", () => clearTimeout(authTimer));
  let buf = "";
  let closed = false; // after a refusal nothing more in the buffer is evaluated
  const refuse = (error: string) => {
    send(sock, "reply", { ok: false, error });
    closed = true;
    buf = "";
    sock.end();
  };
  sock.on("data", (d) => {
    if (closed) return;
    buf += d.toString("utf8");
    if (!authed.has(sock) && buf.length > MAX_AUTH_LINE && buf.indexOf("\n") < 0) return refuse("E_SIZE");
    if (buf.length > MAX_LINE && buf.indexOf("\n") < 0) {
      send(sock, "reply", { ok: false, error: "E_SIZE" });
      sock.end();
      return;
    }
    let i: number;
    while (!closed && (i = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        // a non-JSON line fails: before auth it is a failed answer; after auth a bad command
        if (!authed.has(sock)) return refuse("E_AUTH");
        send(sock, "reply", { ok: false, error: "E_CMD" });
        continue;
      }
      if (!authed.has(sock)) {
        const cnonce = msg?.cnonce;
        const good = typeof cnonce === "string" && HEX32_RE.test(cnonce) && digestEqual(msg?.auth, clientAuth(TOKEN, challenge, BOOT));
        if (good) {
          authed.add(sock);
          clearTimeout(authTimer);
          send(sock, "reply", { ok: true, server_proof: serverProof(TOKEN, challenge, cnonce, BOOT) });
          send(sock, "hello", {
            version: 1,
            boot_id: BOOT,
            mode: "dense",
            source: "dev-fixture",
            stations: H.stations,
            assets: H.assets,
            settings,
            line: H.line,
          });
          send(sock, "settings", { settings, settings_rev: settingsRev });
          for (const e of ring) send(sock, "event", { id: e.id, event: e });
          for (const p of PROCESSES) send(sock, "process", p);
        } else {
          return refuse("E_AUTH"); // nothing after a failed answer is evaluated
        }
        continue;
      }
      const req = typeof msg?.req === "string" ? { req: msg.req } : {};
      const v = validateStatusdCommand(msg?.cmd, msg?.args ?? [], raw);
      if (!v.ok) {
        send(sock, "reply", { ok: false, error: v.error, ...req });
        continue;
      }
      if (v.cmd === "replay") {
        if (play || drill) send(sock, "reply", { ok: false, error: "E_BUSY", detail: "a replay or drill is running", ...req });
        else if (v.args[0] !== H.corpus_id) send(sock, "reply", { ok: false, error: "E_ARG", ...req });
        else {
          send(sock, "reply", { ok: true, ...req });
          startReplay();
        }
      } else if (v.cmd === "stop") {
        const d = drill;
        stopReplay();
        if (d) drillEnd(d, "fail", "stopped by operator");
        send(sock, "reply", { ok: true, ...req });
      } else if (v.cmd === "reset") {
        send(sock, "reply", { ok: true, ...req });   // fixture assets have no held state to release
      } else if (v.cmd === "drill") {
        if (play || drill) send(sock, "reply", { ok: false, error: "E_BUSY", detail: "a replay or drill is running", ...req });
        else {
          send(sock, "reply", { ok: true, ...req });
          startDrill(v.args[0] as string);
        }
      } else if (v.cmd === "settings") {
        if (play || drill) send(sock, "reply", { ok: false, error: "E_BUSY", ...req });
        else {
          const merged = { ...settings, ...(v.args[0] as Record<string, unknown>) };
          if (!crossKeyOk(merged)) {
            send(sock, "reply", { ok: false, error: "E_ARG", ...req });
            continue;
          }
          send(sock, "reply", { ok: true, ...req });
          if (SETTINGS_SILENT) continue;
          if (REJECT_SETTINGS) {
            broadcast("settings", { settings, settings_rev: settingsRev, rejected_rev: settingsRev + 1, detail: "dev fixture: rejected on request (QS_FAKE_REJECT_SETTINGS)" });
            continue;
          }
          if (SETTINGS_DEFER) {
            const rev = settingsRev + 1;
            broadcast("settings", { settings, settings_rev: settingsRev, deferred_rev: rev, detail: "dev fixture: held until the open event closes (QS_FAKE_SETTINGS_DEFER)" });
            setTimeout(() => {
              settings = merged;
              settingsRev = rev;
              broadcast("settings", { settings, settings_rev: settingsRev });
            }, 8000);
            continue;
          }
          settings = merged;
          settingsRev++;
          lastCleanStartMs = undefined; // an applied settings change drops the drill baseline (docs/procs-conf.md)
          broadcast("settings", { settings, settings_rev: settingsRev });
        }
      } else {
        send(sock, "reply", { ok: false, error: "E_CMD", ...req });
      }
    }
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(`[fake-target] DEV FIXTURE (not QNX) on 127.0.0.1:${PORT}; replayable: ${H.corpus_id} (${(H.duration_ms / 1000).toFixed(1)} s)`);
});
const bye = () => {
  for (const s of clients) s.destroy();
  server.close(() => process.exit(0));
};
process.on("SIGINT", bye);
process.on("SIGTERM", bye);
