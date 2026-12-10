import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareRuns, faultRows, fmtDeltaMs, logResult, parseDetail, procRow, progressOf, sortProcs, verdictOf } from "../drills";
import { parseProcs } from "../procs";
import type { DrillView, ProcessLine, StoredEvent } from "../types";

const T0 = 1_765_400_000_000_000_000n;
const nsAt = (ms: number) => String(T0 + BigInt(Math.round(ms * 1e6)));
function ev(at: number, lat: number, level: 0 | 1 | 2 = 2): StoredEvent {
  return {
    id: `ev-${at}`, final_level: level,
    picks: [{ station: "CI.WBM", t: nsAt(at + 800) }, { station: "CI.SRT", t: nsAt(at) }],
    decision: { t: nsAt(at + lat), level },
    commands: [{ asset_id: "T1", t_cmd: nsAt(at + lat + 0.2), t_safe: nsAt(at + lat + 9000) }, { asset_id: "T2", t_cmd: nsAt(at + lat + 0.3) }],
  };
}
const drill = (extra: Partial<DrillView> = {}): DrillView => ({ id: "d", name: "cpu_hog", status: "pass", baseline: "first", replays: [], observed: [], detail: "level 2=2, dt +0.4 ms, 5/5 safe", ...extra });

describe("parseDetail", () => {
  it("reads the numbers, the restarts and the first failed check", () => {
    expect(parseDetail("level 2=2, dt +0.0 ms, 3/5 safe, rst fc=1 T2=1; no forecaster")).toEqual({
      levelRun: 2, levelBase: 2, dtMs: 0, safe: 3, total: 5, restarts: [{ name: "forecaster", k: 1 }, { name: "T2", k: 1 }], reason: "no forecaster",
    });
    expect(parseDetail("level 2=2, dt -12.5 ms, 5/5 safe")).toEqual({ levelRun: 2, levelBase: 2, dtMs: -12.5, safe: 5, total: 5, restarts: [] });
    expect(parseDetail("level 0=2, 0/5 safe; no decision")).toEqual({ levelRun: 0, levelBase: 2, safe: 0, total: 5, restarts: [], reason: "no decision" });
  });
  it("treats a detail without numbers as the reason", () => {
    expect(parseDetail("baseline: no decision")).toEqual({ restarts: [], reason: "baseline: no decision" });
    expect(parseDetail("drill_duration_s 40 < 44 s needed").reason).toBe("drill_duration_s 40 < 44 s needed");
    expect(parseDetail(undefined)).toEqual({ restarts: [] });
  });
});

describe("compareRuns", () => {
  it("measures latency from each run's own first trigger, and per-asset command times", () => {
    const c = compareRuns(ev(0, 1873), ev(90_000, 1876.25));
    expect(c.base.latencyMs).toBeCloseTo(1873, 3);
    expect(c.dtMs).toBeCloseTo(3.25, 3);
    expect(c.assets.find((a) => a.id === "T1")!.deltaMs).toBeCloseTo(3.25, 3);
    expect(c.base).toMatchObject({ safe: 1, commanded: 2 });
    expect(c).toMatchObject({ levelSame: true, timeSame: true });
    expect(compareRuns(ev(0, 1873), ev(90_000, 1893)).timeSame).toBe(true); // exactly 20 ms
    expect(compareRuns(ev(0, 1873), ev(90_000, 1893.1)).timeSame).toBe(false);
    expect(compareRuns(ev(0, 1873), ev(90_000, 1853)).timeSame).toBe(true); // -20 ms
    expect(compareRuns(ev(0, 1873), ev(90_000, 1873, 1)).levelSame).toBe(false);
  });
  it("has no Δt when a run made no decision", () => {
    const quiet = { ...ev(90_000, 0, 0), decision: undefined, commands: [] };
    const c = compareRuns(ev(0, 1873), quiet);
    expect(c.dtMs).toBeUndefined();
    expect(c.timeSame).toBe(false);
  });
});

