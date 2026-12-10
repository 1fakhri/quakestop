// DEV ONLY: screenshots of Processes & drills through the real path dev fake target -> bridge -> console, at 1440
// and 390. Same preconditions as t11.ts: the console running (pnpm start) with QS_STATUSD_ADDR=127.0.0.1:5545 and
// no bridge running. The bridge gets a throwaway store (QS_BRIDGE_DB), so "No drill run yet" is real.
// Files named `mock-` come from fake-target knobs that seed results QNX never produced (QS_FAKE_DRILL_SHIFT_MS,
// QS_FAKE_DRILL_LIE, QS_FAKE_PROC_DEMO) or from an intercepted reply (E_BUSY), for layout review only; they go to
// `_mock-not-for-pitch/`. Everything else is the dev fake target's own output, which carries the dev-fixture chip.
// Usage: QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/t12.ts [outDir]
import { type BrowserContext, type Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewShot } from "./review-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "dev-t12"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = join(mkdtempSync(join(tmpdir(), "qs-t12-")), "bridge.sqlite");

const procs = new Map<string, ChildProcess>();
function start(name: string, file: string, ready: string, env: Record<string, string> = {}): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, ["--import", "tsx", join(here, "..", file)], { env: { ...process.env, QS_BRIDGE_DB: db, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    procs.set(name, p);
    p.stderr!.on("data", (d) => String(d).includes(ready) && res());
    p.on("exit", (c) => rej(new Error(`${file} exited ${c}`)));
  });
}
async function stop(name: string) {
  const p = procs.get(name);
  if (!p) return;
  procs.delete(name);
  p.removeAllListeners("exit");
  await new Promise<void>((r) => {
    p.once("exit", () => r());
    p.kill();
  });
}
const fake = (env: Record<string, string> = {}) => start("fake", "dev/fake-target.ts", "DEV FIXTURE", env);

