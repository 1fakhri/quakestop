// Task 11 bridge additions: validation class subsets, run metadata for the Validation screen,
// the settings message (with the hash the next run is recorded under), and GET /api/events/:id/waves.
import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { validateCommand, VALIDATION_CLASSES } from "../validate.ts";
import { eventTimeoutMs, loadSet, runValidation, settingsHash } from "../runner.ts";
import { listCorpus } from "../corpus.ts";
import { StatusdClient } from "../statusd-client.ts";
import { Store } from "../db.ts";
import { startBridge, type Bridge } from "../server.ts";
import { COOKIE, DEV_SESSION, sfetch } from "./session-helper.ts";
import { startFake, type FakeOptions, type FakeStatusd, type Script } from "./fake-statusd.ts";

const token = randomBytes(32).toString("hex");
const CONSOLE = 4310;
const GOOD = `http://127.0.0.1:${CONSOLE}`;

const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** QSR1: <4s8s8sHIQI header, then n x (Z,N,E) float32, little endian. */
function writeQsr(path: string, net: string, sta: string, z: number[], t0ns = 1_562_383_163_040_000_000n) {
  const hdr = Buffer.alloc(38);
  hdr.write("QSR1", 0, "latin1");
  hdr.write(net, 4, "latin1");
  hdr.write(sta, 12, "latin1");
  hdr.writeUInt16LE(100, 20);
  hdr.writeUInt32LE(z.length, 22);
  hdr.writeBigUInt64LE(t0ns, 26);
  hdr.writeUInt32LE(120, 34);
  const body = Buffer.alloc(z.length * 12);
  z.forEach((v, i) => body.writeFloatLE(v, i * 12));
  writeFileSync(path, Buffer.concat([hdr, body]));
}

type Ev = { id: string; expected: "stop" | "no_stop"; class: string };
const EVS: Ev[] = [
  { id: "ls-1", expected: "stop", class: "local_stop" },
  { id: "ln-1", expected: "no_stop", class: "local_no_stop" },
  { id: "tel-1", expected: "no_stop", class: "teleseism" },
  { id: "ls-2", expected: "stop", class: "local_stop" },
];

function corpus(events: Ev[] = EVS) {
  const dir = mkdtempSync(join(tmpdir(), "qs-review-"));
  mkdirSync(join(dir, "sets"));
  mkdirSync(join(dir, "out", "ls-1"), { recursive: true });
  writeFileSync(join(dir, "sets", "t.json"), JSON.stringify({ set_id: "t", events: events.map((e) => ({ event_id: e.id, class: "local" })) }));
  writeFileSync(
    join(dir, "out", "manifest.json"),
    JSON.stringify({
      set_id: "t",
      events: events.map((e) => ({
        event_id: e.id,
        expected: e.expected,
        class: e.class,
        mag: 7.1,
        origin_time: "2019-07-06T03:19:53.040Z",
        lat: 35.7695,
        lon: -117.5993,
        networks: "CI",
        n_samples: 15000,
        site_mmi: 6.2,
        site: { name: "Ridgecrest", lat: 35.62, lon: -117.67 },
        data_centre: "SCEDC",
        stations: [
          { net: "CI", sta: "SRT", dist_km: 24.1, source_url: "https://service.scedc.caltech.edu/fdsnws/dataselect/1/query?net=CI&sta=SRT", licence: "SCSN, doi:10.7914/SN/CI", retrieved: "2026-12-06" },
          { net: "CI", sta: "WBM", dist_km: 30.2, source_url: "https://example.org/wbm", licence: "SCSN" },
          { net: "../", sta: "x" },
        ],
      })),
    }),
  );
  writeQsr(join(dir, "out", "ls-1", "CI.SRT.qsr"), "CI", "SRT", [0, 2, 4, 6, 8, 10]);
  return dir;
}

