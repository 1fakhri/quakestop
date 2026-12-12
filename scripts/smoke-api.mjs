#!/usr/bin/env node
// QuakeStop smoke, console part: drives the running bridge exactly as the console does (a one-time launch secret
// exchanged at POST /api/session for the session cookie, then POST /api/commands with that cookie and the
// console's Origin, the /ws stream, GET /api/events) and checks what came back
// from the QNX target. Called by scripts/smoke.sh after run-quakestop.sh has started everything.
//
//   node scripts/smoke-api.mjs --secret-file <file> [--stop-event <id>] [--nostop-event <id>|--nostop-event ""]
//                              [--drill <name>|--no-drill] [--allow-dev-fixture]
//   (<file>: the second launch secret run-quakestop.sh --smoke-secret minted; read once, then deleted)
//   node scripts/smoke-api.mjs --validate <set_id>      (e.g. validation: every event of corpus/sets/<set_id>.json
//        replayed on the target one by one, as the console's Validation screen does; deploy them first with
//        scripts/deploy-target.sh --set <set_id>. Prints the confusion counts; exit 0 once the run is done.)
//
// Checks (each prints "  ok ..." or "  FAIL ..."; the exit status is the number of failures, 100 = could not run):
//   stop event (default hero-ridgecrest-38457511):
//     - the replay ran (start and end lines, not aborted) and its decision reached level 2
//     - at least one train (hello assets, kind "train") reported state "stopped" at speed_kmh 0 after
//       the decision (asset or state lines)
//     - the bridge stored the decided event (GET /api/events) with its budget (wave_s, vote_s and
//       decide_to_cmd_us), after a final budget line
//   no-stop event (default hero-napa-72282711; "" skips it): the replay ran and no decision reached level 2
//   drill (default all): the bridge's drill record (from the supervisor's end line) says pass, its detail
//     starts "level 2=2" (the same decision as the clean baseline) with |dt| <= 20 ms (QS_DRILL_DT_MAX_NS,
//     target/supervisor/sup_core.h), and it links the baseline and drilled events for the console's comparison;
//     the drilled (faulted) event's stored record has every asset of the hello commanded and safe (t_safe set):
//     a controller the drill kills must restart at once and resume its stop (docs/priorities.md)
// The bridge connected to the dev fake target (hello source "dev-fixture") is refused unless
// --allow-dev-fixture: that is for testing this script, never a smoke result.
// The token is never read or sent: the session comes from the launch secret, which is never printed.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(pathToFileURL(join(APP, "console", "package.json")));
const WebSocket = require("ws");

// ---------------------------------------------------------------- arguments and environment
const argv = process.argv.slice(2);
const opt = { stop: "hero-ridgecrest-38457511", nostop: "hero-napa-72282711", drill: "all", allowDev: false, validate: "", secretFile: "" };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--stop-event") opt.stop = argv[++i] ?? "";
  else if (a === "--nostop-event") opt.nostop = argv[++i] ?? "";
  else if (a === "--drill") opt.drill = argv[++i] ?? "";
  else if (a === "--no-drill") opt.drill = "";
  else if (a === "--allow-dev-fixture") opt.allowDev = true;
  else if (a === "--validate") opt.validate = argv[++i] ?? "";
  else if (a === "--secret-file") opt.secretFile = argv[++i] ?? "";
  else bail(`unknown argument ${a}`);
}
const ID_RE = /^[a-z0-9_-]{1,64}$/;
for (const id of [opt.stop, opt.nostop, opt.drill, opt.validate]) if (id && !ID_RE.test(id)) bail(`bad id ${id}`);

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    let v = line.slice(i + 1).trim();
    if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}
