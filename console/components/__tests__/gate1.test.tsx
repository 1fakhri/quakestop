// UI gate 1 behaviour: truthful global state (B1-B3), the µs inset (B4), coverage first (B5), p99 gating (M27),
// the save rule (M23) and station colour keyed to the code (M16).
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ConsoleProvider } from "../ConsoleProvider";
import { Shell } from "../Shell";
import { LineTwin } from "../LineTwin";
import { DecisionBanner } from "../DecisionBanner";
import { BudgetBar } from "../BudgetBar";
import { Distribution } from "../Distribution";
import { SettingsForm } from "../SettingsForm";
import { ValidationSummary } from "../ValidationSummary";
import { Waveforms } from "../Waveforms";
import { ConsoleStore, WaveBuffers, initialState, type ConsoleState } from "@/lib/ws";
import { modeOf, systemOf } from "@/lib/derive";
import { stationColor } from "@/lib/stations";
import type { AssetView, DrillView, Hello, ProcessLine, SettingsInfo, ValidationRunView } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/line" }));

class TestStore extends ConsoleStore {
  start() {}
  dispose() {}
}
const hello: Hello = {
  type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense",
  stations: [{ id: "CI.SRT", net: "CI", sta: "SRT" }, { id: "CI.WBM", net: "CI", sta: "WBM" }, { id: "CI.LRL", net: "CI", sta: "LRL" }],
  assets: [{ id: "T1", kind: "train" }, { id: "D-CEN", kind: "doors", station: "CEN" }],
};
const safeAssets: Record<string, AssetView> = {
  T1: { id: "T1", kind: "train", state: "stopped", at: 0 },
  "D-CEN": { id: "D-CEN", kind: "doors", station: "CEN", state: "held", at: 0 },
};
const live = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  ...initialState, bridge: "open", conn: { status: "connected" }, hello, everConnected: true,
  eventsLoaded: true, corpusLoaded: true, runsLoaded: true, drillsLoaded: true,
  assets: safeAssets, assetOrder: ["T1", "D-CEN"], lastDataAt: Date.UTC(2026, 11, 10, 19, 17, 27),
  ...extra,
});
const lost = (extra: Partial<ConsoleState> = {}) => live({ conn: { status: "disconnected", retry_in_ms: 3000 }, ...extra });
const proc = (name: string, state: ProcessLine["state"], extra: Partial<ProcessLine> = {}): ProcessLine =>
  ({ type: "process", seq: 1, t: "1", name, pid: 100, prio: 50, policy: "FIFO", state, restarts: 0, ...extra });
const procs: ProcsInfo = {
  source: "target/conf/procs.conf",
  procs: [
    { name: "replayer", role: "replayer", restart: "never", optional: false },
    { name: "asset-T1", role: "asset", restart: "always", optional: false, asset: "T1" },
    { name: "detector", role: "detector", restart: "always", optional: false },
  ],
};

function shell(state: ConsoleState, p?: ProcsInfo) {
  const store = new TestStore({ bridgePort: 4311 });
  store.state = state;
  render(
    <ConsoleProvider config={{ bridgePort: 4311, statusdAddr: "127.0.0.1:5544", procs: p }} store={store}>
      <Shell>
        <div />
      </Shell>
    </ConsoleProvider>,
  );
}

describe("B1 · stale or disconnected data is Unknown, never green", () => {
  it("the system pill reads 'Unknown · last known: <state> <time>' with a Question icon, not Safe", () => {
    const sys = systemOf(lost());
    expect(sys.kind).toBe("unknown");
    expect(sys.label).toMatch(/^Unknown · last known: safe state \d\d:\d\d:\d\d$/);
    expect(sys.lastKnown?.kind).toBe("safe");
    shell(lost());
    const pill = screen.getByTestId("system-pill");
    expect(pill).toHaveAttribute("data-status", "unknown");
    expect(pill).toHaveTextContent(/Unknown · last known: safe state/);
    expect(pill.className).not.toMatch(/good/);
  });

  it("the same line, connected, is Safe state (so the Unknown above is the staleness, not the data)", () => {
    expect(systemOf(live())).toMatchObject({ kind: "safe", label: "Safe state" });
  });

  it("a lost bridge is stale too", () => {
    expect(systemOf(live({ bridge: "closed" })).kind).toBe("unknown");
  });

  it("the twin shows last-known assets neutral: no safe status, no 'safe' word", () => {
    render(<LineTwin line={{ name: "L", stations: [{ id: "HBR", name: "Harbour", km: 0 }, { id: "CEN", name: "Central", km: 4 }] }} assets={Object.values(safeAssets)} stale />);
    const doors = screen.getByTestId("asset-D-CEN");
    expect(doors).toHaveAttribute("data-status", "unknown");
    expect(doors).not.toHaveTextContent(/safe/i);
    expect(screen.getByTestId("train-T1")).toHaveAttribute("data-status", "unknown");
  });

  it("the Line banner says 'Not monitoring: target lost <time>', never a decision or safe claim", () => {
    render(
      <DecisionBanner live={{ phase: "ended", triggers: [], commands: {}, decision: { level: 2, mode: "vote", t: "5" } }} stations={3} detecting={false}
        commanded={{ total: 2, safe: 2 }} assetsTotal={2} assetsSafe={2} dismissed={false} onDismiss={() => {}} stale lastDataAt={Date.UTC(2026, 11, 10, 19, 17, 27)} />,
    );
    expect(screen.getByTestId("banner-lost")).toHaveTextContent(/Not monitoring: target lost \d\d:\d\d:\d\d/);
    expect(screen.queryByTestId("decision-banner")).toBeNull();
  });
});

