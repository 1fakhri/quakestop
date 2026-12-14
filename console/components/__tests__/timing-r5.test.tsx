// Timing after UI review 5 and taste test 7 (design-direction.md, rulings 3-4 of "Rulings after UI review 5"):
// the across-runs chart never clips its tallest stack (#14), one µs unit and round ticks (#23), the priority map as a
// sorted ladder (#24), and phone titles that never break inside a date (#31).
import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { Distribution, beeswarm, histBin, stackDots } from "../Distribution";
import { PriorityMap, priorityLevels } from "../PriorityMap";
import { ConsoleProvider } from "../ConsoleProvider";
import { TimingScreen } from "../screens/TimingScreen";
import { ConsoleStore, initialState, type ConsoleState } from "@/lib/ws";
import { fmtMicros } from "@/lib/format";
import type { Hello, ProcessLine, StoredEvent } from "@/lib/types";

/** a deterministic n-sample set shaped like the live QNX runs: a tight cluster near 50 µs, a thin tail, one 1000 µs */
function liveLike(n: number) {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out = Array.from({ length: n }, (_, i) => {
    const tail = rnd() > 0.955;
    const us = tail ? 150 + 550 * rnd() : 30 + 60 * rnd();
    return { event_id: `e${Math.floor(i / 5)}`, asset: `a${i % 5}`, us: Math.round(us) };
  });
  out[n >> 1].us = 1000;
  return out;
}

describe("Decision → command across runs (review 5 #14, #23)", () => {
  it("a beeswarm with one dot radius and a 1 px gap: no two dots overlap, however tall the stack", () => {
    const samples = Array.from({ length: 60 }, (_, i) => ({ event_id: `e${i % 6}`, asset: `a${i}`, us: 40 + (i % 3) }));
    const x = (us: number) => us * 0.8;
    const ys = beeswarm(samples, x, 3, 10_000);
    for (let i = 0; i < samples.length; i++)
      for (let j = i + 1; j < samples.length; j++) {
        const d = Math.hypot(x(samples[i].us) - x(samples[j].us), ys[i] - ys[j]);
        expect(d, `${i}/${j}`).toBeGreaterThanOrEqual(7 - 1e-9);
      }
  });

  it("few samples: the swarm gets the height its tallest stack needs (nothing clipped into a bar)", () => {
    const samples = Array.from({ length: 16 }, (_, i) => ({ event_id: `e${i % 5}`, asset: `a${i}`, us: 200 + (i % 4) }));
    const { container } = render(<Distribution samples={samples} median={201} worst={203} />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-mode", "swarm");
    const cys = [...container.querySelectorAll("circle")].map((c) => Number(c.getAttribute("cy")));
    expect(new Set(cys.map((y) => y.toFixed(3))).size).toBeGreaterThan(5);
    // every dot inside the svg
    const H = Number(svg.getAttribute("height"));
    for (const y of cys) expect(y).toBeGreaterThan(0), expect(y).toBeLessThan(H);
  });

  it("n ≈ 400: a histogram of round µs bins instead, on the fitted axis, in µs throughout", () => {
    const samples = liveLike(416);
    const us = samples.map((s) => s.us).sort((a, b) => a - b);
    const median = us[207], p99 = us[411], worst = 1000;
    const { container } = render(<Distribution samples={samples} selected="e3" median={median} p99={p99} worst={worst} />);
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("data-mode", "histogram");
    // 1.25 × 1000 = 1250: the axis ends at 1500 µs, ticks at round values (no 375 / 1125)
    expect(svg).toHaveAttribute("data-max", "1500");
    const ticks = screen.getAllByTestId("dist-tick").map((t) => t.textContent!);
    expect(ticks[ticks.length - 1]).toBe("1500 µs");
    for (const t of ticks.slice(0, -1)) expect(Number(t) % 250, t).toBe(0);
    // every sample counted once
    const bins = screen.getAllByTestId("dist-bin");
    expect(bins.reduce((a, b) => a + Number(b.getAttribute("data-count")), 0)).toBe(416);
    // the selected event's five commands as white dots; the caption says how to read the bars
    expect(container.querySelectorAll("circle[data-selected]")).toHaveLength(5);
    expect(screen.getByTestId("dist-caption")).toHaveTextContent(/Each bar counts the commands in a \d+ µs bin; the tallest holds \d+\./);
    // labels: worst in µs, never "1.00 ms"; chart text 14 px
    expect(svg.textContent).toContain("worst 1000 µs");
    expect(svg.textContent).not.toMatch(/\d ms\b/);
    for (const t of svg.querySelectorAll("text")) expect(Number(t.getAttribute("font-size"))).toBeGreaterThanOrEqual(14);
    expect(screen.getByTestId("dist-mark-median")).toHaveTextContent(`median ${fmtMicros(median)}`);
  });

  it("bins are round and at least 8 px wide; selected dots stack instead of overlapping", () => {
    expect(histBin(1500, 800)).toBe(25);
    expect(histBin(1500, 350)).toBe(50);
    expect(histBin(200, 800)).toBe(2);
    const dots = stackDots([10, 12, 14, 30]);
    expect(dots.map((d) => d.level)).toEqual([0, 1, 2, 0]);
  });
});

describe("QNX priority map (review 5 #24)", () => {
  const P = (name: string, prio: number, extra: Partial<ProcessLine> = {}): ProcessLine => ({ type: "process", seq: 1, t: "1", name, pid: 1, prio, policy: "FIFO", state: "running", restarts: 0, ...extra });
  const procs = [P("asset-T1", 65), P("detector", 70), P("statusd", 30), P("asset-E-CEN", 65), P("station_rm", 68)];

  it("a sorted ladder, highest first, one row per priority level; no bars", () => {
    expect(priorityLevels(procs).map((l) => [l.prio, l.procs.map((p) => p.name)])).toEqual([
      [70, ["detector"]], [68, ["station_rm"]], [65, ["asset-E-CEN", "asset-T1"]], [30, ["statusd"]],
    ]);
    const { container } = render(<PriorityMap processes={procs} />);
    const rows = screen.getAllByTestId("prio-level");
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["70 FIFO", "68 FIFO", "65 FIFO", "30 FIFO"]);
    expect(within(rows[2]).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["asset-E-CEN", "asset-T1"]);
    expect(container.querySelector(".bg-ink-2.h-2")).toBeNull();
    expect(screen.getByText(/Higher priority pre-empts lower/)).toHaveTextContent("Highest: detector at 70.");
  });

  it("an abnormal process still says so beside its name", () => {
    render(<PriorityMap processes={[P("detector", 70), P("asset-T1", 65, { state: "stalled" })]} />);
    const row = screen.getAllByTestId("prio-level")[1];
    expect(row).toHaveTextContent(/asset-T1\s*Stalled/);
  });
});

