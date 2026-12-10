// DEV ONLY: stages every screen in every state for a design review (UI gate 1) and audits each one for accessibility.
// It builds the console into its own directory (.next-review, so a concurrent `pnpm build` can't swap the build under
// it), serves it on 127.0.0.1:4310, and runs the existing screenshot flows, which drive the real bridge and the dev
// fake target (statusd stand-in on 127.0.0.1:5545) into each state:
//   e2e/screenshots.ts  Line and Timing: idle, live replay, all safe, disconnected, first run
//   e2e/states.ts       loading, HTTP errors, selected / hover
//   e2e/t11.ts          Settings, Validation, Events, Event review
//   e2e/t12.ts          Processes & drills
//   e2e/review-extra.ts the states those don't reach
//   e2e/security1.ts    security gate 1: the launch-link session states, confirm steps, target-local reset, new ranges
//   e2e/wow.ts          the wow/polish pass: the decision timeline strip, place-name titles, the Cianjur story and
//                       warning by distance (seeded from the host run, with a visible SEEDED chip), the deferred
//                       settings state (dev knob). Needs QS_HOST_RESULTS for the seeded chart (skipped without it).
// With QS_REVIEW_OUT set, each flow's shot() goes through e2e/review-hook.ts: viewport capture (plus `-full` when the
// page scrolls) and the a11y pass (e2e/a11y.ts) in that state. This script then names the captures
// `<nn>-<screen>-<state>-<1440|390>.png` in rail order and writes MANIFEST.md and A11Y.md next to them.
// Filenames contain `mock` for every state reached by intercepting the page's bridge traffic or by a fake-target knob.
// Every server it starts (console, bridge, fake target) is stopped before it exits.
// Usage: tsx scripts/stage-review.ts [--skip-build] [--only base,states,t11,t12,extra,security1,wow] [--keep-raw] [--out review-2]
// --out: a folder name under pitch/screenshots/ (default review-1)
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AuditResult, SweepFailure } from "../e2e/a11y.ts";

const consoleDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith("--out"));
const outName = outArg ? (outArg.includes("=") ? outArg.split("=")[1] : args[args.indexOf(outArg) + 1]) : "review-1";
if (!/^[A-Za-z0-9_-]{1,64}$/.test(outName ?? "")) throw new Error(`--out must be a folder name under pitch/screenshots/ (got ${outName})`);
const OUT = resolve(consoleDir, "..", "..", "pitch", "screenshots", outName);
const DIST = ".next-review";
const STATUSD = "127.0.0.1:5545";
const skipBuild = args.includes("--skip-build");
const keepRaw = args.includes("--keep-raw");
const onlyArg = args.find((a) => a.startsWith("--only"));
const only = onlyArg ? (onlyArg.includes("=") ? onlyArg.split("=")[1] : args[args.indexOf(onlyArg) + 1]).split(",") : undefined;
const RAW = process.env.QS_REVIEW_RAW ?? mkdtempSync(join(tmpdir(), "qs-review-raw-"));

type W = "1440" | "390";
const WIDTHS: W[] = ["1440", "390"];

// ---------------------------------------------------------------- the flows
const FLOWS: { id: string; file: string; env?: Record<string, string> }[] = [
  { id: "base", file: "e2e/screenshots.ts" },
  { id: "states", file: "e2e/states.ts" },
  { id: "t11", file: "e2e/t11.ts" },
  { id: "t12", file: "e2e/t12.ts" },
  { id: "extra", file: "e2e/review-extra.ts" },
  { id: "security1", file: "e2e/security1.ts" },
  { id: "wow", file: "e2e/wow.ts" },
];
/** "review-2" -> "2": the UI gate these captures are for (titles of MANIFEST.md and A11Y.md). */
const GATE = /^review-(\d+)/.exec(outName)?.[1] ?? "1";

