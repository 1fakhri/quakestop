// Task 12 bridge additions: strict process / drill line checks, the drill tracker (replays inside a drill, faults
// seen in the target's own lines, the baseline/drilled event link, persistence) and E_BUSY passed through with its detail.
import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { DrillTracker, drillOf, processOf } from "../drills.ts";
import { Store } from "../db.ts";
import { startBridge, type Bridge } from "../server.ts";
import { COOKIE, DEV_SESSION, sfetch } from "./session-helper.ts";
import { startFake, type FakeOptions, type FakeStatusd } from "./fake-statusd.ts";
import type { DrillRecord, Line, ProcessLine } from "../types.ts";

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
const L = (type: string, body: Record<string, unknown>, t = "1765400000000000000"): Line => ({ type, seq: 1, t, ...body });
const PROC = { name: "forecaster", pid: 4021, prio: 20, policy: "FIFO", state: "running", restarts: 0 };

describe("processOf", () => {
  it("keeps a well-formed process line with its optional fields", () => {
    const p = processOf(L("process", { ...PROC, state: "backoff", restarts: 6, last_restart: "1765400001000000000", backoff_ms: 1600, storm: true, extra: "x" }));
    expect(p).toMatchObject({ type: "process", name: "forecaster", state: "backoff", restarts: 6, backoff_ms: 1600, storm: true, last_restart: "1765400001000000000" });
    expect(p).not.toHaveProperty("extra");
    expect(processOf(L("process", { ...PROC, name: "qs_hog", state: "dead", optional: true, missing: true }))).toMatchObject({ optional: true, missing: true });
  });

  it("drops lines that are not exactly the protocol's shape", () => {
    for (const bad of [
      { ...PROC, name: "../x" },
      { ...PROC, name: "a".repeat(32) },
      { ...PROC, policy: "fifo" },
      { ...PROC, state: "zombie" },
      { ...PROC, pid: -1 },
      { ...PROC, prio: 256 },
      { ...PROC, restarts: 1.5 },
      { ...PROC, backoff_ms: "100" },
      { ...PROC, last_restart: "12:00" },
      { ...PROC, storm: false },
      { ...PROC, missing: 1 },
    ]) expect(processOf(L("process", bad)), JSON.stringify(bad)).toBeUndefined();
  });
});