const envPath = join(APP, ".env");
const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
const get = (k, d) => process.env[k] ?? fileEnv[k] ?? d;
if (!opt.secretFile) bail("--secret-file is required (run-quakestop.sh --smoke-secret <file> mints it; scripts/smoke.sh passes both)");
if (!existsSync(opt.secretFile)) bail("the launch-secret file is missing: start QuakeStop with run-quakestop.sh --smoke-secret <file>");
const SECRET = readFileSync(opt.secretFile, "utf8").trim();
rmSync(opt.secretFile, { force: true }); // one-time: never left on disk
if (!/^[0-9a-f]{32,128}$/.test(SECRET)) bail("the launch-secret file does not hold a secret");
const BPORT = Number(get("QS_BRIDGE_PORT", "4311"));
const CPORT = Number(get("QS_CONSOLE_PORT", "4310"));
const BASE = `http://127.0.0.1:${BPORT}`;
const ORIGIN = `http://127.0.0.1:${CPORT}`;

let failures = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const bad = (m) => { failures++; console.log(`  FAIL ${m}`); };
function bail(m) { console.log(`smoke-api: ${m}`); process.exit(100); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the bridge's stream
const seen = []; // every message, in order: { at, msg }
let hello = null;
let connected = false;
const waiters = new Set();
function onMsg(msg) {
  seen.push({ at: Date.now(), msg });
  if (msg.kind === "conn") connected = msg.status === "connected";
  if (msg.kind === "state" && msg.hello) hello = msg.hello;
  for (const w of [...waiters]) if (w.pred(msg)) { waiters.delete(w); clearTimeout(w.timer); w.resolve(msg); }
}
/** resolves with the first message (from index `from` of `seen`, then live) matching pred, or null on timeout */
function waitFor(pred, ms, from = seen.length) {
  for (let i = from; i < seen.length; i++) if (pred(seen[i].msg)) return Promise.resolve(seen[i].msg);
  return new Promise((resolve) => {
    const w = { pred, resolve };
    w.timer = setTimeout(() => { waiters.delete(w); resolve(null); }, ms);
    waiters.add(w);
  });
}
const lineOf = (m) => (m.kind === "line" ? m.line : null);

// every HTTP call is bounded: a hung bridge fails the smoke instead of stalling it
const HTTP_TIMEOUT_MS = 15_000;
// M1: the launch secret for the session cookie, once
let COOKIE = "";
{
  let res;
  try {
    res = await fetch(`${BASE}/api/session`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ secret: SECRET }), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (e) { bail(`POST /api/session: ${e.message} (is the bridge up on 127.0.0.1:${BPORT}?)`); }
  if (!res.ok) bail(`the bridge refused the launch secret (HTTP ${res.status}): it works once, for the bridge run-quakestop.sh just started`);
  COOKIE = (res.headers.get("set-cookie") ?? "").split(";")[0];
  if (!/^qs_session=[0-9a-f]{64}$/.test(COOKIE)) bail("the bridge set no session cookie");
}
const post = (path, body) =>
  fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: COOKIE },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

