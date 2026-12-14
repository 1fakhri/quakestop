import { describe, it, expect, vi, afterEach } from "vitest";
import { ConsoleStore, initialState, reduce, WaveBuffers, type ConsoleState } from "../ws";
import { budgetValues } from "../budget";
import type { BridgeMsg, WireLine } from "../types";

const T0 = "1765200000000000000";
const line = (l: Partial<WireLine> & { type: string }): BridgeMsg => ({ kind: "line", line: { seq: 1, t: T0, ...l } as WireLine });
const feed = (s: ConsoleState, ...msgs: BridgeMsg[]) => msgs.reduce((acc, msg) => reduce(acc, { type: "msg", msg, now: 1000 }), s);
const started = () => feed(initialState, line({ type: "replay", phase: "start", event_id: "e1", corpus_id: "hero-x" }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("aborted replays", () => {
  it("records a replay end with aborted:true as no result, ending a running replay; the next replay clears it", () => {
    // preparation failed: the end comes with no start line
    let s = feed(initialState, line({ type: "replay", phase: "end", corpus_id: "hero-x", aborted: true }));
    expect(s.replayAborted).toEqual({ corpus_id: "hero-x", at: 1000 });
    s = feed(started(), line({ type: "replay", phase: "end", corpus_id: "hero-x", aborted: true }));
    expect(s.live?.phase).toBe("ended");
    expect(s.replayAborted?.corpus_id).toBe("hero-x");
    s = feed(s, line({ type: "replay", phase: "start", event_id: "e2", corpus_id: "hero-x" }));
    expect(s.replayAborted).toBeUndefined();
    // a normal end is not an abort
    expect(feed(started(), line({ type: "replay", phase: "end", event_id: "e1", corpus_id: "hero-x" })).replayAborted).toBeUndefined();
  });
});

describe("history loading", () => {
  it("marks events and corpus as loaded-with-error when the bridge answers 500, and clears it on success", async () => {
    const store = new ConsoleStore({ bridgePort: 4311 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    await store.loadHistory();
    expect(store.state.eventsLoaded).toBe(true);
    expect(store.state.corpusLoaded).toBe(true);
    expect(store.state.eventsError).toMatch(/500/);
    expect(store.state.corpusError).toMatch(/500/);

    vi.stubGlobal("fetch", vi.fn(async (u: string) => Response.json(u.includes("/api/corpus") ? [{ id: "hero-a" }] : [{ id: "ev-1" }])));
    await store.loadHistory();
    expect(store.state.eventsError).toBeUndefined();
    expect(store.state.corpusError).toBeUndefined();
    expect(store.state.events.map((e) => e.id)).toEqual(["ev-1"]);
    expect(store.state.corpus.map((e) => e.id)).toEqual(["hero-a"]);
  });

  it("treats a rejected fetch (bridge gone) as loaded-with-error, keeping what it had", async () => {
    const store = new ConsoleStore({ bridgePort: 4311 });
    store.dispatch({ type: "events", events: [{ id: "old" }] });
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    await store.loadHistory();
    expect(store.state.eventsLoaded).toBe(true);
    expect(store.state.eventsError).toBeTruthy();
    expect(store.state.events.map((e) => e.id)).toEqual(["old"]);
  });

  it("'Check again' reloads history even while the socket is open", async () => {
    const store = new ConsoleStore({ bridgePort: 4311 });
    const spy = vi.spyOn(store, "loadHistory").mockResolvedValue();
    store.retryHistory();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("malformed bridge input", () => {
  it("ignores non-object messages and wave messages without a waves array", () => {
    const store = new ConsoleStore({ bridgePort: 4311 });
    for (const raw of ["null", "42", '"x"', "[]", '{"kind":"wave"}', '{"kind":"wave","waves":"x"}', '{"kind":"wave","waves":[null,1,{"station":1}]}', '{"kind":"line","line":null}', "{not json"]) {
      expect(() => store.handleMessage(raw), raw).not.toThrow();
    }
    expect(store.waves.tracks.size).toBe(0);
    expect(store.state).toBe(initialState);
  });

  it("drops wave chunks with a bad shape", () => {
    const w = new WaveBuffers();
    w.push([{ station: "CI.SRT", t0: T0, rate_hz: 50, z: "nope" } as never, { station: "CI.WBM", t0: "abc", rate_hz: 50, z: [1], ratio: null }]);
    expect(w.tracks.size).toBe(0);
    w.push([{ station: "CI.SRT", t0: T0, rate_hz: 50, z: [1, 2], ratio: 1.5 }]);
    expect(w.tracks.get("CI.SRT")?.n).toBe(2);
  });

  it("drops ns fields that are not decimal strings, so BigInt consumers can't throw", () => {
    let s = started();
    s = feed(
      s,
      line({ type: "trigger", event_id: "e1", station: "CI.SRT", t_trigger: "1e9" }),
      line({ type: "asset", event_id: "e1", asset: "T1", state: "braking", t_cmd: "12abc", t_safe: "-5" }),
      line({ type: "decision", event_id: "e1", level: 2, t_decision: "soon", t: "x" }),
    );
    for (const c of Object.values(s.live!.commands)) {
      for (const v of [c.t_cmd, c.t_safe]) if (v !== undefined) expect(v).toMatch(/^\d+$/);
    }
    for (const tr of s.live!.triggers) expect(tr.t_trigger).toMatch(/^\d+$/);
    expect(s.live!.decision?.level).toBe(2);
    expect(s.live!.decision?.t).toBeUndefined(); // no valid time on the line: none is invented
    expect(s.assets.T1.t_cmd).toBeUndefined();

    s = feed(s, line({ type: "asset", event_id: "e1", asset: "T2", state: "braking", t_cmd: "1765200000100000000" }));
    expect(s.live!.commands.T2.t_cmd).toBe("1765200000100000000");
  });
});

describe("provisional budget (upsert by event_id, final is authoritative)", () => {
  const b = (extra: Record<string, unknown>) => line({ type: "budget", event_id: "e1", wave_s: 2.5, link_ms: 120, vote_s: 1.2, ...extra });

  it("fills at the decision with the command pending, then updates, then locks on final", () => {
    let s = feed(started(), b({ final: false, decide_to_cmd_us: {} }));
    expect(s.live!.budget?.final).toBe(false);
    let v = budgetValues(s.live!.budget)!;
    expect(v).toMatchObject({ wave_s: 2.5, link_ms: 120, vote_s: 1.2, decide_to_cmd_us: null, final: false });

    s = feed(s, b({ final: false, decide_to_cmd_us: { T1: 400 }, worst_us: 400 }));
    v = budgetValues(s.live!.budget)!;
    expect(v).toMatchObject({ decide_to_cmd_us: 400, final: false });

    s = feed(s, b({ final: true, decide_to_cmd_us: { T1: 400, T2: 520 }, worst_us: 520 }));
    expect(budgetValues(s.live!.budget)).toMatchObject({ decide_to_cmd_us: 520, final: true });

    // a late provisional line never overrides the final one
    s = feed(s, b({ final: false, decide_to_cmd_us: { T1: 1 }, worst_us: 1 }));
    expect(budgetValues(s.live!.budget)).toMatchObject({ decide_to_cmd_us: 520, final: true });
  });

  it("ignores a budget for another event", () => {
    const s = feed(started(), line({ type: "budget", event_id: "e2", final: false, wave_s: 1, link_ms: 1, vote_s: 1 }));
    expect(s.live!.budget).toBeUndefined();
  });

  it("treats a budget without `final` (stored events, older statusd) as final", () => {
    expect(budgetValues({ wave_s: 1, link_ms: 100, vote_s: 1, worst_us: 300 })).toMatchObject({ decide_to_cmd_us: 300, final: true });
  });
});

describe("status strip lag (final captures, defect 1: target clock 172 s behind the host)", () => {
  const hello = { type: "hello", seq: 0, t: T0, version: 1, boot_id: "b1", mode: "dense", stations: [], assets: [] } as any;
  const conn: BridgeMsg = { kind: "conn", status: "connected", since: 1 };
  // the target stamped this state line 172 s before the host received it: its clock is behind
  const behind = String(BigInt(Date.UTC(2026, 11, 13) - 172_000) * 1_000_000n);
  const at = (msg: BridgeMsg, s: ConsoleState, now = Date.UTC(2026, 11, 13)) => reduce(s, { type: "msg", msg, now });
  const open = { ...initialState, bridge: "open" as const };

  it("shows the bridge's lag (measured against the clock offset), never host time minus the target's stamp", async () => {
    const { targetInfo } = await import("../derive");
    let s = at(conn, open);
    s = at({ kind: "state", hello, state: { type: "state", seq: 1, t: behind, level: 0, detecting: false, stations: [], assets: [] }, lag_ms: 3.2, clock_offset_ms: 172_000.4 } as BridgeMsg, s);
    const t = targetInfo(s, "127.0.0.1:5544");
    expect(t.lagMs).toBe(3.2);
    expect(t.clockOffsetMs).toBe(172_000.4);
    // when that line arrived, so the strip can count a silent link as lag
    expect(t.stateAt).toBe(Date.UTC(2026, 11, 13));
  });

  it("shows no lag at all when the bridge sends none (an older bridge), rather than a host-clock comparison", async () => {
    const { targetInfo } = await import("../derive");
    let s = at(conn, open);
    s = at({ kind: "state", hello, state: { type: "state", seq: 1, t: behind, level: 0, detecting: false, stations: [], assets: [] } } as BridgeMsg, s);
    expect(targetInfo(s, "127.0.0.1:5544").lagMs).toBeUndefined();
  });

  it("ignores a lag that is not a finite, non-negative number", async () => {
    const { targetInfo } = await import("../derive");
    let s = at(conn, open);
    s = at({ kind: "state", hello, state: { type: "state", seq: 1, t: behind, level: 0, detecting: false, stations: [], assets: [] }, lag_ms: "171170", clock_offset_ms: null } as unknown as BridgeMsg, s);
    expect(targetInfo(s, "127.0.0.1:5544").lagMs).toBeUndefined();
    expect(targetInfo(s, "127.0.0.1:5544").clockOffsetMs).toBeUndefined();
  });
});

describe("Events count (final captures, defect 5: \"200 closed\" was the list's fetch limit; the store held ~390)", () => {
  it("keeps the bridge's count of stored events, by class, and follows it on each new event", () => {
    let s = reduce(initialState, { type: "events", events: Array.from({ length: 200 }, (_, i) => ({ id: `e${i}`, source: "replay", started_at: i }) as any) });
    expect(s.eventsTruncated).toBe(true);
    s = reduce(s, { type: "eventCounts", counts: { total: 390, dev_fixture: 0 } });
    expect(s.eventCounts).toEqual({ total: 390, dev_fixture: 0 });
    s = reduce(s, { type: "msg", now: 1, msg: { kind: "event", event: { id: "new", source: "replay", started_at: 999 }, counts: { total: 391, dev_fixture: 0 } } as BridgeMsg });
    expect(s.eventCounts?.total).toBe(391);
    // a malformed count is ignored
    s = reduce(s, { type: "eventCounts", counts: { total: "x" } as any });
    expect(s.eventCounts?.total).toBe(391);
    expect(reduce(initialState, { type: "events", events: [{ id: "a", source: "replay" } as any] }).eventsTruncated).toBe(false);
  });

  it("words the count truthfully: all of them, the latest N of M, or the latest N when the total is unknown", async () => {
    const { eventsCount } = await import("../derive");
    expect(eventsCount(200, 390, true)).toEqual({ kind: "latest", shown: 200, of: 390 });
    expect(eventsCount(390, 390, false)).toEqual({ kind: "all", n: 390 });
    expect(eventsCount(12, undefined, false)).toEqual({ kind: "all", n: 12 });
    expect(eventsCount(200, undefined, true)).toEqual({ kind: "latest", shown: 200 });
    // a live event pushed the list past a count that has not caught up: never fewer than are shown
    expect(eventsCount(201, 200, true)).toEqual({ kind: "all", n: 201 });
  });
});

describe("Events: Show older (UI review 3, M8)", () => {
  const evs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `e${from - i}`, source: "replay", started_at: from - i }) as any);
  it("merges an older page by id, newest first, and moves the offset on", () => {
    let s = reduce(initialState, { type: "events", events: evs(400, 200) });
    expect(s.eventsOffset).toBe(200);
    s = reduce(s, { type: "olderEvents", phase: "start" });
    expect(s.olderLoading).toBe(true);
    // a new event arrived meanwhile, so the page repeats the oldest row it had: kept once
    s = reduce(s, { type: "olderEvents", phase: "done", events: evs(201, 200) });
    expect(s.events).toHaveLength(399);
    expect(s.events[398].id).toBe("e2");
    expect(new Set(s.events.map((e) => e.id)).size).toBe(399);
    expect(s.eventsOffset).toBe(400);
    expect(s.eventsTruncated).toBe(true);
    expect(s.olderLoading).toBe(false);
    s = reduce(s, { type: "olderEvents", phase: "done", events: evs(1, 1) });
    expect(s.eventsTruncated).toBe(false);
    s = reduce(s, { type: "olderEvents", phase: "done", error: "HTTP 500" });
    expect(s.olderError).toBe("HTTP 500");
  });

  it("asks the bridge for the next page after what it already has", async () => {
    const store = new ConsoleStore({ bridgePort: 4311 });
    store.state = reduce(initialState, { type: "events", events: evs(400, 200) });
    const gj = vi.spyOn(store, "getJson").mockResolvedValue({ ok: true, data: evs(200, 3) } as never);
    await store.loadOlderEvents();
    expect(gj).toHaveBeenCalledWith("/api/events?limit=200&offset=200");
    expect(store.state.events).toHaveLength(203);
  });
});

describe("a replay that closes a lone-trigger event first", () => {
  it("keeps the replay's corpus id on the next event of the same replay, so the bars can name it", () => {
    let s = reduce(started(), { type: "msg", msg: { kind: "state", replaying: true } as BridgeMsg, now: 1000 });
    s = feed(s, line({ type: "trigger", event_id: "ev-a", station: "CI.LRL" }));
    expect(s.live?.corpus_id).toBe("hero-x");
    s = feed(s, line({ type: "trigger", event_id: "ev-b", station: "CI.SRT" }));
    expect(s.live?.event_id).toBe("ev-b");
    expect(s.live?.corpus_id).toBe("hero-x");
    // outside a replay a new event carries no corpus id
    const idle = feed(reduce(s, { type: "msg", msg: { kind: "state", replaying: false } as BridgeMsg, now: 1000 }), line({ type: "trigger", event_id: "ev-c", station: "CI.SRT" }));
    expect(idle.live?.corpus_id).toBeUndefined();
  });
});
