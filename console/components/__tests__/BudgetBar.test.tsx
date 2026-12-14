import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { BudgetBar, barLabelLayout, budgetWords, segmentsOf } from "../BudgetBar";
import { fitTicks, layoutAxisLabels, ticksUnderLeaders, usAxisMax, usTickStep, type PlacedAxisLabel } from "@/lib/budget";
import { BARLOW_EM_PER_CH, textWidth } from "@/lib/canvas";
import { fmtMicros } from "@/lib/format";

const budget = { wave_s: 2.64, link_ms: 180, vote_s: 2.41, decide_to_cmd_us: 412 };

describe("BudgetBar", () => {
  it("renders every segment with a direct label and its value in Barlow tabular, the command slice as a sentence", () => {
    render(<BudgetBar budget={budget} source="qnx" />);
    const expected: [string, string, string][] = [
      ["wave", "Wave travel", "2.64 s"],
      ["link", "Link delay", "180 ms"],
      ["vote", "Vote window", "2.23 s"], // vote_s 2.41 s minus the 180 ms link at its start
    ];
    for (const [key, label, value] of expected) {
      const legend = screen.getByTestId(`budget-label-${key}`);
      expect(within(legend).getByText(label)).toBeInTheDocument();
      const v = within(legend).getByText(value);
      // v2 (design-direction.md, "Visual identity v2"): numbers are Barlow tabular figures, mono is for machine IDs only
      expect(v.className).not.toMatch(/font-mono/);
      expect(screen.getByTestId(`budget-seg-${key}`)).toBeInTheDocument();
    }
    // ruling 3 after UI review 5: the decision → command slice is one sentence row at body size, not a hero number
    const cmd = screen.getByTestId("budget-label-command");
    expect(cmd).toHaveTextContent(/^Commands out \+412 µs after the decision/);
    const hero = within(cmd).getByTestId("inset-hero");
    expect(hero).toHaveTextContent("+412 µs");
    expect(hero.className).not.toMatch(/font-mono|text-hero|text-banner/);
    expect(screen.getByTestId("budget-seg-command")).toBeInTheDocument();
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
    expect(screen.getByTestId("inset-title-source")).toHaveTextContent(/^our software on QNX$/);
    expect(screen.getByTestId("inset-share")).toHaveTextContent(/^our software on QNX:/);
    unmount();
    render(<BudgetBar budget={b} source="dev-fixture" size="lg" />);
    const inset = screen.getByTestId("zoom-inset");
    expect(inset).toHaveAttribute("data-source", "dev-fixture");
    expect(screen.getAllByTestId("inset-title-source")[0]).toHaveTextContent("· dev fixture · synthetic");
    expect(inset.textContent).not.toMatch(/on QNX/);
    expect(screen.getByTestId("inset-share")).toHaveTextContent(/dev fixture · synthetic/);
  });

  it("ruling 3 (UI review 5 #4): the Line inset is one sentence row: worst, count and median in words, no dot strip", () => {
    render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: 96, per_us: [24, 41, 51, 63, 96] }} source="qnx" />);
    const inset = screen.getByTestId("zoom-inset");
    expect(inset).toHaveAttribute("data-source", "qnx");
    expect(inset).toHaveTextContent("Commands out +96 µs after the decision · worst of 5, median 51 µs");
    expect(screen.getByTestId("inset-hero")).toHaveTextContent("+96 µs");
    expect(screen.getByTestId("inset-share")).toHaveTextContent(/^our software on QNX: \d/);
    // no second hero number and no strip on Line
    expect(screen.queryByTestId("inset-strip")).toBeNull();
    expect(screen.queryAllByTestId("inset-sample")).toHaveLength(0);
    expect(inset.querySelector(".text-hero, .text-banner")).toBeNull();
  });

  it("the Line sentence while the first command is pending", () => {
    render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: null, final: false }} source="qnx" />);
    expect(screen.getByTestId("zoom-inset")).toHaveTextContent(/Commands out: pending/);
    expect(screen.queryByTestId("inset-hero")).toBeNull();
  });

  it("Timing: the explanation above the bar; the readout at 56 px beside a strip fitted to its data", () => {
    render(<BudgetBar budget={{ ...budget, per_us: [200, 300, 412] }} source="qnx" size="lg" />);
    const explain = screen.getByTestId("budget-explain");
    const fig = explain.closest("figure")!;
    // the explanation comes before the bar in the document
    expect(explain.compareDocumentPosition(screen.getByTestId("budget-seg-wave")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fig.contains(screen.getByTestId("zoom-inset"))).toBe(true);
    expect(screen.getByTestId("inset-hero").className).toMatch(/md:text-banner/);
    // readout and strip side by side from md: one grid row
    expect(screen.getByTestId("zoom-inset").className).toMatch(/md:grid-cols-\[auto_minmax\(0,1fr\)\]/);
    // 1.25 × 412 = 515 µs: the axis ends at the next round step, 1000 µs; ticks at round values with the unit last
    expect(screen.getByTestId("inset-strip")).toHaveAttribute("data-max", "1000");
    const ticks = screen.getAllByTestId("inset-tick").map((t) => t.textContent);
    expect(ticks[ticks.length - 1]).toBe("1000 µs");
    for (const t of ticks.slice(0, -1)) expect(Number(t) % 250).toBe(0);
    // the 1 ms budget in words, chart text at 14 px or more
    expect(screen.getByTestId("inset-budget")).toHaveTextContent("All 3 within the 1 ms budget for this step.");
    for (const id of ["inset-worst", "inset-median"]) expect(screen.getByTestId(id).className).toMatch(/text-\[14px\]/);
    for (const t of screen.getAllByTestId("inset-tick")) expect(t.className).toMatch(/text-\[14px\] .*text-ink-2|text-ink-2.*text-\[14px\]/);
    expect(screen.getByTestId("inset-share").querySelector(".whitespace-nowrap")).toHaveTextContent(/%$/);
  });

  it("review 5 #25: every physics label at its own segment's start; the link delay above, on a leader to its slice", () => {
    const b = { wave_s: 3.24, link_ms: 1, vote_s: 2.96, decide_to_cmd_us: 96 };
    const segs = segmentsOf(b);
    const total = 3.24 + 2.96 + 96e-6;
    const widthOf = (s: { label: string; value: string }) => (s.label.length + 1 + s.value.length) * 15 * BARLOW_EM_PER_CH;
    for (const W of [720, 1000, 1400]) {
      const L = barLabelLayout(segs, total, W, widthOf);
      const inner = W - 6;
      const linkStart = (3.24 / total) * inner + 2;
      const voteStart = ((3.24 + 0.001) / total) * inner + 4;
      expect(L.wave).toBe(0);
      expect(L.link).toBeCloseTo(linkStart, 6);
      // the leader runs into the link slice
      expect(L.leaderX).toBeGreaterThanOrEqual(linkStart);
      expect(L.leaderX).toBeLessThanOrEqual(linkStart + 3);
      // the vote label starts at its segment (or just right of the leader) and never covers the leader or wave travel
      expect(L.vote).toBeGreaterThanOrEqual(voteStart);
      expect(L.vote).toBeLessThanOrEqual(voteStart + 8);
      expect(L.vote).toBeGreaterThan(L.leaderX + 3);
      expect(widthOf(segs[0])).toBeLessThan(L.leaderX);
    }
    render(<BudgetBar budget={b} source="qnx" size="lg" />);
    for (const k of ["wave", "link", "vote"]) expect(screen.getByTestId(`budget-label-${k}`).className).not.toMatch(/translate|text-center/);
  });
});

