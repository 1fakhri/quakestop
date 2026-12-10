// Wow/polish pass: the decision timeline strip, the warning-by-distance chart, place titles.
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { DecisionTimeline } from "../DecisionTimeline";
import { WarningByDistance } from "../WarningByDistance";
import { decisionTimeline } from "@/lib/timeline";
import { corpusTitle } from "@/lib/derive";
import type { CorpusEvent, RunResultView, ValidationRunView } from "@/lib/types";

const T0 = 1_700_000_000_000_000_000n;
const at = (s: number) => (T0 + BigInt(Math.round(s * 1e9))).toString();

describe("decision timeline strip", () => {
  it("shows each step from the record, a pending count while assets confirm, and the safe icon once all are safe", () => {
    const budget = { wave_s: 3.24, vote_s: 2.96, decide_to_cmd_us: { T1: 212 } };
    const { rerender } = render(<DecisionTimeline timeline={decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), commands: [{ t_safe: at(3) }, {}] })} />);
    expect(screen.getByTestId("tl-trigger")).toHaveTextContent("First trigger+3.24 s");
    expect(screen.getByTestId("tl-decision")).toHaveTextContent("Stop decided+6.20 s");
    expect(screen.getByTestId("tl-commands")).toHaveTextContent("+212 µs later");
    expect(screen.getByTestId("tl-safe")).toHaveTextContent("1 of 2");
    expect(screen.getByTestId("tl-safe")).toHaveAttribute("data-pending", "true");
    rerender(<DecisionTimeline timeline={decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), commands: [{ t_safe: at(3) }, { t_safe: at(25) }] })} />);
    expect(screen.getByTestId("tl-safe")).toHaveTextContent("All 2 safe+28.24 s");
    expect(screen.getByTestId("tl-safe").querySelectorAll("svg")).toHaveLength(2); // the arrow and the safe icon
  });

  it("between events: the last event as history (no live colour); before any: what will appear", () => {
    const tl = decisionTimeline({ level: 2, budget: { wave_s: 1, vote_s: 2, worst_us: 300 }, firstTriggerNs: at(0), commands: [{ t_safe: at(5) }] });
    const { rerender } = render(<DecisionTimeline timeline={tl} history />);
    expect(screen.getByTestId("decision-timeline")).toHaveTextContent("Last event");
    expect(screen.getByTestId("tl-safe").querySelectorAll("svg")).toHaveLength(1); // the arrow only
    rerender(<DecisionTimeline timeline={null} />);
    expect(screen.getByTestId("decision-timeline")).toHaveTextContent("Appears at the next slow or stop decision");
  });
});

const corpus: CorpusEvent[] = [
  { id: "a", stations: [], mag: 7.1, site: "Ridgecrest", origin_time: "2019-07-06T03:19:53Z", place: "Ridgecrest Earthquake Sequence", site_station: "CI.SRT", site_station_km: 16.1, site_mode: "fixed" },
  { id: "b", stations: [], site_station: "CI.CCC", site_station_km: 11.5, site_mode: "epicentral" },
  { id: "c", stations: [], site_station: "CI.RXH", site_station_km: 19.8, site_mode: "epicentral" },
];
const res = (event_id: string, warning_s: number): RunResultView => ({ event_id, expected: "stop", got: "stop", warning_s, decide_to_cmd_us: 200 });
const run = (results: RunResultView[]): ValidationRunView => ({
  id: "r", set_id: "validation", settings_hash: "h", started_at: 1, status: "done", planned: 3, results,
  summary: { total: 3, correct_stops: 3, correct_no_stops: 0, false_stops: 0, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: 200 },
});

describe("warning by distance", () => {
  it("too few scored stops: the empty state with the count", () => {
    render(<WarningByDistance run={run([res("a", 0.76)])} corpus={corpus} />);
    expect(screen.getByTestId("warn-empty")).toHaveTextContent("This run has 1 stop-labelled event it stopped with a warning time");
  });

  it("headline from the data, a dot per stop, hover/focus tooltip, and a table view with every value", () => {
    render(<WarningByDistance run={run([res("a", 0.76), res("b", -2.27), res("c", 2.25)])} corpus={corpus} />);
    expect(screen.getByTestId("warn-headline")).toHaveTextContent("Median warning +0.8 s over 3 scored stops; beyond 11.5 km, 2 of 2 warned (median +1.5 s).");
    expect(screen.getAllByTestId("warn-dot")).toHaveLength(3);
    const dot = screen.getByRole("button", { name: /Ridgecrest Earthquake Sequence · 2019-07-06: 16\.1 km, warning \+0\.76 s, fixed site/ });
    fireEvent.focus(dot);
    expect(screen.getByTestId("warn-tooltip")).toHaveTextContent("+0.76 s warning · 16.1 km to CI.SRT");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    const rows = within(screen.getByTestId("warn-table")).getAllByRole("row");
    expect(rows.map((r) => r.textContent)).toEqual([
      "EventSite stationDistanceWarningSite",
      "bCI.CCC11.5 km−2.27 sat the epicentre · blind zone",
      "M7.1 · Ridgecrest Earthquake Sequence · 2019-07-06CI.SRT16.1 km+0.76 sfixed",
      "cCI.RXH19.8 km+2.25 sat the epicentre",
    ]);
  });
});

describe("place titles (P1)", () => {
  it("uses the catalogue place with the site as a secondary name, and falls back to the site without one", () => {
    expect(corpusTitle("a", corpus)).toEqual({ title: "M7.1 · Ridgecrest Earthquake Sequence · 2019-07-06", short: "M7.1 Ridgecrest Earthquake Sequence", site: "Ridgecrest", place: "Ridgecrest Earthquake Sequence", placeSource: undefined });
    const noPlace: CorpusEvent[] = [{ id: "n", stations: [], mag: 6.02, site: "Oakland", origin_time: "2014-08-24T10:20:44Z" }];
    expect(corpusTitle("n", noPlace)).toEqual({ title: "M6.0 Oakland · 2014-08-24", short: "M6.0 Oakland", site: "Oakland" });
    expect(corpusTitle("b", corpus)).toBeUndefined();
  });
});

describe("blind-zone label placement", () => {
  it("takes the first zone corner that clears every dot, and none when every corner is taken", async () => {
    const { placeLabel } = await import("../WarningByDistance");
    const zone = { left: 50, right: 650, top: 200, bottom: 280 };
    expect(placeLabel([], zone)).toEqual({ x: 468, y: 260 });
    expect(placeLabel([{ x: 600, y: 270 }], zone)).toEqual({ x: 50, y: 260 });
    expect(placeLabel([{ x: 600, y: 270 }, { x: 100, y: 270 }, { x: 600, y: 205 }, { x: 100, y: 205 }], zone)).toBeNull();
  });
});