describe("µs formatting (review 5 #23: one unit for this metric)", () => {
  it("always µs, never ms", () => {
    expect(fmtMicros(57)).toBe("57 µs");
    expect(fmtMicros(1000)).toBe("1000 µs");
    expect(fmtMicros(1500.4)).toBe("1500 µs");
    expect(fmtMicros(12345)).toBe("12 345 µs");
    expect(fmtMicros(undefined)).toBe("–");
  });
});

describe("Timing screen (review 5 #23, #31, #35)", () => {
  class TestStore extends ConsoleStore {
    start() {}
    dispose() {}
  }
  const hello = { type: "hello", seq: 0, t: "1", version: 1, boot_id: "b" } as Hello;
  const ev = (id: string, per: Record<string, number>): StoredEvent => ({
    id, source: "replay", corpus_id: "ridgecrest-38457511", started_at: 1765700000000,
    budget: { wave_s: 3.24, link_ms: 1, vote_s: 2.96, decide_to_cmd_us: per, worst_us: Math.max(...Object.values(per)), final: true },
  });
  function renderTiming(events: StoredEvent[]) {
    const store = new TestStore({ bridgePort: 4311 });
    const state: ConsoleState = {
      ...initialState, bridge: "open", conn: { status: "connected", addr: "127.0.0.1:5544" } as ConsoleState["conn"], hello, everConnected: true,
      eventsLoaded: true, corpusLoaded: true, events,
      corpus: [{ id: "ridgecrest-38457511", mag: 7.1, origin_time: "2019-07-06T03:19:53Z", site: "Searles Valley, CA", stations: [] }],
    };
    store.state = state;
    vi.spyOn(store, "retryHistory").mockImplementation(() => {});
    render(
      <ConsoleProvider config={{ bridgePort: 4311, statusdAddr: "127.0.0.1:5544" }} store={store}>
        <TimingScreen />
      </ConsoleProvider>,
    );
  }

  it("keeps the event's date in one piece, and the corpus ID out of the visible meta", () => {
    renderTiming([ev("a", { T1: 41, T2: 96, "E-CEN": 51 })]);
    const h2 = screen.getAllByRole("heading", { level: 2 })[0];
    expect(h2).toHaveTextContent(/^Budget · /);
    const date = [...h2.querySelectorAll(".whitespace-nowrap")].find((el) => /^\d{4}-\d{2}-\d{2}$/.test(el.textContent ?? ""));
    expect(date, h2.innerHTML).toBeTruthy();
    const when = screen.getByTestId("budget-when");
    expect(when.className).toMatch(/whitespace-nowrap/);
    expect(when).toHaveAttribute("title", "ridgecrest-38457511");
    expect(when).not.toHaveTextContent("ridgecrest");
  });

  it("states the across-runs figures in µs (\"Worst 1000 µs\", not \"1.00 ms\")", () => {
    renderTiming([ev("a", { T1: 41, T2: 1000 }), ev("b", { T1: 57, T2: 60 })]);
    const worst = screen.getByTestId("stat-max").parentElement!;
    expect(worst).toHaveTextContent("1000 µs");
    expect(worst).not.toHaveTextContent(/ms\b/);
  });
});
