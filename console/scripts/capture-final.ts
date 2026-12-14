// Final, submission-quality captures of the console, connected to QuakeStop on the QNX 8.0 target (not the dev fake
// target: every capture is checked for the dev-fixture and seeded chips, and the script stops if it finds one).
//
// Preconditions: QuakeStop running on the target, the bridge and console started by run-quakestop.sh with a second
// one-time launch secret for this script:
//   bash scripts/run-quakestop.sh --no-deploy --smoke-secret "$TEMP/qs-shot-secret"      (Git Bash, in app/)
//   cd console && pnpm exec tsx scripts/capture-final.ts --secret-file "$TEMP/qs-shot-secret" [--log <file.json>]
//        [--only line,timing,event,validation,table880,processes,events] [--widths 1440,390] [--out <dir>]
//        [--lag-minutes <m> [--lag-idle <s>]] [--dpr <n>]
// --lag-minutes: records the status strip's lag (the target badge's accessible name, so every width reads it) once a
// second from connect, at 1440 on Line: <lag-idle> s idle (default 60), then the 1440 set with its live replay, then
// Line until <m> minutes have passed, before the 390 set. The series goes into the log (`lag`, and `lag30` every 30 s).
// The secret file is read once and deleted (as scripts/smoke-api.mjs does); the secret is never printed or written
// anywhere. It buys this script's one browser context (fresh, isolated, headless chromium) its session cookie, and
// that one context is reused for every capture: one page, resized between the 1440 and 390 sets.
//
// Captures (viewport only, never full page), `<screen>-<state>-<width>.png` in the out dir (default
// ../pitch/screenshots/final next to this repo):
//   line-midstop    a live Ridgecrest replay (hero-ridgecrest-38457511) started from the console's own replay control,
//                   caught when the decision has fired and every train is braking (watched in the page, not slept)
//   line-safe       the same replay at its end: every asset safe, the line holding its safe state
//   timing          the decision budget of that replay
//   event-review    that replay's decided event
//   validation      the latest QNX validation run (tiles and "Warning time by distance"); plus the results table
//                   header at 880 px (validation-table-880)
//   processes       the process table from the target and the latest drill's "Same decision, same time" verdict
//                   (runs the "All four" drill from the console when no passed drill is shown)
//   events          the events list
// --log writes what the script read from the page (budget values, train states, header wrap) as JSON.
import { chromium, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k: string) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : undefined;
};
const secretFile = arg("--secret-file");
const OUT = resolve(arg("--out") ?? join(here, "..", "..", "..", "pitch", "screenshots", "final"));
const LOG = arg("--log");
const ONLY = (arg("--only") ?? "line,timing,event,validation,processes,events").split(",");
const WIDTHS = (arg("--widths") ?? "1440,390").split(",") as ("1440" | "390")[];
const BASE = "http://127.0.0.1:4310";
const BRIDGE = "http://127.0.0.1:4311";
const HERO = "hero-ridgecrest-38457511";
const RUN_ID = "run-mxk9dw4f-b7323c";
const SIZE = { "1440": { width: 1440, height: 900 }, "390": { width: 390, height: 844 } } as const;

if (!secretFile || !existsSync(secretFile)) throw new Error("--secret-file <file> is required (run-quakestop.sh --smoke-secret <file> mints it)");
let secret = readFileSync(secretFile, "utf8").trim();
rmSync(secretFile, { force: true }); // one-time: never left on disk
if (!/^[0-9a-f]{32,128}$/.test(secret)) throw new Error("the launch-secret file does not hold a secret");
mkdirSync(OUT, { recursive: true });

const log: Record<string, unknown> = { started: new Date().toISOString(), shots: [] as unknown[] };
const shots = log.shots as Record<string, unknown>[];
const saveLog = () => LOG && writeFileSync(LOG, JSON.stringify(log, null, 1));

