// DEV ONLY: screenshots of the transient states the main script can't hold still: loading skeletons,
// hover / selected tints, and HTTP-error states. Same preconditions as screenshots.ts (console running,
// no bridge running; QS_STATUSD_ADDR=127.0.0.1:5545).
// What is real and what is held: the bridge, fake target and console are real. To freeze "loading", the
// page's bridge WebSocket and /api/events are intercepted and left unanswered; to show the error states,
// /api/events or /api/corpus is answered with HTTP 500. Nothing in the decision path is touched.
// Usage: QS_STATUSD_ADDR=127.0.0.1:5545 tsx e2e/states.ts [outDir]
import { type BrowserContext, type Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewShot } from "./review-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "dev-t10"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const procs: ChildProcess[] = [];
function start(file: string, ready: string): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(process.execPath, ["--import", "tsx", join(here, "..", file)], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    procs.push(p);
    p.stderr!.on("data", (d) => String(d).includes(ready) && res());
    p.on("exit", (c) => rej(new Error(`${file} exited ${c}`)));
  });
}
function stopAll() {
  for (const p of procs) {
    p.removeAllListeners("exit");
    p.kill();
  }
}

async function shot(p: Page, name: string) {
  if (await reviewShot(p, name)) return; // scripts/stage-review.ts
  await p.screenshot({ path: join(out, `${name}.png`) });
  console.error(`  ${name}.png`);
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const browser = await launchBrowser();
const ctx = (w: "1440" | "390"): Promise<BrowserContext> =>
  w === "1440"
    ? browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
    : browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

try {
  await start("bridge/main.ts", "listening");
  await start("dev/fake-target.ts", "DEV FIXTURE");
  await sleep(1500);

  for (const w of ["1440", "390"] as const) {
    // ---- loading: bridge socket open but silent, history request pending
    {
      const c = await ctx(w);
      await c.routeWebSocket(/:4311\/ws/, () => {}); // accepted, never answers
      await c.route(/:4311\/api\/events/, () => {}); // never fulfilled
      const p = await c.newPage();
      await p.goto(`${BASE}/line`);
      await p.locator('[aria-busy="true"]').first().waitFor({ timeout: 10000 });
      await sleep(400);
      await shot(p, `state-loading-line-${w}`);
      await p.goto(`${BASE}/timing`);
      await p.getByLabel("Loading timings").waitFor({ timeout: 10000 });
      await sleep(400);
      await shot(p, `state-loading-timing-${w}`);
      await c.close();
    }

    // ---- errors: the bridge answers 500 for history
    {
      const c = await ctx(w);
      await c.route(/:4311\/api\/(events|corpus)/, (r) => r.fulfill({ status: 500, body: "boom" }));
      const p = await c.newPage();
      await p.goto(`${BASE}/timing`);
      await connected(p);
      await p.getByRole("alert").filter({ hasText: /Couldn.t load timings/ }).waitFor({ timeout: 10000 });
      await sleep(300);
      await shot(p, `state-error-timing-${w}`);
      await p.goto(`${BASE}/line`);
      await connected(p);
      await p.getByTestId("banner-summary").first().waitFor({ timeout: 20000 });
      await p.getByRole("button", { name: /Replay event/ }).click();
      await p.getByText(/Couldn.t load the recordings/).waitFor({ timeout: 10000 });
      await sleep(300);
      await shot(p, `state-error-picker-${w}`);
      // retry with the bridge answering again: the list appears
      await c.unroute(/:4311\/api\/(events|corpus)/);
      await p.getByRole("button", { name: /Try again/ }).click();
      await p.getByText("Hero events").waitFor({ timeout: 10000 });
      await sleep(300);
      await shot(p, `state-error-picker-recovered-${w}`);
      await c.close();
    }

    // ---- hover / selected (real chain; needs at least one closed dev-fixture event in the bridge store)
    {
      const c = await ctx(w);
      const p = await c.newPage();
      await p.goto(`${BASE}/timing`);
      await connected(p);
      await p.getByRole("button", { name: "Select event" }).waitFor({ timeout: 15000 });
      await p.getByRole("button", { name: "Select event" }).click();
      const opts = p.getByRole("list", { name: /closed events/i }).getByRole("button");
      await opts.first().waitFor();
      if (w === "1440" && (await opts.count()) > 1) await opts.nth(1).hover();
      await sleep(300);
      await shot(p, `state-selected-event-${w}`);
      await p.keyboard.press("Escape");
      if (w === "1440") {
        await p.getByRole("link", { name: /Line/ }).first().hover();
        await sleep(250);
        await shot(p, `state-hover-rail-${w}`);
        await p.getByRole("button", { name: /Export timing/ }).hover();
        await sleep(250);
        await shot(p, `state-hover-primary-${w}`);
      }
      await c.close();
    }
  }
} finally {
  stopAll();
  await browser.close();
}
console.error(`state screenshots in ${out}`);