describe("verdictOf", () => {
  const same = compareRuns(ev(0, 1873), ev(90_000, 1873.4));
  const slow = compareRuns(ev(0, 1873), ev(90_000, 1908));
  it("green only on pass + agreement", () => {
    expect(verdictOf(drill(), same)).toEqual({ k: "same" });
    expect(verdictOf(drill(), slow).k).toBe("disagree");
    expect(verdictOf(drill(), undefined)).toEqual({ k: "pass-unchecked" });
  });
  it("a fail names its first failed check, unless the console contradicts the target's numbers", () => {
    expect(verdictOf(drill({ status: "fail", detail: "level 2=2, dt +35.0 ms, 5/5 safe; dt > 20 ms" }), slow)).toEqual({ k: "fail", check: "dt > 20 ms" });
    expect(verdictOf(drill({ status: "fail", detail: "level 2=2, dt +0.2 ms, 4/5 safe; T2 not safe" }), same)).toEqual({ k: "fail", check: "T2 not safe" });
    expect(verdictOf(drill({ status: "fail", detail: "level 2=2, dt +0.2 ms, 4/5 safe; T2 not safe" }), slow).k).toBe("disagree");
    expect(verdictOf(drill({ status: "fail", detail: "no forecaster" }), undefined)).toEqual({ k: "fail", check: "no forecaster" });
  });
  it("a pass where the level differs is a disagreement, from the console's runs or the target's own numbers", () => {
    const lower = compareRuns(ev(0, 1873, 2), ev(90_000, 1873.4, 1));
    expect(lower.levelSame).toBe(false);
    expect(verdictOf(drill(), lower).k).toBe("disagree");
    expect(verdictOf(drill({ detail: "level 1=2, dt +0.4 ms, 5/5 safe" }), undefined).k).toBe("disagree");
    expect(verdictOf(drill({ detail: "level 2=2, dt +21.0 ms, 5/5 safe" }), same).k).toBe("disagree");
  });
  it("the drill log never marks a disputed pass green", () => {
    expect(logResult(drill(), same)).toEqual({ kind: "safe", label: "Pass" });
    expect(logResult(drill(), slow).kind).toBe("normal");
    expect(logResult(drill({ detail: "level 1=2, dt +0.4 ms, 5/5 safe" }), undefined).kind).toBe("normal");
    expect(logResult(drill({ status: "fail" }), same).kind).toBe("fault");
  });
  it("running and lost", () => {
    expect(verdictOf(drill({ status: "running" }), undefined)).toEqual({ k: "running" });
    expect(verdictOf(drill({ status: "lost", lost_reason: "the bridge stopped during the drill" }), undefined)).toEqual({ k: "lost", reason: "the bridge stopped during the drill" });
  });
});

describe("progressOf", () => {
  const r = (start: number, end?: number) => ({ corpus_id: "hero-x", started_t: nsAt(start), ...(end !== undefined ? { ended_t: nsAt(end), event_id: "e" } : {}) });
  it("walks baseline -> preparing -> faulted run -> verdict", () => {
    const d = drill({ status: "running", detail: undefined });
    expect(progressOf(d, nsAt(0)).now).toBe("Preparing the baseline replay");
    expect(progressOf({ ...d, replays: [r(1000)] }, nsAt(13_500))).toMatchObject({ now: "Baseline replay running (no fault)", elapsedS: 12.5 });
    expect(progressOf({ ...d, replays: [r(1000, 71_000)] }, nsAt(72_000)).now).toBe("Preparing the faulted replay");
    expect(progressOf({ ...d, replays: [r(1000, 71_000), r(73_000)] }, nsAt(80_000)).now).toBe("Faulted replay running");
    expect(progressOf({ ...d, replays: [r(1000, 71_000), r(73_000, 143_000)] }, nsAt(143_100)).now).toBe("Waiting for the supervisor's verdict");
    const reused = progressOf({ ...d, baseline: "reused", baseline_age_s: 30 }, nsAt(0));
    expect(reused).toMatchObject({ baseline: { state: "reused", ageS: 30 }, now: "Preparing the faulted replay" });
  });
});

