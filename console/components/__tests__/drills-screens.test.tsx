// Task 12: Processes & drills.
import { afterEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConsoleProvider } from "../ConsoleProvider";
import { ProcessesScreen } from "../screens/ProcessesScreen";
import { SameDecisionCompare } from "../SameDecisionCompare";
import { ProcessTable } from "../ProcessTable";
import { LineScreen } from "../screens/LineScreen";
import { ConsoleStore, initialState, type ConsoleState } from "@/lib/ws";
import type { DrillView, Hello, ProcessLine, StoredEvent } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/processes" }));

class TestStore extends ConsoleStore {
  start() {}
  dispose() {}
}
const cfg = { bridgePort: 4311, statusdAddr: "127.0.0.1:5544" };
const hello: Hello = {
  type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense",
  stations: [{ id: "CI.SRT", net: "CI", sta: "SRT" }, { id: "CI.WBM", net: "CI", sta: "WBM" }],
  assets: [{ id: "T1", kind: "train", station: "OLD" }, { id: "D-CEN", kind: "doors", station: "CEN" }],
};
const live = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  ...initialState, bridge: "open", conn: { status: "connected" }, hello, everConnected: true,
  eventsLoaded: true, corpusLoaded: true, runsLoaded: true, drillsLoaded: true, ...extra,
});
const procs: ProcsInfo = {
  source: "target/conf/procs.conf",
  drill_event: "hero-ridgecrest-38457511",
  drill_asset: "T2",
  procs: [
    { name: "detector", role: "detector", restart: "always", optional: false },
    { name: "forecaster", role: "forecaster", restart: "always", optional: false },
    { name: "replayer", role: "replayer", restart: "never", optional: false },
    { name: "qs_hog", role: "hog", restart: "never", optional: false },
  ],
};
function withStore(state: ConsoleState, ui: React.ReactNode, cmdResult: { ok: boolean; status: number; error?: string; detail?: string } = { ok: true, status: 200 }, events: Record<string, StoredEvent> = {}) {
  const store = new TestStore({ bridgePort: 4311 });
  store.state = state;
  const cmd = vi.spyOn(store, "command").mockResolvedValue(cmdResult);
  vi.spyOn(store, "getJson").mockImplementation(async (path: string) => {
    const id = decodeURIComponent(path.split("/").pop() ?? "");
    return events[id] ? ({ ok: true, data: events[id] } as never) : { ok: false, status: 404, error: "HTTP 404" };
  });
  render(<ConsoleProvider config={cfg} store={store}>{ui}</ConsoleProvider>);
  return { store, cmd };
}

const T0 = 1_765_400_000_000_000_000n;
const nsAt = (ms: number) => String(T0 + BigInt(Math.round(ms * 1e6)));
/** an event record: first trigger at `at` ms, decision `lat` ms later, commands 0.2 / 0.26 ms after the decision */
function ev(id: string, at: number, lat: number, level: 0 | 1 | 2 = 2, extra: Partial<StoredEvent> = {}): StoredEvent {
  const dec = at + lat;
  return {
    id, source: "replay", corpus_id: "hero-ridgecrest-38457511", started_at: 1_765_400_000_000 + at, final_level: level,
    picks: [{ station: "CI.SRT", t: nsAt(at) }, { station: "CI.WBM", t: nsAt(at + 800) }],
    decision: { t: nsAt(dec), mode: "vote", level, intensity: 6.8 },
    commands: [{ asset_id: "T1", t_cmd: nsAt(dec + 0.2), t_safe: nsAt(dec + 17_000) }, { asset_id: "D-CEN", t_cmd: nsAt(dec + 0.26), t_safe: nsAt(dec + 320) }],
    ...extra,
  };
}
const drill = (extra: Partial<DrillView> = {}): DrillView => ({
  id: "dr-1", name: "kill_forecaster", status: "pass", started_at: 1_765_400_000_000, t_start: nsAt(0), baseline: "first",
  start_detail: "baseline: clean replay first", replays: [], observed: [], ended_at: 1_765_400_160_000,
  detail: "level 2=2, dt +0.4 ms, 5/5 safe, rst fc=1", link: { baseline_id: "ev-base", drilled_id: "ev-run" }, ...extra,
});
const PROC = (p: Partial<ProcessLine>): ProcessLine => ({ type: "process", seq: 1, t: "1", name: "detector", pid: 4101, prio: 60, policy: "FIFO", state: "running", restarts: 0, ...p });