describe("drillOf", () => {
  it("accepts start and end lines from the allow-list", () => {
    expect(drillOf(L("drill", { phase: "start", name: "all", detail: "baseline: clean replay first" }))).toMatchObject({ phase: "start", name: "all" });
    expect(drillOf(L("drill", { phase: "end", name: "kill_asset", result: "pass", detail: "level 2=2, dt +0.4 ms, 5/5 safe, rst T2=1" }))).toMatchObject({ result: "pass" });
  });
  it("drops anything else", () => {
    for (const bad of [
      { phase: "middle", name: "all" },
      { phase: "start", name: "rm_rf" },
      { phase: "start", name: "all", result: "pass" },
      { phase: "end", name: "all", result: "ok" },
      { phase: "end", name: "all", result: "fail", detail: "x".repeat(64) },
      { phase: "end", name: "all", result: "fail", detail: "bad\nline" },
    ]) expect(drillOf(L("drill", bad)), JSON.stringify(bad)).toBeUndefined();
    expect(drillOf(L("drill", { phase: "start", name: "all" }, "soon"))).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the tracker on its own (no sockets)
function tracker() {
  const store = new Store(":memory:");
  const procs = new Map<string, ProcessLine>();
  const changes: DrillRecord[] = [];
  const t = new DrillTracker({ store, processes: () => procs, devFixture: () => false, onChange: (d) => changes.push(structuredClone(d)) });
  return { store, procs, changes, t };
}
const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
const drillLine = (phase: "start" | "end", name: string, ms: number, extra: Record<string, unknown> = {}) => drillOf(L("drill", { phase, name, ...extra }, ns(ms)))!;
const proc = (p: Partial<ProcessLine>, ms: number) => processOf(L("process", { ...PROC, ...p }, ns(ms)))!;

describe("DrillTracker", () => {
  it("links 'clean replay first' to the two replays inside the drill, in order, and persists every step", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    t.onDrill(drillLine("start", "kill_forecaster", T, { detail: "baseline: clean replay first" }));
    for (const [i, id] of ["ev-a", "ev-b"].entries()) {
      t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 1000 + i * 80_000)));
      store.upsertEvent({ id, corpus_id: "hero-x", source: "replay", started_at: T + 5000 + i * 80_000 });
      t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: id }, ns(T + 70_000 + i * 80_000)));
    }
    expect(store.listDrills()[0]).toMatchObject({ status: "running", baseline: "first", replays: [{ event_id: "ev-a" }, { event_id: "ev-b" }] });
    t.onDrill(drillLine("end", "kill_forecaster", T + 160_000, { result: "pass", detail: "level 2=2, dt +0.4 ms, 5/5 safe, rst fc=1" }));
    const d = store.getDrill(`dr-${T}-kill_forecaster`)!;
    expect(d).toMatchObject({ status: "pass", detail: "level 2=2, dt +0.4 ms, 5/5 safe, rst fc=1", link: { baseline_id: "ev-a", drilled_id: "ev-b" } });
    expect(t.active).toBeUndefined();
  });

  it("finds a reused baseline N s before the drill and never takes an earlier drilled run for it", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    // an older drill's drilled run, then the clean baseline 40 s before the drill (its run started at T - 40 s)
    store.saveDrill({ id: "dr-old", name: "cpu_hog", status: "fail", baseline: "first", replays: [], observed: [], started_at: T - 200_000, link: { baseline_id: "ev-0", drilled_id: "ev-old" } });
    store.upsertEvent({ id: "ev-old", corpus_id: "hero-x", source: "replay", started_at: T - 39_500 });
    store.upsertEvent({ id: "ev-base", corpus_id: "hero-x", source: "replay", started_at: T - 37_000 });
    store.upsertEvent({ id: "ev-other", corpus_id: "ncedc-1", source: "replay", started_at: T - 38_000 });
    t.onDrill(drillLine("start", "cpu_hog", T, { detail: "baseline: reused (clean replay 40 s ago)" }));
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 2000)));
    store.upsertEvent({ id: "ev-drill", corpus_id: "hero-x", source: "replay", started_at: T + 6000 });
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-drill" }, ns(T + 72_000)));
    t.onDrill(drillLine("end", "cpu_hog", T + 72_100, { result: "pass", detail: "level 2=2, dt +1.2 ms, 5/5 safe" }));
    expect(store.listDrills()[0]).toMatchObject({ baseline: "reused", baseline_age_s: 40, link: { baseline_id: "ev-base", drilled_id: "ev-drill" } });
  });

  it("takes the reused baseline's decided event, not an earlier undecided event of the same replay", () => {
    // seen on QNX (drill dr-1797092244079-all): a Ridgecrest replay opens a one-pick event that closes undecided
    // (level 0) about 9.5 s before the event that decides the stop. The supervisor compares the run's first decision
    // at its highest level (sup_core.c max_level), so that event is the baseline, not the earliest one.
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    store.upsertEvent({ id: "ev-early", corpus_id: "hero-x", source: "replay", started_at: T - 37_000, final_level: 0 });
    store.upsertEvent({ id: "ev-base", corpus_id: "hero-x", source: "replay", started_at: T - 27_500, final_level: 2, decision: { level: 2 } });
    t.onDrill(drillLine("start", "all", T, { detail: "baseline: reused (clean replay 40 s ago)" }));
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 2000)));
    store.upsertEvent({ id: "ev-drill", corpus_id: "hero-x", source: "replay", started_at: T + 15_500, final_level: 2 });
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-drill" }, ns(T + 72_000)));
    t.onDrill(drillLine("end", "all", T + 72_100, { result: "pass", detail: "level 2=2, dt +0.2 ms, 5/5 safe, rst fc=1 T2=1" }));
    expect(store.getDrill(`dr-${T}-all`)!.link).toEqual({ baseline_id: "ev-base", drilled_id: "ev-drill" });
  });

  it("says why when the runs can't be matched (supervisor's numbers only)", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    t.onDrill(drillLine("start", "cpu_hog", T, { detail: "baseline: reused (clean replay 900 s ago)" }));
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 2000)));
    store.upsertEvent({ id: "ev-drill", corpus_id: "hero-x", source: "replay", started_at: T + 6000 });
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-drill" }, ns(T + 72_000)));
    t.onDrill(drillLine("end", "cpu_hog", T + 72_100, { result: "pass", detail: "level 2=2, dt +1.2 ms, 5/5 safe" }));
    expect(store.listDrills()[0].link).toEqual({ error: "the baseline replay (900 s before the drill) is not in the bridge's store" });

    // a drill that fails at once has no replays at all
    t.onDrill(drillLine("start", "kill_forecaster", T + 100_000, { detail: "baseline: clean replay first" }));
    t.onDrill(drillLine("end", "kill_forecaster", T + 100_010, { result: "fail", detail: "level 0=0, 0/5 safe; no forecaster" }));
    expect(store.getDrill(`dr-${T + 100_000}-kill_forecaster`)).toMatchObject({ status: "fail", link: { error: "expected 2 replays inside the drill, saw 0" } });
  });

  it("records the faults the target's lines show, only during the faulted run and only for the requested faults", () => {
    const { store, procs, t } = tracker();
    const T = 1_765_400_000_000;
    for (const p of [proc({}, T - 1), proc({ name: "asset-T2", prio: 55, restarts: 2 }, T - 1)]) procs.set(p.name, p);
    t.onDrill(drillLine("start", "all", T, { detail: "baseline: clean replay first" }));
    // baseline run: nothing counts yet
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 1000)));
    t.onHealth(L("health", { station: "CI.WBM", flags: 4 }, ns(T + 2000)));
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-a" }, ns(T + 70_000)));
    expect(t.active!.observed).toEqual([]);
    // faulted run
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 72_000)));
    t.onProcess(proc({ name: "qs_hog", prio: 15, pid: 5001 }, T + 73_000));
    t.onHealth(L("health", { station: "CI.WBM", flags: 4 | 1 }, ns(T + 73_100)));
    t.onProcess(proc({ state: "restarting", backoff_ms: 100 }, T + 76_000)); // restarts unchanged: not yet
    t.onProcess(proc({ pid: 4090, restarts: 1, last_restart: ns(T + 76_100) }, T + 76_100));
    t.onProcess(proc({ name: "asset-T2", prio: 55, restarts: 3 }, T + 78_000));
    t.onProcess(proc({ pid: 4091, restarts: 2 }, T + 79_000)); // second sighting: ignored
    const obs = t.active!.observed;
    expect(obs.map((o) => o.fault)).toEqual(["cpu_hog", "flatline_station", "kill_forecaster", "kill_asset"]);
    expect(obs.find((o) => o.fault === "kill_asset")!.what).toBe("asset-T2 restarted (restarts 2 → 3)");
    expect(obs.find((o) => o.fault === "flatline_station")!.what).toBe("CI.WBM reported flat-line");
    expect(store.listDrills()[0].observed).toHaveLength(4);

    // a single drill records only its own fault
    t.onDrill(drillLine("end", "all", T + 150_000, { result: "pass", detail: "level 2=2, dt +0.0 ms, 5/5 safe, rst fc=1 T2=1" }));
    t.onDrill(drillLine("start", "cpu_hog", T + 200_000, { detail: "baseline: reused (clean replay 5 s ago)" }));
    t.onProcess(proc({ pid: 4092, restarts: 9 }, T + 201_000));
    expect(t.active!.observed).toEqual([]);
  });

  it("marks a drill lost when another start arrives first, and when the bridge stopped during it", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    t.onDrill(drillLine("start", "cpu_hog", T, { detail: "baseline: clean replay first" }));
    t.onDrill(drillLine("start", "kill_asset", T + 1000, { detail: "baseline: clean replay first" }));
    expect(store.getDrill(`dr-${T}-cpu_hog`)).toMatchObject({ status: "lost", lost_reason: "no end line: a new drill started" });
    expect(store.abandonDrills()).toBe(1);
    expect(store.getDrill(`dr-${T + 1000}-kill_asset`)).toMatchObject({ status: "lost", lost_reason: "the bridge stopped during the drill" });
  });

  it("records a replay that ended aborted with no start (preparation failed) and does not link the drill", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    t.onDrill(drillLine("start", "kill_asset", T, { detail: "baseline: clean replay first" }));
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", aborted: true }, ns(T + 6000)));
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x" }, ns(T + 6100))); // no open replay, not aborted: ignored
    t.onDrill(drillLine("end", "kill_asset", T + 6200, { result: "fail", detail: "baseline: run failed" }));
    const d = store.getDrill(`dr-${T}-kill_asset`)!;
    expect(d.replays).toEqual([{ corpus_id: "hero-x", started_t: ns(T + 6000), ended_t: ns(T + 6000), aborted: true }]);
    expect(d.link).toEqual({ error: "a replay inside the drill was aborted" });
  });

  it("keeps an end line it never saw start (bridge started mid-drill), with no link", () => {
    const { store, t } = tracker();
    t.onDrill(drillLine("end", "kill_asset", 1_765_400_000_000, { result: "fail", detail: "level 2=2, dt +0.2 ms, 4/5 safe, rst T2=1; T2 not safe" }));
    expect(store.listDrills()[0]).toMatchObject({ status: "fail", link: { error: "the bridge did not see this drill start" } });
  });
});