const connected = (p: Page) => p.locator('[data-testid="strip"][data-conn="ok"]').waitFor({ timeout: 30000 });

/** Waits until no finite CSS animation or transition is running in the page (the banner's 760 ms spring, fades). */
async function settled(p: Page) {
  await p.waitForFunction(
    () =>
      document.getAnimations().filter((a) => a.playState === "running" && Number.isFinite(Number(a.effect?.getComputedTiming().endTime))).length === 0,
    undefined,
    { timeout: 10000, polling: 50 },
  );
}

/** Refuses anything that isn't the QNX target's own data: the dev-fixture chip, a seeded chip, dev records. */
async function assertReal(p: Page) {
  const bad = await p.evaluate(() => {
    const found: string[] = [];
    for (const id of ["dev-chip", "record-dev"]) if (document.querySelector(`[data-testid="${id}"]`)) found.push(id);
    const text = document.body.innerText;
    for (const re of [/Dev fixture/i, /\bSEEDED\b/, /not from QNX/i, /synthetic/i]) if (re.test(text)) found.push(String(re));
    if (document.querySelector('[data-testid="session-gate"]')) found.push("session-gate");
    return found;
  });
  if (bad.length) throw new Error(`not a real-target state (${bad.join(", ")}) on ${p.url()}`);
}

/** Layout checks done on every capture: page-level horizontal overflow, elements wider than the viewport. */
async function layoutNotes(p: Page) {
  return p.evaluate(() => {
    const notes: string[] = [];
    const vw = window.innerWidth;
    if (document.documentElement.scrollWidth > vw + 1) notes.push(`page scrolls sideways (${document.documentElement.scrollWidth} > ${vw})`);
    let n = 0;
    for (const el of document.querySelectorAll<HTMLElement>("main *")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > vw + 1 && getComputedStyle(el).position !== "fixed") {
        let clipped = false;
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          const o = getComputedStyle(a).overflowX;
          if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") { clipped = true; break; }
        }
        if (!clipped && n++ < 5) notes.push(`overflows the viewport: <${el.tagName.toLowerCase()}> "${(el.innerText || "").slice(0, 40)}" right=${Math.round(r.right)}`);
      }
    }
    return notes;
  });
}

async function shot(p: Page, name: string, data: Record<string, unknown> = {}) {
  await assertReal(p);
  const file = `${name}.png`;
  await p.screenshot({ path: join(OUT, file) });
  const at = new Date().toISOString();
  shots.push({ file, url: new URL(p.url()).pathname, viewport: p.viewportSize(), at, layout: await layoutNotes(p), ...data });
  saveLog();
  console.error(`  ${file}`);
}

async function open(p: Page, path: string) {
  await p.goto(`${BASE}${path}`);
  await connected(p);
}

/** The ids of the hero recording's stored events (to tell the replay's own event from the earlier ones). */
async function heroEvents(p: Page) {
  return p.evaluate(
    async ({ bridge, hero }) => {
      const r = await fetch(`${bridge}/api/events?limit=50`, { credentials: "include", cache: "no-store" });
      const evs = (await r.json()) as { id: string; corpus_id?: string; final_level?: number; budget?: unknown; dev_fixture?: boolean }[];
      return evs.filter((x) => x.corpus_id === hero).map((e) => ({ id: e.id, level: e.final_level, budget: e.budget, dev_fixture: !!e.dev_fixture }));
    },
    { bridge: BRIDGE, hero: HERO },
  );
}
/** The decided (level 2) hero event this replay stored: one not in `before`. */
async function decidedEvent(p: Page, before: Set<string>) {
  for (let i = 0; i < 40; i++) {
    const e = (await heroEvents(p)).find((x) => x.level === 2 && !before.has(x.id));
    if (e) return e;
    await p.waitForTimeout(250);
  }
  return undefined;
}