describe("faultRows", () => {
  it("marks the fault the verdict names as failed, the rest as not reported", () => {
    const rows = faultRows(drill({ name: "all", status: "fail", detail: "level 2=2, dt +0.0 ms, 3/5 safe, rst fc=1 T2=1; fault flatline_station not applied" }));
    expect(rows.find((x) => x.fault === "flatline_station")!.state).toBe("failed");
    expect(rows.find((x) => x.fault === "cpu_hog")!.state).toBe("not-seen");
    expect(faultRows(drill({ name: "kill_asset", status: "fail", detail: "level 2=2, dt +0.0 ms, 5/5 safe, rst T2=0; T2 not restarted" }))[0].state).toBe("failed");
    expect(faultRows(drill({ name: "kill_forecaster", status: "fail", detail: "no forecaster" }))[0].state).toBe("failed");
  });
  it("on a pass, a fault not seen in the target's lines is inferred, not seen", () => {
    const rows = faultRows(drill({ name: "all", observed: [{ fault: "cpu_hog", t: nsAt(1), what: "qs_hog running (pid 1, priority 15)" }] }));
    expect(rows.map((r) => r.state)).toEqual(["seen", "inferred", "inferred", "inferred"]);
  });
});

describe("procRow and sortProcs", () => {
  const P = (p: Partial<ProcessLine>): ProcessLine => ({ type: "process", seq: 1, t: "1", name: "x", pid: 1, prio: 10, policy: "FIFO", state: "running", restarts: 0, ...p });
  it("maps every process state to a status and a label", () => {
    expect(procRow(P({ state: "dead", optional: true, missing: true }))).toMatchObject({ kind: "normal", label: "Not installed" });
    expect(procRow(P({ state: "dead" }))).toMatchObject({ kind: "fault", label: "Dead · not restarted" });
    expect(procRow(P({ state: "dead", restarts: 2 }))).toMatchObject({ kind: "fault", label: "Dead" });
    expect(procRow(P({ state: "restarting", backoff_ms: 100 }))).toMatchObject({ kind: "fault", label: "Restart in 100 ms" });
    expect(procRow(P({ state: "backoff", backoff_ms: 1600 }))).toMatchObject({ kind: "fault", label: "Backoff · restart in 1600 ms" });
    expect(procRow(P({ state: "running", storm: true })).tags).toContain("restart storm · 5 in 30 s");
    expect(procRow(P({ state: "dead" }), { name: "qs_hog", role: "hog", restart: "never", optional: false }).kind).toBe("normal");
  });
  it("N20: a stall says how long it has been silent, ticking from its report, and what the supervisor will do", () => {
    const st = P({ name: "asset-D-CEN", state: "stalled", rx: 10_000 });
    expect(procRow(st)).toMatchObject({ kind: "fault", label: "Stalled · silent over 1 s" });
    expect(procRow(st, undefined, { now: 12_400 })).toMatchObject({ label: "Stalled · silent over 3.4 s", detail: "killed and restarted 2 s after the stall unless it reports" });
    expect(procRow(st, undefined, { now: 10_500 }).detail).toBe("killed and restarted in 1.5 s unless it reports");
    // its last pulse latched a level (the asset holds a safe state): never killed
    expect(procRow(st, undefined, { now: 12_400, assetState: "held" }).detail).toBe("holds its latched level · the supervisor will not kill it (kill -9 by hand)");
  });
  it("puts the supervisor first, then priority high to low", () => {
    expect(sortProcs([P({ name: "a", prio: 10 }), P({ name: "supervisor", prio: 5 }), P({ name: "b", prio: 60 })]).map((p) => p.name)).toEqual(["supervisor", "b", "a"]);
  });
  it("formats signed deltas", () => {
    expect([fmtDeltaMs(3.25), fmtDeltaMs(-0.44), fmtDeltaMs(0.01), fmtDeltaMs(undefined)]).toEqual(["+3.3 ms", "−0.4 ms", "0.0 ms", "–"]);
  });
});

describe("parseProcs", () => {
  it("parses the shipped target/conf/procs.conf", () => {
    const text = readFileSync(join(process.cwd(), "..", "target", "conf", "procs.conf"), "utf8");
    const p = parseProcs(text);
    expect(p).toMatchObject({ drill_event: "hero-ridgecrest-38457511", drill_asset: "T2", drill_duration_s: 70 });
    expect(p.procs.find((x) => x.name === "replayer")).toMatchObject({ role: "replayer", restart: "never" });
    expect(p.procs.find((x) => x.name === "qs_hog")).toMatchObject({ role: "hog", restart: "never" });
    expect(p.procs.find((x) => x.name === "asset-T2")).toMatchObject({ role: "asset", asset: "T2", restart: "always" });
    expect(p.procs.find((x) => x.name === "detector")).toMatchObject({ restart: "always", optional: false });
  });
});