describe("DrillTracker: a drill whose end line never comes", () => {
  function clocked() {
    const store = new Store(":memory:");
    const clock = { now: 1_000_000 };
    const t = new DrillTracker({ store, processes: () => new Map(), devFixture: () => false, onChange: () => {}, now: () => clock.now });
    return { store, clock, t };
  }
  const T = 1_765_400_000_000;

  it("is dropped after 2 x drill_duration_s + margin, unblocking drills; a replay start pushes the bound; a late end still counts", () => {
    const { store, clock, t } = clocked();
    expect(t.boundMs).toBe(180_000);
    t.onDrill(drillLine("start", "kill_forecaster", T, { detail: "baseline: clean replay first" }));
    clock.now += 150_000; // the faulted replay starts late (slow preparation): bound now 150 s + 110 s
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 150_000)));
    clock.now += 50_000;
    t.expire();
    expect(t.active?.status).toBe("running");
    clock.now += 61_000;
    t.expire();
    expect(t.active).toBeUndefined();
    expect(store.getDrill(`dr-${T}-kill_forecaster`)).toMatchObject({ status: "lost", lost_reason: "no end line after 261 s" });
    // the supervisor's verdict arrives after all: it completes the same record
    t.onDrill(drillLine("end", "kill_forecaster", T + 270_000, { result: "fail", detail: "level 0=0, 0/5 safe; no forecaster" }));
    const d = store.getDrill(`dr-${T}-kill_forecaster`)!;
    expect(d).toMatchObject({ status: "fail", detail: "level 0=0, 0/5 safe; no forecaster" });
    expect(d.lost_reason).toBeUndefined();
    expect(store.listDrills()).toHaveLength(1);
    t.close();
  });

  it("is dropped at once when statusd's connection drops during it", () => {
    const { store, t } = clocked();
    t.onDrill(drillLine("start", "cpu_hog", T, { detail: "baseline: clean replay first" }));
    t.onGap();
    expect(t.active).toBeUndefined();
    expect(store.getDrill(`dr-${T}-cpu_hog`)).toMatchObject({ status: "lost", lost_reason: "no end line (connection gap)" });
    // a new drill afterwards is followed normally, and the old one is not revived by its end
    t.onDrill(drillLine("start", "cpu_hog", T + 300_000, { detail: "baseline: clean replay first" }));
    t.onDrill(drillLine("end", "cpu_hog", T + 400_000, { result: "pass", detail: "level 2=2, dt +0.1 ms, 5/5 safe" }));
    expect(store.getDrill(`dr-${T}-cpu_hog`)!.status).toBe("lost");
    expect(store.getDrill(`dr-${T + 300_000}-cpu_hog`)!.status).toBe("pass");
    t.close();
  });
});

