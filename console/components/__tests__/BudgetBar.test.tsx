import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { BudgetBar } from "../BudgetBar";

const budget = { wave_s: 2.64, link_ms: 180, vote_s: 2.41, decide_to_cmd_us: 412 };

describe("BudgetBar", () => {
  it("renders every segment with a direct label and its value in mono", () => {
    render(<BudgetBar budget={budget} />);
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
    render(<BudgetBar budget={budget} />);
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
    render(<BudgetBar budget={budget} />);
    const total = 2.64 + 2.41 + 412e-6; // the link is inside vote_s
    expect(screen.getByTestId("budget-total")).toHaveTextContent(`${total.toFixed(2)} s`);
    expect(Number(screen.getByTestId("budget-total").getAttribute("data-seconds"))).toBeCloseTo(total, 9);
  });

  it("renders a calm empty state when there is no budget yet", () => {
    render(<BudgetBar budget={null} />);
    expect(screen.getByText(/appears at the decision/i)).toBeInTheDocument();
    expect(screen.queryByTestId("budget-seg-command")).toBeNull();
  });

  it("shows a provisional budget at the decision, with decision → command pending", () => {
    render(<BudgetBar budget={{ wave_s: 2.64, link_ms: 180, vote_s: 2.41, decide_to_cmd_us: null, final: false }} />);
    expect(screen.getByTestId("budget-provisional")).toHaveTextContent(/provisional/i);
    for (const k of ["wave", "link", "vote"]) expect(screen.getByTestId(`budget-seg-${k}`)).toBeInTheDocument();
    expect(screen.getByTestId("budget-seg-command")).toHaveAttribute("data-pending", "true");
    expect(within(screen.getByTestId("budget-label-command")).getByText(/pending/i)).toBeInTheDocument();
    expect(Number(screen.getByTestId("budget-total").getAttribute("data-seconds"))).toBeCloseTo(2.64 + 2.41, 9);
  });

  it("drops the provisional mark once the final budget lands", () => {
    render(<BudgetBar budget={{ ...budget, final: true }} />);
    expect(screen.queryByTestId("budget-provisional")).toBeNull();
    expect(screen.getByTestId("budget-seg-command")).not.toHaveAttribute("data-pending");
  });

  it("pins the composition: link is the first part of vote_s, and the decision is wave_s + vote_s, as on the strip", async () => {
    const { segmentsOf, budgetTotal } = await import("../BudgetBar");
    const { decisionTimeline } = await import("@/lib/timeline");
    const b = { wave_s: 3.24, link_ms: 40, vote_s: 2.96, decide_to_cmd_us: 501 };
    const segs = segmentsOf(b);
    expect(segs.map((x) => [x.key, Number(x.seconds.toFixed(6))])).toEqual([["wave", 3.24], ["link", 0.04], ["vote", 2.92], ["command", 0.000501]]);
    // the command segment starts where the strip says the decision was
    const decisionOnBar = segs[0].seconds + segs[1].seconds + segs[2].seconds;
    const strip = decisionTimeline({ level: 2, budget: { wave_s: b.wave_s, vote_s: b.vote_s, worst_us: b.decide_to_cmd_us }, commands: [] })!.steps.find((x) => x.key === "decision")!;
    expect(decisionOnBar).toBeCloseTo(strip.t_s!, 9);
    expect(budgetTotal(b)).toBeCloseTo(3.24 + 2.96 + 501e-6, 9);
    render(<BudgetBar budget={b} />);
    expect(Number(screen.getByTestId("budget-total").closest("figure")!.getAttribute("data-decision-s"))).toBeCloseTo(6.2, 9);
    // a link longer than vote_s (never expected) is clamped, so the bar still never passes the decision
    expect(segmentsOf({ ...b, link_ms: 5000 }).slice(0, 3).reduce((a, x) => a + x.seconds, 0)).toBeCloseTo(6.2, 9);
  });
});