describe("µs axes fit their data (ruling 4 after UI review 5; overrules the fixed 0-1000 µs of B4)", () => {
  it("ends at the first round step at or above 1.25 × the worst", () => {
    const cases: [number, number][] = [[0, 100], [7, 100], [80, 100], [81, 200], [96, 200], [160, 200], [161, 250], [200, 250], [201, 500], [412, 1000], [800, 1000], [801, 1500], [1000, 1500], [1400, 2000], [1600, 2000], [1601, 2500], [2001, 5000], [4001, 10000], [8000, 10000], [8001, 20000], [16001, 25000]];
    for (const [worst, max] of cases) expect(usAxisMax(worst), `worst ${worst}`).toBe(max);
  });

  it("ticks at round values only (never 375 or 1125)", () => {
    expect([100, 200, 250, 500, 1000, 1500, 2000, 2500, 5000, 10000].map(usTickStep)).toEqual([25, 50, 50, 100, 250, 250, 500, 500, 1000, 2500]);
    const w = (t: string) => t.length * 14 * BARLOW_EM_PER_CH;
    for (const max of [100, 200, 250, 500, 1000, 1500, 2000, 2500, 5000]) {
      for (const W of [300, 358, 520, 800, 1050]) {
        const ticks = fitTicks(max, W, (us) => (us / max) * W, w);
        const ctx = `max ${max} at ${W}px`;
        expect(ticks[0].t, ctx).toBe(0);
        expect(ticks[ticks.length - 1].t, ctx).toBe(max);
        expect(ticks[ticks.length - 1].text, ctx).toBe(fmtMicros(max));
        const step = ticks[1].t - ticks[0].t;
        expect(max % step, ctx).toBe(0);
        expect([1, 2, 2.5, 5].some((f) => Number.isInteger(Math.log10(step / f)) && 10 ** Math.round(Math.log10(step / f)) * f === step), `${ctx}: step ${step}`).toBe(true);
        // never overlapping, never clipped
        ticks.forEach((t, i) => {
          expect(t.left, ctx).toBeGreaterThanOrEqual(0);
          expect(t.left + t.width, ctx).toBeLessThanOrEqual(W + 1e-9);
          if (i) expect(ticks[i - 1].left + ticks[i - 1].width + 12, ctx).toBeLessThanOrEqual(t.left + 1e-9);
        });
      }
    }
  });

  it("states the 1 ms budget in words", () => {
    expect(budgetWords(96, [24, 41, 96])).toBe("All 3 within the 1 ms budget for this step.");
    expect(budgetWords(1400, [300, 1400])).toBe("1 of 2 over the 1 ms budget for this step.");
    expect(budgetWords(96, [])).toBe("Within the 1 ms budget for this step.");
  });

  it("measures Barlow, not the stale Geist Mono advance", () => {
    // jsdom has no canvas: the estimate is Barlow's measured advance, never under the browser's width
    expect(BARLOW_EM_PER_CH).toBeGreaterThanOrEqual(68.8 / 11 / 14);
    expect(BARLOW_EM_PER_CH).toBeLessThan(0.6);
    expect(textWidth("worst 96 µs", 14)).toBeCloseTo(11 * 14 * BARLOW_EM_PER_CH, 6);
  });
});

