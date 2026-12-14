// UI gate 2 behaviour: one time base on Line (N1), the source-aware inset (N2), the progressive strip (N5), the
// "holding safe state after replay" banner (N6/N7), who stopped a replay (N12), titles (N10), one confirm step with its
// consequence line (N8), the twin's asset rows (N4) and the Cianjur sparse-network lead (N14).
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ConsoleProvider } from "../ConsoleProvider";
import { LineScreen } from "../screens/LineScreen";
import { DecisionBanner } from "../DecisionBanner";
import { DecisionTimeline } from "../DecisionTimeline";
import { ConfirmButton } from "../Confirm";
import { ReplayPicker } from "../ReplayPicker";
import { SettingsForm } from "../SettingsForm";
import { LineTwin } from "../LineTwin";
import { ConsoleStore, initialState, reduce, type ConsoleState } from "@/lib/ws";
import { liveTimeline } from "@/lib/timeline";
import { titleOf, placeName } from "@/lib/titles";
import { networkOf, sparseLead, triggerCountText } from "@/lib/network";
import type { AssetView, CorpusEvent, EventWaves, Hello, LiveEvent, SettingsInfo } from "@/lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/line" }));

class TestStore extends ConsoleStore {
  start() {}
  dispose() {}
}
const T0 = 1_700_000_000_000_000_000n;
const at = (s: number) => (T0 + BigInt(Math.round(s * 1e9))).toString();

const hello = (source?: string): Hello => ({
  type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense", source,
  stations: [{ id: "CI.SRT", net: "CI", sta: "SRT" }, { id: "CI.WBM", net: "CI", sta: "WBM" }, { id: "CI.LRL", net: "CI", sta: "LRL" }],
  assets: [{ id: "T1", kind: "train" }, { id: "E-CEN", kind: "elevator", station: "CEN" }, { id: "D-CEN", kind: "doors", station: "CEN" }],
  line: { name: "Ridgeway Line", stations: [{ id: "HBR", name: "Harbour", km: 0 }, { id: "CEN", name: "Central", km: 4 }, { id: "RDG", name: "Ridgeway", km: 8 }] },
});
const corpus: CorpusEvent[] = [
  { id: "hero-ridgecrest-38457511", stations: [], mag: 7.1, site: "Ridgecrest", origin_time: "2019-07-06T03:19:53.040Z", place: "18km W of Searles Valley, CA", mag_catalog: "SCEDC", duration_s: 150 },
  { id: "hero-cianjur-20221121", stations: [], mag: 5.49, mag_type: "Mw", mag_catalog: "GEOFON", site: "Cianjur", origin_time: "2022-11-21T06:21:11.000Z", place: "Java, Indonesia" },
  { id: "hero-ridgecrest-38443183", stations: [], mag: 6.4, site: "Ridgecrest", origin_time: "2019-07-04T17:33:49.000Z", place: "11 km SW of Searles Valley, California" },
];
const assets = (state: string): Record<string, AssetView> => ({
  T1: { id: "T1", kind: "train", state, at: 0 },
  "E-CEN": { id: "E-CEN", kind: "elevator", station: "CEN", state: state === "stopped" ? "parked" : "in_service", floor: 1, at: 0 },
  "D-CEN": { id: "D-CEN", kind: "doors", station: "CEN", state: state === "stopped" ? "held" : "normal", at: 0 },
});
const base = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  ...initialState, bridge: "open", conn: { status: "connected" }, hello: hello("dev-fixture"), everConnected: true, session: "ok",
  eventsLoaded: true, corpusLoaded: true, runsLoaded: true, drillsLoaded: true, corpus,
  assets: assets("running"), assetOrder: ["T1", "E-CEN", "D-CEN"],
  ...extra,
});
function line(state: ConsoleState) {
  const store = new TestStore({ bridgePort: 4311 });
  store.state = state;
  return render(
    <ConsoleProvider config={{ bridgePort: 4311, statusdAddr: "127.0.0.1:5544" }} store={store}>
      <LineScreen />
    </ConsoleProvider>,
  );
}
// the Ridgecrest dev replay: first trigger at t0, decision 1.87 s later, the last safe state at t+24.10 s
const decided = (phase: LiveEvent["phase"]): LiveEvent => ({
  event_id: "ev-1", corpus_id: "hero-ridgecrest-38457511", phase, started_wall_ns: at(-5),
  triggers: [{ station: "CI.SRT", t_trigger: at(0) }, { station: "CI.LRL", t_trigger: at(1.87) }],
  decision: { level: 2, mode: "vote", est_mmi: 6.8, t: at(1.87) },
  budget: { wave_s: 2.32, link_ms: 120, vote_s: 1.873, worst_us: 501, decide_to_cmd_us: { T1: 288, "E-CEN": 501, "D-CEN": 201 }, final: true },
  commands: { T1: { t_cmd: at(1.8703), t_safe: at(24.1) }, "E-CEN": { t_cmd: at(1.8705), t_safe: at(9.3) }, "D-CEN": { t_cmd: at(1.8702), t_safe: at(2.4) } },
});