// ---------------------------------------------------------------- what each capture is (rail order)
type How = string;
const REAL = "real fake-target flow";
const NO_TARGET = "real: bridge running, no target ever connected";
const HELD = "intercepted: the page's bridge WebSocket (and history request) held, never answered";
const E500 = "intercepted: the bridge's history request answered HTTP 500";
const RECOVER = "intercepted (HTTP 500), then released: Try again reaches the real bridge";
const CRAFTED = "intercepted: a crafted event record (copied from the real one, fields changed) served for this id";
const BUSY = "intercepted: the command reply answered E_BUSY";
const LINK = "real: the bridge started with a one-time launch secret and no dev session (security gate 1, M1)";
const SEEDED = "seeded: records written into the bridge store from the host detector run (make HOST=1 / the Cianjur host replay), labelled on the page with a SEEDED chip";
interface Entry {
  screen: "session" | "line" | "timing" | "events" | "event-review" | "validation" | "settings" | "drills";
  state: string;
  /** "flow:name" (the width is appended) or one source per width */
  src: string | Partial<Record<W, string>>;
  how: How;
  /** why a width is not captured */
  single?: string;
}
const ENTRIES: Entry[] = [
  // Session (security gate 1, M1): before any screen
  { screen: "session", state: "needs-link", src: "security1:01-session-needs-link", how: LINK },
  { screen: "session", state: "link-opened", src: { "1440": "security1:02-session-link-opened-1440" }, how: LINK, single: "390: the same exchange; captured at 1440" },
  { screen: "session", state: "after-reload", src: { "1440": "security1:03-session-after-reload-1440" }, how: LINK, single: "390: the same cookie path; captured at 1440" },
  { screen: "session", state: "link-already-used", src: "security1:04-session-link-used", how: LINK },
  // Line
  { screen: "line", state: "first-run", src: "base:line-empty", how: NO_TARGET },
  { screen: "line", state: "loading-mock", src: "states:state-loading-line", how: HELD },
  { screen: "line", state: "idle", src: "base:line-idle", how: REAL },
  { screen: "line", state: "trigger", src: "extra:line-trigger", how: REAL },
  { screen: "line", state: "decision", src: "base:line-decision", how: REAL },
  { screen: "line", state: "braking", src: "extra:line-braking", how: REAL },
  { screen: "line", state: "all-safe", src: "base:line-safe", how: REAL },
  { screen: "line", state: "timeline-decision", src: "wow:line-decision", how: REAL },
  { screen: "line", state: "timeline-all-safe", src: "wow:line-all-safe", how: REAL },
  { screen: "line", state: "timeline-last-event", src: { "1440": "wow:line-last-event-1440" }, how: `${REAL} (reload after the replay: the strip shows the last event as history)`, single: "390: same strip; captured at 1440" },
  { screen: "line", state: "picker-place-titles", src: { "1440": "wow:replay-picker-places-1440" }, how: REAL, single: "390: the picker is the same list" },
  { screen: "line", state: "picker-from-hash", src: { "1440": "security1:05-replay-picker-from-hash-1440" }, how: `${REAL} (#replay only opens the picker, M3)`, single: "390: captured at 1440" },
  { screen: "line", state: "replay-confirm", src: { "1440": "security1:06-replay-confirm-1440" }, how: REAL, single: "390: captured at 1440" },
  { screen: "line", state: "stop-replay-confirm", src: { "1440": "security1:07-stop-replay-confirm-1440" }, how: REAL, single: "390: captured at 1440" },
  { screen: "line", state: "reset-target-local", src: { "1440": "security1:08-reset-is-target-local-1440" }, how: `${REAL} (line holding a safe state after a replay, H2a)`, single: "390: captured at 1440" },
  { screen: "line", state: "replay-aborted", src: "extra:line-aborted", how: `${REAL} (Stop replay mid-run; the fake reports the replay aborted)` },
  { screen: "line", state: "picker-error-mock", src: "states:state-error-picker", how: E500 },
  { screen: "line", state: "picker-recovered-mock", src: "states:state-error-picker-recovered", how: RECOVER },
  { screen: "line", state: "rail-hover", src: { "1440": "states:state-hover-rail-1440" }, how: REAL, single: "390: no hover on touch" },
  { screen: "line", state: "disconnected", src: "base:line-disconnected", how: `${REAL} (fake target stopped)` },
  { screen: "line", state: "controller-fault-mock", src: "t12:mock-line-controller-fault", how: "dev knob QS_FAKE_PROC_DEMO=1 (asset controllers dead, restarting and stalled: B3, their glyphs on the twin turn serious)" },
  // Timing
  { screen: "timing", state: "first-run", src: "extra:firstrun-timing", how: NO_TARGET },
  { screen: "timing", state: "loading-mock", src: "states:state-loading-timing", how: HELD },
  { screen: "timing", state: "empty", src: "extra:timing-empty", how: `${REAL} (fresh store, no event closed yet)` },
  { screen: "timing", state: "budget-filled", src: "base:timing", how: REAL },
  { screen: "timing", state: "event-picker", src: "states:state-selected-event", how: REAL },
  { screen: "timing", state: "export-hover", src: { "1440": "states:state-hover-primary-1440" }, how: REAL, single: "390: no hover on touch" },
  { screen: "timing", state: "error-mock", src: "states:state-error-timing", how: E500 },
  { screen: "timing", state: "disconnected", src: "extra:disconnected-timing", how: `${REAL} (fake target stopped)` },
  // Events
  { screen: "events", state: "first-run", src: "extra:firstrun-events", how: NO_TARGET },
  { screen: "events", state: "loading-mock", src: "extra:mock-loading-events", how: HELD },
  { screen: "events", state: "empty", src: { "1440": "t11:events-empty-1440", "390": "extra:events-empty-390" }, how: `${REAL} (fresh store)` },
  { screen: "events", state: "list", src: "t11:events", how: REAL },
  { screen: "events", state: "place-titles", src: "wow:events-places", how: REAL },
  { screen: "events", state: "disconnected", src: "extra:disconnected-events", how: `${REAL} (fake target stopped)` },
  // Event review
  { screen: "event-review", state: "loading-mock", src: "t11:state-loading-event", how: HELD },
  { screen: "event-review", state: "decided", src: "t11:event-review", how: REAL },
  { screen: "event-review", state: "timeline-lanes", src: { "390": "t11:event-review-timeline-390" }, how: REAL, single: "1440: the lanes are in the decided shot's viewport" },
  { screen: "event-review", state: "whole-recording", src: { "1440": "t11:event-review-whole-1440", "390": "extra:event-review-whole-390" }, how: REAL },
  { screen: "event-review", state: "escalated-mock", src: "t11:mock-event-escalated", how: CRAFTED },
  { screen: "event-review", state: "no-decision-mock", src: "t11:mock-event-nodecision", how: CRAFTED },
  { screen: "event-review", state: "place-title", src: { "1440": "wow:event-review-ridgecrest-1440" }, how: REAL, single: "390: same header; the decided shot covers 390" },
  { screen: "event-review", state: "replay-confirm", src: { "1440": "security1:09-event-replay-confirm-1440" }, how: REAL, single: "390: captured at 1440" },
  { screen: "event-review", state: "cianjur-sparse-seeded", src: "wow:seeded-event-review-cianjur", how: SEEDED },
  { screen: "event-review", state: "not-found", src: "t11:event-notfound", how: `${REAL} (an id the bridge doesn't have)` },
  { screen: "event-review", state: "disconnected", src: "extra:disconnected-event-review", how: `${REAL} (fake target stopped)` },
  // Validation
  { screen: "validation", state: "first-run", src: "extra:firstrun-validation", how: NO_TARGET },
  { screen: "validation", state: "loading-mock", src: "t11:state-loading-validation", how: HELD },
  { screen: "validation", state: "empty", src: "t11:validation-empty", how: `${REAL} (fresh store)` },
  { screen: "validation", state: "class-filter", src: { "1440": "t11:validation-run-picker-1440", "390": "extra:validation-run-picker-390" }, how: REAL },
  { screen: "validation", state: "in-progress", src: "t11:validation-running", how: REAL },
  { screen: "validation", state: "complete", src: "t11:validation-done", how: `${REAL} (the fixture replays one recording; the others are refused by the fake, recorded as errors)` },
  { screen: "validation", state: "warning-empty-dev-run", src: { "1440": "wow:validation-chart-empty-dev-run-1440" }, how: `${REAL} (a dev run of Local stop: one replay, no warning time)`, single: "390: same empty state" },
  { screen: "validation", state: "warning-chart-seeded", src: "wow:seeded-validation-warning-chart", how: SEEDED },
  { screen: "validation", state: "warning-tooltip-seeded", src: { "1440": "wow:seeded-validation-warning-tooltip-1440" }, how: SEEDED, single: "390: no hover on touch (focus shows the same tooltip)" },
  { screen: "validation", state: "warning-table-seeded", src: { "1440": "wow:seeded-validation-warning-table-1440" }, how: SEEDED, single: "390: captured at 1440" },
  { screen: "validation", state: "disconnected", src: "extra:disconnected-validation", how: `${REAL} (fake target stopped)` },
  // Settings
  { screen: "settings", state: "first-run", src: "extra:firstrun-settings", how: NO_TARGET },
  { screen: "settings", state: "loading-mock", src: "extra:mock-loading-settings", how: HELD },
  { screen: "settings", state: "idle", src: "t11:settings", how: REAL },
  { screen: "settings", state: "invalid", src: "t11:settings-errors", how: `${REAL} (out-of-range values typed; the console refuses them)` },
  { screen: "settings", state: "pending-mock", src: "extra:mock-settings-pending", how: "dev knob QS_FAKE_SETTINGS_SILENT=1 (statusd accepts, the detector never confirms)" },
  { screen: "settings", state: "pending-slow-mock", src: "extra:mock-settings-pending-slow", how: "dev knob QS_FAKE_SETTINGS_SILENT=1, after the console's 10 s confirmation wait" },
  { screen: "settings", state: "applied", src: "t11:settings-applied", how: REAL },
  { screen: "settings", state: "apply-confirm", src: { "1440": "security1:11-settings-confirm-1440" }, how: REAL, single: "390: captured at 1440" },
  { screen: "settings", state: "new-ranges", src: { "1440": "security1:12-settings-new-ranges-1440" }, how: `${REAL} (H2b ranges shown inline)`, single: "390: captured at 1440" },
  { screen: "settings", state: "deferred-mock", src: "wow:mock-settings-deferred", how: "dev knob QS_FAKE_SETTINGS_DEFER=1 (the detector holds the revision as if an event were open, applies it 8 s later)" },
  { screen: "settings", state: "rejected-mock", src: "t11:settings-rejected", how: "dev knob QS_FAKE_REJECT_SETTINGS=1 (the detector rejects every revision)" },
  { screen: "settings", state: "disconnected", src: "extra:disconnected-settings", how: `${REAL} (fake target stopped)` },
  // Processes & drills
  { screen: "drills", state: "first-run", src: "extra:firstrun-processes", how: NO_TARGET },
  { screen: "drills", state: "loading-mock", src: "t12:state-loading-processes", how: HELD },
  { screen: "drills", state: "empty", src: "t12:processes-empty", how: `${REAL} (fresh store)` },
  { screen: "drills", state: "picker", src: { "1440": "t12:drill-picker-1440" }, how: REAL, single: "390: drills are read-only at phone width (the picker never opens)" },
  { screen: "drills", state: "preparing", src: { "1440": "t12:drill-preparing-1440" }, how: REAL, single: "390: the same progress panel is shown in running-390" },
  { screen: "drills", state: "running", src: "t12:drill-running", how: REAL },
  { screen: "drills", state: "pass", src: "t12:drill-pass", how: REAL },
  { screen: "drills", state: "pass-per-asset", src: { "1440": "t12:drill-pass-assets-1440" }, how: REAL, single: "390: same table, captured at 1440 only" },
  { screen: "drills", state: "reused-baseline-pass", src: { "1440": "t12:drill-reused-pass-1440" }, how: REAL, single: "390: the drill log at 390 shows it (log-390)" },
  { screen: "drills", state: "log", src: { "390": "t12:drill-log-390" }, how: REAL, single: "1440: the log is in every 1440 drill shot" },
  { screen: "drills", state: "fail-mock", src: "t12:mock-drill-fail", how: "dev knob QS_FAKE_DRILL_SHIFT_MS=35 (the faulted run's decision shifted 35 ms)" },
  { screen: "drills", state: "disagree-mock", src: "t12:mock-drill-disagree", how: "dev knobs QS_FAKE_DRILL_SHIFT_MS=35 + QS_FAKE_DRILL_LIE=1 (the fake supervisor reports pass regardless)" },
  { screen: "drills", state: "lost", src: "extra:drill-lost", how: `${REAL} (fake target stopped mid-drill; the bridge marks it lost on the connection gap)` },
  { screen: "drills", state: "process-states-mock", src: "t12:mock-process-states", how: "dev knob QS_FAKE_PROC_DEMO=1 (storm, backoff, restarting, dead, stalled, not installed)" },
  { screen: "drills", state: "drill-confirm", src: { "1440": "security1:10-drill-confirm-1440" }, how: REAL, single: "390: drills are read-only at phone width" },
  { screen: "drills", state: "running-dot-note", src: { "1440": "wow:processes-dot-note-1440" }, how: REAL, single: "390: same note under the card list" },
  { screen: "drills", state: "busy-mock", src: { "1440": "t12:mock-drill-busy-1440" }, how: BUSY, single: "390: drills are read-only at phone width" },
  { screen: "drills", state: "disconnected", src: "t12:processes-disconnected", how: `${REAL} (fake target stopped)` },
];

