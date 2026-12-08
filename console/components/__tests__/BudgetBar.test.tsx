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
      ["vote", "Vote window", "2.41 s"],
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
    const total = 2.64 + 0.18 + 2.41 + 412e-6;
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
    expect(Number(screen.getByTestId("budget-total").getAttribute("data-seconds"))).toBeCloseTo(2.64 + 0.18 + 2.41, 9);
  });

  it("drops the provisional mark once the final budget lands", () => {
    render(<BudgetBar budget={{ ...budget, final: true }} />);
    expect(screen.queryByTestId("budget-provisional")).toBeNull();
    expect(screen.getByTestId("budget-seg-command")).not.toHaveAttribute("data-pending");
  });
});