describe("B2 · REPLAY / DRILL mode", () => {
  const running = (id: string): DrillView => ({ id, name: "cpu_hog", status: "running", baseline: "first", replays: [], observed: [] });
  it("modeOf: drill outranks replay; nothing running is live", () => {
    expect(modeOf(live())).toBe("live");
    expect(modeOf(live({ replaying: true }))).toBe("replay");
    expect(modeOf(live({ live: { phase: "running", corpus_id: "hero-x", triggers: [], commands: {} } }))).toBe("replay");
    expect(modeOf(live({ replaying: true, drills: [running("d1")] }))).toBe("drill");
  });

  it("the strip marks a replay by the word, never a hatch (ruling 6 after UI review 5: hatch means unknown)", () => {
    shell(live({ replaying: true }));
    expect(screen.getByTestId("mode")).toHaveAttribute("data-mode", "replay");
    expect(screen.getByTestId("mode")).toHaveTextContent("Replay");
    expect(screen.queryByTestId("mode-hatch")).toBeNull();
  });

  it("live mode says Live and has no hatch", () => {
    shell(live());
    expect(screen.getByTestId("mode")).toHaveAttribute("data-mode", "live");
    expect(screen.queryByTestId("mode-hatch")).toBeNull();
  });

  it("the decision banner is prefixed REPLAY ·, carries one sentence and has no × (an acting alarm is not dismissed); live gets 'Acknowledge'", () => {
    const ev = { phase: "running" as const, corpus_id: "hero-x", triggers: [{ station: "CI.SRT", t_trigger: "1000000000" }], commands: {}, decision: { level: 2 as const, mode: "vote", t: "2870000000", est_mmi: 6.8 } };
    const props = { live: ev, stations: 3, detecting: false, commanded: { total: 2, safe: 1 }, assetsTotal: 2, assetsSafe: 1, dismissed: false, onDismiss: () => {} };
    const { rerender } = render(<DecisionBanner {...props} mode="replay" />);
    expect(screen.getByTestId("decision-banner")).toHaveTextContent("REPLAY · SAFE‑STOP COMMANDED · t+1.87 s");
    expect(screen.getByTestId("banner-caption")).toHaveTextContent("after the first trigger · est. MMI 6.8");
    expect(screen.getByTestId("banner-sentence")).toHaveTextContent("Commands reached all 2 assets. 1 of 2 has confirmed its safe state.");
    expect(screen.queryByRole("button", { name: /close banner/i })).toBeNull();
    rerender(<DecisionBanner {...props} mode="live" />);
    expect(screen.getByTestId("decision-banner")).not.toHaveTextContent("REPLAY");
    expect(screen.getByRole("button", { name: "Acknowledge" })).toBeInTheDocument();
  });

  it("all safe: the outcome is the headline", () => {
    const ev = { phase: "running" as const, triggers: [{ station: "CI.SRT", t_trigger: "1000000000" }], decision: { level: 2 as const, mode: "vote", t: "2870000000" },
      commands: { T1: { t_cmd: "2870500000", t_safe: "4370000000" }, D: { t_cmd: "2870500000", t_safe: "3190000000" } } };
    render(<DecisionBanner live={ev} stations={3} detecting={false} commanded={{ total: 2, safe: 2 }} assetsTotal={2} assetsSafe={2} dismissed={false} onDismiss={() => {}} mode="live" />);
    expect(screen.getByTestId("decision-banner")).toHaveTextContent("LINE SAFE · 2/2 safe by t+3.37 s");
  });
});