describe("layoutAxisLabels (ruling 4: each label on a leader to its own marker; worst above, median below)", () => {
  const fmt = (us: number) => fmtMicros(us);
  const w = (t: string) => t.length * 14 * BARLOW_EM_PER_CH;
  const covers = (b: PlacedAxisLabel, x: number) => x >= b.left - 3 && x <= b.left + b.width + 3;
  /** no overlaps on a row, no label across a leader on its side, every box inside the plot and over its marker */
  function check(L: PlacedAxisLabel[], W: number, ctx: string) {
    for (const a of L) {
      expect(a.left, ctx).toBeGreaterThanOrEqual(0);
      expect(a.left + a.width, ctx).toBeLessThanOrEqual(W + 1e-9);
      expect(a.x >= a.left && a.x <= a.left + a.width, `${ctx}: ${a.key} box [${a.left}, ${a.left + a.width}] vs its marker ${a.x}`).toBe(true);
      for (const b of L) {
        if (a === b || a.side !== b.side) continue;
        if (a.row === b.row) expect(a.left + a.width <= b.left || b.left + b.width <= a.left, `${ctx}: ${a.key}/${b.key} overlap`).toBe(true);
        if (a.row < b.row) expect(covers(a, b.x), `${ctx}: ${a.key} sits on ${b.key}'s leader`).toBe(false);
      }
    }
  }
  const cases: [number, number][] = [[96, 51], [73, 58], [80, 66], [412, 300], [544, 60], [990, 20], [1000, 995], [60, 59], [5, 3], [259, 250], [775, 62], [2400, 100]];
  const widths = [280, 300, 358, 380, 520, 760, 1100];

  it("the strip: worst above and median below, each on the row nearest the axis, inside the plot", () => {
    for (const W of widths) {
      for (const [worst, median] of cases) {
        const max = usAxisMax(worst);
        const x = (us: number) => (us / max) * W;
        const L = layoutAxisLabels([
          { key: "worst", x: x(worst), width: w(`worst ${fmt(worst)}`), side: "above" },
          { key: "median", x: x(median), width: w(`median ${fmt(median)}`), side: "below" },
        ], W);
        const ctx = `W=${W} worst=${worst} median=${median}`;
        expect(L.map((l) => [l.key, l.side, l.row]), ctx).toEqual([["worst", "above", 0], ["median", "below", 0]]);
        check(L, W, ctx);
      }
    }
  });

  it("several labels above (worst, p99): a second row only when they would touch, and never across a leader", () => {
    for (const W of widths) {
      for (const [worst, p99] of [[1000, 646], [1000, 900], [500, 480], [300, 120]]) {
        const max = usAxisMax(worst);
        const x = (us: number) => (us / max) * W;
        const L = layoutAxisLabels([
          { key: "worst", x: x(worst), width: w(`worst ${fmt(worst)}`), side: "above" },
          { key: "p99", x: x(p99), width: w(`p99 ${fmt(p99)}`), side: "above" },
        ], W);
        check(L, W, `W=${W} worst=${worst} p99=${p99}`);
      }
    }
  });

  it("centres a label on its marker when there is room, and clamps it into the plot at the edges", () => {
    const [a] = layoutAxisLabels([{ key: "m", x: 500, width: 80, side: "above" }], 1000);
    expect(a.left + a.width / 2).toBeCloseTo(500, 6);
    const [b] = layoutAxisLabels([{ key: "m", x: 4, width: 80, side: "below" }], 1000);
    expect(b.left).toBe(0);
    const [c] = layoutAxisLabels([{ key: "m", x: 998, width: 80, side: "above" }], 1000);
    expect(c.left + c.width).toBe(1000);
  });

  it("drops only the tick labels a below-axis leader would cut through", () => {
    const ticks = [{ x: 0, left: 0, width: 8 }, { x: 250, left: 240, width: 20 }, { x: 500, left: 480, width: 40 }];
    expect([...ticksUnderLeaders(ticks, [252])]).toEqual([1]);
    expect([...ticksUnderLeaders(ticks, [120])]).toEqual([]);
  });
});

