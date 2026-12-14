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
  it("shows each step on the t± base, a count while assets confirm, and the safe icon once all are safe", () => {
    const budget = { wave_s: 3.24, vote_s: 2.96, decide_to_cmd_us: { T1: 212 } };
    const { rerender } = render(<DecisionTimeline timeline={decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), decisionNs: at(2.96), commands: [{ t_safe: at(3) }, {}] })} />);
    expect(screen.getByTestId("tl-origin")).toHaveTextContent("Origint−3.24 s");
    expect(screen.getByTestId("tl-trigger")).toHaveTextContent("First triggert+0.00 s");
    expect(screen.getByTestId("tl-decision")).toHaveTextContent("Stop decidedt+2.96 s");
    expect(screen.getByTestId("tl-commands")).toHaveTextContent("+212 µs after decision");
    expect(screen.getByTestId("tl-safe")).toHaveTextContent("1 of 2");
    expect(screen.getByTestId("tl-safe")).toHaveAttribute("data-partial", "true");
    expect(screen.getByTestId("decision-timeline")).toHaveTextContent("s after the first trigger");
    rerender(<DecisionTimeline timeline={decisionTimeline({ level: 2, budget, firstTriggerNs: at(0), decisionNs: at(2.96), commands: [{ t_safe: at(3) }, { t_safe: at(25) }] })} />);
    expect(screen.getByTestId("tl-safe")).toHaveTextContent("All 2 safet+25.00 s");
    expect(screen.getByTestId("tl-safe").querySelectorAll('svg[data-glyph="safe"]')).toHaveLength(1); // the safe mark
  });

  it("between events: the last event as history (no live colour); before any: what will fill in", () => {
    const tl = decisionTimeline({ level: 2, budget: { wave_s: 1, vote_s: 2, worst_us: 300 }, firstTriggerNs: at(0), commands: [{ t_safe: at(5) }] });
    const { rerender } = render(<DecisionTimeline timeline={tl} history />);
    expect(screen.getByTestId("decision-timeline")).toHaveTextContent("Last event");
    expect(screen.getByTestId("tl-safe").querySelectorAll('svg[data-glyph="safe"]')).toHaveLength(0); // history: no live mark
    rerender(<DecisionTimeline timeline={null} />);
    expect(screen.getByTestId("decision-timeline")).toHaveTextContent("Fills in from the next first trigger");
  });
});