describe("DrillTracker: baseline and restart evidence", () => {
  it("never takes an unlinked drilled run near a reused baseline for the baseline, and bounds the window by one replay", () => {
    const { store, t } = tracker();
    const T = 1_765_400_000_000;
    // a lost drill (no link) whose faulted replay produced ev-unlinked inside the reuse window, before the real baseline
    store.saveDrill({ id: "dr-lost", name: "kill_asset", status: "lost", baseline: "reused", replays: [{ started_t: ns(T - 40_500), event_id: "ev-unlinked" }], observed: [], started_at: T - 41_000 });
    store.upsertEvent({ id: "ev-unlinked", corpus_id: "hero-x", source: "replay", started_at: T - 40_000 });
    store.upsertEvent({ id: "ev-base", corpus_id: "hero-x", source: "replay", started_at: T - 37_000 });
    t.onDrill(drillLine("start", "cpu_hog", T, { detail: "baseline: reused (clean replay 40 s ago)" }));
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T + 2000)));
    store.upsertEvent({ id: "ev-drill", corpus_id: "hero-x", source: "replay", started_at: T + 6000 });
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-drill" }, ns(T + 72_000)));
    t.onDrill(drillLine("end", "cpu_hog", T + 72_100, { result: "pass", detail: "level 2=2, dt +1.2 ms, 5/5 safe" }));
    expect(store.getDrill(`dr-${T}-cpu_hog`)!.link).toEqual({ baseline_id: "ev-base", drilled_id: "ev-drill" });

    // a baseline 200 s ago whose only same-recording event is 150 s after its run started: outside one replay (110 s)
    const T2 = T + 1_000_000;
    store.upsertEvent({ id: "ev-late", corpus_id: "hero-x", source: "replay", started_at: T2 - 51_000 });
    t.onDrill(drillLine("start", "cpu_hog", T2, { detail: "baseline: reused (clean replay 200 s ago)" }));
    t.onReplay(L("replay", { phase: "start", corpus_id: "hero-x" }, ns(T2 + 2000)));
    store.upsertEvent({ id: "ev-drill2", corpus_id: "hero-x", source: "replay", started_at: T2 + 6000 });
    t.onReplay(L("replay", { phase: "end", corpus_id: "hero-x", event_id: "ev-drill2" }, ns(T2 + 72_000)));
    t.onDrill(drillLine("end", "cpu_hog", T2 + 72_100, { result: "pass", detail: "level 2=2, dt +1.2 ms, 5/5 safe" }));
    expect(store.getDrill(`dr-${T2}-cpu_hog`)!.link).toEqual({ error: "the baseline replay (200 s before the drill) is not in the bridge's store" });
  });

  it("does not claim a restart for a process whose count at the drill's start it never saw", () => {
    const { procs, t } = tracker();
    const T = 1_765_400_000_000;
    const known = proc({ name: "asset-T2", prio: 55, restarts: 2 }, T - 1);
    procs.set(known.name, known);
    t.onDrill(drillLine("start", "all", T, { detail: "baseline: reused (clean replay 30 s ago)" }));
    t.onProcess(proc({ restarts: 3 }, T + 5000)); // forecaster: not in the table at the start
    t.onProcess(proc({ name: "asset-T2", prio: 55, restarts: 3 }, T + 6000));
    expect(t.active!.observed.map((o) => o.what)).toEqual(["asset-T2 restarted (restarts 2 → 3)"]);
  });
});

