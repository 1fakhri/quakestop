// The decision timeline strip: one time base (s after the first trigger, UI gate 2 N1) and a strip that fills in
// as the data lands (N5). Every value comes from the event's own record.
import { describe, expect, it } from "vitest";
import { allSafeRel, decisionRel, decisionTimeline, liveClock, liveTimeline, originRel, storedTimeline } from "../timeline";
import type { LiveEvent, StoredEvent } from "../types";

const T0 = 1_700_000_000_000_000_000n; // first trigger, wall ns
const at = (s: number) => (T0 + BigInt(Math.round(s * 1e9))).toString();
const budget = { wave_s: 3.24, link_ms: 0, vote_s: 2.96, decide_to_cmd_us: { T1: 196, T2: 233, "E-CEN": 488 } };
const vals = (tl: ReturnType<typeof decisionTimeline>) => tl!.steps.map((s) => [s.key, s.label, s.value]);

describe("decision timeline: one time base, after the first trigger", () => {
  it("places origin, trigger, decision, commands and all-safe on the t± base", () => {
    const tl = decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), decisionNs: at(2.96), commands: [{ t_safe: at(3.5) }, { t_safe: at(25.2) }, { t_safe: at(6.4) }] });
    expect(vals(tl)).toEqual([
      ["origin", "Origin", "t−3.24 s"],
      ["trigger", "First trigger", "t+0.00 s"],
      ["decision", "Stop decided", "t+2.96 s"],
      ["commands", "Commands out", "+488 µs after decision"],
      ["safe", "All 3 safe", "t+25.20 s"],
    ]);
    expect(tl!.steps[4].t_s).toBeCloseTo(25.2, 6);
    expect(tl!.steps[3].us).toBe(488);
  });

  it("the decision is its wall time after the first trigger, else vote_s (the same span)", () => {
    expect(decisionRel(at(0), at(1.87), { vote_s: 9 })).toBeCloseTo(1.87, 9);
    expect(decisionRel(at(0), undefined, { vote_s: 1.873 })).toBe(1.873);
    expect(decisionRel(undefined, undefined, null)).toBeUndefined();
    expect(originRel({ wave_s: 2.32 })).toBe(-2.32);
    expect(originRel({ wave_s: null })).toBeUndefined();
    expect(allSafeRel(at(0), [{ t_safe: at(4) }, { t_safe: at(24.1) }])).toBeCloseTo(24.1, 9);
    expect(allSafeRel(at(0), [{ t_safe: at(4) }, {}])).toBeUndefined();
  });

  it("worst_us wins over the per-asset map; slow decisions say so", () => {
    const tl = decisionTimeline({ level: 1, budget: { ...budget, worst_us: 501 }, firstTriggerNs: at(0), decisionNs: at(1), commands: [] })!;
    expect(tl.steps[2].label).toBe("Slow decided");
    expect(tl.steps[3].value).toBe("+501 µs after decision");
  });

  it("the strip clock counts from the first trigger, or into the replay before one", () => {
    const live: LiveEvent = { phase: "running", started_wall_ns: at(-1), triggers: [], commands: {} };
    expect(liveClock(live, at(0.5))).toEqual({ rel: 1.5, base: "replay" });
    expect(liveClock({ ...live, triggers: [{ station: "CI.SRT", t_trigger: at(0) }] }, at(3.89))!.rel).toBeCloseTo(3.89, 9);
    expect(liveClock({ ...live, triggers: [{ station: "CI.SRT", t_trigger: at(0) }] }, at(3.89))!.base).toBe("trigger");
    expect(liveClock({ ...live, phase: "ended" }, at(1))).toBeUndefined();
  });
});

describe("decision timeline: fills in as the data lands (N5)", () => {
  const live = (patch: Partial<LiveEvent>): LiveEvent => ({ phase: "running", triggers: [], commands: {}, ...patch });

  it("before the first trigger: no strip", () => {
    expect(liveTimeline(live({}), () => false)).toBeNull();
    expect(liveTimeline(null, () => false)).toBeNull();
  });

  it("at the first trigger: the trigger step is real, every later step a dashed placeholder", () => {
    const tl = liveTimeline(live({ triggers: [{ station: "CI.SRT", t_trigger: at(0) }] }), () => false)!;
    expect(tl.steps.map((s) => [s.key, s.value, !!s.pending])).toEqual([
      ["origin", "—", true],
      ["trigger", "t+0.00 s", false],
      ["decision", "—", true],
      ["commands", "—", true],
      ["safe", "—", true],
    ]);
  });

  it("at the decision: origin and decision land; commands wait for their µs; safe counts up", () => {
    const l = live({
      triggers: [{ station: "CI.SRT", t_trigger: at(0) }],
      decision: { level: 2, mode: "vote", t: at(1.87) },
      budget: { wave_s: 2.32, link_ms: 120, vote_s: 1.87, decide_to_cmd_us: {}, final: false },
      commands: { T1: { t_cmd: at(1.8702) }, T2: { t_cmd: at(1.8703), t_safe: at(9) } },
    });
    const tl = liveTimeline(l, () => false)!;
    expect(tl.steps.map((s) => [s.key, s.value])).toEqual([
      ["origin", "t−2.32 s"],
      ["trigger", "t+0.00 s"],
      ["decision", "t+1.87 s"],
      ["commands", "—"],
      ["safe", "1 of 2"],
    ]);
    expect(tl.steps[4]).toMatchObject({ partial: true });
  });

  it("live: counts only assets whose command landed; a safe state without a time keeps the step a count", () => {
    const l = live({
      triggers: [{ station: "CI.SRT", t_trigger: at(0) }], decision: { level: 2, mode: "vote", t: at(2.96) },
      budget, commands: { T1: { t_cmd: at(2.9602), t_safe: at(25) }, T2: { t_cmd: at(2.9602) }, X: { t_safe: at(9) } },
    });
    const tl = liveTimeline(l, (id) => id === "T2")!;
    expect(tl.commanded).toBe(2);
    expect(tl.steps[4]).toMatchObject({ value: "2 of 2", partial: true });
  });

  it("an ended event that never decided has no strip; a stored one needs a decision", () => {
    expect(liveTimeline(live({ phase: "ended", triggers: [{ station: "CI.SRT", t_trigger: at(0) }] }), () => false)).toBeNull();
    expect(storedTimeline({ id: "x", final_level: 0, picks: [{ station: "CI.SRT", t: at(0) }] })).toBeNull();
    expect(storedTimeline(undefined)).toBeNull();
  });

  it("stored: the last closed event, the first pick as the trigger, the decision's own time", () => {
    const ev: StoredEvent = {
      id: "ev-1", final_level: 2, budget: { ...budget, decide_to_cmd_us_worst: 488 }, decision: { t: at(2.96), level: 2 },
      picks: [{ station: "CI.LRL", t: at(2.41) }, { station: "CI.SRT", t: at(0) }],
      commands: [{ asset_id: "T1", t_cmd: at(2.96), t_safe: at(25) }, { asset_id: "D-CEN", t_cmd: at(2.96), t_safe: at(3.5) }],
    };
    expect(storedTimeline(ev)!.steps.map((s) => s.value)).toEqual(["t−3.24 s", "t+0.00 s", "t+2.96 s", "+488 µs after decision", "t+25.00 s"]);
  });
});
