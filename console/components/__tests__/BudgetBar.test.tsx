import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { BudgetBar, INSET_CH_PX, insetLabelLayout, insetScale, type LabelBox } from "../BudgetBar";

const budget = { wave_s: 2.64, link_ms: 180, vote_s: 2.41, decide_to_cmd_us: 412 };

describe("BudgetBar", () => {
  it("renders every segment with a direct label and its value in mono", () => {
    render(<BudgetBar budget={budget} source="qnx" />);
    const expected: [string, string, string][] = [
      ["wave", "Wave travel", "2.64 s"],
      ["link", "Link delay", "180 ms"],
      ["vote", "Vote window", "2.23 s"], // vote_s 2.41 s minus the 180 ms link at its start
      ["command", "Decision → command", "412 µs"],
    ];
    for (const [key, label, value] of expected) {
      const legend = screen.getByTestId(`budget-label-${key}`);
      expect(within(legend).getByText(label)).toBeInTheDocument();
      const v = within(legend).getByText(value);
      expect(v.className).toMatch(/font-mono/);
      expect(screen.getByTestId(`budget-seg-${key}`)).toBeInTheDocument();
    }
  });

  it("draws decision → command in primary ink and the physics segments in greys", () => {
    render(<BudgetBar budget={budget} source="qnx" />);
    const ours = screen.getByTestId("budget-seg-command");
    expect(ours).toHaveAttribute("data-tone", "primary");
    expect(ours.className).toMatch(/bg-ink\b/);
    for (const k of ["wave", "link", "vote"]) {
      const seg = screen.getByTestId(`budget-seg-${k}`);
      expect(seg).toHaveAttribute("data-tone", "physics");
      expect(seg.className).not.toMatch(/bg-ink\b/);
    }
  });

  it("shows a total equal to the sum of the segments", () => {
    render(<BudgetBar budget={budget} source="qnx" />);
    const total = 2.64 + 2.41 + 412e-6; // the link is inside vote_s
    expect(screen.getByTestId("budget-total")).toHaveTextContent(`${total.toFixed(2)} s`);
    expect(Number(screen.getByTestId("budget-total").getAttribute("data-seconds"))).toBeCloseTo(total, 9);
  });

  it("renders a calm empty state when there is no budget yet", () => {
    render(<BudgetBar budget={null} source="qnx" />);
    expect(screen.getByText(/appears at the decision/i)).toBeInTheDocument();
    expect(screen.queryByTestId("budget-seg-command")).toBeNull();
  });

  it("shows a provisional budget at the decision, with decision → command pending", () => {
    render(<BudgetBar budget={{ wave_s: 2.64, link_ms: 180, vote_s: 2.41, decide_to_cmd_us: null, final: false }} source="qnx" />);
    expect(screen.getByTestId("budget-provisional")).toHaveTextContent(/provisional/i);
    for (const k of ["wave", "link", "vote"]) expect(screen.getByTestId(`budget-seg-${k}`)).toBeInTheDocument();
    expect(screen.getByTestId("budget-seg-command")).toHaveAttribute("data-pending", "true");
    expect(within(screen.getByTestId("budget-label-command")).getByText(/pending/i)).toBeInTheDocument();
    expect(Number(screen.getByTestId("budget-total").getAttribute("data-seconds"))).toBeCloseTo(2.64 + 2.41, 9);
  });

  it("drops the provisional mark once the final budget lands", () => {
    render(<BudgetBar budget={{ ...budget, final: true }} source="qnx" />);
    expect(screen.queryByTestId("budget-provisional")).toBeNull();
    expect(screen.getByTestId("budget-seg-command")).not.toHaveAttribute("data-pending");
  });

  it("pins the composition: link is the first part of vote_s, and the decision is wave_s + vote_s, as on the strip", async () => {
    const { segmentsOf, budgetTotal } = await import("../BudgetBar");
    const { decisionTimeline } = await import("@/lib/timeline");
    const b = { wave_s: 3.24, link_ms: 40, vote_s: 2.96, decide_to_cmd_us: 501 };
    const segs = segmentsOf(b);
    expect(segs.map((x) => [x.key, Number(x.seconds.toFixed(6))])).toEqual([["wave", 3.24], ["link", 0.04], ["vote", 2.92], ["command", 0.000501]]);
    // the command segment starts where the strip says the decision was: on the strip's base (after the first
    // trigger, origin at t − wave_s), the bar's origin → decision span is the strip's decision minus its origin
    const decisionOnBar = segs[0].seconds + segs[1].seconds + segs[2].seconds;
    const steps = decisionTimeline({ level: 2, budget: { wave_s: b.wave_s, vote_s: b.vote_s, worst_us: b.decide_to_cmd_us }, firstTriggerNs: "1000000000000", commands: [] })!.steps;
    const dec = steps.find((x) => x.key === "decision")!.t_s!;
    const origin = steps.find((x) => x.key === "origin")!.t_s!;
    expect(decisionOnBar).toBeCloseTo(dec - origin, 9);
    expect(budgetTotal(b)).toBeCloseTo(3.24 + 2.96 + 501e-6, 9);
    render(<BudgetBar budget={b} source="qnx" />);
    expect(Number(screen.getByTestId("budget-total").closest("figure")!.getAttribute("data-decision-s"))).toBeCloseTo(6.2, 9);
    // a link longer than vote_s (never expected) is clamped, so the bar still never passes the decision
    expect(segmentsOf({ ...b, link_ms: 5000 }).slice(0, 3).reduce((a, x) => a + x.seconds, 0)).toBeCloseTo(6.2, 9);
  });

  it("N2: the inset's caption and title follow the record's source; 'on QNX' only for QNX-sourced budgets", () => {
    const b = { ...budget, per_us: [200, 300, 412] };
    const { unmount } = render(<BudgetBar budget={b} source="qnx" />);
    expect(screen.getByTestId("inset-title-source")).toHaveTextContent("· our software on QNX");
    expect(screen.getByTestId("inset-share")).toHaveTextContent(/^our software on QNX:/);
    unmount();
    render(<BudgetBar budget={b} source="dev-fixture" size="lg" />);
    const inset = screen.getByTestId("zoom-inset");
    expect(inset).toHaveAttribute("data-source", "dev-fixture");
    expect(screen.getByTestId("inset-title-source")).toHaveTextContent("· dev fixture · synthetic");
    expect(inset.textContent).not.toMatch(/on QNX/);
    expect(screen.getByTestId("inset-share")).toHaveTextContent(/dev fixture · synthetic/);
  });

  it("N13: Timing puts the explanation above the bar and the hero at 40/44; the median label keeps clear of the worst marker", () => {
    render(<BudgetBar budget={{ ...budget, per_us: [200, 300, 412] }} source="qnx" size="lg" />);
    const explain = screen.getByTestId("budget-explain");
    const fig = explain.closest("figure")!;
    // the explanation comes before the bar in the document
    expect(explain.compareDocumentPosition(screen.getByTestId("budget-seg-wave")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fig.contains(screen.getByTestId("zoom-inset"))).toBe(true);
    expect(screen.getByTestId("inset-hero").className).toMatch(/md:text-banner/);
    // the median label is placed clear of the worst-case marker (insetLabelLayout, tested below)
    expect(screen.getByTestId("inset-median")).toHaveAttribute("data-row");
    // phones: the quarter ticks hide, so labels never collide
    const ticks = screen.getAllByTestId("inset-tick");
    expect(ticks.map((t) => t.className.includes("hidden sm:inline"))).toEqual([false, true, false, true, false]);
    expect(screen.getByTestId("inset-share").querySelector(".whitespace-nowrap")).toHaveTextContent(/%$/);
  });
});

describe("insetLabelLayout (final captures, defect 2: the worst marker cut through \"median\")", () => {
  /** the x extent of a placed label, px */
  const span = (b: LabelBox) => [b.left, b.left + b.width] as const;
  const fmt = (us: number) => `${Math.round(us)} µs`;
  // the captured cases (73/58 µs at 1440, 80/66 µs at 390), the old test's 412/300, both ends of the scale, and ties
  const cases: [number, number][] = [[73, 58], [80, 66], [412, 300], [544, 60], [990, 20], [1000, 995], [60, 59], [5, 3], [259, 250], [775, 62], [2400, 100]];
  // the inset's plot width: 390 phone (~300), Line at 1440 (~380), Timing at 1440 (~1100), and in between
  const widths = [280, 300, 340, 380, 520, 760, 1100];

  it("never lets a marker line cross the other row's label, and keeps both labels inside the plot", () => {
    for (const w of widths) {
      for (const [worst, median] of cases) {
        const max = insetScale(worst);
        const L = insetLabelLayout(w, max, { us: worst, text: `worst ${fmt(worst)}` }, { us: median, text: `median ${fmt(median)}` });
        const ctx = `w=${w} worst=${worst} median=${median}`;
        expect(L.worst.row, ctx).not.toBe(L.median!.row);
        const upper = L.worst.row === 0 ? L.worst : L.median!;
        const lower = L.worst.row === 0 ? L.median! : L.worst;
        // the upper label's marker runs down through the lower row: the lower label must keep 3 px clear of it
        const [a, b] = span(lower);
        expect(upper.x < a - 3 || upper.x > b + 3, `${ctx}: lower label [${a}, ${b}] vs line at ${upper.x}`).toBe(true);
        for (const box of [L.worst, L.median!]) {
          expect(box.left, ctx).toBeGreaterThanOrEqual(0);
          expect(box.left + box.width, ctx).toBeLessThanOrEqual(w);
        }
      }
    }
  });

  it("keeps the worst case on the top row when the median fits beside it, as before", () => {
    const L = insetLabelLayout(1100, 1000, { us: 412, text: "worst 412 µs" }, { us: 300, text: "median 300 µs" });
    expect(L.worst.row).toBe(0);
    expect(L.median!.row).toBe(1);
    expect(L.median!.anchor).toBe("end"); // ends at its tick, away from the worst-case marker
  });

  it("puts the worst case alone on the top row when there is no separate median", () => {
    const L = insetLabelLayout(300, 1000, { us: 73, text: "worst 73 µs" });
    expect(L.worst.row).toBe(0);
    expect(L.median).toBeUndefined();
    expect(L.worst.left).toBeGreaterThanOrEqual(0);
  });

  it("estimates label width from the 12 px mono advance", () => {
    expect(INSET_CH_PX).toBeCloseTo(7.2, 1);
  });
});

describe("the inset in the page (defect 2)", () => {
  it("draws each marker from its own label's row down to the track", () => {
    render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: 73, per_us: [28, 41, 58, 61, 73] }} source="qnx" />);
    const med = screen.getByTestId("inset-median");
    const worstLine = screen.getByTestId("inset-worst-line");
    const medLine = screen.getByTestId("inset-median-line");
    const worstRow = Number(screen.getByTestId("inset-worst").getAttribute("data-row"));
    const medRow = Number(med.getAttribute("data-row"));
    expect(worstRow).not.toBe(medRow);
    expect(parseFloat(worstLine.style.top)).toBe((worstRow + 1) * 16);
    expect(parseFloat(medLine.style.top)).toBe((medRow + 1) * 16);
  });
});