// ---------------------------------------------------------------- the brief's two tests

describe("drill buttons", () => {
  it("are disabled while a drill runs, from the bridge's state (no click needed), with the reason", () => {
    withStore(live({ drills: [drill({ status: "running", detail: undefined, link: undefined, replays: [{ corpus_id: "hero-ridgecrest-38457511", started_t: nsAt(1000) }] })] }), <ProcessesScreen procs={procs} />);
    const run = screen.getByRole("button", { name: /run drill/i });
    expect(run).toBeDisabled();
    expect(screen.getByText("A drill is running.")).toBeInTheDocument();
  });

  it("are disabled while a replay runs (the bridge's replaying flag)", () => {
    withStore(live({ replaying: true }), <ProcessesScreen procs={procs} />);
    expect(screen.getByRole("button", { name: /run drill/i })).toBeDisabled();
    expect(screen.getByText("A replay is running.")).toBeInTheDocument();
  });

  it("are disabled with the reason when the target is disconnected (last known table kept)", () => {
    withStore(live({ conn: { status: "disconnected" }, staleSince: Date.now(), processes: { detector: PROC({}) } }), <ProcessesScreen procs={procs} />);
    expect(screen.getByRole("button", { name: /run drill/i })).toBeDisabled();
    expect(screen.getByText(/target is disconnected/i)).toBeInTheDocument();
    expect(screen.getAllByText("detector").length).toBeGreaterThan(0);
  });

  it("shows an E_BUSY refusal inline with statusd's detail", async () => {
    const { cmd } = withStore(live(), <ProcessesScreen procs={procs} />, { ok: false, status: 409, error: "E_BUSY", detail: "a replay or drill is running" });
    fireEvent.click(screen.getByRole("button", { name: /run drill/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^CPU hog/ }));
    // M3: picking only arms the drill; nothing is sent until the confirm step
    expect(cmd).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByTestId("drill-confirm")).getByRole("button", { name: "Run drill" }));
    await waitFor(() => expect(cmd).toHaveBeenCalledWith("drill", ["cpu_hog"]));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/the target is busy/i);
    expect(alert).toHaveTextContent("a replay or drill is running");
  });
});

describe("SameDecisionCompare", () => {
  it("shows 'same decision, same time' only when the level is equal and |Δt| ≤ 20 ms (and the supervisor passed)", () => {
    render(<SameDecisionCompare drill={drill()} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1876.2)} />);
    expect(screen.getByText("Same decision, same time")).toBeInTheDocument();
    expect(screen.getByTestId("cmp-dt")).toHaveTextContent("+3.2 ms");
    // exactly 20 ms is still within the bound
    render(<SameDecisionCompare drill={drill({ id: "dr-2" })} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1893)} />);
    expect(screen.getAllByText("Same decision, same time")).toHaveLength(2);
  });

  it("otherwise shows the measured deltas in serious colour with icon and label", () => {
    render(<SameDecisionCompare drill={drill({ status: "fail", detail: "level 2=2, dt +35.0 ms, 5/5 safe, rst fc=1; dt > 20 ms" })} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1908)} />);
    expect(screen.queryByText("Same decision, same time")).not.toBeInTheDocument();
    const dt = screen.getByTestId("cmp-dt");
    expect(dt).toHaveTextContent("+35.0 ms");
    expect(dt).toHaveTextContent(/over the ±20 ms limit/);
    expect(dt.querySelector('[data-status="fault"]')).not.toBeNull();
    expect(dt.querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent("dt > 20 ms");
  });

  it("flags a level difference the same way", () => {
    render(<SameDecisionCompare drill={drill({ status: "fail", detail: "level 1=2, dt +1.0 ms, 5/5 safe; level 1 != baseline 2" })} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1874, 1)} />);
    expect(screen.queryByText("Same decision, same time")).not.toBeInTheDocument();
    const lv = screen.getByTestId("cmp-level");
    expect(lv).toHaveTextContent(/level differs/i);
    expect(lv.querySelector('[data-status="fault"]')).not.toBeNull();
  });

  it("never shows the green claim when the console and the target disagree", () => {
    // the target says pass, the console measures 35 ms
    render(<SameDecisionCompare drill={drill()} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1908)} />);
    expect(screen.queryByText("Same decision, same time")).not.toBeInTheDocument();
    expect(screen.getByText("Disputed")).toBeInTheDocument();
    expect(screen.getByText("Disputed").closest("[data-status]")).toHaveAttribute("data-status", "fault");
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent("Console and target disagree");
    expect(screen.getByTestId("cmp-dt")).toHaveTextContent(/over the ±20 ms limit/);
  });

  it("shows a failure's first failed check", () => {
    render(<SameDecisionCompare drill={drill({ status: "fail", detail: "level 2=2, dt +0.2 ms, 4/5 safe, rst T2=1; T2 not safe" })} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1873.2)} />);
    expect(screen.queryByText("Same decision, same time")).not.toBeInTheDocument();
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent(/first failed check/i);
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent("T2 not safe");
  });

  it("falls back to the supervisor's numbers, and says so, when the runs can't be matched", () => {
    render(<SameDecisionCompare drill={drill({ link: { error: "the baseline replay (900 s before the drill) is not in the bridge's store" } })} />);
    expect(screen.queryByText("Same decision, same time")).not.toBeInTheDocument();
    expect(screen.getByText(/supervisor.s numbers only/i)).toBeInTheDocument();
    expect(screen.getByText(/900 s before the drill/)).toBeInTheDocument();
    expect(screen.getByTestId("cmp-dt")).toHaveTextContent("+0.4 ms");
  });
});