// ---------------------------------------------------------------- Line: the replay, mid-stop and all safe
const twin = (p: Page) => p.locator('[aria-label="Line twin"]').first();
/** The line twin's trains are not all inside the first screen (phones). */
async function twinBelow(p: Page) {
  return twin(p).evaluate((el) => el.getBoundingClientRect().bottom > window.innerHeight).catch(() => false);
}
/** Scrolls the line twin under the page header, the trains in view. */
async function showTwin(p: Page) {
  await twin(p).evaluate((el) => el.scrollIntoView({ block: "start" }));
  await p.evaluate(() => window.scrollBy(0, -56));
  await settled(p).catch(() => {});
}

async function lineReplay(p: Page, w: string): Promise<{ eventId?: string }> {
  for (let take = 1; take <= 3; take++) {
    await open(p, "/line");
    // idle, or holding the last event's safe state: either way no replay is running
    await p.getByTestId("line-status").waitFor({ timeout: 30000 });
    await p.getByRole("button", { name: /Replay event/ }).and(p.locator(":not([disabled]):not([aria-disabled=true])")).waitFor({ timeout: 60000 });
    await settled(p).catch(() => {});
    const before = new Set((await heroEvents(p)).map((e) => e.id));
    await p.getByRole("button", { name: /Replay event/ }).click();
    await p.getByRole("button", { name: new RegExp(HERO) }).click();
    await p.getByTestId("replay-confirm").getByRole("button", { name: "Replay" }).click(); // M3: the confirm step
    // the moment: the decision banner is up and every train reports braking (status "decision" = commanded, not safe)
    await p.waitForFunction(
      () => {
        const b = document.querySelector('[data-testid="decision-banner"]');
        if (!b || b.getAttribute("data-status") !== "decision") return false;
        const trains = [...document.querySelectorAll('[data-testid^="train-"]')];
        return trains.length > 0 && trains.every((t) => t.getAttribute("data-status") === "decision");
      },
      undefined,
      { timeout: 180000, polling: 30 },
    );
    try {
      await settled(p);
    } catch {
      /* a long animation: capture anyway, the state check below decides */
    }
    const state = await p.evaluate(() => ({
      banner: document.querySelector('[data-testid="decision-banner"]')?.getAttribute("data-status"),
      headline: (document.querySelector('[data-testid="banner-headline"]') as HTMLElement | null)?.innerText,
      trains: [...document.querySelectorAll('[data-testid^="train-"]')].map((t) => `${t.getAttribute("data-status")} · ${t.getAttribute("aria-label")}`),
      assets: [...document.querySelectorAll('[data-testid^="asset-"]')].map((t) => `${t.getAttribute("data-testid")}=${t.getAttribute("data-status")}`),
      inset: (document.querySelector('[data-testid="zoom-inset"]') as HTMLElement | null)?.innerText,
      timeline: (document.querySelector('[data-testid="decision-timeline"]') as HTMLElement | null)?.innerText,
    }));
    const braking = state.banner === "decision" && state.trains.length > 0 && state.trains.every((t) => t.startsWith("decision"));
    if (!braking) {
      console.error(`  take ${take}: missed the braking moment (${state.banner}); waiting for the replay to end`);
      await p.getByTestId("banner-holding").waitFor({ timeout: 180000 });
      continue;
    }
    await shot(p, `line-midstop-${w}`, { take, state });
    // phones: the line twin is below the first screen, so a second frame of the twin while the trains still brake
    if (await twinBelow(p)) {
      await showTwin(p);
      const still = await p.evaluate(() => [...document.querySelectorAll('[data-testid^="train-"]')].map((t) => `${t.getAttribute("data-status")} · ${t.getAttribute("aria-label")}`));
      if (still.every((t) => t.startsWith("decision"))) await shot(p, `line-midstop-twin-${w}`, { take, trains: still });
      else console.error("  the trains stopped before the twin frame: not taken");
      await p.evaluate(() => window.scrollTo(0, 0));
    }
    // the end: every asset safe and the replay over (the line holds its safe state)
    await p.locator('[data-testid="decision-banner"][data-status="safe"]').waitFor({ timeout: 120000 });
    await p.getByTestId("banner-holding").waitFor({ timeout: 180000 });
    await p.waitForFunction(() => !!document.querySelector('[data-testid="inset-hero"]'), undefined, { timeout: 30000 }).catch(() => {});
    await settled(p).catch(() => {});
    const end = await p.evaluate(() => ({
      trains: [...document.querySelectorAll('[data-testid^="train-"]')].map((t) => `${t.getAttribute("data-status")} · ${t.getAttribute("aria-label")}`),
      assets: [...document.querySelectorAll('[data-testid^="asset-"]')].map((t) => `${t.getAttribute("data-testid")}=${t.getAttribute("data-status")}`),
      inset: (document.querySelector('[data-testid="zoom-inset"]') as HTMLElement | null)?.innerText,
      timeline: (document.querySelector('[data-testid="decision-timeline"]') as HTMLElement | null)?.innerText,
    }));
    const ev = await decidedEvent(p, before);
    await shot(p, `line-safe-${w}`, { state: end, event: ev });
    if (await twinBelow(p)) {
      await showTwin(p);
      await shot(p, `line-safe-twin-${w}`, { event: ev?.id });
      await p.evaluate(() => window.scrollTo(0, 0));
    }
    return { eventId: ev?.id };
  }
  throw new Error("three takes without the braking moment");
}