async function command(cmd, args) {
  // E_BUSY right after start-up (the supervisor's boot run) or after the previous run: retried for 60 s
  for (let tries = 0; ; tries++) {
    let res;
    try { res = await post("/api/commands", { cmd, args }); }
    catch (e) { return { ok: false, status: 0, error: `POST /api/commands: ${e.name === "TimeoutError" ? `no reply within ${HTTP_TIMEOUT_MS / 1000} s` : e.message}` }; }
    const body = await res.json().catch(() => ({}));
    if (res.ok && body.ok) return body;
    if (body.error === "E_BUSY" && tries < 30) { await sleep(2000); continue; }
    return { ok: false, status: res.status, ...body };
  }
}

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { origin: ORIGIN, cookie: COOKIE }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- one replay through the console API
async function replay(corpusId, timeoutMs) {
  const from = seen.length;
  const reply = await command("replay", [corpusId]);
  if (!reply.ok) return { error: `replay command refused: ${reply.error ?? reply.status}${reply.detail ? ` (${reply.detail})` : ""}` };
  const t0 = Date.now();
  const isMine = (l) => l && l.type === "replay" && l.corpus_id === corpusId;
  const start = await waitFor((m) => isMine(lineOf(m)) && lineOf(m).phase === "start", 60_000, from);
  const end = await waitFor((m) => isMine(lineOf(m)) && lineOf(m).phase === "end", timeoutMs, from);
  if (!end) return { error: `no replay end line for ${corpusId} within ${Math.round(timeoutMs / 1000)} s` };
  await sleep(1500); // the closed event's upsert follows the end line (budget -> event -> end) by milliseconds
  const msgs = seen.slice(from).map((s) => ({ at: s.at, msg: s.msg }));
  const lines = msgs.map((s) => lineOf(s.msg)).filter(Boolean);
  const decisions = lines.filter((l) => l.type === "decision" && typeof l.level === "number");
  const top = decisions.reduce((a, d) => (a && a.level >= d.level ? a : d), null);
  const tDecision = top ? msgs.find((s) => lineOf(s.msg) === top).at : null;
  return { start: lineOf(start), end: lineOf(end), lines, msgs, decisions, top, tDecision, secs: (Date.now() - t0) / 1000 };
}

function trainsStopped(r) {
  const trains = new Set((hello?.assets ?? []).filter((a) => a.kind === "train").map((a) => a.id));
  const stopped = new Set();
  for (const { at, msg } of r.msgs) {
    if (r.tDecision === null || at < r.tDecision) continue;
    const l = lineOf(msg);
    if (l && l.type === "asset" && trains.has(l.asset) && l.state === "stopped" && l.speed_kmh === 0) stopped.add(l.asset);
    if (msg.kind === "state")
      for (const a of msg.state?.assets ?? []) if (trains.has(a.id) && a.state === "stopped" && a.speed_kmh === 0) stopped.add(a.id);
  }
  return { trains: [...trains], stopped: [...stopped] };
}

// ---------------------------------------------------------------- main
const ws = new WebSocket(`ws://127.0.0.1:${BPORT}/ws`, { origin: ORIGIN, headers: { cookie: COOKIE } });
ws.on("message", (d) => { try { onMsg(JSON.parse(String(d))); } catch { /* not JSON: ignored */ } });
ws.on("error", (e) => bail(`bridge WebSocket: ${e.message} (is the bridge up on 127.0.0.1:${BPORT}?)`));
await new Promise((r) => {
  const t = setTimeout(() => bail(`bridge WebSocket: not open within 15 s (is the bridge up on 127.0.0.1:${BPORT}?)`), 15_000);
  ws.once("open", () => { clearTimeout(t); r(); });
});
const deadline = Date.now() + 60_000;
while ((!connected || !hello) && Date.now() < deadline) await sleep(250);
if (!connected || !hello) bail("the bridge did not report statusd connected with a hello within 60 s (console/.run/bridge.log)");
if (hello.source === "dev-fixture" && !opt.allowDev) bail("the bridge is connected to the dev fake target, not QNX: stop it (pnpm dev:fake-target) first");
console.log(`smoke-api: bridge 127.0.0.1:${BPORT}, statusd connected (boot ${String(hello.boot_id).slice(0, 6)}, ${hello.assets?.length ?? 0} assets, ${hello.stations?.length ?? 0} stations)${hello.source === "dev-fixture" ? "  [DEV FIXTURE, not QNX]" : ""}`);