// ---------------------------------------------------------------- validate args
describe("validate command: class subsets", () => {
  it("accepts [set] and [set, classes] with known, unique classes only", () => {
    expect(VALIDATION_CLASSES).toEqual(["local_stop", "local_no_stop", "teleseism", "glitch"]);
    expect(validateCommand("validate", ["validation"]).ok).toBe(true);
    expect(validateCommand("validate", ["validation", ["teleseism"]]).ok).toBe(true);
    expect(validateCommand("validate", ["validation", ["local_stop", "glitch"]]).ok).toBe(true);
    for (const bad of [[], ["nope"], ["teleseism", "teleseism"], "teleseism", [1], ["local_stop", "x".repeat(70)]])
      expect(validateCommand("validate", ["validation", bad]), JSON.stringify(bad)).toEqual({ ok: false, error: "E_ARG" });
    expect(validateCommand("validate", ["validation", ["glitch"], 1])).toEqual({ ok: false, error: "E_ARG" });
  });
});

// ---------------------------------------------------------------- runner
let fake: FakeStatusd | undefined;
let client: StatusdClient | undefined;
let bridge: Bridge | undefined;
afterEach(async () => {
  await bridge?.close();
  client?.stop();
  await fake?.close();
  fake = client = bridge = undefined;
});

async function setup(scripts: Record<string, Script>, extra: Partial<FakeOptions> = {}) {
  fake = await startFake({ token, replays: scripts, ...extra });
  client = new StatusdClient({ addr: `127.0.0.1:${fake.port}`, token, backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });
  client.start();
  await until(() => client!.connected && !!client!.lastHello);
}

const ALL: Record<string, Script> = {
  "ls-1": { level: 2, worst_us: 300, warning_s: 4.25 },
  "ln-1": { level: 0 },
  "tel-1": { level: 0 },
  "ls-2": { level: 2, worst_us: 400, warning_s: null },
};

describe("runValidation: per-event timeout from the recording length", () => {
  it("allows 1.2 x the recording + 30 s, so a recording longer than 120 s is not cut off", () => {
    expect(eventTimeoutMs(150)).toBe(210_000);
    expect(eventTimeoutMs(300)).toBe(390_000);
    expect(eventTimeoutMs(undefined)).toBe(210_000); // unknown length: the corpus's 150 s
    expect(eventTimeoutMs(300)).toBeGreaterThan(120_000);
  });
  it("reads each set event's length from the manifest (n_samples at 100 Hz)", () => {
    const dir = corpus();
    const m = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8"));
    m.events[3].n_samples = 30_000; // ls-2: a 300 s recording
    writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify(m));
    const evs = loadSet(dir, "t");
    expect(evs.find((e) => e.id === "ls-1")?.duration_s).toBe(150);
    expect(evs.find((e) => e.id === "ls-2")?.duration_s).toBe(300);
  });
  it("does not time out a replay that runs past 120 s when no override is given", async () => {
    // the fake ends ls-1 after 300 ms; scaled: a run whose per-event timeout comes from the recording
    await setup({ "ls-1": { level: 2, worst_us: 300, warning_s: 4 } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([EVS[0]]) });
    expect(run.results[0]).toMatchObject({ got: "stop" });
  });
});

