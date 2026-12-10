// Task 12 bridge additions: strict process / drill line checks, the drill tracker (replays inside a drill, faults
// seen in the target's own lines, the baseline/drilled event link, persistence) and E_BUSY passed through with its detail.
import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { DrillTracker, drillOf, processOf } from "../drills.ts";
import { Store } from "../db.ts";
import { startBridge, type Bridge } from "../server.ts";
import { consoleKeyFromToken } from "../token.ts";
import { startFake, type FakeOptions, type FakeStatusd } from "./fake-statusd.ts";
import type { DrillRecord, Line, ProcessLine } from "../types.ts";

const token = randomBytes(32).toString("hex");
const CONSOLE = 4310;
const KEY = consoleKeyFromToken(token);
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

  it("keeps an end line it never saw start (bridge started mid-drill), with no link", () => {
    const { store, t } = tracker();
    t.onDrill(drillLine("end", "kill_asset", 1_765_400_000_000, { result: "fail", detail: "level 2=2, dt +0.2 ms, 4/5 safe, rst T2=1; T2 not safe" }));
    expect(store.listDrills()[0]).toMatchObject({ status: "fail", link: { error: "the bridge did not see this drill start" } });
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
  bridge = await startBridge({ statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });
  await until(() => bridge!.client.connected);
  return `http://127.0.0.1:${bridge.port}`;
}
const openWs = (port: number) =>
  new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, [`qs-key.${KEY}`], { origin: GOOD });
    const msgs: any[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    ws.on("open", () => resolve({ ws, msgs }));
    ws.on("error", reject);
  });
const post = (base: string, body: unknown) =>
  fetch(`${base}/api/commands`, { method: "POST", headers: { "content-type": "application/json", origin: GOOD, "x-qs-key": KEY }, body: JSON.stringify(body) });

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
    const list = await (await fetch(`${base}/api/drills`)).json();
    expect(list.map((d: any) => d.id)).toEqual([done.id]);
    expect(await (await fetch(`${base}/api/drills/${done.id}`)).json()).toMatchObject({ status: "pass" });
    expect((await fetch(`${base}/api/drills/nope`)).status).toBe(404);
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
    expect((await (await fetch(`${base}/api/state`)).json()).replaying).toBe(true);
    fake!.send({ type: "replay", phase: "end", corpus_id: "hero-x", event_id: "ev-9" });
    await new Promise((r2) => setTimeout(r2, 50));
    expect((await (await fetch(`${base}/api/state`)).json()).replaying).toBe(false);
  });

  it("rejects drill names outside the enum before anything reaches statusd", async () => {
    const base = await setup({ drill: { baseline: "first", result: "pass", detail: "x" } });
    for (const args of [["rm_rf"], [], ["all", "x"], [1]]) expect((await post(base, { cmd: "drill", args })).status).toBe(400);
    expect(fake!.received.filter((m) => m.cmd === "drill")).toHaveLength(0);
  });
});