const MOCK_DIR = "_mock-not-for-pitch";
mkdirSync(join(out, MOCK_DIR), { recursive: true });
async function shot(p: Page, name: string, full = false) {
  if (await reviewShot(p, name)) return; // scripts/stage-review.ts
  const rel = name.startsWith("mock-") ? join(MOCK_DIR, `${name}.png`) : `${name}.png`;
  await p.screenshot({ path: join(out, rel), fullPage: full });
  console.error(`  ${rel}`);
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const browser = await launchBrowser();
const ctx = (w: "1440" | "390"): Promise<BrowserContext> =>
  w === "1440"
    ? browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    : browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const W = ["1440", "390"] as const;

async function open(p: Page) {
  await p.goto(`${BASE}/processes`);
  await connected(p);
  await p.getByRole("heading", { name: "Processes & drills" }).waitFor();
  await sleep(800);
}
/** run a drill from the desktop picker and wait for its verdict */
async function runDrill(p: Page, label: RegExp, until: RegExp = /Same decision, same time|Drill failed|Console and target disagree/) {
  await open(p);
  await p.getByRole("button", { name: /Run drill/ }).first().click();
  await p.getByRole("button", { name: label }).click();
  await p.getByTestId("drill-confirm").getByRole("button", { name: "Run drill" }).click(); // M3
  await p.getByTestId("drill-progress").waitFor({ timeout: 15000 });
  await p.getByText(until).first().waitFor({ timeout: 150000 });
  await sleep(800);
}

try {
  await start("bridge", "bridge/main.ts", "listening");
  await fake();
  await sleep(1500);
  const pages = Object.fromEntries(await Promise.all(W.map(async (w) => [w, await (await ctx(w)).newPage()] as const))) as Record<(typeof W)[number], Page>;
  const desk = pages["1440"];

  // ---- loading (the bridge's WebSocket held)
  for (const w of W) {
    const c = await ctx(w);
    await c.routeWebSocket(/:4311\/ws/, () => {});
    const p = await c.newPage();
    await p.goto(`${BASE}/processes`);
    await p.locator('[aria-busy="true"]').first().waitFor({ timeout: 10000 });
    await sleep(400);
    await shot(p, `state-loading-processes-${w}`);
    await c.close();
  }

  // ---- empty: no drill yet, live process table
  for (const w of W) {
    const p = pages[w];
    await open(p);
    await p.getByTestId("drills-empty").waitFor();
    await shot(p, `processes-empty-${w}`, w === "390");
  }
  await desk.getByRole("button", { name: /Run drill/ }).click();
  await desk.getByText("Run a fault drill").waitFor();
  await sleep(300);
  await shot(desk, "drill-picker-1440");
  await desk.keyboard.press("Escape");

  // ---- "all": fresh baseline, then the faulted run; preparing, running, pass
  await desk.getByRole("button", { name: /Run drill/ }).click();
  await desk.getByRole("button", { name: /^All four/ }).click();
  await desk.getByTestId("drill-confirm").getByRole("button", { name: "Run drill" }).click(); // M3
  await desk.getByTestId("drill-progress").waitFor({ timeout: 15000 });
  await sleep(600);
  await shot(desk, "drill-preparing-1440");
  await desk.getByText("Faulted replay running").waitFor({ timeout: 90000 });
  await sleep(9000); // faults land: hog from 3 s before the first trigger, forecaster kill, flat-line, asset kill after the decision
  for (const w of W) {
    const p = pages[w];
    if (w !== "1440") await open(p);
    await shot(p, `drill-running-${w}`, w === "390");
  }
  await desk.getByText(/Same decision, same time|Drill failed|Console and target disagree/).first().waitFor({ timeout: 90000 });
  await sleep(800);
  for (const w of W) {
    const p = pages[w];
    await open(p);
    await shot(p, `drill-pass-${w}`, true);
  }
  await desk.getByText("First trigger → command, per asset").click();
  await sleep(300);
  await shot(desk, "drill-pass-assets-1440", true);

  // ---- a second drill reuses the baseline (kill_asset), then the log
  await runDrill(desk, /^Kill asset controller/);
  await shot(desk, "drill-reused-pass-1440", true);
  await pages["390"].goto(`${BASE}/processes`);
  await connected(pages["390"]);
  await sleep(800);
  await pages["390"].getByText("Drill log").scrollIntoViewIfNeeded();
  await shot(pages["390"], "drill-log-390");

  // ---- target disconnected: last known table kept, drill buttons disabled with the reason
  await stop("fake");
  await sleep(1500);
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/processes`);
    await p.getByText(/target is disconnected/i).first().waitFor({ timeout: 20000 }).catch(() => {});
    await sleep(800);
    await shot(p, `processes-disconnected-${w}`, w === "390");
  }

  // ---- mock: a failed drill (the faulted run's decision shifted 35 ms by the fake)
  await fake({ QS_FAKE_DRILL_SHIFT_MS: "35" });
  await runDrill(desk, /^CPU hog/);
  await shot(desk, "mock-drill-fail-1440", true);
  await pages["390"].goto(`${BASE}/processes`);
  await connected(pages["390"]);
  await sleep(800);
  await shot(pages["390"], "mock-drill-fail-390", true);

  // ---- mock: console and target disagree (the fake's "supervisor" reports pass regardless)
  await stop("fake");
  await fake({ QS_FAKE_DRILL_SHIFT_MS: "35", QS_FAKE_DRILL_LIE: "1" });
  await runDrill(desk, /^Kill forecaster/);
  await shot(desk, "mock-drill-disagree-1440", true);
  await pages["390"].goto(`${BASE}/processes`);
  await connected(pages["390"]);
  await sleep(800);
  await shot(pages["390"], "mock-drill-disagree-390", true);

  // ---- mock: process states (storm, backoff, restarting, dead, not installed)
  await stop("fake");
  await fake({ QS_FAKE_PROC_DEMO: "1" });
  for (const w of W) {
    const p = pages[w];
    await open(p);
    await shot(p, `mock-process-states-${w}`, w === "390");
  }
  // ---- B3 (same dev knob): the Line twin while asset controllers are down or stalled: their glyphs turn serious
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/line`);
    await connected(p);
    await p.getByTestId("decision-timeline").waitFor();
    await sleep(800);
    await p.locator('[aria-label="Line twin"]').evaluate((el, block) => el.scrollIntoView({ block: block as ScrollLogicalPosition }), w === "390" ? "start" : "center");
    await sleep(300);
    await shot(p, `mock-line-controller-fault-${w}`);
  }

  // ---- mock: E_BUSY refused inline (an intercepted reply; the console's own state had not seen the run yet)
  {
    const c = await ctx("1440");
    await c.route(/:4311\/api\/commands$/, (r) => r.fulfill({ status: 409, json: { type: "reply", ok: false, error: "E_BUSY", detail: "a replay or drill is running" } }));
    const p = await c.newPage();
    await open(p);
    await p.getByRole("button", { name: /Run drill/ }).first().click();
    await p.getByRole("button", { name: /^Flat-line station/ }).click();
    await p.getByTestId("drill-confirm").getByRole("button", { name: "Run drill" }).click(); // M3
    await p.getByRole("alert").filter({ hasText: /busy/ }).waitFor();
    await sleep(300);
    await shot(p, "mock-drill-busy-1440");
    await c.close();
  }
} finally {
  for (const n of [...procs.keys()]) await stop(n);
  await browser.close();
}
console.error(`screenshots in ${out}`);