describe("ProcessTable", () => {
  it("shows an optional binary that is missing as 'Not installed', never as dead; a dead process as Dead", () => {
    render(<ProcessTable procs={procs} processes={[
      PROC({ name: "fc_extra", prio: 10, state: "dead", optional: true, missing: true, pid: 0 }),
      PROC({ name: "detector", state: "dead" }),
      PROC({ name: "replayer", prio: 50, state: "dead", pid: 0 }),
      PROC({ name: "forecaster", prio: 20, state: "backoff", restarts: 6, backoff_ms: 1600, storm: true, last_restart: nsAt(0) }),
    ]} />);
    const table = screen.getByRole("table");
    const row = (name: string) => within(table).getAllByText(name)[0].closest("tr")!;
    expect(row("fc_extra")).toHaveTextContent("Not installed");
    expect(row("fc_extra")).not.toHaveTextContent("Dead");
    expect(row("fc_extra").querySelector('[data-status="normal"]')).not.toBeNull();
    expect(row("detector")).toHaveTextContent("Dead");
    expect(row("detector").querySelector('[data-status="fault"]')).not.toBeNull();
    expect(row("replayer")).toHaveTextContent("Not running · starts with each replay");
    expect(row("forecaster")).toHaveTextContent("Backoff · restart in 1600 ms");
    expect(row("forecaster")).toHaveTextContent(/restart storm/);
  });

  // live re-capture (processes-1440.png): 9-digit QNX PIDs and the headers ran into the next cells, "asset controller
  // D-CE…" was cut, and "43 min ago" took two lines
  const QNX = [
    PROC({ name: "asset-D-CEN", prio: 65, pid: 135086109 }),
    PROC({ name: "asset-T2", prio: 65, pid: 135278618, restarts: 1, last_restart: String(BigInt(Date.now() - 43 * 60_000) * 1_000_000n) }),
    PROC({ name: "forecaster", prio: 20, pid: 136966164, restarts: 1, last_restart: String(BigInt(Date.now() - (2 * 3600 + 5 * 60) * 1000) * 1_000_000n) }),
  ];
  const qnxProcs: ProcsInfo = { ...procs, procs: [...procs.procs, { name: "asset-D-CEN", role: "asset", asset: "D-CEN", restart: "always", optional: false }, { name: "asset-T2", role: "asset", asset: "T2", restart: "always", optional: false }] };
  it("shows priority and policy together, as the phone cards and QNX's pidin do, in a column named for both", () => {
    render(<ProcessTable procs={qnxProcs} processes={QNX} />);
    const table = screen.getByRole("table");
    // v2: the restart count and its age share one column ("1 restart · 43 min ago")
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Process", "PID", "Priority", "State", "Restarts"]);
    expect(within(table).getByRole("columnheader", { name: "Priority and policy" })).toBeInTheDocument();
    const row = within(table).getByText("asset-D-CEN").closest("tr")!;
    expect(row).toHaveTextContent("65 FIFO");
  });
  it("sizes the identifying columns to their content and lets State take the spare width (UI review 5, #30)", () => {
    const { container } = render(<ProcessTable procs={qnxProcs} processes={QNX} />);
    const heads = [...container.querySelectorAll("table thead th")];
    for (const h of [...heads.slice(0, 3), heads[4]]) expect(h.className).toMatch(/\bw-\[\d+%\]/);
    expect(heads[3].className).not.toMatch(/\bw-/);
    // no running-state dot and no heartbeat: the state is a word
    expect(container.querySelector(".qs-heartbeat")).toBeNull();
    expect(container.querySelector("table .rounded-full")).toBeNull();
  });
  it("never cuts a role, and marks a restarted process on one line (hours as \"2 h ago\", the full time on hover)", () => {
    render(<ProcessTable procs={qnxProcs} processes={QNX} />);
    const table = screen.getByRole("table");
    const role = within(table).getByText("asset controller D-CEN");
    expect(role.className).not.toMatch(/truncate/);
    const t2 = within(table).getByText("asset-T2").closest("tr")!;
    const last = t2.querySelector("td:last-child > span")!;
    expect(last).toHaveTextContent(/^1 restart· 43 min ago$/);
    expect(last.className).toMatch(/whitespace-nowrap/);
    expect(last.querySelector("svg")).not.toBeNull();
    const fc = within(table).getByText("forecaster").closest("tr")!.querySelector("td:last-child > span")!;
    expect(fc).toHaveTextContent(/2 h ago$/);
    expect(fc.getAttribute("title")).toMatch(/local/);
    // a process that never restarted is a quiet 0
    expect(within(table).getByText("asset-D-CEN").closest("tr")!.querySelector("td:last-child")).toHaveTextContent(/^0$/);
  });
  it("phone cards break their meta line only between its \" · \" parts", () => {
    render(<ProcessTable procs={qnxProcs} processes={QNX} />);
    const list = screen.getByRole("list", { name: "Processes" });
    const card = within(list).getByText("asset-T2").closest("li")!;
    const whole = [...card.querySelectorAll("p span.whitespace-nowrap")].map((s) => s.textContent);
    expect(whole).toContain("· last restart 43 min ago");
    expect(whole).toContain("pid 135278618");
  });

  it("shows a skeleton while the table loads", () => {
    render(<ProcessTable procs={procs} processes={[]} loading />);
    expect(screen.getByLabelText(/loading the process table/i)).toHaveAttribute("aria-busy", "true");
  });
});