describe("B3 · process faults feed the global pill", () => {
  it("a dead detector: 'Fault · 1 process', serious, linking to Processes & drills", () => {
    const s = live({ assets: { T1: { id: "T1", kind: "train", state: "running", at: 0 } }, assetOrder: ["T1"], processes: { detector: proc("detector", "dead") } });
    expect(systemOf(s, procs)).toMatchObject({ kind: "fault", label: "Fault · 1 process", href: "/processes" });
    shell(s, procs);
    const pill = screen.getByTestId("system-pill");
    expect(pill).toHaveAttribute("data-status", "fault");
    expect(pill).toHaveAttribute("href", "/processes");
  });

  it("an idle run-once replayer is not a fault (procs.conf restart=never, or by name without it)", () => {
    const s = live({ assets: { T1: { id: "T1", kind: "train", state: "running", at: 0 } }, assetOrder: ["T1"], processes: { replayer: proc("replayer", "dead") } });
    expect(systemOf(s, procs).kind).toBe("normal");
    expect(systemOf(s).kind).toBe("normal");
  });

  it("a dead asset controller marks that asset's glyph as a fault on the twin", () => {
    const line = { name: "L", stations: [{ id: "HBR", name: "Harbour", km: 0 }, { id: "CEN", name: "Central", km: 4 }] };
    render(<LineTwin line={line} assets={[{ id: "T1", kind: "train", state: "running", pos_km: 1, at: 0 }]} faulted={new Set(["T1"])} />);
    expect(screen.getByTestId("train-T1")).toHaveAttribute("data-status", "fault");
  });
});

describe("B4 · the µs zoom inset (axis fitted to the data: ruling 4 after UI review 5 overrules the fixed 0-1000 µs)", () => {
  const budget = { wave_s: 2.32, link_ms: 120, vote_s: 1.87, decide_to_cmd_us: 540, final: true, per_us: [196, 233, 266, 388, 410, 540] };
  it("shows the worst case as the hero, the median, every sample, and its share of the budget, from the record", () => {
    render(<BudgetBar budget={budget} size="lg" source="qnx" />);
    const inset = screen.getByTestId("zoom-inset");
    expect(within(inset).getByTestId("inset-hero")).toHaveTextContent("540 µs");
    expect(inset).toHaveTextContent("worst of 6");
    expect(inset).toHaveTextContent("median 266 µs"); // nearest-rank median of the six
    expect(within(inset).getAllByTestId("inset-sample")).toHaveLength(6);
    // 540 µs of 4.19054 s (wave_s + vote_s + 540 µs; the link is inside vote_s) = 0.0129 %
    expect(within(inset).getByTestId("inset-share")).toHaveTextContent("our software on QNX: 0.013 % of the budget");
    // 1.25 × 540 = 675 µs: the axis ends at 1000 µs; the 1 ms budget is stated in words
    expect(inset).toHaveTextContent("1000 µs");
    expect(within(inset).getByTestId("inset-budget")).toHaveTextContent("All 6 within the 1 ms budget for this step.");
  });

  it("fits the axis to the worst case: 0-200 µs for a 96 µs worst, 0-2000 µs for 1400 µs, always in µs", () => {
    const { unmount } = render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: 96, per_us: [24, 41, 51, 63, 96] }} size="lg" source="qnx" />);
    expect(screen.getByTestId("inset-strip")).toHaveAttribute("data-max", "200");
    // ticks every 50 µs; "50" gives way to the median's leader (51 µs), which runs down through the tick labels
    expect(screen.getAllByTestId("inset-tick").map((t) => t.textContent)).toEqual(["0", "100", "150", "200 µs"]);
    unmount();
    render(<BudgetBar budget={{ ...budget, decide_to_cmd_us: 1400, per_us: [300, 1400] }} size="lg" source="qnx" />);
    expect(screen.getByTestId("inset-strip")).toHaveAttribute("data-max", "2000");
    expect(screen.getByTestId("inset-hero")).toHaveTextContent("1400 µs");
    expect(screen.getByTestId("zoom-inset")).toHaveTextContent("2000 µs");
    // one unit for this metric: only the budget sentence says "ms"
    expect(screen.getByTestId("zoom-inset").textContent!.replace("the 1 ms budget", "")).not.toMatch(/\d(\.\d+)? ms\b/);
    expect(screen.getByTestId("inset-budget")).toHaveTextContent("1 of 2 over the 1 ms budget for this step.");
  });
});

