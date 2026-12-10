// W1: the decision timeline strip's values all come from the event's record.
import { describe, expect, it } from "vitest";
import { decisionTimeline, liveTimeline, storedTimeline } from "../timeline";
import type { LiveEvent, StoredEvent } from "../types";

const T0 = 1_700_000_000_000_000_000n; // first trigger, wall ns
const at = (s: number) => (T0 + BigInt(Math.round(s * 1e9))).toString();
const budget = { wave_s: 3.24, link_ms: 0, vote_s: 2.96, decide_to_cmd_us: { T1: 196, T2: 233, "E-CEN": 488 } };

describe("decision timeline", () => {
  it("places trigger, decision, commands and all-safe from the budget and the safe confirmations", () => {
    const tl = decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), commands: [{ t_safe: at(3.5) }, { t_safe: at(25.2) }, { t_safe: at(6.4) }] })!;
    expect(tl.steps.map((s) => [s.key, s.label, s.value])).toEqual([
      ["trigger", "First trigger", "+3.24 s"],
      ["decision", "Stop decided", "+6.20 s"],
      ["commands", "Commands out", "+488 µs later"],
      ["safe", "All 3 safe", "+28.44 s"],
    ]);
    expect(tl.steps[3].t_s).toBeCloseTo(28.44, 6);
    expect(tl.steps[2].us).toBe(488);
  });

  it("worst_us wins over the per-asset map; slow decisions say so", () => {
    const tl = decisionTimeline({ level: 1, budget: { ...budget, worst_us: 501 }, commands: [] })!;
    expect(tl.steps[1].label).toBe("Slow decided");
    expect(tl.steps[2].value).toBe("+501 µs later");
  });

  it("pending while commands and confirmations are still landing", () => {
    const tl = decisionTimeline({ level: 2, budget: { wave_s: 3.24, vote_s: 2.96, decide_to_cmd_us: {} }, firstTriggerNs: at(0), commands: [{ t_safe: at(4) }, {}] })!;
    expect(tl.steps[2]).toMatchObject({ value: "pending", pending: true });
    expect(tl.steps[3]).toMatchObject({ label: "Assets safe", value: "1 of 2", pending: true });
    expect(tl.safe).toBe(1);
    expect(tl.commanded).toBe(2);
  });

  it("no decision, or no budget timing yet: no timeline", () => {
    expect(decisionTimeline({ level: 0, budget, commands: [] })).toBeNull();
    expect(decisionTimeline({ level: 2, budget: null, commands: [] })).toBeNull();
    expect(decisionTimeline({ level: 2, budget: { wave_s: Number.NaN, vote_s: 1 }, commands: [] })).toBeNull();
  });

  it("live: counts only assets whose command landed; a safe state without a time keeps the step a count", () => {
    const live: LiveEvent = {
      phase: "running", triggers: [{ station: "CI.SRT", t_trigger: at(0) }], decision: { level: 2, mode: "vote", t: at(2.96) },
      budget, commands: { T1: { t_cmd: at(2.9602), t_safe: at(25) }, T2: { t_cmd: at(2.9602) }, X: { t_safe: at(9) } },
    };
    const tl = liveTimeline(live, (id) => id === "T2")!;
    expect(tl.commanded).toBe(2);
    expect(tl.steps[3]).toMatchObject({ value: "2 of 2", pending: true });
    expect(liveTimeline({ ...live, decision: undefined }, () => false)).toBeNull();
  });

  it("stored: the last closed event, first pick as the trigger", () => {
    const ev: StoredEvent = {
      id: "ev-1", final_level: 2, budget: { ...budget, decide_to_cmd_us_worst: 488 },
      picks: [{ station: "CI.LRL", t: at(2.41) }, { station: "CI.SRT", t: at(0) }],
      commands: [{ asset_id: "T1", t_cmd: at(2.96), t_safe: at(25) }, { asset_id: "D-CEN", t_cmd: at(2.96), t_safe: at(3.5) }],
    };
    expect(storedTimeline(ev)!.steps.map((s) => s.value)).toEqual(["+3.24 s", "+6.20 s", "+488 µs later", "+28.24 s"]);
    expect(storedTimeline(undefined)).toBeNull();
  });
});