describe("Processes & drills screen", () => {
  it("empty state: what a drill does and which event it replays", () => {
    withStore(live(), <ProcessesScreen procs={procs} />);
    const empty = screen.getByTestId("drills-empty");
    expect(empty).toHaveTextContent("No drill run yet");
    expect(empty).toHaveTextContent("hero-ridgecrest-38457511");
    expect(empty).toHaveTextContent(/±20 ms/);
  });

  it("a running drill shows the baseline line, then 'preparing', then the replay", () => {
    const d = drill({ status: "running", detail: undefined, link: undefined, replays: [{ corpus_id: "hero-ridgecrest-38457511", started_t: nsAt(1000), ended_t: nsAt(71_000), event_id: "ev-a" }] });
    withStore(live({ drills: [d] }), <ProcessesScreen procs={procs} />);
    const p = screen.getByTestId("drill-progress");
    expect(p).toHaveTextContent("Baseline: clean replay first");
    expect(p).toHaveTextContent("Preparing the faulted replay");
  });

  it("'all' lists its four faults as they are seen", () => {
    const d = drill({ name: "all", status: "running", detail: undefined, link: undefined, baseline: "reused", baseline_age_s: 12, start_detail: "baseline: reused (clean replay 12 s ago)",
      replays: [{ corpus_id: "hero-ridgecrest-38457511", started_t: nsAt(1000) }],
      observed: [{ fault: "cpu_hog", t: nsAt(2000), what: "qs_hog running (pid 5001, priority 15)" }] });
    withStore(live({ drills: [d] }), <ProcessesScreen procs={procs} />);
    const faults = screen.getByTestId("drill-faults");
    expect(within(faults).getAllByRole("listitem")).toHaveLength(4);
    expect(faults).toHaveTextContent("qs_hog running (pid 5001, priority 15)");
    expect(faults).toHaveTextContent(/not seen yet/);
  });

  it("dev-fixture drills show only with the dev target, labelled (the one chip is in the strip)", () => {
    withStore(live({ hello: { ...hello, source: "dev-fixture" }, drills: [drill({ dev_fixture: true, link: { error: "x" } })] }), <ProcessesScreen procs={procs} />);
    expect(screen.getAllByText(/Dev fixture · the process table and drills come from the fake target/).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("drills-empty")).not.toBeInTheDocument();
  });

  it("shows no verdict while the two runs load (no 'not checked here' flash)", () => {
    render(<SameDecisionCompare drill={drill()} loading />);
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent(/checking the two runs/);
    expect(screen.queryByText(/not checked here/)).not.toBeInTheDocument();
    expect(screen.queryByText(/supervisor.s numbers only/i)).not.toBeInTheDocument();
  });

  it("names the fake target's supervisor on a dev drill, the QNX one otherwise", () => {
    render(<SameDecisionCompare drill={drill({ dev_fixture: true })} base={ev("ev-base", 0, 1873)} run={ev("ev-run", 100_000, 1873.4)} />);
    expect(screen.getByTestId("cmp-verdict")).toHaveTextContent("The fake target’s supervisor passed");
    expect(screen.getByTestId("cmp-verdict")).not.toHaveTextContent(/on the QNX/);
  });

  it("marks a pass the console disputes neutral in the drill log, and inferred faults apart from seen ones", () => {
    const disputed = drill({ id: "dr-2", started_at: 1_765_400_200_000, link: { baseline_id: "ev-base", drilled_id: "ev-slow" } });
    const ok = drill({ observed: [{ fault: "kill_forecaster", t: nsAt(1), what: "forecaster restarted (restarts 0 → 1)" }] });
    withStore(live({ drills: [disputed, ok], events: [ev("ev-base", 0, 1873), ev("ev-slow", 100_000, 1908), ev("ev-run", 100_000, 1873.4)] }), <ProcessesScreen procs={procs} />);
    const items = [...screen.getByRole("button", { name: /Pass · disputed/ }).closest("ul")!.children];
    expect(items.map((li) => li.getAttribute("data-status"))).toEqual(["normal", "safe"]); // newest first: dr-2, then dr-1
    fireEvent.click(within(items[1] as HTMLElement).getByRole("button"));
    expect(within(screen.getByTestId("drill-faults")).getByRole("listitem")).toHaveAttribute("data-state", "seen");
    fireEvent.click(screen.getByRole("button", { name: /Pass · disputed/ }));
    expect(within(screen.getByTestId("drill-faults")).getByRole("listitem")).toHaveAttribute("data-state", "inferred");
    expect(within(screen.getByTestId("drill-faults")).getByRole("listitem")).toHaveAttribute("data-status", "normal");
  });

  it("loads the two linked events and compares them", async () => {
    withStore(live({ drills: [drill()] }), <ProcessesScreen procs={procs} />, undefined, { "ev-base": ev("ev-base", 0, 1873), "ev-run": ev("ev-run", 100_000, 1873.4) });
    expect(await screen.findByText("Same decision, same time")).toBeInTheDocument();
  });
});