// ---- validation mode: one run of a whole set, then exit
if (opt.validate) {
  const res = await post("/api/commands", { cmd: "validate", args: [opt.validate] }).catch((e) => bail(`POST /api/commands validate: ${e.message}`));
  const body = await res.json().catch(() => ({}));
  if (!body.ok || typeof body.run_id !== "string") bail(`validate refused: ${body.error ?? res.status}${body.detail ? ` (${body.detail})` : ""}`);
  console.log(`-- validation run ${body.run_id} of set ${opt.validate} (one replay at a time; follow it on the console's Validation screen)`);
  let run;
  for (let last = -1; ; ) {
    await sleep(5000);
    const runs = await getJson("/api/runs?limit=20");
    run = (Array.isArray(runs) ? runs : runs.runs ?? []).find((r) => r.id === body.run_id);
    if (!run) bail(`run ${body.run_id} not in GET /api/runs`);
    if (run.results.length !== last) { last = run.results.length; console.log(`   ${last}/${run.planned}${run.current ? `  replaying ${run.current}` : ""}`); }
    if (run.status !== "running") break;
  }
  const s = run.summary;
  console.log(`smoke-api: validation ${run.status}${run.error ? ` (${run.error})` : ""}: ${s.total} events; correct stops ${s.correct_stops}, misses ${s.misses}, false stops ${s.false_stops}, correct no-stops ${s.correct_no_stops}, timeouts ${s.timeouts}, errors ${s.errors}; worst decide-to-command ${s.worst_decide_to_cmd_us ?? "n/a"} us${run.dev_fixture ? "  [DEV FIXTURE, not QNX]" : ""}`);
  ws.close();
  process.exit(run.status === "done" ? 0 : 1);
}

// ---- the stop event
console.log(`-- replay ${opt.stop} through POST /api/commands`);
const r = await replay(opt.stop, 300_000);
if (r.error) bad(r.error);
else {
  if (r.start && !r.end.aborted) ok(`replay ran: start and end lines (${r.secs.toFixed(0)} s)`);
  else bad(`replay ${r.start ? "" : "had no start line, "}${r.end.aborted ? "ended aborted" : ""}`);
  if (r.top?.level === 2) ok(`decision level 2 (event ${r.top.event_id}, mode ${r.top.mode}, est_mmi ${r.top.est_mmi})`);
  else bad(`decision level ${r.top ? r.top.level : "none"} (want 2)`);
  const t = trainsStopped(r);
  if (t.stopped.length >= 1) ok(`train(s) at 0 km/h after the decision: ${t.stopped.join(", ")} (of ${t.trains.length} trains)`);
  else bad(`no train reported stopped at 0 km/h after the decision (trains: ${t.trains.join(", ") || "none in hello"})`);
  const finalBudget = r.lines.find((l) => l.type === "budget" && l.final === true && (!r.top || l.event_id === r.top.event_id));
  let stored = null;
  try {
    const evs = await getJson("/api/events?limit=50");
    const list = Array.isArray(evs) ? evs : evs.events ?? [];
    stored = list.find((e) => r.top && e.id === r.top.event_id) ?? null;
  } catch (e) { bad(`GET /api/events: ${e.message}`); }
  const b = stored?.budget;
  if (finalBudget && b && typeof b.vote_s === "number" && "wave_s" in b && b.decide_to_cmd_us && Object.keys(b.decide_to_cmd_us).length > 0) {
    const worst = Math.max(...Object.values(b.decide_to_cmd_us).filter((x) => typeof x === "number"));
    ok(`budget stored with event ${stored.id}: wave_s ${b.wave_s}, vote_s ${b.vote_s}, ${Object.keys(b.decide_to_cmd_us).length} assets, worst decide-to-command ${worst} us, warning_s ${b.warning_s ?? "null"}`);
  } else bad(`budget not stored: final budget line ${finalBudget ? "seen" : "missing"}, stored event ${stored ? "found" : "missing"}${stored ? `, budget ${JSON.stringify(b ?? null).slice(0, 120)}` : ""}`);
}

// ---- the no-stop event
if (opt.nostop) {
  console.log(`-- replay ${opt.nostop} (labelled no_stop) through POST /api/commands`);
  const n = await replay(opt.nostop, 300_000);
  if (n.error) bad(n.error);
  else if (!n.start) bad(`${opt.nostop}: no replay start line (the replay never ran, so "no stop" proves nothing)`);
  else if (n.end.aborted) bad(`${opt.nostop}: replay ended aborted`);
  else if (!n.top || n.top.level < 2) ok(`${opt.nostop}: no stop (highest decision level ${n.top ? n.top.level : "none"})`);
  else bad(`${opt.nostop}: decided level ${n.top.level} (labelled no_stop)`);
}