// ---------------------------------------------------------------- through the bridge
let fake: FakeStatusd | undefined;
let bridge: Bridge | undefined;
afterEach(async () => {
  await bridge?.close();
  await fake?.close();
  bridge = fake = undefined;
});
async function setup(o: Partial<FakeOptions> = {}) {
  fake = await startFake({ token, ...o });
  bridge = await startBridge({ devSession: DEV_SESSION, statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });
  await until(() => bridge!.client.connected);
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

describe("bridge: process and drill lines", () => {
  it("forwards checked process lines and drops malformed ones (not cached, not broadcast)", async () => {
    await setup();
    const { ws, msgs } = await openWs(bridge!.port);
    fake!.send({ type: "process", ...PROC, policy: "fifo" });
    fake!.send({ type: "process", ...PROC, name: "qs_hog", state: "dead", optional: true, missing: true });
    await until(() => msgs.some((m) => m.kind === "line" && m.line.type === "process"));
    await new Promise((r) => setTimeout(r, 100));
    const procs = msgs.filter((m) => m.kind === "line" && m.line.type === "process").map((m) => m.line);
    expect(procs.map((p: any) => p.name)).toEqual(["qs_hog"]);
    expect(procs[0]).toMatchObject({ state: "dead", optional: true, missing: true });
    ws.close();
    const again = await openWs(bridge!.port);
    await until(() => again.msgs.some((m) => m.kind === "line" && m.line.type === "process"));
    expect(again.msgs.filter((m) => m.kind === "line" && m.line.type === "process").map((m) => m.line.name)).toEqual(["qs_hog"]);
    again.ws.close();
  });

  it("runs a drill end to end: kind:drill records, the link, persistence, and the last drill to a new console", async () => {
    const base = await setup({ drill: { baseline: "first", result: "pass", detail: "level 2=2, dt +0.4 ms, 2/2 safe, rst fc=1", base_latency_ms: 1873, drilled_latency_ms: 1873.4 } });
    const { ws, msgs } = await openWs(bridge!.port);
    const r = await post(base, { cmd: "drill", args: ["kill_forecaster"] });
    expect(r.status).toBe(200);
    await until(() => msgs.some((m) => m.kind === "drill" && m.drill.status === "pass"));
    const states = msgs.filter((m) => m.kind === "drill").map((m) => m.drill.status);
    expect(states[0]).toBe("running");
    expect(msgs.some((m) => m.kind === "line" && m.line.type === "drill")).toBe(false); // records only, never raw lines
    const done = msgs.filter((m) => m.kind === "drill").at(-1).drill;
    expect(done).toMatchObject({ name: "kill_forecaster", baseline: "first", link: { baseline_id: "ev-1", drilled_id: "ev-2" } });
    const list = await (await sfetch(`${base}/api/drills`)).json();
    expect(list.map((d: any) => d.id)).toEqual([done.id]);
    expect(await (await sfetch(`${base}/api/drills/${done.id}`)).json()).toMatchObject({ status: "pass" });
    expect((await sfetch(`${base}/api/drills/nope`)).status).toBe(404);
    ws.close();
    const later = await openWs(bridge!.port);
    await until(() => later.msgs.some((m) => m.kind === "drill"));
    expect(later.msgs.find((m) => m.kind === "drill").drill.id).toBe(done.id);
    later.ws.close();
  });

  it("passes E_BUSY back with statusd's detail, and reports a running replay in the state message", async () => {
    const base = await setup({ drill: { baseline: "first", result: "pass", detail: "x", hang: true } });
    expect((await post(base, { cmd: "drill", args: ["cpu_hog"] })).status).toBe(200);
    const r = await post(base, { cmd: "drill", args: ["all"] });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, error: "E_BUSY", detail: "a replay or drill is running" });
    // the replay flag follows the replay lines (after the hung drill's own two replays are over)
    await until(() => bridge!.store.listDrills()[0]?.replays.filter((x) => x.ended_t).length === 2);
    fake!.send({ type: "replay", phase: "start", corpus_id: "hero-x" });
    await new Promise((r2) => setTimeout(r2, 50));
    expect((await (await sfetch(`${base}/api/state`)).json()).replaying).toBe(true);
    fake!.send({ type: "replay", phase: "end", corpus_id: "hero-x", event_id: "ev-9" });
    await new Promise((r2) => setTimeout(r2, 50));
    expect((await (await sfetch(`${base}/api/state`)).json()).replaying).toBe(false);
  });

  it("drops a running drill when statusd's connection drops, and clears a replay whose end line was missed", async () => {
    await setup({ drill: { baseline: "first", result: "pass", detail: "x", hang: true } });
    const base = `http://127.0.0.1:${bridge!.port}`;
    expect((await post(base, { cmd: "drill", args: ["cpu_hog"] })).status).toBe(200);
    await until(() => bridge!.store.listDrills()[0]?.replays.filter((x) => x.ended_t).length === 2);
    fake!.drop();
    await until(() => bridge!.store.listDrills()[0]?.status === "lost");
    expect(bridge!.store.listDrills()[0].lost_reason).toBe("no end line (connection gap)");
    await until(() => bridge!.client.connected);

    // a replay starts; its end line is lost; the target then reports the replayer stopped and an idle state
    fake!.send({ type: "replay", phase: "start", corpus_id: "hero-x" });
    await new Promise((r) => setTimeout(r, 50));
    fake!.send({ type: "state", level: 1, detecting: true, event_id: "ev-x" });
    await new Promise((r) => setTimeout(r, 20));
    fake!.send({ type: "process", name: "replayer", pid: 4218, prio: 50, policy: "FIFO", state: "dead", restarts: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await sfetch(`${base}/api/state`)).json()).replaying).toBe(true); // still detecting
    fake!.send({ type: "state", level: 0, detecting: false });
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await sfetch(`${base}/api/state`)).json()).replaying).toBe(false);
  });

  it("rejects drill names outside the enum before anything reaches statusd", async () => {
    const base = await setup({ drill: { baseline: "first", result: "pass", detail: "x" } });
    for (const args of [["rm_rf"], [], ["all", "x"], [1]]) expect((await post(base, { cmd: "drill", args })).status).toBe(400);
    expect(fake!.received.filter((m) => m.cmd === "drill")).toHaveLength(0);
  });
});