// ---------------------------------------------------------------- processes
const children: ChildProcess[] = [];
function killTree(p: ChildProcess) {
  if (p.exitCode !== null || p.pid === undefined) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
  else p.kill("SIGTERM");
}
function stopAll() {
  for (const p of children) killTree(p);
}
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));

const portOpen = (port: number) =>
  new Promise<boolean>((res) => {
    const s = createConnection({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), res(true)));
    s.once("error", () => res(false));
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nextBin = join(consoleDir, "node_modules", "next", "dist", "bin", "next");

function run(cmd: string[], env: Record<string, string>, label: string): Promise<number> {
  return new Promise((res) => {
    const p = spawn(process.execPath, cmd, { cwd: consoleDir, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"] });
    children.push(p);
    p.on("exit", (c) => {
      console.error(`[stage-review] ${label} exited ${c}`);
      res(c ?? 1);
    });
  });
}

// ---------------------------------------------------------------- main
for (const port of [4310, 4311, 5545]) {
  if (await portOpen(port)) {
    console.error(`[stage-review] port ${port} is in use: stop whatever runs there (console, bridge, fake target) first`);
    process.exit(1);
  }
}

if (!skipBuild) {
  // `next build` with another distDir rewrites next-env.d.ts and tsconfig.json; put them back afterwards
  const keep = ["next-env.d.ts", "tsconfig.json"].map((f) => [f, readFileSync(join(consoleDir, f), "utf8")] as const);
  const code = await run([nextBin, "build"], { QS_NEXT_DIST_DIR: DIST }, "next build");
  for (const [f, s] of keep) writeFileSync(join(consoleDir, f), s);
  if (code !== 0) process.exit(code);
}

const failedFlows: string[] = [];
try {
  const server = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", "4310"], {
    cwd: consoleDir,
    env: { ...process.env, QS_NEXT_DIST_DIR: DIST, QS_STATUSD_ADDR: STATUSD },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(server);
  for (let i = 0; !(await portOpen(4310)); i++) {
    if (i > 60 || server.exitCode !== null) throw new Error("the console did not start on 127.0.0.1:4310");
    await sleep(500);
  }
  const baseDb = join(mkdtempSync(join(tmpdir(), "qs-review-db-")), "bridge.sqlite");
  for (const f of FLOWS) {
    if (only && !only.includes(f.id)) continue;
    rmSync(join(RAW, f.id), { recursive: true, force: true });
    console.error(`[stage-review] flow ${f.id} (${f.file})`);
    const code = await run(["--import", "tsx", f.file, join(RAW, "_plain", f.id)], {
      QS_REVIEW_OUT: RAW,
      QS_REVIEW_FLOW: f.id,
      QS_STATUSD_ADDR: STATUSD,
      QS_BRIDGE_DB: baseDb, // screenshots.ts and states.ts share one store; the others make their own
      ...f.env,
    }, `flow ${f.id}`);
    if (code !== 0) failedFlows.push(f.id);
    // a flow that died may leave its bridge / fake behind: wait for the ports to free
    for (let i = 0; i < 20 && ((await portOpen(4311)) || (await portOpen(5545))); i++) await sleep(500);
  }
} finally {
  stopAll();
}

// ---------------------------------------------------------------- name, copy, manifest, a11y
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (/\.png$/.test(f)) rmSync(join(OUT, f));

interface Captured { file: string; full?: string; entry: Entry; w: W; meta?: { audit?: AuditResult; noAudit?: string } }
const captured: Captured[] = [];
const missing: { label: string; why: string }[] = [];
let nn = 0;
for (const e of ENTRIES) {
  nn++;
  const idx = String(nn).padStart(2, "0");
  for (const w of WIDTHS) {
    const src = typeof e.src === "string" ? `${e.src}-${w}` : e.src[w];
    const label = `${idx}-${e.screen}-${e.state}-${w}`;
    if (!src) {
      missing.push({ label, why: e.single ?? "not captured" });
      continue;
    }
    const [flow, name] = src.split(":");
    const png = join(RAW, flow, `${name}.png`);
    if (!existsSync(png)) {
      missing.push({ label, why: failedFlows.includes(flow) ? `flow ${flow} failed before reaching this state` : `the flow produced no ${name}.png` });
      continue;
    }
    const file = `${label}.png`;
    copyFileSync(png, join(OUT, file));
    const c: Captured = { file, entry: e, w };
    const full = join(RAW, flow, `${name}-full.png`);
    if (existsSync(full)) {
      c.full = `${label}-full.png`;
      copyFileSync(full, join(OUT, c.full));
    }
    const meta = join(RAW, flow, `${name}.json`);
    if (existsSync(meta)) c.meta = JSON.parse(readFileSync(meta, "utf8"));
    captured.push(c);
  }
}

const SCREEN_NAME: Record<Entry["screen"], string> = {
  session: "Session (launch link)",
  line: "Line",
  timing: "Timing",
  events: "Events",
  "event-review": "Event review",
  validation: "Validation",
  settings: "Settings",
  drills: "Processes & drills",
};
const reach = (how: string) => (how.startsWith("intercepted") ? "intercepted" : how.startsWith("dev knob") ? "dev knob" : how.startsWith("seeded") ? "seeded" : "real fake-target flow");
const md: string[] = [
  `# UI gate ${GATE}: review captures`,
  "",
  `Staged by \`console/scripts/stage-review.ts\` on ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. The flows ran against the **dev fake target**, not QNX, because the QNX target can't be reached yet. Every shot taken after the target's hello shows the "Dev fixture · not from QNX" chip. First-run and loading shots come before any hello, so the console doesn't yet know the source and shows no chip.`,
  "",
  "- Each file is a **viewport** capture: 1440×900 at 1x, or 390×844 at 2x (phone, touch). Where the page scrolls, there is one extra full-page capture with the same name plus `-full`. In 390 full-page shots the fixed tab bar is painted mid-page; that comes from full-page capture, not from the layout. The fixed status strip and tab bar land mid-page in every `-full` capture, so never use one as a submission screenshot.",
  "- A filename containing `mock` was reached by **intercepting** the page's bridge traffic or by a **dev knob** on the fake target. A filename containing `seeded` shows records written into the bridge store from the host detector run; the page carries a visible SEEDED chip. All other files come from the real path: fake target → bridge → console.",
  "- Numbers follow the order Session, Line, Timing, Events, Event review, Validation, Settings, Processes & drills. The 1440 and 390 shots of one state share a number.",
  "",
  "| File | Screen | State | Width | How it was reached |",
  "|---|---|---|---|---|",
  ...captured.map((c) => `| \`${c.file}\`${c.full ? ` (+ \`-full\`)` : ""} | ${SCREEN_NAME[c.entry.screen]} | ${c.entry.state} | ${c.w} | ${reach(c.entry.how)}: ${c.entry.how.replace(/^(intercepted|dev knob|seeded)[: ]*/, "")} |`),
  "",
  "## Not staged",
  "",
  ...(missing.length ? missing.map((m) => `- \`${m.label}\`: ${m.why}`) : ["- none"]),
  ...(failedFlows.length ? ["", `Flows that exited with an error: ${failedFlows.join(", ")}.`] : []),
  "",
];
writeFileSync(join(OUT, "MANIFEST.md"), md.join("\n"));
writeFileSync(join(OUT, "A11Y.md"), a11yReport(captured));
if (!keepRaw && !process.env.QS_REVIEW_RAW) rmSync(RAW, { recursive: true, force: true });
const files = readdirSync(OUT).filter((f) => f.endsWith(".png")).length;
console.error(`[stage-review] ${files} screenshots (${captured.length} states x widths) in ${OUT}; ${missing.length} not staged${failedFlows.length ? `; failed flows: ${failedFlows.join(", ")}` : ""}`);
process.exit(failedFlows.length ? 1 : 0);

// ---------------------------------------------------------------- A11Y.md
function a11yReport(cs: Captured[]): string {
  const audited = cs.filter((c) => c.meta?.audit);
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  let axeWcag = 0, axeBp = 0, sweepFail = 0, exempt = 0;
  const byImpact: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  const axeRules = new Map<string, { help: string; impact: string | null; wcag: boolean; states: Set<string>; nodes: number }>();
  const patterns = new Map<string, { f: SweepFailure; states: Set<string>; n: number; examples: Set<string> }>();
  for (const c of audited) {
    const a = c.meta!.audit!;
    for (const v of a.axe) {
      if (v.wcag) axeWcag++;
      else axeBp++;
      byImpact[v.impact ?? "n/a"] = (byImpact[v.impact ?? "n/a"] ?? 0) + 1;
      const r = axeRules.get(v.id) ?? { help: v.help, impact: v.impact, wcag: v.wcag, states: new Set(), nodes: 0 };
      r.states.add(c.file);
      r.nodes += v.nodes.length;
      axeRules.set(v.id, r);
    }
    sweepFail += a.sweep.failures.length;
    exempt += a.sweep.exempt.length;
    for (const f of a.sweep.failures) {
      byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
      const key = `${f.kind}|${f.fg}|${f.bg}|${f.need}`;
      const p = patterns.get(key) ?? { f, states: new Set(), n: 0, examples: new Set() };
      p.states.add(c.file);
      p.n++;
      if (p.examples.size < 3) p.examples.add(f.text || f.selector);
      patterns.set(key, p);
    }
  }
  const noAudit = cs.filter((c) => c.meta?.noAudit);
  const L: string[] = [
    `# UI gate ${GATE}: accessibility pass`,
    "",
    `Run in every captured state by \`console/e2e/a11y.ts\`. ${/^review-\d+$/.test(outName) ? "Nothing has been fixed; the gate decides what to fix." : `Re-captured after the UI gate ${GATE} fix pass.`}`,
    "",
    "- **axe-core** runs with all rules. A violation counts as WCAG when its rule carries a `wcagNa`/`wcagNaa` tag; the rest are axe best-practice rules.",
    "- **Contrast sweep:** every visible element with its own text, every empty field's placeholder, every control drawn as a shape (its fill or border against what lies around it), and every focus indicator. Focus indicators are measured with `:focus-visible` forced through the DevTools protocol, so no element is actually focused.",
    "  - **Effective background:** found by walking the ancestors, compositing each background colour (with its alpha) over the page colour, and applying translucent ancestors' opacity.",
    "  - **Thresholds (WCAG AA):** 4.5:1 for normal text and placeholders; 3:1 for large text (24 px or more, or 18.66 px bold or more), control boundaries and focus indicators.",
    "  - **Exempt:** disabled controls, listed in each state's \"exempt\" count. Text is exempt as part of an inactive component (WCAG 1.4.3); boundaries and focus are exempt under 1.4.11.",
    "  - **Not covered:** backgrounds painted by sibling layers, gradients and images (states that have them list \"skipped\"); waveform canvases, which contain no text; and boundary checks for borderless text buttons and links, whose text contrast is checked instead.",
    "",
    "## Headline",
    "",
    `- States audited: **${audited.length}** of ${cs.length} captures (${noAudit.length} not audited: ${noAudit.map((c) => `\`${c.file}\``).join(", ") || "none"}${noAudit[0] ? `, because the state lasts only ${noAudit[0].meta!.noAudit!.replace(/^held /, "")}` : ""}).`,
    `- axe violations (rule × state): **${axeWcag} WCAG**, **${axeBp} best-practice**. By impact: ${Object.entries(byImpact).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}. Distinct rules: ${axeRules.size}.`,
    `- Contrast sweep failures: **${sweepFail}**. By kind: ${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}. Exempt (disabled): ${exempt}.`,
    "",
    "### axe rules that fail",
    "",
    "| Rule | Impact | WCAG | States | Nodes | Help |",
    "|---|---|---|---|---|---|",
    ...[...axeRules].sort((a, b) => b[1].states.size - a[1].states.size).map(([id, r]) => `| \`${id}\` | ${r.impact ?? ""} | ${r.wcag ? "yes" : "best practice"} | ${r.states.size} | ${r.nodes} | ${esc(r.help)} |`),
    "",
    "### Recurring contrast failures (same colours, same threshold)",
    "",
    "| Kind | Ratio | Needs | Foreground | Background | States | Occurrences | Examples |",
    "|---|---|---|---|---|---|---|---|",
    ...[...patterns.values()].sort((a, b) => b.n - a.n).map((p) => `| ${p.f.kind} | ${p.f.ratio} | ${p.f.need} | \`${p.f.fg}\` | \`${p.f.bg}\` | ${p.states.size} | ${p.n} | ${esc([...p.examples].join(" · ")).slice(0, 120)} |`),
    "",
    "## Per state",
    "",
  ];
  for (const c of cs) {
    L.push(`### \`${c.file}\``, "");
    if (c.meta?.noAudit) {
      L.push(`Not audited: ${c.meta.noAudit}.`, "");
      continue;
    }
    const a = c.meta?.audit;
    if (!a) {
      L.push("No audit recorded.", "");
      continue;
    }
    if (a.error) L.push(`Audit error: ${a.error}`, "");
    L.push(`axe: ${a.axe.length ? `${a.axe.length} rule(s)` : "no violations"} · sweep: ${a.sweep.checked} checked, ${a.sweep.failures.length} failing, ${a.sweep.exempt.length} exempt${a.sweep.skipped.length ? `, ${a.sweep.skipped.length} skipped (gradient or image background)` : ""}`, "");
    for (const v of a.axe) {
      L.push(`- axe \`${v.id}\` (${v.impact ?? "n/a"}${v.wcag ? ", WCAG" : ", best practice"}): ${esc(v.help)}`);
      for (const n of v.nodes) L.push(`  - \`${esc(n.target)}\`: ${esc(n.summary)}`);
    }
    if (a.axe.length) L.push("");
    if (a.sweep.failures.length) {
      const rows = new Map<string, { f: SweepFailure; n: number }>();
      for (const f of a.sweep.failures) {
        const k = `${f.kind}|${f.selector}|${f.text}|${f.ratio}|${f.fg}|${f.bg}`;
        const r = rows.get(k) ?? { f, n: 0 };
        r.n++;
        rows.set(k, r);
      }
      L.push("| Kind | Selector | Text | Ratio | Needs | Fg | Bg | Note |", "|---|---|---|---|---|---|---|---|");
      for (const { f, n } of rows.values()) L.push(`| ${f.kind}${n > 1 ? ` ×${n}` : ""} | \`${esc(f.selector)}\` | ${esc(f.text)} | ${f.ratio} | ${f.need} | \`${f.fg}\` | \`${f.bg}\` | ${esc(f.note ?? "")} |`);
      L.push("");
    }
  }
  return L.join("\n");
}