const corpus: CorpusEvent[] = [
  { id: "a", stations: [], mag: 7.1, site: "Ridgecrest", origin_time: "2019-07-06T03:19:53Z", place: "18km W of Searles Valley, CA", site_station: "CI.SRT", site_station_km: 16.1, site_mode: "fixed", mag_catalog: "SCEDC" },
  { id: "b", stations: [], site_station: "CI.CCC", site_station_km: 11.5, site_mode: "epicentral" },
  { id: "c", stations: [], site_station: "CI.RXH", site_station_km: 19.8, site_mode: "epicentral" },
];
const res = (event_id: string, warning_s: number, review_id?: string): RunResultView => ({ event_id, expected: "stop", got: "stop", warning_s, decide_to_cmd_us: 200, review_id });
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
    render(<WarningByDistance run={run([res("a", 0.76, "ev-a"), res("b", -2.27), res("c", 2.25, "ev-c")])} corpus={corpus} />);
    // UI gate 2 ruling: what the system can do first, then the blind zone; all computed
    expect(screen.getByTestId("warn-headline")).toHaveTextContent("Beyond 11.5 km, 2 of 2 warned (median +1.5 s).");
    expect(screen.getByTestId("warn-sub")).toHaveTextContent("At 11.5 km and closer, 0 of 1 warned");
    expect(screen.getAllByTestId("warn-dot")).toHaveLength(3);
    const dot = screen.getByRole("link", { name: /M7\.1 Searles Valley, CA · 2019-07-06: 16\.1 km from the epicentre to the site station, warning \+0\.76 s, fixed site/ });
    fireEvent.focus(dot);
    expect(screen.getByTestId("warn-tooltip")).toHaveTextContent("+0.76 s warning · 16.1 km from the epicentre to the site station CI.SRT");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(screen.getByRole("button", { name: "Table" })).toHaveAttribute("aria-pressed", "true");
    const rows = within(screen.getByTestId("warn-table")).getAllByRole("row");
    expect(rows.map((r) => r.textContent)).toEqual([
      "EventSite stationEpicentre → site stationWarningSite",
      "bCI.CCC11.5 km−2.27 sat the epicentre · blind zone",
      // the corpus ID is in the row's title attribute, not the cell (taste test 5, ruling 4)
      "M7.1 Searles Valley, CA · 2019-07-06CI.SRT16.1 km+0.76 sfixed",
      "cCI.RXH19.8 km+2.25 sat the epicentre",
    ]);
    // N17: no scroll trap around the table
    expect(screen.getByTestId("warn-table").parentElement!.className).not.toMatch(/max-h/);
  });

  it("§3: one tab stop into the chart; arrow keys move between dots in distance order; each dot links to Event review", () => {
    render(<WarningByDistance run={run([res("a", 0.76, "ev-a"), res("b", -2.27), res("c", 2.25, "ev-c")])} corpus={corpus} titleId="warn-title" />);
    const group = screen.getByTestId("warn-targets");
    expect(group).toHaveAttribute("role", "group");
    expect(group).toHaveAttribute("aria-labelledby", "warn-title");
    const hits = within(group).getAllByTestId("warn-hit");
    // distance order: b (11.5), a (16.1), c (19.8); one tab stop
    expect(hits.map((h) => h.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    expect(hits.every((h) => h.getAttribute("role") === "link" || h.tagName === "A")).toBe(true);
    // b has no event review: a disabled link; a and c open theirs
    expect(hits[0]).toHaveAttribute("aria-disabled", "true");
    expect(hits[1]).toHaveAttribute("href", "/events/ev-a");
    expect(hits[2]).toHaveAttribute("href", "/events/ev-c");
    hits[0].focus();
    fireEvent.keyDown(hits[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(hits[1]);
    expect(hits.map((h) => h.getAttribute("tabindex"))).toEqual(["-1", "0", "-1"]);
    fireEvent.keyDown(hits[1], { key: "End" });
    expect(document.activeElement).toBe(hits[2]);
    fireEvent.keyDown(hits[2], { key: "ArrowRight" }); // clamps at the last
    expect(document.activeElement).toBe(hits[2]);
    fireEvent.keyDown(hits[2], { key: "Home" });
    expect(document.activeElement).toBe(hits[0]);
    // the focused dot shows the same tooltip as hover
    expect(screen.getByTestId("warn-tooltip")).toHaveTextContent("11.5 km");
    // the SVG is an image, not a container of interactive elements (nested-interactive)
    expect(screen.getByTestId("warn-chart").querySelector("svg")!.querySelector("[tabindex]")).toBeNull();
  });
});

describe("place titles (N10)", () => {
  it("US: the named place without its distance prefix, 2-letter state; the full string kept for the source line", () => {
    expect(corpusTitle("a", corpus)).toMatchObject({
      title: "M7.1 Searles Valley, CA · 2019-07-06",
      short: "M7.1 Searles Valley",
      site: "Ridgecrest",
      siteInTitle: false,
      placeFull: "18km W of Searles Valley, CA",
      magLabel: "M7.1 · SCEDC",
    });
    const noPlace: CorpusEvent[] = [{ id: "n", stations: [], mag: 6.02, site: "Oakland", origin_time: "2014-08-24T10:20:44Z" }];
    expect(corpusTitle("n", noPlace)).toMatchObject({ title: "M6.0 Oakland · 2014-08-24", short: "M6.0 Oakland", site: "Oakland" });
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