describe("N1 · one time base on Line: the banner, the strip and the clock agree", () => {
  it("the banner's decision and all-safe times are the strip's, after the first trigger; the origin is t−", () => {
    const live = decided("running");
    const tl = liveTimeline(live, () => false)!;
    render(
      <>
        <DecisionBanner live={live} stations={3} detecting={false} commanded={{ total: 3, safe: 1 }} assetsTotal={3} assetsSafe={1} dismissed={false} onDismiss={() => {}} mode="replay" />
        <DecisionTimeline timeline={tl} />
      </>,
    );
    const head = screen.getByTestId("banner-headline");
    const dec = screen.getByTestId("tl-decision");
    expect(head).toHaveTextContent("REPLAY · SAFE‑STOP COMMANDED · t+1.87 s");
    expect(dec).toHaveTextContent("Stop decidedt+1.87 s");
    expect(screen.getByTestId("tl-origin")).toHaveTextContent("t−2.32 s");
    expect(screen.getByTestId("tl-trigger")).toHaveTextContent("t+0.00 s");
    expect(screen.getByTestId("tl-commands")).toHaveTextContent("+501 µs after decision");
  });

  it("all safe: the banner's 'by t+' and the strip's 'All N safe' are one number", () => {
    const live = decided("running");
    const tl = liveTimeline(live, () => false)!;
    render(
      <>
        <DecisionBanner live={live} stations={3} detecting={false} commanded={{ total: 3, safe: 3 }} assetsTotal={3} assetsSafe={3} dismissed={false} onDismiss={() => {}} mode="replay" />
        <DecisionTimeline timeline={tl} />
      </>,
    );
    expect(screen.getByTestId("banner-headline")).toHaveTextContent("REPLAY · LINE SAFE · 3/3 safe by t+24.10 s");
    expect(screen.getByTestId("tl-safe")).toHaveTextContent("All 3 safet+24.10 s");
  });

  it("N3: the banner is a 24px | 1fr | auto grid, the icon in its own column, never inline in the text", () => {
    render(<DecisionBanner live={decided("running")} stations={3} detecting={false} commanded={{ total: 3, safe: 3 }} assetsTotal={3} assetsSafe={3} dismissed={false} onDismiss={() => {}} mode="replay" />);
    const band = screen.getByTestId("decision-banner");
    expect(band.className).toMatch(/grid-cols-\[24px_1fr_auto\]/);
    expect(band.className).not.toMatch(/overflow-hidden|absolute/);
    expect(screen.getByTestId("banner-headline").querySelector("svg")).toBeNull();
    // REPLAY stays on the first line at every width
    expect(screen.getByTestId("banner-headline").firstElementChild).toHaveTextContent("REPLAY · LINE SAFE");
  });
});

describe("N5 · the strip fills in from the first trigger", () => {
  it("at the first trigger: the trigger is real and the later steps are dashed placeholders", () => {
    const live: LiveEvent = { phase: "running", corpus_id: "hero-ridgecrest-38457511", triggers: [{ station: "CI.SRT", t_trigger: at(0) }], commands: {} };
    render(<DecisionTimeline timeline={liveTimeline(live, () => false)} />);
    expect(screen.getByTestId("tl-trigger")).not.toHaveAttribute("data-pending");
    for (const k of ["origin", "decision", "commands", "safe"]) {
      const step = screen.getByTestId(`tl-${k}`);
      expect(step).toHaveAttribute("data-pending", "true");
      expect(step).toHaveTextContent("—");
      expect(step.querySelector(".border-dashed")).not.toBeNull();
    }
  });
});

