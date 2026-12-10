// DEV ONLY: screenshots of the wow/polish pass (pitch/screenshots/wow/), the changed screens only, at 1440 and 390.
// Starts `next start` (needs a `pnpm build` first), the bridge (dev session, its own sqlite) and the dev fake target
// on 127.0.0.1:5545, and stops all three before it exits.
//
// Real path (dev fake target, labelled "Dev fixture · not from QNX" by the console itself):
//   Line idle, the decision moment, all safe and the last-event strip; Events titles; Event review (Ridgecrest);
//   the replay picker; Validation after a real dev run (the empty chart state); Processes (the dot note).
// Seeded (file names start with "seeded-", and a visible chip on the page says what was seeded):
//   - Event review of Cianjur: two event records written into the bridge store, built from the committed detector
//     core's host run on the Cianjur recording (shipped settings: dense, 2 of 3): the earthquake's event, where only
//     GE.BBJI triggers (origin + 14.50 s and + 18.23 s), no second station inside 3 s, no decision; and the separate
//     event a later GE.UGM trigger opens (+ 57.79 s and + 62.46 s), also level 0. The fake target cannot replay Cianjur.
//   - Validation chart: a run written into the store from host-run results (QS_HOST_RESULTS: one JSON line per
//     validation event, {event_id, expected, got_level, warning_s}); skipped when the variable is not set.
//
// Usage: pnpm build && QS_HOST_RESULTS=<file> tsx e2e/wow.ts [outDir]
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { reviewShot } from "./review-hook.ts";
import { Store } from "../bridge/db.ts";

const here = dirname(fileURLToPath(import.meta.url));
const consoleDir = join(here, "..");
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "wow"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const STATUSD = "127.0.0.1:5545";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = join(mkdtempSync(join(tmpdir(), "qs-wow-")), "bridge.sqlite");
const env = { QS_BRIDGE_DB: db, QS_STATUSD_ADDR: STATUSD };

// ---------------------------------------------------------------- seeded records
function seedCianjur(store: Store): string {
  // a replay "now": origin at replay start + 5 s, picks at origin + the host run's trigger times. The host run (and the
  // committed host_replay tool) shows two events in the recording: GE.BBJI (the earthquake's own event) and, later,
  // GE.UGM, which opens a separate event; both close at level 0.
  const startMs = Date.now() - 600_000;
  const originNs = BigInt(startMs + 5000) * 1_000_000n;
  const at = (s: number) => (originNs + BigInt(Math.round(s * 1e9))).toString();
  const ev = (first: number, station: string, again: number) => ({
    id: `ev-${startMs + 5000 + Math.round(first * 1000)}-seeded`, source: "replay" as const, corpus_id: "hero-cianjur-20221121",
    started_at: startMs + 5000 + Math.round(first * 1000),
    picks: [{ station, t: at(first) }, { station, t: at(again) }],
    // statusd closes every event with its final budget: wave_s (first trigger - origin), the event.conf link delay
    // (40 ms), no vote_s without a decision
    budget: { wave_s: first, link_ms: 40, vote_s: null as unknown as number, decide_to_cmd_us: {} },
    forecast: [], commands: [], final_level: 0 as const, escalated_by_ai: false, mode_fallback: false, settings_rev: 0,
    label: "no_stop", mag: 5.49, name: "Cianjur", site_mode: "fixed", dev_fixture: true,
  });
  const quake = ev(14.5, "GE.BBJI", 18.23);
  store.upsertEvent(quake);
  store.upsertEvent(ev(57.79, "GE.UGM", 62.46));
  return quake.id;
}

function seedHostRun(store: Store, path: string): string {
  const rows = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) as { event_id: string; expected: "stop" | "no_stop"; got_level: number; warning_s?: number | null; missing?: boolean }[];
  const results = rows.filter((r) => !r.missing).map((r) => ({
    event_id: r.event_id, expected: r.expected, got: (r.got_level === 2 ? "stop" : "no_stop") as "stop" | "no_stop",
    warning_s: r.got_level === 2 && typeof r.warning_s === "number" ? r.warning_s : null, decide_to_cmd_us: null,
  }));
  const s = (e: string, g: string) => results.filter((r) => r.expected === e && r.got === g).length;
  const id = "run-seeded-host";
  store.saveRun({
    id, set_id: "validation", settings_hash: "seeded-host-run", started_at: Date.now(), finished_at: Date.now(), status: "done",
    planned: results.length, results, dev_fixture: true,
    summary: { total: results.length, correct_stops: s("stop", "stop"), correct_no_stops: s("no_stop", "no_stop"), false_stops: s("no_stop", "stop"), misses: s("stop", "no_stop"), timeouts: 0, errors: 0, worst_decide_to_cmd_us: null },
  });
  return id;
}

/**
 * A visible "seeded" label, inline in the page header's pill row ([data-seeded-slot], inside the main landmark), so it
 * covers nothing (UI gate 2, N14 / §3 region). The short text is on the chip; the full note is its tooltip.
 */
