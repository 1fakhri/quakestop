// DEV ONLY: end-to-end screenshots of the real path fake-target -> bridge -> console.
// Expects the console (pnpm dev or start) running with the same QS_STATUSD_ADDR and no bridge running:
// this script starts/stops the bridge and the dev fake target itself to show every state.
// Usage: QS_STATUSD_ADDR=127.0.0.1:5545 pnpm shots [outDir]
import { type Page } from "@playwright/test";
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

let bridge: ChildProcess | undefined;
function startBridge(): Promise<void> {
  return new Promise((res, rej) => {
    bridge = spawn(process.execPath, ["--import", "tsx", join(here, "..", "bridge", "main.ts")], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    bridge.stderr!.on("data", (d) => {
      if (String(d).includes("listening")) res();
    });
    bridge.on("exit", (c) => rej(new Error(`bridge exited ${c}`)));
  });
}
async function stopBridge() {
  if (!bridge) return;
  bridge.removeAllListeners("exit");
  const b = bridge;
  bridge = undefined;
  await new Promise<void>((r) => {
    b.once("exit", () => r());
    b.kill();
  });
}

let fake: ChildProcess | undefined;
function startFake(): Promise<void> {
  return new Promise((res, rej) => {
    fake = spawn(process.execPath, ["--import", "tsx", join(here, "..", "dev", "fake-target.ts")], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    fake.stderr!.on("data", (d) => {
      if (String(d).includes("DEV FIXTURE")) res();
    });
    fake.on("exit", (c) => rej(new Error(`fake target exited ${c}`)));
  });
}
function stopFake() {
  fake?.removeAllListeners("exit");
  fake?.kill();
  fake = undefined;
}

/** 1440: the viewport (what a laptop shows). 390: the first screen, plus the whole page as -full. */
async function shot(p: Page, name: string, full = false) {
  if (await reviewShot(p, name)) return; // scripts/stage-review.ts
  await p.screenshot({ path: join(out, `${name}.png`) });
  console.error(`  ${name}.png`);
  if (full) {
    await p.screenshot({ path: join(out, `${name}-full.png`), fullPage: true });
    console.error(`  ${name}-full.png`);
  }
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const browser = await launchBrowser();
try {
  const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })).newPage();
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })).newPage();
  const both = [["1440", desk], ["390", phone]] as const;

  await startBridge();
  await startFake();
  await sleep(1500);
  for (const [, p] of both) await p.goto(`${BASE}/line`);
  for (const [, p] of both) await connected(p);
  for (const [, p] of both) await p.getByTestId("banner-summary").first().waitFor({ timeout: 20000 });
  await sleep(1500);
  for (const [w, p] of both) await shot(p, `line-idle-${w}`, w === "390");

  // replay through the UI on the desktop page; the phone follows the same live stream
  await desk.getByRole("button", { name: /Replay event/ }).click();
  await desk.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await desk.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click(); // M3: the confirm step
  await desk.getByTestId("decision-banner").waitFor({ timeout: 30000 });
  await sleep(1800);
  for (const [w, p] of both) await shot(p, `line-decision-${w}`, w === "390");
  await desk.locator('[data-testid="decision-banner"][data-status="safe"]').waitFor({ timeout: 40000 });
  // the replay ends: the line holds its safe state (UI gate 2, N6: one "holding safe state" banner, not a live alarm)
  await desk.getByTestId("banner-holding").waitFor({ timeout: 60000 });
  await sleep(1500); // the final budget lands
  for (const [w, p] of both) await shot(p, `line-safe-${w}`, w === "390");

  for (const [, p] of both) await p.goto(`${BASE}/timing`);
  await desk.getByTestId("budget-total").waitFor({ timeout: 15000 });
  await sleep(800);
  for (const [w, p] of both) await shot(p, `timing-${w}`, w === "390");

  // connection lost: last-known state greyed, strip serious with countdown
  for (const [, p] of both) await p.goto(`${BASE}/line`);
  for (const [, p] of both) await connected(p);
  await sleep(1000);
  stopFake();
  await desk.getByText(/Not monitoring: target lost/).first().waitFor({ timeout: 20000 });
  await sleep(1200);
  for (const [w, p] of both) await shot(p, `line-disconnected-${w}`, w === "390");

  // first run: a fresh bridge that has never seen a target, fresh page loads
  await stopBridge();
  await startBridge();
  for (const [, p] of both) await p.goto(`${BASE}/line`);
  await desk.getByText("No QNX target connected").waitFor({ timeout: 20000 });
  await sleep(500);
  for (const [w, p] of both) await shot(p, `line-empty-${w}`, w === "390");
} finally {
  stopFake();
  await stopBridge();
  await browser.close();
}
console.error(`screenshots in ${out}`);
