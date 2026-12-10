// DEV ONLY: screenshots of Settings, Validation and Event review through the real path
// dev fake target -> bridge -> console, at 1440 and 390. Same preconditions as screenshots.ts: the console
// running (pnpm start) with QS_STATUSD_ADDR=127.0.0.1:5545 and no bridge running. The bridge gets a throwaway
// store (QS_BRIDGE_DB), so the empty "No validation run yet" state is real and the dev runs never mix with others.
// Held states (loading, the no-decision event) intercept bridge HTTP in the page only; files named `mock-` show a
// crafted event (for layout review), never anything from QNX, and are written to `_mock-not-for-pitch/`.
// Usage: QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/t11.ts [outDir]
import { type BrowserContext, type Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewShot } from "./review-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "dev-t11"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const BRIDGE = "http://127.0.0.1:4311";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = join(mkdtempSync(join(tmpdir(), "qs-t11-")), "bridge.sqlite");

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

// crafted events (layout review only) go to their own folder so they are never picked up for the pitch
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

try {
  await start("bridge", "bridge/main.ts", "listening");
  await start("fake", "dev/fake-target.ts", "DEV FIXTURE");
  await sleep(1500);
  const pages = Object.fromEntries(await Promise.all(W.map(async (w) => [w, await (await ctx(w)).newPage()] as const))) as Record<(typeof W)[number], Page>;
  const desk = pages["1440"];

  // ---- Settings: idle, inline errors, applied
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/settings`);
    await connected(p);
    await p.getByLabel(/Short-term window/).waitFor();
    await sleep(600);
    await shot(p, `settings-${w}`, w === "390");
  }
  for (const w of W) {
    const p = pages[w];
    await p.getByLabel(/Short-term window/).fill("5");
    await p.getByLabel(/^Trigger ratio/).fill("1.8");
    await p.getByLabel(/De-trigger ratio/).fill("2");
    // invalid values: the button is aria-disabled but still takes the press (it focuses the first error)
    await p.getByRole("button", { name: /Save and apply/ }).click({ force: true });
    await sleep(400);
    await shot(p, `settings-errors-${w}`, w === "390");
    await p.getByRole("button", { name: /Discard/ }).click();
  }
  await desk.getByLabel(/^Trigger ratio/).fill("5.5");
  await desk.getByRole("button", { name: /Save and apply/ }).click();
  await desk.getByTestId("settings-confirm").getByRole("button", { name: "Apply" }).click(); // M3
  await desk.getByTestId("settings-applied").waitFor({ timeout: 10000 });
  await sleep(300);
  await shot(desk, "settings-applied-1440");
  await pages["390"].reload();
  await connected(pages["390"]);
  await pages["390"].getByLabel(/^Trigger ratio/).fill("5");
  await pages["390"].getByRole("button", { name: /Save and apply/ }).click();
  await pages["390"].getByTestId("settings-confirm").getByRole("button", { name: "Apply" }).click(); // M3
  await pages["390"].getByTestId("settings-applied").waitFor({ timeout: 10000 });
  await pages["390"].getByTestId("settings-applied").scrollIntoViewIfNeeded();
  await sleep(300);
  await shot(pages["390"], "settings-applied-390");

  // ---- Settings: rejected by the "detector" (fake restarted with QS_FAKE_REJECT_SETTINGS=1)
  await stop("fake");
  await start("fake", "dev/fake-target.ts", "DEV FIXTURE", { QS_FAKE_REJECT_SETTINGS: "1" });
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/settings`);
    await connected(p);
    await p.getByLabel(/^Trigger ratio/).waitFor();
    await sleep(800);
    await p.getByLabel(/^Trigger ratio/).fill("6");
    await p.getByRole("button", { name: /Save and apply/ }).click();
    await p.getByTestId("settings-confirm").getByRole("button", { name: "Apply" }).click(); // M3
    await p.getByText(/The detector rejected revision/).waitFor({ timeout: 10000 });
    await p.getByText(/The detector rejected revision/).scrollIntoViewIfNeeded();
    await sleep(300);
    await shot(p, `settings-rejected-${w}`);
  }
  await stop("fake");
  await start("fake", "dev/fake-target.ts", "DEV FIXTURE");

  // ---- Validation: empty (fresh store)
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/validation`);
    await connected(p);
    await p.getByText("No validation run yet").waitFor({ timeout: 15000 });
    await sleep(500);
    await shot(p, `validation-empty-${w}`);
  }

  // ---- Events: empty list, then a replay closes an event
  await desk.goto(`${BASE}/events`);
  await connected(desk);
  await desk.getByText("No closed events yet.").waitFor({ timeout: 15000 });
  await shot(desk, "events-empty-1440");
  await desk.goto(`${BASE}/line`);
  await connected(desk);
  await desk.getByTestId("banner-summary").first().waitFor({ timeout: 20000 });
  await desk.getByRole("button", { name: /Replay event/ }).click();
  await desk.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await desk.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click(); // M3: the confirm step
  await desk.getByTestId("decision-banner").waitFor({ timeout: 30000 });
  await sleep(26000); // the fixture closes its event ~29 s after the start
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/events`);
    await connected(p);
    await p.getByRole("link", { name: /hero-ridgecrest-38457511/ }).first().waitFor({ timeout: 30000 });
    await sleep(400);
    await shot(p, `events-${w}`);
  }
  const href = await desk.getByRole("link", { name: /hero-ridgecrest-38457511/ }).first().getAttribute("href");
  const eventId = decodeURIComponent(href!.split("/").pop()!);
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}${href}`);
    await connected(p);
    await p.getByRole("button", { name: /Replay this event/ }).waitFor({ timeout: 15000 });
    await p.locator('[data-testid^="strip-"] canvas').first().waitFor({ timeout: 15000 });
    await sleep(1200);
    await shot(p, `event-review-${w}`, true);
  }
  // the phone timeline lanes without the fixed tab bar painted over them (full-page shots repeat it mid-page)
  await pages["390"].getByTestId("timeline-ai").scrollIntoViewIfNeeded();
  await pages["390"].evaluate(() => window.scrollBy(0, 120));
  await sleep(300);
  await shot(pages["390"], "event-review-timeline-390");
  await desk.getByRole("button", { name: "Whole recording" }).click();
  await sleep(500);
  await shot(desk, "event-review-whole-1440");

  // ---- Event review: not found, loading (held), and a crafted no-decision event (mock-, layout only)
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/events/ev-nope`);
    await connected(p);
    await p.getByText("Event not found").waitFor({ timeout: 15000 });
    await shot(p, `event-notfound-${w}`);
  }
  for (const w of W) {
    const c = await ctx(w);
    await c.routeWebSocket(/:4311\/ws/, () => {});
    const p = await c.newPage();
    for (const [path, name] of [[`/events/${encodeURIComponent(eventId)}`, "event"], ["/validation", "validation"]] as const) {
      await p.goto(`${BASE}${path}`);
      try {
        await p.locator('[aria-busy="true"]').first().waitFor({ timeout: 10000 });
        await sleep(400);
        await shot(p, `state-loading-${name}-${w}`);
      } catch {
        console.error(`  (not staged) state-loading-${name}-${w}: no aria-busy element with the socket held`);
      }
    }
    await c.close();
  }
  {
    const real = await (await fetch(`${BRIDGE}/api/events/${encodeURIComponent(eventId)}`)).json();
    const quiet = { ...real, id: "ev-mock-quiet", decision: undefined, commands: [], forecast: [], final_level: 0, escalated_by_ai: false, budget: { wave_s: real.budget?.wave_s, link_ms: real.budget?.link_ms }, picks: real.picks?.slice(0, 1) };
    const escalated = { ...real, id: "ev-mock-escalated", decision: { ...real.decision, level: 1 }, final_level: 2, escalated_by_ai: true, forecast: [{ est_mmi: 6.9, model: "gbm-c v1", changed: true }] };
    for (const [name, ev] of [["mock-event-nodecision", quiet], ["mock-event-escalated", escalated]] as const) for (const w of W) {
      const c = await ctx(w);
      await c.route(new RegExp(`:4311/api/events/${ev.id}$`), (r) => r.fulfill({ json: ev }));
      await c.route(new RegExp(`:4311/api/events/${ev.id}/waves$`), async (r) => r.fulfill({ response: await r.fetch({ url: `${BRIDGE}/api/events/${encodeURIComponent(eventId)}/waves` }) }));
      const p = await c.newPage();
      await p.goto(`${BASE}/events/${ev.id}`);
      await connected(p);
      await p.getByRole("button", { name: /Replay this event/ }).waitFor({ timeout: 15000 });
      await sleep(1200);
      await shot(p, `${name}-${w}`, true);
      await c.close();
    }
  }

  // ---- Validation: run the Local stop class (the fixture replays one recording; the rest are refused: honest errors)
  await desk.goto(`${BASE}/validation`);
  await connected(desk);
  await desk.getByRole("button", { name: /Run validation/ }).click();
  for (const l of [/^Local no-stop/, /^Teleseism/, /^Glitch/]) await desk.getByRole("checkbox", { name: l }).uncheck({ force: true });
  await sleep(300);
  await shot(desk, "validation-run-picker-1440");
  await desk.getByRole("button", { name: /Start run/ }).click();
  await sleep(300);
  await shot(desk, "validation-run-confirm-1440");
  await desk.getByTestId("run-confirm").getByRole("button", { name: /Start run/ }).click();
  await desk.getByTestId("validation-progress").waitFor({ timeout: 15000 });
  await sleep(4000);
  for (const w of W) {
    const p = pages[w];
    if (w !== "1440") {
      await p.goto(`${BASE}/validation`);
      await connected(p);
      await p.getByTestId("validation-progress").waitFor({ timeout: 15000 });
      await sleep(800);
    }
    await shot(p, `validation-running-${w}`, w === "390");
  }
  await desk.getByTestId("validation-progress").waitFor({ state: "detached", timeout: 120000 });
  await sleep(800);
  for (const w of W) {
    const p = pages[w];
    await p.goto(`${BASE}/validation`);
    await connected(p);
    await p.getByTestId("hero-correct").waitFor({ timeout: 15000 });
    await sleep(600);
    await shot(p, `validation-done-${w}`, true);
  }
} finally {
  for (const n of [...procs.keys()]) await stop(n);
  await browser.close();
}
console.error(`screenshots in ${out}`);