describe("N6/N7 · one state for 'assets holding a safe state after a replay'", () => {
  it("after the replay ends: HOLDING SAFE STATE with the replay's name, the reset to run on the target in a collapsed disclosure, and a close button", () => {
    line(base({ live: decided("ended"), assets: assets("stopped") }));
    const band = screen.getByTestId("banner-holding");
    expect(band).toHaveTextContent("HOLDING SAFE STATE");
    expect(band).toHaveTextContent("3 of 3 assets · after the replay of M7.1 Searles Valley");
    // ruling 9 after UI review 5: the reset commands sit in a "How to reset" disclosure, collapsed by default
    const how = within(band).getByText("How to reset").closest("details")!;
    expect(how).not.toHaveAttribute("open");
    expect(band).toHaveAttribute("data-status", "safe");
    // N7: the reset copy, the commands as copyable code, the full path on hover
    const note = within(band).getByTestId("reset-note");
    expect(how).toContainElement(note);
    expect(note).toHaveTextContent("qsctl reset force skips the detector’s confirmation; it is refused unless the detector process is down.");
    expect(within(note).getByRole("button", { name: "Copy qsctl reset" })).toBeInTheDocument();
    expect(within(note).getByRole("button", { name: "Copy qsctl reset force" })).toBeInTheDocument();
    expect(within(note).getAllByTitle("/data/quakestop/bin/qsctl reset").length).toBeGreaterThan(0);
    // a close (×), never the live "Acknowledge"
    expect(within(band).getByRole("button", { name: /close banner/i })).toBeInTheDocument();
    expect(within(band).queryByRole("button", { name: /acknowledge/i })).toBeNull();
    expect(screen.queryByTestId("decision-banner")).toBeNull();
  });

  it("after a reload (no event in this session): the same state, and the panels show the last event, not 'no event'", () => {
    const stored = {
      id: "ev-1", source: "replay" as const, corpus_id: "hero-ridgecrest-38457511", dev_fixture: true, started_at: 1, final_level: 2 as const,
      picks: [{ station: "CI.SRT", t: at(0) }], decision: { t: at(1.87), level: 2 as const, mode: "vote", intensity: 6.8 },
      budget: { wave_s: 2.32, link_ms: 120, vote_s: 1.873, decide_to_cmd_us: { T1: 288 }, decide_to_cmd_us_worst: 288 },
      commands: [{ asset_id: "T1", t_cmd: at(1.8703), t_safe: at(24.1) }],
    };
    line(base({ live: null, events: [stored], assets: assets("stopped") }));
    expect(screen.getByTestId("banner-holding")).toHaveTextContent("after the replay of M7.1 Searles Valley");
    expect(screen.queryByText(/Idle · no live feed/)).toBeNull();
    expect(screen.getByTestId("command-summary")).not.toHaveTextContent("No event in this session");
    expect(screen.getByTestId("command-summary")).toHaveTextContent("1 of 3 assets commanded from t+1.87 s");
    expect(document.body.textContent).toMatch(/Stop · 2-of-3 vote · est\. shaking MMI 6\.8 · t\+1\.87 s after the first trigger/);
    expect(screen.getAllByText("last event").length).toBeGreaterThanOrEqual(2);
  });

  it("closed: the band still says the line holds its safe state (it agrees with the green pill), without the tint", () => {
    const onDismiss = vi.fn();
    const { rerender } = render(<DecisionBanner live={decided("ended")} stations={3} detecting={false} commanded={{ total: 3, safe: 3 }} assetsTotal={3} assetsSafe={3} dismissed={false} onDismiss={onDismiss} mode="live" holding={{ name: "M7.1 Searles Valley", replay: true, safe: 3, total: 3 }} />);
    fireEvent.click(screen.getByRole("button", { name: /close banner/i }));
    expect(onDismiss).toHaveBeenCalled();
    rerender(<DecisionBanner live={decided("ended")} stations={3} detecting={false} commanded={{ total: 3, safe: 3 }} assetsTotal={3} assetsSafe={3} dismissed onDismiss={onDismiss} mode="live" holding={{ name: "M7.1 Searles Valley", replay: true, safe: 3, total: 3 }} />);
    expect(screen.getByTestId("banner-summary")).toHaveTextContent("Holding safe state · 3 of 3 assets · reset on the target");
  });
});

