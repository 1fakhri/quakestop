// DEV ONLY: a stand-in for statusd while the QNX target is unavailable. Never imported by app code.
// Speaks docs/statusd-protocol.md exactly on 127.0.0.1:5544 (or QS_STATUSD_ADDR's port): hello with
// "source":"dev-fixture" (the console then shows "Dev fixture · not from QNX"), token auth, the
// replay / stop / settings / reset commands, and plays fixtures/dev-ridgecrest.jsonl (see dev/make-fixture.ts:
// real waveforms and trigger times, synthetic decisions and assets).
//
// Usage: pnpm dev:fake-target
import net from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertToken, parseEnv } from "../bridge/token.ts";
import { MAX_LINE, validateStatusdCommand } from "../bridge/validate.ts";
import type { FixtureHeader } from "./line-def.ts";

const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, "..", "..", ".env");
const env = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
const get = (k: string, d: string) => process.env[k] ?? env[k] ?? d;
const TOKEN = assertToken(process.env.QS_TOKEN ?? env.QS_TOKEN);
const PORT = Number(get("QS_STATUSD_ADDR", "127.0.0.1:5544").split(":").pop());
const fixturePath = join(here, "..", "fixtures", "dev-ridgecrest.jsonl");
if (!existsSync(fixturePath)) {
  console.error("[fake-target] fixtures/dev-ridgecrest.jsonl missing: run `pnpm dev:fixture` first");
  process.exit(1);
}
const [headerLine, ...body] = readFileSync(fixturePath, "utf8").trim().split("\n");
const H: FixtureHeader = JSON.parse(headerLine);
const script: { at_ms: number; line: Record<string, any> }[] = body.map((l) => JSON.parse(l));

const BOOT = randomBytes(8).toString("hex");
let seq = 0;
const nowNs = () => BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor((performance.now() % 1) * 1e6));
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
function crossKeyOk(s: Record<string, any>): boolean {
  return s.lta_s >= 5 * s.sta_s && s.detrig_ratio < s.trigger_ratio && s.mmi_stop >= s.mmi_slow && s.vote_k <= H.stations.length;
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
    if (a.kind === "elevator") return { id: a.id, state: "in_service", floor: Math.round((H.initial.elevators[a.id]?.height_m ?? 0) / 4) };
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
interface Play { eventId: string; startNs: bigint; startMs: number; timers: NodeJS.Timeout[]; collected: Record<string, any>[]; triggerMs?: number }
let play: Play | undefined;

function resolveTimes(line: Record<string, any>, p: Play): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(line)) {
    if (v === "$EVENT") out[k] = p.eventId;
    else if (H.time_fields.includes(k) && typeof v === "number") out[k] = (p.startNs + BigInt(Math.round(v * 1e6))).toString();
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
    decision: dec ? { t: dec.t, mode: dec.mode, level: dec.level, intensity: dec.est_mmi } : undefined,
    commands: [...cmds.values()],
    budget: b ? { wave_s: b.wave_s, link_ms: b.link_ms, vote_s: b.vote_s, decide_to_cmd_us: b.decide_to_cmd_us, decide_to_cmd_us_worst: b.worst_us } : undefined,
    health_flags: [],
  };
}

/** A replay resets the line to the scenario's initial state (same start every run), then plays the file. */
function startReplay() {
  idle = initialAssets();
  const startMs = Date.now();
  const p: Play = { eventId: "", startNs: BigInt(startMs) * 1_000_000n, startMs, timers: [], collected: [] };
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
        return;
      }
      if (type === "state") {
        idle = (line.assets as AssetState[]).map((a) => ({ ...a }));
      }
      if (type === "replay" && line.phase === "end") {
        play = undefined;
        lastIdleTick = Date.now();
        // the line holds its safe state after the event (no automatic restart)
      }
      p.collected.push({ type, ...line, t: nowNs().toString() });
      broadcast(type, line);
    }, step.at_ms));
  }
}

function stopReplay() {
  if (!play) return;
  for (const t of play.timers) clearTimeout(t);
  broadcast("replay", { phase: "end", event_id: play.eventId, corpus_id: H.corpus_id });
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

// ---------------------------------------------------------------- process table (dev values; the real map comes from QNX)
const PROCESSES = [
  { name: "supervisor", prio: 50, policy: "FIFO" },
  { name: "station-rm", prio: 45, policy: "FIFO" },
  { name: "detector", prio: 42, policy: "FIFO" },
  { name: "asset-train", prio: 40, policy: "FIFO" },
  { name: "asset-doors", prio: 39, policy: "FIFO" },
  { name: "asset-escalator", prio: 38, policy: "FIFO" },
  { name: "asset-elevator", prio: 38, policy: "FIFO" },
  { name: "replayer", prio: 30, policy: "FIFO" },
  { name: "forecaster", prio: 12, policy: "RR" },
  { name: "statusd", prio: 10, policy: "RR" },
].map((p, i) => ({ ...p, pid: 4100 + i * 7, state: "running", restarts: 0 }));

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
  let buf = "";
  sock.on("data", (d) => {
    buf += d.toString("utf8");
    if (buf.length > MAX_LINE && buf.indexOf("\n") < 0) {
      send(sock, "reply", { ok: false, error: "E_SIZE" });
      sock.end();
      return;
    }
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!authed.has(sock)) {
        if (msg?.auth === TOKEN) {
          authed.add(sock);
          send(sock, "reply", { ok: true });
          send(sock, "settings", { settings, settings_rev: settingsRev });
          for (const e of ring) send(sock, "event", { id: e.id, event: e });
          for (const p of PROCESSES) send(sock, "process", p);
        } else {
          send(sock, "reply", { ok: false, error: "E_AUTH" });
          sock.end();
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
        if (play) send(sock, "reply", { ok: false, error: "E_BUSY", ...req });
        else if (v.args[0] !== H.corpus_id) send(sock, "reply", { ok: false, error: "E_ARG", ...req });
        else {
          send(sock, "reply", { ok: true, ...req });
          startReplay();
        }
      } else if (v.cmd === "stop") {
        stopReplay();
        send(sock, "reply", { ok: true, ...req });
      } else if (v.cmd === "reset") {
        send(sock, "reply", { ok: true, ...req });   // fixture assets have no held state to release
      } else if (v.cmd === "settings") {
        if (play) send(sock, "reply", { ok: false, error: "E_BUSY", ...req });
        else {
          const merged = { ...settings, ...(v.args[0] as Record<string, unknown>) };
          if (!crossKeyOk(merged)) {
            send(sock, "reply", { ok: false, error: "E_ARG", ...req });
            continue;
          }
          send(sock, "reply", { ok: true, ...req });
          if (REJECT_SETTINGS) {
            broadcast("settings", { settings, settings_rev: settingsRev, rejected_rev: settingsRev + 1, detail: "dev fixture: rejected on request (QS_FAKE_REJECT_SETTINGS)" });
            continue;
          }
          settings = merged;
          settingsRev++;
          broadcast("settings", { settings, settings_rev: settingsRev });
        }
      } else {
        // drills are not simulated by the dev fixture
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