describe("drill picker at phone width", () => {
  const media = (matches: boolean) =>
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: (q: string) => ({ matches, media: q, addEventListener() {}, removeEventListener() {} }) });
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
    history.replaceState(null, "", "/");
  });
  const pickerOpen = () => screen.queryByText("Run a fault drill") !== null;

  it("never opens from D or #drill below 768 px, and #drill is cleared either way", async () => {
    media(false);
    history.replaceState(null, "", "/processes#drill");
    withStore(live(), <ProcessesScreen procs={procs} />);
    expect(window.location.hash).toBe("");
    act(() => void window.dispatchEvent(new Event("qs:open-drill")));
    await new Promise((r) => setTimeout(r, 20));
    expect(pickerOpen()).toBe(false);
  });

  it("opens from #drill on a laptop; a blocked picker still clears it and stays shut", async () => {
    media(true);
    history.replaceState(null, "", "/processes#drill");
    withStore(live({ replaying: true }), <ProcessesScreen procs={procs} />);
    expect(window.location.hash).toBe("");
    expect(pickerOpen()).toBe(false);
    cleanup();
    history.replaceState(null, "", "/processes#drill");
    withStore(live(), <ProcessesScreen procs={procs} />);
    expect(await screen.findByText("Run a fault drill")).toBeInTheDocument();
    expect(window.location.hash).toBe("");
  });
});

describe("Line screen after an aborted replay", () => {
  it("says the replay was aborted on the target, with no result", () => {
    if (!("matchMedia" in window)) Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }) });
    withStore(live({ replayAborted: { corpus_id: "hero-ridgecrest-38457511", at: 1 } }), <LineScreen />);
    const note = screen.getByTestId("replay-aborted");
    expect(note).toHaveTextContent("Replay hero-ridgecrest-38457511 aborted on the target · no result");
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
});