describe("B3 · controllers down", () => {
  it("the idle band never calls assets with a dead controller 'in normal service'", () => {
    render(<DecisionBanner live={null} stations={3} detecting={false} commanded={{ total: 0, safe: 0 }} assetsTotal={5} assetsSafe={0} assetsFaulted={3} dismissed={false} onDismiss={() => {}} />);
    expect(screen.getByTestId("banner-summary")).toHaveTextContent("3 of 5 assets have their controller down: see Processes & drills.");
    expect(screen.getByTestId("banner-summary")).not.toHaveTextContent("normal service");
  });
});

describe("N12 · who stopped the replay", () => {
  const running = (s: ConsoleState) =>
    reduce(s, { type: "msg", now: 1000, msg: { kind: "line", line: { type: "replay", seq: 1, t: at(-1), phase: "start", corpus_id: "hero-ridgecrest-38457511" } } });
  const end = (s: ConsoleState, t: number) =>
    reduce(s, { type: "msg", now: 2000, msg: { kind: "line", line: { type: "replay", seq: 2, t: at(t), phase: "end", corpus_id: "hero-ridgecrest-38457511", aborted: true } } });

  it("the operator's stop: 'stopped by you', with when and what it left, in neutral colours", () => {
    let s = running(base());
    s = reduce(s, { type: "msg", now: 1100, msg: { kind: "line", line: { type: "trigger", seq: 3, t: at(0), station: "CI.SRT", t_trigger: at(0) } } });
    s = reduce(s, { type: "stopRequested", now: 1500 });
    s = end(s, 0.21);
    expect(s.replayAborted).toMatchObject({ byOperator: true, base: "trigger" });
    expect(s.replayAborted!.rel).toBeCloseTo(0.21, 9);
    line(s);
    const n = screen.getByTestId("replay-aborted");
    expect(n).toHaveAttribute("data-by", "operator");
    expect(n).toHaveTextContent("Replay M7.1 Searles Valley stopped by you at t+0.21 s");
    expect(n).toHaveTextContent("nothing was decided or commanded");
    expect(n).not.toHaveTextContent(/aborted on the target|supervisor/);
  });

  it("an abort from the target keeps the supervisor-log copy", () => {
    const s = end(running(base()), 0.3);
    expect(s.replayAborted?.byOperator).toBeUndefined();
    line(s);
    const n = screen.getByTestId("replay-aborted");
    expect(n).toHaveAttribute("data-by", "target");
    expect(n).toHaveTextContent("aborted on the target · no result");
    expect(n).toHaveTextContent("The supervisor’s log has the reason.");
  });

  it("a stop the bridge refused leaves no operator mark", () => {
    let s = reduce(running(base()), { type: "stopRequested", now: 1500 });
    s = reduce(s, { type: "stopRequested", now: undefined });
    expect(end(s, 1).replayAborted?.byOperator).toBeUndefined();
  });
});

describe("N2 · the Line inset follows the connected source", () => {
  it("the dev fixture's budget never says 'on QNX'", () => {
    line(base({ live: decided("running"), assets: assets("braking") }));
    expect(screen.getByTestId("zoom-inset")).toHaveAttribute("data-source", "dev-fixture");
    expect(screen.getByTestId("zoom-inset")).not.toHaveTextContent(/on QNX/);
  });
  it("the real target's budget does", () => {
    line(base({ hello: hello(undefined), live: decided("running"), assets: assets("braking") }));
    expect(screen.getByTestId("zoom-inset")).toHaveAttribute("data-source", "qnx");
    expect(screen.getByTestId("inset-title-source")).toHaveTextContent("our software on QNX");
  });
});