async function seededChip(p: Page, text: string, _full = false) {
  await p.evaluate((t) => {
    // the slot in view (a scrolled viewport shot), else the page header's
    const slots = [...document.querySelectorAll("[data-seeded-slot]")];
    const inView = slots.find((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > 48 && r.top < window.innerHeight - 8;
    });
    const slot = inView ?? slots[0];
    if (!slot) throw new Error("no [data-seeded-slot] on this page");
    const d = document.createElement("span");
    d.id = "qs-seeded-chip";
    d.textContent = t.split(":")[0] + " · host run, not QNX";
    d.title = t;
    d.setAttribute("style", "display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;border:1px solid #f18a59;color:#ededee;font:500 13px/18px var(--font-geist-sans),system-ui,sans-serif;white-space:nowrap");
    slot.appendChild(d);
  }, text);
}

// ---------------------------------------------------------------- servers
const procs = new Map<string, ChildProcess>();
function start(name: string, args: string[], ready: string, extra: Record<string, string> = {}): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, args, { cwd: consoleDir, env: { ...process.env, ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    procs.set(name, p);
    const on = (d: Buffer) => String(d).includes(ready) && res();
    p.stdout!.on("data", on);
    p.stderr!.on("data", on);
    p.on("exit", (c) => rej(new Error(`${name} exited ${c}`)));
  });
}
async function stopAll() {
  for (const [name, p] of procs) {
    procs.delete(name);
    p.removeAllListeners("exit");
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
    else p.kill();
  }
}