describe("B5 · validation states its coverage first", () => {
  const run: ValidationRunView = {
    id: "r", set_id: "validation", settings_hash: "a", started_at: 1, status: "error", error: "stopped by the operator", planned: 20,
    results: [{ event_id: "a", expected: "stop", got: "stop", warning_s: 3, decide_to_cmd_us: 500 }],
    summary: { total: 1, correct_stops: 1, correct_no_stops: 0, false_stops: 0, misses: 0, timeouts: 0, errors: 0, worst_decide_to_cmd_us: 500 },
  };
  // v2: the KPI tiles became a confusion table (design-direction.md, taste test 1 ruling 5); the testids moved with them
  it("'Scored 1 of 20' first; counts over the full run with the unscored count in the row label", () => {
    render(<ValidationSummary run={run} planned={{ total: 20, stop: 20, noStop: 0 }} />);
    const tiles = screen.getAllByTestId(/^hero-/);
    expect(tiles[0]).toHaveAttribute("data-testid", "hero-scored");
    expect(tiles[0]).toHaveTextContent("Scored 1 of 20");
    expect(screen.getByTestId("hero-correct")).toHaveTextContent(/^1$/);
    expect(screen.getByTestId("hero-correct").parentElement).toHaveTextContent(/Labelled stop 20\s*19 unscored/);
  });

  it("tiles read '–' until the first scored result", () => {
    render(<ValidationSummary run={{ ...run, status: "running", results: [], summary: { ...run.summary, correct_stops: 0, worst_decide_to_cmd_us: null } }} />);
    for (const id of ["correct", "false", "miss", "worst"]) expect(screen.getByTestId(`hero-${id}`)).toHaveTextContent("–");
  });
});

describe("M27 · p99 only from 100 samples", () => {
  const samples = (n: number) => Array.from({ length: n }, (_, i) => ({ event_id: `e${i % 5}`, asset: `a${i}`, us: 200 + i }));
  it("below 100 samples: 'max of n', no p99", () => {
    render(<Distribution samples={samples(17)} median={208} p99={216} worst={216} />);
    const svg = screen.getByRole("img");
    expect(svg.getAttribute("aria-label")).toMatch(/max of 17 216 µs/);
    expect(svg.getAttribute("aria-label")).not.toMatch(/p99/);
  });
  it("at 100 samples: p99 appears", () => {
    render(<Distribution samples={samples(100)} median={249} p99={298} worst={299} />);
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/p99 298 µs/);
  });
  it("the beeswarm is deterministic", () => {
    const { container, unmount } = render(<Distribution samples={samples(40)} median={219} worst={239} />);
    const a = [...container.querySelectorAll("circle")].map((c) => c.getAttribute("cy")).join();
    unmount();
    const again = render(<Distribution samples={samples(40)} median={219} worst={239} />);
    expect([...again.container.querySelectorAll("circle")].map((c) => c.getAttribute("cy")).join()).toBe(a);
  });
});

describe("M23 · the save rule", () => {
  const ACTIVE = { sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true };
  const info: SettingsInfo = { values: ACTIVE, rev: 3, hash: "a".repeat(64), n: 1 };
  it("no changes: disabled, with the reason beside it", () => {
    render(<SettingsForm info={info} stations={3} onSave={vi.fn()} onValidate={vi.fn()} />);
    expect(screen.getByTestId("save")).toBeDisabled();
    expect(screen.getByTestId("settings-footer")).toHaveTextContent("No changes");
  });
  it("an invalid value: looks disabled (aria-disabled), never sends, and pressing it focuses the first error", () => {
    const onSave = vi.fn();
    render(<SettingsForm info={info} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    const sta = screen.getByLabelText(/short-term window/i);
    fireEvent.change(sta, { target: { value: "5" } });
    const save = screen.getByTestId("save");
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveTextContent("Save and apply");
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(sta);
  });
});

describe("M16 · station colour is keyed to the station code", () => {
  it("the same code keeps its colour whatever the row order", () => {
    const a = ["CI.SRT", "CI.WBM", "CI.LRL"];
    const b = ["CI.LRL", "CI.SRT", "CI.WBM"];
    for (const code of a) expect(stationColor(code, a)).toBe(stationColor(code, b));
  });
  it("the Line waveforms use it", () => {
    const st = (sta: string) => ({ id: `CI.${sta}`, net: "CI", sta });
    const { container, unmount } = render(<Waveforms stations={[st("SRT"), st("WBM"), st("LRL")]} waves={new WaveBuffers()} triggers={[]} threshold={5} />);
    const colours = (c: HTMLElement) => Object.fromEntries([...c.querySelectorAll("[data-testid^=wave-]")].map((li) => [li.getAttribute("data-testid"), li.querySelector("[data-color]")!.getAttribute("data-color")]));
    const first = colours(container);
    unmount();
    const again = render(<Waveforms stations={[st("LRL"), st("WBM"), st("SRT")]} waves={new WaveBuffers()} triggers={[]} threshold={5} />);
    expect(colours(again.container)).toEqual(first);
  });
});