// ---- the drill
if (opt.drill) {
  console.log(`-- drill ${opt.drill} through POST /api/commands (a clean baseline replay, then the faulted one)`);
  const from = seen.length;
  const reply = await command("drill", [opt.drill]);
  if (!reply.ok) bad(`drill command refused: ${reply.error ?? reply.status}${reply.detail ? ` (${reply.detail})` : ""}`);
  else {
    // the bridge tracks the drill from its start to its end line and sends the record as kind:"drill"
    // (console/bridge/drills.ts); "lost" = no end line came
    const isEnd = (m) => m.kind === "drill" && m.drill?.name === opt.drill && m.drill.status !== "running";
    const end = await waitFor(isEnd, 900_000, from);
    if (!end) bad(`no drill end within 900 s`);
    else {
      const d = end.drill;
      const m = /^level (\d)=(\d), dt ([-+]\d+\.\d) ms/.exec(d.detail ?? "");
      const same = m && m[1] === "2" && m[2] === "2" && Math.abs(Number(m[3])) <= 20;
      if (d.status === "pass" && same) ok(`drill ${opt.drill}: pass, same decision as the baseline (${d.detail}; baseline ${d.baseline})`);
      else bad(`drill ${opt.drill}: ${d.status} (${d.detail ?? d.lost_reason ?? "no detail"})`);
      if (d.link && "baseline_id" in d.link) ok(`drill ${opt.drill}: the console can compare event ${d.link.baseline_id} (baseline) with ${d.link.drilled_id} (drilled)`);
      else bad(`drill ${opt.drill}: no baseline/drilled event pair for the console's comparison (${d.link?.error ?? "no link"})`);
      // every asset safe in the faulted run's stored event record: a command at the decision and a safe time.
      // A controller killed mid-stop (kill_asset, all) must be reaped and restarted at once, so it resumes its
      // stop from its snapshot instead of starting fresh and being re-commanded later (docs/priorities.md).
      if (d.link?.drilled_id) {
        let ev = null;
        try {
          const evs = await getJson("/api/events?limit=50");
          ev = (Array.isArray(evs) ? evs : evs.events ?? []).find((e) => e.id === d.link.drilled_id) ?? null;
        } catch (e) { bad(`GET /api/events: ${e.message}`); }
        if (!ev) bad(`drill ${opt.drill}: drilled event ${d.link.drilled_id} not in GET /api/events`);
        else {
          const ids = (hello?.assets ?? []).map((a) => a.id);
          const cmds = new Map((ev.commands ?? []).map((c) => [c.asset_id, c]));
          const tDec = ev.decision?.t ? BigInt(ev.decision.t) : null;
          const per = ids.map((id) => {
            const c = cmds.get(id);
            if (!c) return `${id} no command`;
            const lag = tDec !== null && c.t_cmd ? Number(BigInt(c.t_cmd) - tDec) / 1e6 : null;
            return `${id} ${c.t_safe ? "safe" : "NOT safe"}${lag !== null && lag > 1000 ? ` (commanded ${(lag / 1000).toFixed(1)} s after the decision)` : ""}`;
          });
          const safe = ids.filter((id) => cmds.get(id)?.t_safe).length;
          if (ids.length > 0 && safe === ids.length) ok(`drill ${opt.drill}: every asset safe in the drilled event record, ${safe}/${ids.length} (${per.join(", ")})`);
          else bad(`drill ${opt.drill}: ${safe}/${ids.length} assets safe in the drilled event record ${ev.id} (${per.join(", ")})`);
        }
      }
    }
  }
}

ws.close();
console.log(`smoke-api: ${failures} failed`);
process.exit(failures);