async function shot(p: Page, name: string, full = false) {
  if (await reviewShot(p, name)) return; // scripts/stage-review.ts
  await p.screenshot({ path: join(out, `${name}.png`), fullPage: full });
  console.error(`  ${name}.png`);
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const hostResults = process.env.QS_HOST_RESULTS;
const browser = await launchBrowser();
const ctx = (w: "1440" | "390"): Promise<BrowserContext> =>
  w === "1440"
    ? browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    : browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const W = ["1440", "390"] as const;

try {
  // under scripts/stage-review.ts the console is already served on 4310 (its own build); otherwise start `next start`
  const review = !!process.env.QS_REVIEW_OUT;
  if (!review && !existsSync(join(consoleDir, ".next", "BUILD_ID"))) throw new Error("run `pnpm build` first");
  if (!review) await start("next", [join(consoleDir, "node_modules", "next", "dist", "bin", "next"), "start", "-H", "127.0.0.1", "-p", "4310"], "Ready");
  await start("bridge", ["--import", "tsx", "bridge/main.ts"], "listening");
  await start("fake", ["--import", "tsx", "dev/fake-target.ts"], "DEV FIXTURE");
  await sleep(1500);
  const pages = Object.fromEntries(await Promise.all(W.map(async (w) => [w, await (await ctx(w)).newPage()] as const))) as Record<(typeof W)[number], Page>;
  const desk = pages["1440"];

  // ---- Line: idle (the strip says what will appear), then one replay both pages follow
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/line`);
    await connected(p);
    await p.getByTestId("decision-timeline").waitFor();
    await sleep(800);
    await shot(p, `line-idle-${w}`);
  }
  await desk.getByRole("button", { name: /Replay event/ }).click();
  await sleep(400);
  await shot(desk, "replay-picker-places-1440");
  await desk.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await desk.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click();
  await Promise.all(W.map((w) => pages[w].getByTestId("decision-banner").waitFor({ timeout: 60000 })));
  await sleep(250);
  for (const w of W) await shot(pages[w], `line-decision-${w}`);
  await Promise.all(W.map((w) => pages[w].locator('[data-testid="tl-safe"]:not([data-pending]):not([data-partial])').waitFor({ timeout: 60000 })));
  await sleep(600);
  for (const w of W) await shot(pages[w], `line-all-safe-${w}`, w === "390");
  // after the replay ends: reload, the strip shows the last event as history
  await sleep(8000);
  await desk.reload();
  await connected(desk);
  await desk.locator('[data-testid="decision-timeline"][data-history]').waitFor({ timeout: 20000 });
  await sleep(600);
  await shot(desk, "line-last-event-1440");

  // ---- Events: catalogue place titles
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/events`);
    await connected(p);
    await p.getByText(/M7\.1 Searles Valley, CA/).filter({ visible: true }).first().waitFor({ timeout: 20000 });
    await sleep(500);
    await shot(p, `events-places-${w}`);
  }

  // ---- Event review: the Ridgecrest dev replay (real path), then the seeded Cianjur record
  await desk.getByText(/M7\.1 Searles Valley, CA/).filter({ visible: true }).first().click();
  await desk.getByTestId("event-level").waitFor({ timeout: 20000 });
  await sleep(1200);
  await shot(desk, "event-review-ridgecrest-1440", true);
  // seeded only now, so no earlier (real-path) shot shows it
  const seedStore = new Store(db);
  const cianjurId = seedCianjur(seedStore);
  seedStore.close();
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/events/${encodeURIComponent(cianjurId)}`);
    await connected(p);
    await p.getByTestId("network").waitFor({ timeout: 20000 });
    await sleep(1200);
    await seededChip(p, "SEEDED: this event record was written into the bridge store from the detector's host run on the Cianjur recording (shipped settings). Not a QNX replay.", true);
    await shot(p, `seeded-event-review-cianjur-${w}`, true);
  }

  // QS_WOW_ONLY_LINE_EVENTS=1: stop here (Line, picker, Events, Event review), for a re-shoot of those screens only
  if (process.env.QS_WOW_ONLY_LINE_EVENTS === "1") throw new Error("SKIP_REST");
  // ---- Validation: a real dev run of the Local stop class (one recording replays, the rest are refused)
  await desk.goto(`${BASE}/validation`);
  await connected(desk);
  await desk.getByRole("button", { name: /Run validation/ }).click();
  for (const l of [/^Local no-stop/, /^Teleseism/, /^Glitch/]) await desk.getByRole("checkbox", { name: l }).uncheck({ force: true });
  await desk.getByRole("button", { name: /Start run/ }).click();
  await desk.getByTestId("run-confirm").getByRole("button", { name: /Start run/ }).click();
  await desk.getByTestId("validation-progress").waitFor({ timeout: 15000 });
  await desk.getByTestId("validation-progress").waitFor({ state: "detached", timeout: 180000 });
  await sleep(800);
  await desk.reload();
  await connected(desk);
  await desk.getByTestId("warn-empty").waitFor({ timeout: 15000 });
  await desk.getByTestId("warn-empty").scrollIntoViewIfNeeded();
  await sleep(400);
  await shot(desk, "validation-chart-empty-dev-run-1440");

  // ---- Validation: the chart on the seeded host run
  if (hostResults) {
    const st = new Store(db);
    seedHostRun(st, hostResults);
    st.close();
    for (const w of W) {
      const p = pages[w];
      await p.goto(`${BASE}/validation`);
      await connected(p);
      await p.getByTestId("warn-chart").waitFor({ timeout: 20000 });
      if (w === "1440") {
        await p.getByTestId("warn-headline").scrollIntoViewIfNeeded();
        await p.evaluate(() => window.scrollBy(0, -80));
      } else await p.getByTestId("warn-chart").evaluate((el) => el.scrollIntoView({ block: "center" }));
      await sleep(600);
      await seededChip(p, "SEEDED: this run was written into the bridge store from the detector's host test run (make HOST=1 test, 75 events). Not a QNX run.");
      await shot(p, `seeded-validation-warning-chart-${w}`);
    }
    await desk.locator('[data-testid="warn-hit"]').nth(15).hover();
    await sleep(300);
    await shot(desk, "seeded-validation-warning-tooltip-1440");
    await desk.getByRole("button", { name: "Table" }).click();
    await sleep(300);
    await shot(desk, "seeded-validation-warning-table-1440");
  } else console.error("  QS_HOST_RESULTS not set: seeded chart shots skipped");

  // ---- Processes: what the running dot means
  await desk.goto(`${BASE}/processes`);
  await connected(desk);
  await desk.getByTestId("proc-dot-note").waitFor({ timeout: 20000 });
  await sleep(500);
  await shot(desk, "processes-dot-note-1440");

  // ---- Settings: a revision held until the open event closes (dev knob QS_FAKE_SETTINGS_DEFER=1; "mock" in the name)
  const fake = procs.get("fake")!;
  procs.delete("fake");
  fake.removeAllListeners("exit");
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(fake.pid), "/T", "/F"], { stdio: "ignore" });
  else fake.kill();
  await sleep(1500);
  await start("fake", ["--import", "tsx", "dev/fake-target.ts"], "DEV FIXTURE", { QS_FAKE_SETTINGS_DEFER: "1" });
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/settings`);
    await connected(p);
    await p.getByLabel(/^Trigger ratio/).waitFor();
    await sleep(800);
    await p.getByLabel(/^Trigger ratio/).fill(w === "1440" ? "5.5" : "6");
    await p.getByRole("button", { name: /Save and apply/ }).click();
    await p.getByTestId("settings-confirm").getByRole("button", { name: "Apply" }).click();
    await p.getByTestId("settings-deferred").waitFor({ timeout: 10000 });
    await p.getByTestId("settings-deferred").scrollIntoViewIfNeeded();
    await sleep(300);
    await shot(p, `mock-settings-deferred-${w}`);
    await sleep(9000); // let the held revision apply before the next width saves
  }
} catch (e) {
  if (!(e instanceof Error && e.message === "SKIP_REST")) throw e;
  console.error("  (validation and processes skipped: QS_WOW_ONLY_LINE_EVENTS=1)");
} finally {
  await browser.close();
  await stopAll();
}
console.error(`screenshots in ${out}`);
