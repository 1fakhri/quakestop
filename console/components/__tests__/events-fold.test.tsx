import { describe, it, expect } from "vitest";
import { foldLoneTriggers } from "../screens/EventsScreen";
import type { StoredEvent } from "@/lib/types";

const ev = (id: string, at: number, level: 0 | 2, stations: string[], corpus = "hero-x"): StoredEvent =>
  ({ id, corpus_id: corpus, started_at: at, source: "replay", picks: stations.map((station) => ({ station, t: "0" })), vote: { k: 2, n: 3, stations }, final_level: level, ...(level ? { decision: { level, mode: "vote", t: "0" } } : {}) }) as unknown as StoredEvent;

describe("Events folds a replay's lone-trigger close into the event that followed it", () => {
  it("folds a 1-of-3 no-action close 9.5 s before a stop of the same recording, newest first", () => {
    const list = [ev("b2", 200_000, 2, ["CI.SRT", "CI.LRL"]), ev("a2", 190_500, 0, ["CI.LRL"]), ev("b1", 100_000, 2, ["CI.SRT", "CI.LRL"]), ev("a1", 90_500, 0, ["CI.LRL"])];
    const m = foldLoneTriggers(list);
    expect(m.get("b2")?.id).toBe("a2");
    expect(m.get("b1")?.id).toBe("a1");
  });
  it("keeps a no-action close that is not followed by the same recording within 30 s, or that reached the vote", () => {
    expect(foldLoneTriggers([ev("b", 200_000, 2, ["CI.SRT", "CI.LRL"]), ev("a", 100_000, 0, ["CI.LRL"])]).size).toBe(0);
    expect(foldLoneTriggers([ev("b", 200_000, 2, ["X"], "other"), ev("a", 195_000, 0, ["CI.LRL"])]).size).toBe(0);
    expect(foldLoneTriggers([ev("b", 200_000, 2, ["CI.SRT", "CI.LRL"]), ev("a", 195_000, 0, ["CI.LRL", "CI.WBM"])]).size).toBe(0);
  });
});