describe("runValidation: subsets and run metadata", () => {
  it("replays only the chosen classes, in set order, and records them on the run", async () => {
    await setup(ALL);
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), classes: ["local_stop"], timeoutMs: 1000 });
    expect(fake!.received.filter((m) => m.cmd === "replay").map((m) => m.args[0])).toEqual(["ls-1", "ls-2"]);
    expect(run.planned).toBe(2);
    expect(run.classes).toEqual(["local_stop"]);
    expect(run.summary.correct_stops).toBe(2);
  });

  it("refuses a subset with no events", async () => {
    await setup(ALL);
    await expect(runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), classes: ["glitch"] })).rejects.toThrow(/no events/i);
  });

  it("records the statusd event id (for Event review) and warning_s from the budget", async () => {
    await setup(ALL);
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), timeoutMs: 1000 });
    const by = Object.fromEntries(run.results.map((r) => [r.event_id, r]));
    expect(by["ls-1"].review_id).toMatch(/^ev-/);
    expect(by["ls-1"].warning_s).toBe(4.25);
    expect(by["ls-2"].warning_s).toBeNull(); // statusd: null = never strong shaking at the site
    expect(run.classes).toBeUndefined();
    expect(run.dev_fixture).toBeUndefined();
  });

  // statusd: a replay can hold several detector events (a late trigger after the stop); the replay end
  // names the last. The result links the event that first reached the replay's highest level, and its
  // warning_s and decide-to-command time come from that event's own budget only.
  const decisions = () => {
    const seen: { event_id: string; level: number }[] = [];
    client!.on("line", (l: any) => { if (l.type === "decision") seen.push({ event_id: l.event_id, level: l.level }); });
    return seen;
  };
  it("links the event that decided, not a later event of the same replay", async () => {
    await setup({ "ls-1": { level: 2, worst_us: 53, warning_s: 1.63, second: { level: 1, worst_us: 900 } } });
    const seen = decisions();
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([EVS[0]]), timeoutMs: 1000 });
    expect(run.results[0]).toMatchObject({ event_id: "ls-1", got: "stop", warning_s: 1.63, decide_to_cmd_us: 53 });
    const decided = seen.find((d) => d.level === 2)?.event_id;
    expect(decided).toMatch(/^ev-/);
    expect(seen.some((d) => d.event_id !== decided)).toBe(true); // the later event did decide (slow)
    expect(run.results[0].review_id).toBe(decided);
  });

  it("level 1 in one event, then level 2 in a later one: the later event is the deciding one", async () => {
    await setup({ "ls-1": { level: 1, worst_us: 700, second: { level: 2, worst_us: 41, warning_s: 2.2 } } });
    const seen = decisions();
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([EVS[0]]), timeoutMs: 1000 });
    const stop = seen.find((d) => d.level === 2)?.event_id;
    expect(stop).toBeDefined();
    expect(seen.find((d) => d.level === 1)?.event_id).not.toBe(stop);
    expect(run.results[0]).toMatchObject({ got: "stop", review_id: stop, warning_s: 2.2, decide_to_cmd_us: 41 });
  });

  it("never borrows another event's budget: the deciding event without one gives nulls", async () => {
    await setup({ "ls-1": { level: 2, firstNoBudget: true, second: { level: 1, worst_us: 900, warning_s: 3.1 } } });
    const seen = decisions();
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([EVS[0]]), timeoutMs: 1000 });
    expect(run.results[0]).toMatchObject({ got: "stop", review_id: seen.find((d) => d.level === 2)?.event_id, warning_s: null, decide_to_cmd_us: null });
  });

  it("a replay in which the detector opened no event: no_stop, no review link, nulls", async () => {
    await setup({ "ln-1": { level: 0, noEvent: true } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([EVS[1]]), timeoutMs: 1000, graceMs: 100 });
    expect(run.results[0]).toEqual({ event_id: "ln-1", expected: "no_stop", got: "no_stop", warning_s: null, decide_to_cmd_us: null });
  });

  it("names the event in flight while running, and clears it when done", async () => {
    await setup({ ...ALL, "ls-1": { level: 2, worst_us: 300, delayMs: 150 } });
    const seen: (string | undefined)[] = [];
    const run = await runValidation({
      client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), timeoutMs: 1000,
      onProgress: (r) => seen.push(r.current),
    });
    expect(seen).toContain("ls-1");
    expect(seen).toContain("tel-1");
    expect(run.current).toBeUndefined();
  });

  it("explains a refused replay on its row", async () => {
    await setup({ "ls-1": { level: 2 } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), classes: ["teleseism"], timeoutMs: 1000 });
    expect(run.results[0]).toMatchObject({ event_id: "tel-1", got: "error" });
    expect(run.results[0].detail).toMatch(/E_ARG/);
  });

  it("marks a run against the dev fixture as dev_fixture (never shown as a QNX run)", async () => {
    await setup(ALL, { source: "dev-fixture" });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus(), classes: ["teleseism"], timeoutMs: 1000 });
    expect(run.dev_fixture).toBe(true);
  });
});

describe("Store.abandonRunning", () => {
  it("closes runs left 'running' by a bridge that stopped mid-run", () => {
    const s = new Store(":memory:");
    const base = { set_id: "t", settings_hash: "h", planned: 2, results: [], summary: { total: 0, correct_stops: 0, correct_no_stops: 0, false_stops: 0, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: null } };
    s.saveRun({ ...base, id: "r1", started_at: 1, status: "running", current: "a" });
    s.saveRun({ ...base, id: "r2", started_at: 2, status: "done", finished_at: 3 });
    expect(s.abandonRunning(10)).toBe(1);
    expect(s.getRun("r1")).toMatchObject({ status: "error", error: "bridge stopped during the run", finished_at: 10 });
    expect(s.getRun("r1")?.current).toBeUndefined();
    expect(s.getRun("r2")?.status).toBe("done");
  });
});

