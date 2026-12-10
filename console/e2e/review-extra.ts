// DEV ONLY: the review states the other flows (screenshots.ts, states.ts, t11.ts, t12.ts) don't reach: every screen
// with no target ever connected, Timing with no events, the Line's live sequence between the decision and all-safe
// (trigger, braking) and a replay stopped mid-run (aborted), Settings loading and pending, the Events list loading,
// the class filter and whole-recording view at phone width, a drill whose end line never arrived (lost), and every
// screen with the target disconnected. Run by scripts/stage-review.ts (QS_REVIEW_OUT set), which names and indexes
// the captures; on its own it writes plain PNGs to the given directory.
// Same preconditions as screenshots.ts: the console running (next start) with QS_STATUSD_ADDR=127.0.0.1:5545, no
// bridge running. Names with `mock-` are reached by intercepting the page's bridge traffic (held, never answered) or
// by a fake-target knob (QS_FAKE_SETTINGS_SILENT); everything else is the real fake-target -> bridge -> console path.
// Usage: QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/review-extra.ts [outDir]
import { type BrowserContext, type Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewShot } from "./review-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "dev-review-extra"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = join(mkdtempSync(join(tmpdir(), "qs-review-")), "bridge.sqlite");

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

async function shot(p: Page, name: string, opts: { noAudit?: string } = {}) {
  if (await reviewShot(p, name, opts)) return;
  await p.screenshot({ path: join(out, `${name}.png`) });
  console.error(`  ${name}.png`);
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const browser = await launchBrowser();
const ctx = (w: "1440" | "390"): Promise<BrowserContext> =>
  w === "1440"
    ? browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    : browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const W = ["1440", "390"] as const;
const SCREENS = ["timing", "events", "validation", "settings", "processes"] as const;

try {
  const pages = Object.fromEntries(await Promise.all(W.map(async (w) => [w, await (await ctx(w)).newPage()] as const))) as Record<(typeof W)[number], Page>;
  const desk = pages["1440"];

  // ---- first run: a bridge that has never seen a target (the Line's own is in screenshots.ts)
  await start("bridge", "bridge/main.ts", "listening");
  for (const s of SCREENS) {
    for (const w of W) {
      const p = pages[w];
      await p.goto(`${BASE}/${s}`);
      // Line, Settings and Processes show the "No QNX target connected" panel; the others their own first-run view
      await p.locator('[data-testid="strip"]').waitFor({ timeout: 20000 });
      if (s === "settings" || s === "processes") await p.getByText("No QNX target connected").first().waitFor({ timeout: 20000 });
      await sleep(1500);
      await shot(p, `firstrun-${s}-${w}`);
    }
  }

  // ---- connected, empty store: Timing with no events, the Events list at phone width
  await fake();
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/timing`);
    await connected(p);
    await sleep(1500);
    await shot(p, `timing-empty-${w}`);
  }
  await pages["390"].goto(`${BASE}/events`);
  await connected(pages["390"]);
  await pages["390"].getByText("No closed events yet.").waitFor({ timeout: 15000 });
  await shot(pages["390"], "events-empty-390");

  // ---- Line: first trigger (1.9 s before the decision: captured, not audited), then braking
  for (const w of W) {
    await pages[w].goto(`${BASE}/line`);
    await connected(pages[w]);
    await pages[w].getByTestId("banner-summary").first().waitFor({ timeout: 20000 });
  }
  await desk.getByRole("button", { name: /Replay event/ }).click();
  await desk.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await desk.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click(); // M3: the confirm step
  await desk.locator('[data-testid="system-pill"][data-status="detecting"]').waitFor({ timeout: 30000 });
  await Promise.all(W.map((w) => pages[w].locator('[data-testid="system-pill"][data-status="detecting"]').waitFor({ timeout: 5000 })));
  for (const w of W) await shot(pages[w], `line-trigger-${w}`, { noAudit: "held 1.9 s by the fixture (first trigger to decision); the same components are audited in the decision and braking states" });
  await desk.getByTestId("decision-banner").waitFor({ timeout: 30000 });
  await sleep(5000);
  for (const w of W) await shot(pages[w], `line-braking-${w}`);
  await sleep(26000); // the fixture closes its event ~29 s after the start

  // ---- Line: a replay stopped by the operator before it ends (the fake reports it aborted)
  await desk.getByRole("button", { name: /Replay event/ }).click();
  await desk.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await desk.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click(); // M3: the confirm step
  await desk.getByRole("button", { name: /Stop replay/ }).waitFor({ timeout: 15000 });
  await sleep(1000);
  await desk.getByRole("button", { name: /Stop replay/ }).click();
  await desk.getByTestId("stop-replay-confirm").getByRole("button", { name: "Stop replay" }).click(); // M3
  for (const w of W) {
    await pages[w].getByTestId("replay-aborted").waitFor({ timeout: 15000 });
    await sleep(500);
    await shot(pages[w], `line-aborted-${w}`);
  }

  // ---- Event review whole recording and the validation class filter, at phone width
  {
    const p = pages["390"];
    await p.goto(`${BASE}/events`);
    await connected(p);
    const link = p.getByRole("link", { name: /hero-ridgecrest-38457511/ }).first();
    await link.waitFor({ timeout: 30000 });
    await link.click();
    await p.getByRole("button", { name: "Whole recording" }).waitFor({ timeout: 15000 });
    await p.locator('[data-testid^="strip-"] canvas').first().waitFor({ timeout: 15000 });
    await p.getByRole("button", { name: "Whole recording" }).click();
    await sleep(800);
    await shot(p, "event-review-whole-390");
    await p.goto(`${BASE}/validation`);
    await connected(p);
    await p.getByRole("button", { name: /Run validation/ }).click();
    for (const l of [/^Local no-stop/, /^Teleseism/, /^Glitch/]) await p.getByRole("checkbox", { name: l }).uncheck({ force: true });
    await sleep(300);
    await shot(p, "validation-run-picker-390");
    await p.keyboard.press("Escape");
  }

  // ---- held loading: Settings and the Events list (the page's bridge socket and history never answer)
  for (const w of W) {
    const c = await ctx(w);
    await c.routeWebSocket(/:4311\/ws/, () => {});
    await c.route(/:4311\/api\/events/, () => {});
    const p = await c.newPage();
    for (const s of ["settings", "events"] as const) {
      await p.goto(`${BASE}/${s}`);
      await p.locator('[aria-busy="true"]').first().waitFor({ timeout: 10000 });
      await sleep(400);
      await shot(p, `mock-loading-${s}-${w}`);
    }
    await c.close();
  }

  // ---- Settings pending: statusd accepts, the "detector" never confirms (fake knob QS_FAKE_SETTINGS_SILENT)
  await stop("fake");
  await fake({ QS_FAKE_SETTINGS_SILENT: "1" });
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/settings`);
    await connected(p);
    await p.getByLabel(/^Trigger ratio/).waitFor();
    await sleep(800);
    await p.getByLabel(/^Trigger ratio/).fill("6");
    await p.getByRole("button", { name: /Save and apply/ }).click();
    await p.getByTestId("settings-confirm").getByRole("button", { name: "Apply" }).click(); // M3
  }
  await sleep(600);
  for (const w of W) await shot(pages[w], `mock-settings-pending-${w}`);
  await sleep(10500); // the console's confirmation wait (10 s), then retry / stop waiting
  for (const w of W) await shot(pages[w], `mock-settings-pending-slow-${w}`);
  await stop("fake");
  await fake();

  // ---- a drill whose end line never arrives: statusd's link drops mid-drill, the bridge marks it lost
  await desk.goto(`${BASE}/processes`);
  await connected(desk);
  await desk.getByRole("heading", { name: "Processes & drills" }).waitFor();
  await sleep(800);
  await desk.getByRole("button", { name: /Run drill/ }).first().click();
  await desk.getByRole("button", { name: /^Kill forecaster/ }).click();
  await desk.getByTestId("drill-confirm").getByRole("button", { name: "Run drill" }).click(); // M3
  await desk.getByTestId("drill-progress").waitFor({ timeout: 15000 });
  await sleep(4000);
  await stop("fake");
  await sleep(1500);
  await fake();
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/processes`);
    await connected(p);
    await p.getByText(/connection gap/).first().waitFor({ timeout: 20000 });
    await sleep(800);
    await shot(p, `drill-lost-${w}`);
  }

  // ---- target disconnected on every screen (the Line's and Processes' own are in screenshots.ts / t12.ts). A page
  // loaded after the loss has never seen the target, so it shows first-run: each page sees the target, loses it, and
  // then moves between screens by client-side navigation (the console keeps its last-known state).
  for (const w of W) {
    await pages[w].goto(`${BASE}/events`);
    await connected(pages[w]);
    await pages[w].getByRole("link", { name: /hero-ridgecrest-38457511/ }).first().waitFor({ timeout: 15000 });
  }
  const href = await desk.getByRole("link", { name: /hero-ridgecrest-38457511/ }).first().getAttribute("href");
  await stop("fake");
  const lost = (p: Page) => p.locator('[data-testid="strip"][data-conn="lost"]').waitFor({ timeout: 20000 });
  for (const w of W) {
    const p = pages[w];
    await lost(p);
    await sleep(1000);
    await shot(p, `disconnected-events-${w}`);
    await p.locator(`a[href="${href}"]:visible`).first().click();
    await p.waitForURL((u) => u.pathname === href);
    await lost(p);
    await sleep(1500);
    await shot(p, `disconnected-event-review-${w}`);
    for (const s of ["timing", "validation", "settings"] as const) {
      await p.locator(`a[href="/${s}"]:visible`).first().click();
      await p.waitForURL((u) => u.pathname === `/${s}`);
      await lost(p);
      await sleep(1000);
      await shot(p, `disconnected-${s}-${w}`);
    }
  }
} finally {
  for (const n of [...procs.keys()]) await stop(n);
  await browser.close();
}
console.error(`screenshots in ${out}`);