// ---------------------------------------------------------------- the other screens
async function timing(p: Page, w: string) {
  await open(p, "/timing");
  await p.getByTestId("budget-total").waitFor({ timeout: 20000 });
  await p.getByTestId("inset-hero").first().waitFor({ timeout: 20000 });
  await settled(p).catch(() => {});
  // (no named functions inside evaluate: tsx would wrap them in a helper the page doesn't have)
  const read = await p.evaluate((ids) => Object.fromEntries(ids.map((id) => [id, (document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null)?.innerText])), [
    "inset-hero", "inset-median", "budget-total", "zoom-inset", "timing-subtitle", "budget-explain",
  ]);
  await shot(p, `timing-${w}`, { read });
}

async function eventReview(p: Page, w: string, id: string) {
  await open(p, `/events/${encodeURIComponent(id)}`);
  await p.getByRole("button", { name: /Replay this event/ }).waitFor({ timeout: 20000 });
  await p.locator('[data-testid^="strip-"] canvas').first().waitFor({ timeout: 20000 });
  await settled(p).catch(() => {});
  await shot(p, `event-review-${w}`, { event: id });
}

async function validation(p: Page, w: string) {
  await open(p, "/validation");
  await p.getByTestId("warn-chart").first().waitFor({ timeout: 20000 });
  await p.getByText(RUN_ID).first().waitFor({ timeout: 10000 });
  await settled(p).catch(() => {});
  const tiles = await p.evaluate(() => (document.querySelector("main") as HTMLElement).innerText.slice(0, 600));
  await shot(p, `validation-${w}`, { run: RUN_ID, tiles });
  // the chart, when it starts below the first screen
  const below = await p.getByTestId("warn-chart").first().evaluate((el) => el.getBoundingClientRect().bottom > window.innerHeight);
  if (below) {
    await p.getByText("Warning time by distance").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await p.evaluate(() => window.scrollBy(0, -64)); // clear of the sticky status strip
    await settled(p).catch(() => {});
    await shot(p, `validation-chart-${w}`, { run: RUN_ID });
  }
}

