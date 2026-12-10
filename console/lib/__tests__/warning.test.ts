// W3: the warning-by-distance points and their headline are computed from the run, never hard-coded.
import { describe, expect, it } from "vitest";
import { MIN_WARN_POINTS, fmtWarn, median, niceTicks, warningHeadline, warningPoints, type WarnPoint } from "../warning";
import type { CorpusEvent, RunResultView, ValidationRunView } from "../types";

const res = (event_id: string, warning_s: number | null, got: RunResultView["got"] = "stop", expected: RunResultView["expected"] = "stop"): RunResultView =>
  ({ event_id, expected, got, warning_s, decide_to_cmd_us: 200 });
const run = (results: RunResultView[]): ValidationRunView => ({
  id: "r1", set_id: "validation", settings_hash: "x", started_at: 1, status: "done", planned: results.length, results,
  summary: { total: 0, correct_stops: 0, correct_no_stops: 0, false_stops: 0, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: null },
});
const ev = (id: string, km: number | undefined, site_mode: "fixed" | "epicentral" = "fixed"): CorpusEvent =>
  ({ id, stations: [], site_station: "CI.SRT", site_station_km: km, site_mode });

// the 18 host-run stops behind the README's median (distance km, warning s), make HOST=1 test, validation set
const HOST: [number, number][] = [
  [1.9, -2.78], [2.4, -2.67], [4.2, -0.92], [6.0, -0.93], [9.5, -1.57], [11.5, -4.73], [11.5, -2.27], [16.1, 0.76], [16.1, 0.87],
  [16.7, -2.02], [17.4, -2.7], [17.6, 1.63], [17.7, -1.96], [18.9, 2.27], [19.8, 2.25], [22.1, 13.68], [22.4, 1.77], [23.2, 3.81],
];
const pts = (xs: [number, number][]): WarnPoint[] => xs.map(([d, w], i) => ({ event_id: `e${i}`, dist_km: d, warning_s: w }));

describe("warning by distance", () => {
  it("keeps only stop-labelled events the run stopped, with a warning time and a known distance", () => {
    const r = run([res("a", 1.2), res("b", -0.5), res("c", 2, "no_stop"), res("d", 2, "stop", "no_stop"), res("e", null), res("f", 3), res("g", 1, "timeout")]);
    const corpus = [ev("a", 20), ev("b", 4, "epicentral"), ev("c", 9), ev("d", 9), ev("e", 9), ev("f", undefined), ev("g", 9)];
    expect(warningPoints(r, corpus)).toEqual([
      { event_id: "b", dist_km: 4, warning_s: -0.5, site_mode: "epicentral", station: "CI.SRT" },
      { event_id: "a", dist_km: 20, warning_s: 1.2, site_mode: "fixed", station: "CI.SRT" },
    ]);
    expect(warningPoints(undefined, corpus)).toEqual([]);
  });

  it("headline on the host run: median over all stops, and the stops beyond the blind zone's observed edge", () => {
    const h = warningHeadline(pts(HOST))!;
    expect(h.n).toBe(18);
    expect(h.median).toBeCloseTo(-0.925, 9);
    expect(h.edgeKm).toBe(17.7);
    expect(h.beyond).toEqual({ n: 5, median: 2.27 });
    expect(h.warned).toBe(8);
    // UI gate 2 ruling: lead with what the system can do, then the blind zone; every number computed
    expect(h.text).toBe("Beyond 17.7 km, 5 of 5 warned (median +2.3 s)");
    expect(h.inside).toEqual({ n: 13, warned: 3 });
    expect(h.sub).toBe("At 17.7 km and closer, 3 of 13 warned: there the stop came after strong shaking had begun (the blind zone); median over all 18 scored stops −0.9 s");
  });

  it("other shapes of data say what they show", () => {
    expect(warningHeadline(pts([[5, 1], [9, 2], [12, 4]]))!.text).toBe("All 3 scored stops warned before strong shaking (median +2.0 s)");
    const none = warningHeadline(pts([[5, -1], [9, -2], [12, -0.5]]))!;
    expect(none.text).toBe("None of the 3 scored stops warned before strong shaking");
    expect(none.sub).toBe("The stop came after strong shaking had begun; median over all 3 scored stops −1.0 s");
    expect(warningHeadline(pts([[5, 1], [9, 2], [12, -0.5]]))!.text).toBe("2 of 3 scored stops warned, but the farthest (12.0 km) did not");
  });

  it("too few scored stops: no headline (the chart shows its empty state)", () => {
    expect(MIN_WARN_POINTS).toBe(3);
    expect(warningHeadline(pts([[5, 1], [9, 2]]))).toBeNull();
  });

  it("helpers", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeUndefined();
    expect(fmtWarn(-0.925)).toBe("−0.9 s");
    expect(fmtWarn(0.04)).toBe("0.0 s");
    expect(fmtWarn(13.68, 2)).toBe("+13.68 s");
    expect(niceTicks(-4.73, 13.68, 5)).toEqual({ lo: -5, hi: 15, ticks: [-5, 0, 5, 10, 15] });
  });
});