describe("listCorpus: validation table fields", () => {
  it("adds networks, epicentre-to-site distance and the recording length", () => {
    const e = listCorpus(corpus())[0];
    expect(e).toMatchObject({ id: "ls-1", class: "local_stop", networks: "CI", duration_s: 150, site_mmi: 6.2 });
    expect(e.dist_km).toBeGreaterThan(16);
    expect(e.dist_km).toBeLessThan(19);
  });
  it("carries the site mode: an epicentral site is not a 0 km distance", () => {
    const dir = corpus();
    const m = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8"));
    m.events[0].site_mode = "epicentral";
    m.events[1].site_mode = "fixed";
    m.events[2].site_mode = "../x";
    writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify(m));
    const [a, b, c] = listCorpus(dir);
    expect(a.site_mode).toBe("epicentral");
    expect(b.site_mode).toBe("fixed");
    expect(c.site_mode).toBeUndefined();
  });
});

// ---------------------------------------------------------------- server
async function boot(extra: Partial<FakeOptions> = {}) {
  fake = await startFake({
    token,
    replays: ALL,
    ring: [
      { id: "ev-1", source: "replay", corpus_id: "ls-1", started_at: 2 },
      { id: "ev-live", source: "live", started_at: 1 },
      { id: "ev-gone", source: "replay", corpus_id: "nothere", started_at: 0, picks: [{ station: "CI.SRT", t: "1" }] },
    ],
    ...extra,
  });
  bridge = await startBridge({
    devSession: DEV_SESSION,
    statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE,
    dbPath: ":memory:", corpusDir: corpus(), backoffMinMs: 20, backoffMaxMs: 80, log: () => {}, validationTimeoutMs: 1000,
  });
  await until(() => bridge!.client.connected);
  await until(() => bridge!.store.listEvents().length === 3);
  return `http://127.0.0.1:${bridge.port}`;
}

const openWs = (port: number) =>
  new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: GOOD, headers: { cookie: COOKIE } });
    const msgs: any[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    ws.on("open", () => resolve({ ws, msgs }));
    ws.on("error", reject);
  });

const post = (base: string, body: unknown) =>
  sfetch(`${base}/api/commands`, { method: "POST", headers: { "content-type": "application/json", origin: GOOD }, body: JSON.stringify(body) });

describe("GET /api/events/:id/waves", () => {
  it("validates the id (400) and refuses unknown events (404)", async () => {
    const base = await boot();
    for (const p of ["/api/events/..%2Fx/waves", "/api/events/a%20b/waves", `/api/events/${"a".repeat(129)}/waves`, "/api/events/%E0%A4%A/waves", "/api/events/ev$1/waves"]) {
      expect((await sfetch(base + p)).status, p).toBe(400);
    }
    expect((await sfetch(`${base}/api/events/ev-nope/waves`)).status).toBe(404);
  });

  it("returns the event's Z traces from the corpus with the source citation per station", async () => {
    const base = await boot();
    const r = await sfetch(`${base}/api/events/ev-1/waves`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ event_id: "ev-1", corpus_id: "ls-1", origin_time: "2019-07-06T03:19:53.040Z", mag: 7.1, site: "Ridgecrest", data_centre: "SCEDC", class: "local_stop" });
    expect(body.stations.map((s: any) => s.station)).toEqual(["CI.SRT", "CI.WBM"]); // traversal entry dropped
    expect(body.stations[0]).toMatchObject({ net: "CI", sta: "SRT", rate_hz: 50, t0_ns: "1562383163040000000", z: [1, 5, 9], dist_km: 24.1, licence: "SCSN, doi:10.7914/SN/CI", retrieved: "2026-12-06" });
    expect(body.stations[0].source_url).toMatch(/^https:\/\/service\.scedc/);
    // no recording on disk: the citation stays, the trace is marked missing
    expect(body.stations[1]).toMatchObject({ station: "CI.WBM", missing: true });
    expect(body.stations[1].z).toBeUndefined();
  });

  it("answers an event without a recording (live) with no stations", async () => {
    const base = await boot();
    const body = await (await sfetch(`${base}/api/events/ev-live/waves`)).json();
    expect(body).toMatchObject({ event_id: "ev-live", corpus_id: null, stations: [] });
  });

  it("falls back to the picked stations when the manifest has no entry", async () => {
    const base = await boot();
    const body = await (await sfetch(`${base}/api/events/ev-gone/waves`)).json();
    expect(body).toMatchObject({ corpus_id: "nothere", stations: [{ station: "CI.SRT", missing: true }] });
    expect(body.origin_time).toBeUndefined();
  });
});