/** The results table header at 880 px: how each header cell wraps, and whether the table scrolls sideways. */
async function validationTable880(p: Page) {
  await p.setViewportSize({ width: 880, height: 900 });
  await open(p, "/validation");
  await p.getByText(RUN_ID).first().waitFor({ timeout: 10000 });
  const thead = p.locator("thead").first();
  await thead.waitFor({ timeout: 10000 });
  await thead.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await p.evaluate(() => window.scrollBy(0, -120));
  await settled(p).catch(() => {});
  const header = await thead.evaluate((el) => {
    const ths = [...el.querySelectorAll("th")].map((th) => {
      const lh = parseFloat(getComputedStyle(th).lineHeight) || 20;
      const pad = parseFloat(getComputedStyle(th).paddingTop) + parseFloat(getComputedStyle(th).paddingBottom);
      return { text: th.innerText.replace(/\n/g, " / "), width: Math.round(th.getBoundingClientRect().width), lines: Math.round((th.clientHeight - pad) / lh) };
    });
    let sc: HTMLElement | null = el.closest("table")!.parentElement;
    while (sc && getComputedStyle(sc).overflowX === "visible") sc = sc.parentElement;
    return { ths, scroller: sc ? { client: sc.clientWidth, scroll: sc.scrollWidth } : null };
  });
  await shot(p, "validation-table-880", { header });
  log.header880 = header;
}

async function processes(p: Page, w: string, allowDrill: boolean) {
  await open(p, "/processes");
  await p.getByRole("heading", { name: "Processes & drills" }).waitFor();
  // the process list (a table from md up, cards on a phone): wait for the target's detector line
  await p.locator("main").getByText("detector", { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 20000 });
  const verdict = p.getByText("Same decision, same time").first();
  let shown = await verdict.waitFor({ timeout: 10000 }).then(() => true, () => false);
  if (!shown && allowDrill) {
    console.error("  no passed drill shown: running All four from the console");
    await p.getByRole("button", { name: /Run drill/ }).first().click();
    await p.getByRole("button", { name: /^All four/ }).click();
    await p.getByTestId("drill-confirm").getByRole("button", { name: "Run drill" }).click(); // M3
    await p.getByTestId("drill-progress").waitFor({ timeout: 15000 });
    await p.getByText(/Same decision, same time|Drill failed|Console and target disagree/).first().waitFor({ timeout: 300000 });
    log.drillRun = new Date().toISOString();
    await open(p, "/processes");
    shown = await verdict.waitFor({ timeout: 15000 }).then(() => true, () => false);
  }
  await settled(p).catch(() => {});
  const read = await p.evaluate(() => ({
    table: (document.querySelector("table") as HTMLElement | null)?.innerText,
    drill: [...document.querySelectorAll('[data-testid="cmp-verdict"],[data-testid="cmp-dt"],[data-testid="cmp-level"],[data-testid="drill-detail"]')].map((e) => (e as HTMLElement).innerText),
  }));
  await shot(p, `processes-${w}`, { verdictShown: shown, read });
  // the verdict, when it is below the first screen
  const below = shown && (await verdict.evaluate((el) => el.getBoundingClientRect().bottom > window.innerHeight || el.getBoundingClientRect().top < 0));
  if (below) {
    await verdict.evaluate((el) => (el.closest("section") ?? el).scrollIntoView({ block: "start" }));
    await p.evaluate(() => window.scrollBy(0, -16));
    await settled(p).catch(() => {});
    await shot(p, `processes-drill-${w}`, { verdictShown: shown });
  }
  // phones: the drill comes first and the process list below it, so a second frame of the list
  const list = p.locator("main").getByText("detector", { exact: true }).filter({ visible: true }).first();
  if (await list.evaluate((el) => el.getBoundingClientRect().top > window.innerHeight)) {
    await p.locator("main").getByText("Processes", { exact: true }).filter({ visible: true }).first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await p.evaluate(() => window.scrollBy(0, -64));
    await settled(p).catch(() => {});
    await shot(p, `processes-table-${w}`);
  }
}

async function events(p: Page, w: string) {
  await open(p, "/events");
  await p.locator(`main a[href^="/events/"]:visible`).first().waitFor({ timeout: 20000 });
  await settled(p).catch(() => {});
  await shot(p, `events-${w}`);
}

