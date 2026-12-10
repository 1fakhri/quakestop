// Task 11 console libs: settings / run messages in the store, protection_degraded, the settings form rules,
// validation rows and the event-review timeline alignment.
import { describe, it, expect } from "vitest";
import { initialState, reduce, type ConsoleState } from "../ws";
import { assetLabel, assetStatus } from "../status";
import { systemOf } from "../derive";
import { formFrom, patchOf, validateForm } from "../settings";
import { etaMs, filterRows, outcomeOf, rowsOf } from "../validation";
import { timelineOf } from "../review";
import type { BridgeMsg, ValidationRunView } from "../types";

const feed = (s: ConsoleState, ...msgs: BridgeMsg[]) => msgs.reduce((acc, msg) => reduce(acc, { type: "msg", msg, now: 1000 }), s);

describe("store: settings and run messages", () => {
  it("keeps the latest settings message with a counter, the hash and a detector rejection", () => {
    let s = feed(initialState, { kind: "settings", settings: { vote_k: 2 }, settings_rev: 3, settings_hash: "abc" });
    expect(s.settings).toMatchObject({ values: { vote_k: 2 }, rev: 3, hash: "abc", n: 1 });
    expect(s.settings?.rejectedRev).toBeUndefined();
    s = feed(s, { kind: "settings", settings: { vote_k: 2 }, settings_rev: 3, settings_hash: "abc", rejected_rev: 4, detail: "lta_s" });
    expect(s.settings).toMatchObject({ rev: 3, rejectedRev: 4, detail: "lta_s", n: 2 });
  });

  it("marks hello-derived settings (a reconnect) so a pending save does not read them as applied", () => {
    let s = feed(initialState, { kind: "settings", settings: { vote_k: 2 }, settings_hash: "abc", from_hello: true });
    expect(s.settings).toMatchObject({ fromHello: true, n: 1 });
    expect(s.settings?.rev).toBeUndefined();
    s = feed(s, { kind: "settings", settings: { vote_k: 2 }, settings_rev: 3, settings_hash: "abc" });
    expect(s.settings?.fromHello).toBeUndefined();
  });

  it("upserts runs by id, newest first", () => {
    const run = (id: string, started_at: number, status = "running") => ({ kind: "run", run: { id, started_at, status, set_id: "v", settings_hash: "h", planned: 1, results: [], summary: {} } }) as BridgeMsg;
    let s = feed(initialState, run("a", 1), run("b", 2));
    expect(s.runs.map((r) => r.id)).toEqual(["b", "a"]);
    s = feed(s, run("a", 1, "done"));
    expect(s.runs.map((r) => [r.id, r.status])).toEqual([["b", "running"], ["a", "done"]]);
    s = feed(s, { kind: "run", run: { nope: 1 } } as unknown as BridgeMsg);
    expect(s.runs).toHaveLength(2);
  });

  it("loads runs over HTTP (or records the error so nothing waits forever)", () => {
    let s = reduce(initialState, { type: "runs", error: "HTTP 500" });
    expect(s).toMatchObject({ runsLoaded: true, runsError: "HTTP 500" });
    s = reduce(s, { type: "runs", runs: [{ id: "a", started_at: 1, status: "done" } as ValidationRunView, { id: "b", started_at: 5, status: "done" } as ValidationRunView] });
    expect(s.runsError).toBeUndefined();
    expect(s.runs.map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("protection_degraded", () => {
  it("is its own state, not an unknown fault string", () => {
    expect(assetStatus("protection_degraded")).toBe("degraded");
    expect(assetLabel("protection_degraded")).toBe("Protection degraded");
    expect(assetStatus("fault")).toBe("fault");
  });
  it("shows on the system pill", () => {
    const s: ConsoleState = {
      ...initialState, everConnected: true, bridge: "open", conn: { status: "connected" }, hello: { type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense", stations: [], assets: [] }, assetOrder: ["T1", "T2"],
      assets: { T1: { id: "T1", kind: "train", state: "protection_degraded", at: 0 }, T2: { id: "T2", kind: "train", state: "running", at: 0 } },
    };
    expect(systemOf(s)).toEqual({ kind: "degraded", label: "Protection degraded" });
  });
});

describe("settings form rules (bridge/validate.ts ranges + statusd's cross-key rules)", () => {
  const active = { sta_s: 0.200000003, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: 0, glitch_veto: 1 };
  it("fills from the active settings, trimming float noise", () => {
    const f = formFrom(active);
    expect(f.sta_s).toBe("0.2");
    expect(f.glitch_veto).toBe(true);
    expect(f.spike_veto).toBe(false);
    expect(validateForm(f, { stations: 3 })).toEqual({});
    expect(patchOf(f, active)).toEqual({});
  });
  it("flags out-of-range, non-numeric and non-integer values", () => {
    const e = validateForm({ ...formFrom(active), sta_s: "5", lta_s: "abc", vote_k: "1.5", event_close_s: "" }, { stations: 3 });
    expect(e.sta_s).toMatch(/0\.05.*2/);
    expect(e.lta_s).toMatch(/number/i);
    expect(e.vote_k).toMatch(/whole number/i);
    expect(e.event_close_s).toMatch(/enter a value/i);
  });
  it("applies the cross-key rules on the field the operator has to change", () => {
    const e = validateForm({ ...formFrom(active), sta_s: "1", lta_s: "4", detrig_ratio: "6", mmi_slow: "5", mmi_stop: "4", vote_k: "4" }, { stations: 3 });
    expect(e.lta_s).toMatch(/5 × STA/);
    expect(e.detrig_ratio).toMatch(/below the trigger ratio/i);
    expect(e.mmi_stop).toMatch(/slow threshold/i);
    expect(e.vote_k).toMatch(/3 stations/);
  });
  it("sends only what changed, as numbers and booleans", () => {
    expect(patchOf({ ...formFrom(active), trigger_ratio: "6.5", spike_veto: true }, active)).toEqual({ trigger_ratio: 6.5, spike_veto: true });
  });
});

describe("validation rows", () => {
  const run: ValidationRunView = {
    id: "r", set_id: "validation", settings_hash: "h", started_at: 0, status: "running", planned: 4, classes: undefined, current: "c",
    results: [
      { event_id: "a", expected: "stop", got: "stop", warning_s: 4.2, decide_to_cmd_us: 300, review_id: "ev-a" },
      { event_id: "b", expected: "no_stop", got: "stop", warning_s: null, decide_to_cmd_us: 280 },
    ],
    summary: { total: 2, correct_stops: 1, correct_no_stops: 0, false_stops: 1, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: 300 },
  };
  const set = [
    { id: "a", expected: "stop" as const, class: "local_stop" },
    { id: "b", expected: "no_stop" as const, class: "teleseism" },
    { id: "c", expected: "stop" as const, class: "local_stop" },
    { id: "d", expected: "no_stop" as const, class: "glitch" },
  ];
  it("classifies outcomes", () => {
    expect(outcomeOf(run.results[0])).toBe("correct");
    expect(outcomeOf(run.results[1])).toBe("false_stop");
    expect(outcomeOf({ ...run.results[0], got: "no_stop" })).toBe("miss");
    expect(outcomeOf({ ...run.results[0], got: "timeout" })).toBe("timeout");
  });
  it("lists results, then the event in flight, then the queue; filters by class", () => {
    const rows = rowsOf(run, set, []);
    expect(rows.map((r) => [r.id, r.outcome])).toEqual([["a", "correct"], ["b", "false_stop"], ["c", "running"], ["d", "queued"]]);
    expect(filterRows(rows, "local_stop").map((r) => r.id)).toEqual(["a", "c"]);
    expect(filterRows(rows, "all")).toHaveLength(4);
  });
  it("estimates the time left from the recordings still to replay", () => {
    const rows = rowsOf(run, set, [{ id: "c", stations: [], duration_s: 150 }, { id: "d", stations: [], duration_s: 300 }]);
    // a, b done (150 s each by default) in 400 s: 100 s into c, so 50 s of c + all 300 s of d are left
    // (an observed average, 200 s per event, would say 400 s: wrong when the recordings differ in length)
    expect(etaMs({ ...run, started_at: 0 }, rows, 400_000)).toBe(350_000);
    // a refused (error) event took no replay time: it does not count as a recording played
    const refused = { ...run, started_at: 0, results: [run.results[0], { ...run.results[1], got: "error" as const }] };
    expect(etaMs(refused, rowsOf(refused, set, [{ id: "c", stations: [], duration_s: 150 }, { id: "d", stations: [], duration_s: 300 }]), 200_000)).toBe(400_000);
    // nothing done yet: the recording lengths (150 s each) plus nothing observed
    expect(etaMs({ ...run, results: [], started_at: 0 }, rowsOf({ ...run, results: [], current: "a" }, set, []), 10_000)).toBe(4 * 150_000 - 10_000);
  });
});

describe("event review timeline", () => {
  const T = (s: number) => String(1_765_200_000_000_000_000n + BigInt(Math.round(s * 1e9)));
  const ev = {
    id: "ev-1", corpus_id: "x", started_at: 1,
    picks: [{ station: "CI.SRT", t: T(0) }, { station: "CI.LRL", t: T(1.87) }],
    decision: { t: T(1.873), level: 2 as const, mode: "vote", intensity: 6.8 },
    commands: [{ asset_id: "T1", t_cmd: T(1.8732), t_safe: T(19) }],
    budget: { wave_s: 2.32, link_ms: 120, vote_s: 1.873, decide_to_cmd_us: { T1: 196 } },
  };
  it("puts t=0 at the first trigger and the origin at -wave_s", () => {
    const m = timelineOf(ev);
    expect(m.zero).toBe("trigger");
    expect(m.origin).toBeCloseTo(-2.32);
    expect(m.picks.map((p) => [p.station, Number(p.rel.toFixed(3))])).toEqual([["CI.SRT", 0], ["CI.LRL", 1.87]]);
    expect(m.decision?.rel).toBeCloseTo(1.873);
    expect(m.commands[0]).toMatchObject({ asset_id: "T1", d2c: 196 });
    expect(m.commands[0].safe).toBeCloseTo(19);
    expect(m.window[0]).toBeLessThan(-2.32);
    expect(m.window[1]).toBeGreaterThan(19);
  });
  it("aligns a corpus trace through the catalogue origin time", () => {
    // trace starts 60 s before the origin
    const originMs = Date.parse("2019-07-06T03:19:53.040Z");
    const t0 = String(BigInt(originMs - 60_000) * 1_000_000n);
    const m = timelineOf(ev, { event_id: "ev-1", corpus_id: "x", origin_time: "2019-07-06T03:19:53.040Z", stations: [] });
    expect(m.traceStart({ station: "CI.SRT", net: "CI", sta: "SRT", t0_ns: t0 })).toBeCloseTo(-62.32);
  });
  it("has no markers to align for an event without picks or decision", () => {
    const m = timelineOf({ id: "ev-q", corpus_id: "x" }, { event_id: "ev-q", corpus_id: "x", origin_time: "2019-07-06T03:19:53.040Z", stations: [] });
    expect(m.zero).toBe("origin");
    expect(m.picks).toEqual([]);
    expect(m.decision).toBeUndefined();
  });
});

describe("asset policy display", () => {
  it("parses policy.conf key=value lines (comments, blanks, junk skipped)", async () => {
    const { parsePolicy } = await import("../policy");
    expect(parsePolicy("# c\n\ntrain.cruise_kmh = 80\nlevel1.doors=hold\r\nbad line\nx=1\nelevator.floors=3 # no\n")).toEqual({ "train.cruise_kmh": "80", "level1.doors": "hold" });
  });
  it("reads the shipped target/conf/policy.conf with every key the screen shows", async () => {
    const { readFileSync } = await import("node:fs");
    const { parsePolicy, POLICY_GROUPS } = await import("../policy");
    const { join } = await import("node:path");
    const v = parsePolicy(readFileSync(join(process.cwd(), "..", "target", "conf", "policy.conf"), "utf8"));
    for (const g of POLICY_GROUPS) for (const r of g.rows) expect(v[r.key], r.key).toBeDefined();
  });
});

describe("timeline label placement", () => {
  it("keeps the decision label and moves or drops the ones that would overlap it", async () => {
    const { placeLabels, ticksOf } = await import("../review");
    const marks = [
      { key: "decision", at: 30, label: "Stop · t+1.88 s", tone: "critical" as const },
      { key: "trig", at: 25, label: "3 triggers", tone: "warning" as const },
      { key: "origin", at: 18, label: "origin", tone: "muted" as const },
    ];
    // every bar is reserved first: the trigger label would cross the origin's bar on its left, so it is dropped
    expect(placeLabels(marks, 800)).toEqual({ decision: "right", trig: "none", origin: "left" });
    expect(placeLabels(marks, 2000)).toEqual({ decision: "right", trig: "right", origin: "right" });
    expect(ticksOf(-7, 28, 220).length).toBeLessThanOrEqual(4);
    expect(ticksOf(-7, 28, 800).length).toBeGreaterThan(5);
  });
});
