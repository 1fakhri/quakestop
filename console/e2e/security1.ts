// DEV ONLY: security gate 1 screenshots (pitch/screenshots/security-1/): the launch-link session states (M1), the
// confirm steps (M3), the H2b ranges in Settings and the target-local reset text (H2a).
// Expects the console (next start) on 127.0.0.1:4310 with QS_STATUSD_ADDR=127.0.0.1:5545 and no bridge running; it
// starts the dev fake target and a bridge with a real one-time launch secret (no dev session) itself.
//   tsx e2e/security1.ts [outDir]
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { launchBrowser } from "./session.ts";
import { reviewShot } from "./review-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "..", "..", "..", "pitch", "screenshots", "security-1"));
mkdirSync(out, { recursive: true });
const BASE = "http://127.0.0.1:4310";
const SECRET = randomBytes(32).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const procs: ChildProcess[] = [];
function start(file: string, ready: string, env: Record<string, string | undefined>): Promise<void> {
  return new Promise((res, rej) => {
    const e = { ...process.env, ...env };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k];
    const p = spawn(process.execPath, ["--import", "tsx", join(here, "..", file)], { env: e, stdio: ["ignore", "ignore", "pipe"] });
    procs.push(p);
    p.stderr!.on("data", (d) => String(d).includes(ready) && res());
    p.on("exit", (c) => rej(new Error(`${file} exited ${c}`)));
  });
}

async function shot(p: Page, name: string, full = false) {
  if (await reviewShot(p, name)) return; // scripts/stage-review.ts
  await p.screenshot({ path: join(out, `${name}.png`), fullPage: full });
  console.error(`  ${name}.png`);
}
const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

const browser = await launchBrowser();
const desk = () => browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, noSession: true } as never);
const phone = () => browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, noSession: true } as never);

try {
  await start("dev/fake-target.ts", "DEV FIXTURE", {});
  // the real exchange: a launch secret, and no dev session
  await start("bridge/main.ts", "listening", { QS_LAUNCH_SECRET: SECRET, QS_DEV_SESSION: undefined });

  // ---- M1: no session, no link
  for (const [w, mk] of [["1440", desk], ["390", phone]] as const) {
    const p = await (await mk()).newPage();
    await p.goto(`${BASE}/line`);
    await p.getByTestId("session-gate").waitFor({ timeout: 20000 });
    await shot(p, `01-session-needs-link-${w}`);
    await p.context().close();
  }

  // ---- M1: the printed link: exchanged once, the hash removed, the console live
  const ctx = await desk();
  const p = await ctx.newPage();
  await p.goto(`${BASE}/#k=${SECRET}`);
  await connected(p);
  await sleep(800);
  if (new URL(p.url()).hash) throw new Error("the launch secret stayed in the address bar");
  await shot(p, "02-session-link-opened-1440");
  // a reload keeps working through the cookie
  await p.reload();
  await connected(p);
  await sleep(800);
  await shot(p, "03-session-after-reload-1440");

  // ---- M1: the same link in another browser: already used
  for (const [w, mk] of [["1440", desk], ["390", phone]] as const) {
    const q = await (await mk()).newPage();
    await q.goto(`${BASE}/#k=${SECRET}`);
    await q.getByTestId("session-gate").waitFor({ timeout: 20000 });
    await shot(q, `04-session-link-used-${w}`);
    await q.context().close();
  }

  // ---- M3: replay picker confirm (a #hash opens the picker, arms nothing)
  await p.goto(`${BASE}/events`); // a full load of /line#replay (not a same-document hash change)
  await p.goto(`${BASE}/line#replay`);
  await connected(p);
  await p.getByText("Replay a recorded earthquake").waitFor();
  await sleep(300);
  await shot(p, "05-replay-picker-from-hash-1440");
  await p.getByRole("button", { name: /hero-ridgecrest-38457511/ }).click();
  await p.getByTestId("replay-confirm").waitFor();
  await sleep(200);
  await shot(p, "06-replay-confirm-1440");
  await p.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click();

  // ---- M3: stop replay confirm (then cancel: the replay runs on)
  await p.getByTestId("stop-replay").waitFor({ timeout: 15000 });
  await p.getByTestId("stop-replay").click();
  await p.getByTestId("stop-replay-confirm").waitFor();
  await sleep(200);
  await shot(p, "07-stop-replay-confirm-1440");
  await p.getByTestId("stop-replay-confirm").getByRole("button", { name: "Cancel" }).click();

  // ---- H2a: after the event closes the line holds its safe state: the reset is target-local
  await p.getByTestId("reset-note").waitFor({ timeout: 90000 });
  await p.getByTestId("reset-note").scrollIntoViewIfNeeded();
  await sleep(500);
  await shot(p, "08-reset-is-target-local-1440");

  // ---- M3: event review replay confirm
  await p.goto(`${BASE}/events`);
  await connected(p);
  await p.getByRole("link", { name: /Ridgecrest/ }).first().click();
  await p.getByTestId("replay-event").waitFor({ timeout: 15000 });
  await p.getByTestId("replay-event").click();
  await p.getByTestId("replay-event-confirm").waitFor();
  await sleep(300);
  await shot(p, "09-event-replay-confirm-1440");
  await p.getByTestId("replay-event-confirm").getByRole("button", { name: "Cancel" }).click();

  // ---- M3: drill picker confirm
  await p.goto(`${BASE}/processes`);
  await connected(p);
  await p.getByRole("button", { name: /Run drill/ }).first().click();
  await p.getByRole("button", { name: /^Kill forecaster/ }).click();
  await p.getByTestId("drill-confirm").waitFor();
  await sleep(200);
  await shot(p, "10-drill-confirm-1440");
  await p.keyboard.press("Escape");

  // ---- M3 + H2b: settings save confirm, and the new ranges inline
  await p.goto(`${BASE}/settings`);
  await connected(p);
  await p.getByLabel(/^Trigger ratio/).waitFor();
  await sleep(500);
  await p.getByLabel(/^Trigger ratio/).fill("6");
  await p.getByRole("button", { name: /Save and apply/ }).click();
  await p.getByTestId("settings-confirm").waitFor();
  await sleep(200);
  await shot(p, "11-settings-confirm-1440");
  await p.getByTestId("settings-confirm").getByRole("button", { name: "Cancel" }).click();
  await p.getByLabel(/^Trigger ratio/).fill("50");
  await p.getByLabel(/Stop the line at MMI/).fill("12");
  await p.getByRole("button", { name: /Save and apply/ }).click({ force: true });
  await sleep(400);
  await shot(p, "12-settings-new-ranges-1440", true);
  await ctx.close();
} finally {
  await browser.close();
  for (const p of procs) {
    p.removeAllListeners("exit");
    p.kill();
  }
}