describe("N10 · titles", () => {
  it("US: the named place, 2-letter state, spacing normalised; the magnitude names its catalogue", () => {
    expect(titleOf(corpus[0])).toMatchObject({ title: "M7.1 Searles Valley, CA · 2019-07-06", short: "M7.1 Searles Valley", magLabel: "M7.1 · SCEDC", siteInTitle: false });
    expect(titleOf(corpus[2])).toMatchObject({ title: "M6.4 Searles Valley, CA · 2019-07-04" });
    expect(placeName("6 km NW of American Canyon, California")).toEqual({ name: "American Canyon, CA", us: true, region: "American Canyon" });
    expect(placeName("Rat Islands, Aleutian Islands, Alaska").name).toBe("Rat Islands, Aleutian Islands, AK");
  });
  it("Cianjur (outside the US): the catalogue region, then the site; Mw named, from the manifest", () => {
    expect(titleOf(corpus[1])).toMatchObject({
      title: "Mw 5.5 Java, Indonesia · site Cianjur · 2022-11-21",
      short: "Mw 5.5 Java, Indonesia",
      siteInTitle: true,
      magLabel: "Mw 5.5 · GEOFON",
      placeFull: "Java, Indonesia",
    });
    expect(placeName("93 km NW of Iquique, Chile")).toEqual({ name: "Iquique, Chile", us: false });
  });
});

describe("N8 · one confirm step, with what it does to the line", () => {
  it("ConfirmButton: question, consequence, then [verb] [Cancel]; Cancel disarms, the verb acts", async () => {
    const act = vi.fn();
    const armed = vi.fn();
    render(
      <ConfirmButton testId="stop-replay" question="Stop the replay? The event ends where it is." consequence="Assets that already took a command stay in their safe state until reset on the target." confirmLabel="Stop replay" onConfirm={act} onArmedChange={armed}>
        Stop replay
      </ConfirmButton>,
    );
    fireEvent.click(screen.getByTestId("stop-replay"));
    expect(armed).toHaveBeenLastCalledWith(true);
    const bar = await screen.findByTestId("stop-replay-confirm");
    expect(within(bar).getByTestId("confirm-consequence")).toHaveTextContent("Assets that already took a command stay in their safe state until reset on the target.");
    const buttons = within(bar).getAllByRole("button").map((b) => b.textContent);
    expect(buttons).toEqual(["Stop replay", "Cancel"]);
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));
    expect(act).not.toHaveBeenCalled();
    expect(armed).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByTestId("stop-replay"));
    fireEvent.click(within(await screen.findByTestId("stop-replay-confirm")).getByRole("button", { name: "Stop replay" }));
    await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(1));
  });

  it("the replay picker: 'Every asset on the line takes the command.'", () => {
    render(<ReplayPicker corpus={corpus} loaded onReplay={vi.fn().mockResolvedValue({ ok: true, status: 200 })} />);
    fireEvent.click(screen.getByRole("button", { name: /Replay event/ }));
    fireEvent.click(screen.getByRole("button", { name: /M7\.1 Searles Valley, CA/ }));
    const bar = screen.getByTestId("replay-confirm");
    expect(bar).toHaveTextContent("Replay M7.1 Searles Valley, CA · 2019-07-06 on the target?");
    expect(within(bar).getByTestId("confirm-consequence")).toHaveTextContent("Every asset on the line takes the command.");
    expect(within(bar).getAllByRole("button").map((b) => b.textContent)).toEqual(["Replay", "Cancel"]);
  });

  it("the disabled button's reason sits under it and steps aside while another confirm is open", () => {
    const { rerender } = render(<ReplayPicker corpus={corpus} loaded disabled reason="A replay is running" onReplay={vi.fn()} />);
    expect(screen.getByTestId("replay-reason")).toHaveTextContent("A replay is running");
    expect(screen.getByTestId("replay-reason").className).not.toMatch(/sr-only/);
    rerender(<ReplayPicker corpus={corpus} loaded disabled reason="A replay is running" hideReason onReplay={vi.fn()} />);
    expect(screen.getByTestId("replay-reason").className).toMatch(/sr-only/);
  });

  it("settings: the apply step lists each change as old → new and when it applies", async () => {
    const info: SettingsInfo = { values: { sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true }, rev: 0, hash: "a".repeat(64), n: 1 };
    render(<SettingsForm info={info} stations={3} onSave={vi.fn()} onValidate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: /save and apply/i }));
    const bar = await screen.findByTestId("settings-confirm");
    expect(within(bar).getByTestId("confirm-consequence")).toHaveTextContent("Trigger ratio 5 → 6 · applies from the next event.");
    expect(within(bar).getAllByRole("button").map((b) => b.textContent)).toEqual(["Apply", "Cancel"]);
  });
});