describe("the strip in the page", () => {
  it("draws each leader from its own label to the axis: worst down from above, median up from below", () => {
    render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: 96, per_us: [24, 41, 51, 63, 96] }} source="qnx" size="lg" />);
    const strip = screen.getByTestId("inset-strip");
    expect(strip).toHaveAttribute("data-max", "200");
    expect(screen.getAllByTestId("inset-sample")).toHaveLength(5);
    const worst = screen.getByTestId("inset-worst");
    const med = screen.getByTestId("inset-median");
    const worstLine = screen.getByTestId("inset-worst-line");
    const medLine = screen.getByTestId("inset-median-line");
    expect(worst).toHaveTextContent("worst 96 µs");
    expect(med).toHaveTextContent("median 51 µs");
    const top = (el: HTMLElement) => parseFloat(el.style.top);
    const h = (el: HTMLElement) => parseFloat(el.style.height);
    // worst: the label above, its leader from just under it down to the axis; median: below the tick labels
    expect(top(worstLine)).toBeGreaterThan(top(worst));
    const axis = top(worstLine) + h(worstLine);
    for (const t of screen.getAllByTestId("inset-tick")) expect(top(t)).toBeGreaterThan(axis);
    expect(top(med)).toBeGreaterThan(Math.max(...screen.getAllByTestId("inset-tick").map(top)));
    expect(top(medLine)).toBeGreaterThan(axis - 1);
    expect(top(medLine) + h(medLine)).toBeLessThanOrEqual(top(med));
    // each leader at its own marker
    expect(parseFloat(worstLine.style.left)).toBeCloseTo((96 / 200) * 600, 6);
    expect(parseFloat(medLine.style.left)).toBeCloseTo((51 / 200) * 600, 6);
  });
});