// ---------------------------------------------------------------- run
const browser = await chromium.launch({ headless: true });
try {
  // --dpr (default 2): v2 type is Barlow, whose 1 px decimal point reads as a comma at 1x in a screenshot
  const ctx = await browser.newContext({ viewport: SIZE["1440"], deviceScaleFactor: Number(arg("--dpr") ?? 2) });
  const p = await ctx.newPage();
  await p.goto(`${BASE}/line#k=${secret}`);
  secret = "";
  await connected(p);
  // the console swaps the one-time link for the session cookie, then drops the fragment from the address bar
  await p.waitForFunction(() => !location.hash.includes("k="), undefined, { timeout: 10000 });
  await assertReal(p);
  log.hello = await p.getByTestId("strip").first().innerText();

  // the strip's lag, once a second (read from the badge's accessible name, which every width carries)
  const lagMinutes = Number(arg("--lag-minutes") ?? 0);
  const lagSamples: { s: number; lag: string; title?: string }[] = [];
  const t0 = Date.now();
  let sampling = lagMinutes > 0;
  const sampler = (async () => {
    while (sampling) {
      const v = await p
        .evaluate(() => ({
          label: document.querySelector('[data-testid="target"]')?.getAttribute("aria-label") ?? "",
          title: document.querySelector('[data-testid="lag"]')?.getAttribute("title") ?? undefined,
        }))
        .catch(() => undefined);
      const m = v && /lag (under 1 ms|[\d.]+ (?:ms|s))/.exec(v.label);
      if (m) lagSamples.push({ s: Math.round((Date.now() - t0) / 100) / 10, lag: m[1], title: lagSamples.length % 30 === 0 ? v!.title : undefined });
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();
  const stopSampling = async () => {
    sampling = false;
    await sampler;
    log.lag = lagSamples;
    log.lag30 = lagSamples.filter((x, i) => i === 0 || Math.floor(x.s / 30) > Math.floor(lagSamples[i - 1].s / 30)).map((x) => `${x.s}s ${x.lag}`);
    saveLog();
  };
  if (lagMinutes > 0) {
    await open(p, "/line");
    await p.waitForTimeout(Number(arg("--lag-idle") ?? 60) * 1000); // idle lag before the replay
  }

  let eventId = arg("--event");
  for (const w of WIDTHS) {
    await p.setViewportSize(SIZE[w]);
    console.error(`-- ${w}`);
    if (ONLY.includes("line")) {
      const r = await lineReplay(p, w);
      eventId = r.eventId ?? eventId;
      (log as Record<string, unknown>)[`event${w}`] = r.eventId;
    }
    if (ONLY.includes("timing")) await timing(p, w);
    if (ONLY.includes("event") && eventId) await eventReview(p, w, eventId);
    if (ONLY.includes("validation")) await validation(p, w);
    if (ONLY.includes("processes")) await processes(p, w, w === WIDTHS[0]);
    if (ONLY.includes("events")) await events(p, w);
    if (sampling && w === "1440") {
      await open(p, "/line");
      const left = t0 + lagMinutes * 60000 - Date.now();
      if (left > 0) await p.waitForTimeout(left);
      await stopSampling();
    }
  }
  if (sampling) await stopSampling();
  if (ONLY.includes("validation") || ONLY.includes("table880")) await validationTable880(p);
  log.finished = new Date().toISOString();
  saveLog();
} catch (e) {
  // the state the script stopped in, for debugging (next to the log; the launch fragment is gone from the page by now)
  log.error = String(e);
  saveLog();
  if (LOG) for (const pg of browser.contexts().flatMap((c) => c.pages())) await pg.screenshot({ path: LOG.replace(/\.json$/, "") + "-error.png" }).catch(() => {});
  throw e;
} finally {
  secret = "";
  await browser.close();
}
console.error(`captures in ${OUT}`);