describe("N4 · the twin's asset rows", () => {
  const lineDef = { name: "L", stations: [{ id: "HBR", name: "Harbour", km: 0 }, { id: "CEN", name: "Central", km: 4 }, { id: "RDG", name: "Ridgeway", km: 8 }] };
  it("a station without assets renders no placeholders and says so; the floor sits in its glyph cell; chips never truncate", () => {
    const list = Object.values(assets("stopped"));
    render(<LineTwin line={lineDef} assets={list} />);
    const hbr = screen.getByTestId("station-HBR");
    expect(hbr).toHaveAttribute("aria-label", "Harbour: no assets");
    expect(hbr.textContent).not.toMatch(/–/);
    expect(hbr.querySelectorAll("svg")).toHaveLength(0);
    const elev = screen.getByTestId("asset-E-CEN");
    // v2: the floor in words, in the asset's row (the rows hang from the platform as a list, not fixed-width cells)
    expect(within(elev).getByTestId("floor-E-CEN")).toHaveTextContent("floor 1");
    expect(elev.className).toMatch(/whitespace-nowrap/);
    expect(elev.querySelector(".truncate")).toBeNull();
  });
});

describe("N14 · the Cianjur sparse-network lead, every number computed", () => {
  const w: EventWaves = {
    event_id: "ev", corpus_id: "hero-cianjur-20221121", site: "Cianjur", expected: "no_stop", site_mmi: 1.51, site_station: "GE.BBJI",
    stations: [
      { station: "GE.BBJI", net: "GE", sta: "BBJI", dist_km: 95.6, site_dist_km: 90.7 },
      { station: "GE.SMRI", net: "GE", sta: "SMRI", dist_km: 375.4, site_dist_km: 365.6 },
      { station: "GE.UGM", net: "GE", sta: "UGM", dist_km: 401.4, site_dist_km: 392.6 },
    ],
  };
  it("no warning possible: 0 of 3 within 50 km; the nearest station, its distance from the site and when it saw the P wave", () => {
    const picks = [{ station: "GE.BBJI", rel: 0 }, { station: "GE.BBJI", rel: 3.73 }];
    const net = networkOf(w, picks, 2);
    const lead = sparseLead(net, -14.5, w)!;
    expect(lead.lead).toBe("No warning possible here: 0 of 3 stations within 50 km of Cianjur. The nearest, GE.BBJI (90.7 km from the site), saw the P wave 14.5 s after origin.");
    expect(lead.label).toBe("Labelled no-stop for this site (MMI 1.5 at GE.BBJI). A network this sparse cannot protect Cianjur.");
    expect(triggerCountText(picks)).toBe("2 triggers, both GE.BBJI");
    expect(triggerCountText([{ station: "CI.SRT", rel: 0 }, { station: "CI.LRL", rel: 1.87 }, { station: "CI.WBM", rel: 3.66 }])).toBe("3 triggers, the first CI.SRT");
    // a dense network is not sparse: no lead
    expect(sparseLead(networkOf({ ...w, stations: w.stations.map((s) => ({ ...s, site_dist_km: 10 })) }, picks, 2), -14.5, w)).toBeUndefined();
  });
});

describe("waveform marker labels (taste test 9)", () => {
  it("sit beside their own line and leave out the trigger's word when the two would touch", async () => {
    const { gutterLabels } = await import("../Waveforms");
    // far apart: both shown, each ending at its own line
    expect(gutterLabels([{ x: 300, tw: 50, kind: "trigger" }, { x: 700, tw: 90, kind: "decision" }], 1000)).toEqual([244, 604]);
    // close together, either order: the decision keeps its label, the trigger's word goes
    expect(gutterLabels([{ x: 640, tw: 50, kind: "trigger" }, { x: 700, tw: 90, kind: "decision" }], 1000)).toEqual([undefined, 604]);
    expect(gutterLabels([{ x: 720, tw: 50, kind: "trigger" }, { x: 700, tw: 90, kind: "decision" }], 1000)).toEqual([undefined, 604]);
    // no room on the left: the label starts at its line
    expect(gutterLabels([{ x: 20, tw: 90, kind: "decision" }], 1000)).toEqual([26]);
  });
});