describe("GET /api/sets/:id", () => {
  it("lists the set's events with label and class (what a run will replay); validates the id", async () => {
    const base = await boot();
    const r = await sfetch(`${base}/api/sets/t`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ set_id: "t", events: EVS.map((e) => ({ id: e.id, expected: e.expected, class: e.class, duration_s: 150 })) });
    expect((await sfetch(`${base}/api/sets/nope`)).status).toBe(404);
    expect((await sfetch(`${base}/api/sets/..%2Fx`)).status).toBe(400);
  });
});

describe("settings message", () => {
  it("sends kind:settings with the hash the next validation run is recorded under, and replays it to new consoles", async () => {
    await boot({ settings: { vote_k: 2, sta_s: 0.2 } });
    const { ws, msgs } = await openWs(bridge!.port);
    await until(() => msgs.some((m) => m.kind === "settings"));
    const first = msgs.find((m) => m.kind === "settings");
    expect(first).toMatchObject({ settings: { vote_k: 2, sta_s: 0.2 }, settings_rev: 0, settings_hash: settingsHash({ vote_k: 2, sta_s: 0.2 }) });

    const r = await post(`http://127.0.0.1:${bridge!.port}`, { cmd: "settings", args: [{ vote_k: 3 }] });
    expect(r.status).toBe(200);
    await until(() => msgs.some((m) => m.kind === "settings" && m.settings_rev === 1));
    const applied = msgs.find((m) => m.kind === "settings" && m.settings_rev === 1);
    expect(applied.settings_hash).toBe(settingsHash({ vote_k: 3 }));
    // settings lines are not also passed through as kind:line
    expect(msgs.some((m) => m.kind === "line" && m.line.type === "settings")).toBe(false);
    ws.close();

    const late = await openWs(bridge!.port);
    await until(() => late.msgs.some((m) => m.kind === "settings"));
    expect(late.msgs.find((m) => m.kind === "settings")).toMatchObject({ settings_rev: 1, settings: { vote_k: 3 } });
    // the run started now is recorded under that hash
    const v = await post(`http://127.0.0.1:${bridge!.port}`, { cmd: "validate", args: ["t", ["teleseism"]] });
    expect(v.status).toBe(202);
    const { run_id } = await v.json();
    await until(() => bridge!.store.getRun(run_id)?.status === "done");
    expect(bridge!.store.getRun(run_id)).toMatchObject({ settings_hash: applied.settings_hash, classes: ["teleseism"], planned: 1 });
    late.ws.close();
  });

  it("passes a detector rejection through (old settings, rejected_rev, detail)", async () => {
    await boot({ settings: { vote_k: 2 }, rejectSettings: "lta_s must be >= 5 x sta_s" });
    const { ws, msgs } = await openWs(bridge!.port);
    await until(() => msgs.some((m) => m.kind === "settings"));
    await post(`http://127.0.0.1:${bridge!.port}`, { cmd: "settings", args: [{ vote_k: 3 }] });
    await until(() => msgs.some((m) => m.kind === "settings" && m.rejected_rev === 1));
    expect(msgs.find((m) => m.rejected_rev === 1)).toMatchObject({ settings: { vote_k: 2 }, settings_rev: 0, detail: "lta_s must be >= 5 x sta_s" });
    ws.close();
  });

  it("POST validate with an empty subset answers 400 E_ARG", async () => {
    const base = await boot();
    const r = await post(base, { cmd: "validate", args: ["t", ["glitch"]] });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ ok: false, error: "E_ARG" });
  });
});
