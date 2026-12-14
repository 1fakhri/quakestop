// Task 11 screens: Settings, Validation, Event review.
import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConsoleProvider } from "../ConsoleProvider";
import { SettingsForm } from "../SettingsForm";
import { ValidationTable } from "../ValidationTable";
import { ValidationScreen } from "../screens/ValidationScreen";
import { EventTimeline } from "../EventTimeline";
import { EventReviewScreen } from "../screens/EventReviewScreen";
import { EventsScreen } from "../screens/EventsScreen";
import { ConsoleStore, initialState, type ConsoleState } from "@/lib/ws";
import { rowsOf } from "@/lib/validation";
import { warningHeadline, warningPoints } from "@/lib/warning";
import type { Hello, SettingsInfo, StoredEvent, ValidationRunView } from "@/lib/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/" }));

class TestStore extends ConsoleStore {
  start() {}
  dispose() {}
}
const cfg = { bridgePort: 4311, statusdAddr: "127.0.0.1:5544" };
const hello: Hello = {
  type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense",
  stations: [{ id: "CI.SRT", net: "CI", sta: "SRT" }, { id: "CI.WBM", net: "CI", sta: "WBM" }, { id: "CI.LRL", net: "CI", sta: "LRL" }],
  assets: [{ id: "T1", kind: "train", station: "OLD" }, { id: "D-CEN", kind: "doors", station: "CEN" }],
};
const live = (extra: Partial<ConsoleState> = {}): ConsoleState => ({
  ...initialState,
  bridge: "open",
  conn: { status: "connected" },
  hello,
  everConnected: true,
  eventsLoaded: true,
  corpusLoaded: true,
  runsLoaded: true,
  ...extra,
});
function withStore(state: ConsoleState, ui: React.ReactNode, getJson?: (path: string) => unknown) {
  const store = new TestStore({ bridgePort: 4311 });
  store.state = state;
  const gj = vi.spyOn(store, "getJson").mockImplementation(async (path: string) => {
    const r = getJson?.(path);
    return r === undefined ? { ok: false, status: 404, error: "HTTP 404" } : ({ ok: true, data: r } as never);
  });
  const cmd = vi.spyOn(store, "command").mockResolvedValue({ ok: true, status: 200 });
  render(
    <ConsoleProvider config={cfg} store={store}>
      {ui}
    </ConsoleProvider>,
  );
  return { store, gj, cmd };
}

// ---------------------------------------------------------------- Events count (final captures, defect 5)
describe("Events count", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ id: `ev-${i}`, source: "replay", started_at: 1000 + i }) as StoredEvent);
  it("says \"showing latest 200 of 390\" when the store holds more than the list fetched", () => {
    withStore(live({ events: many, eventsTruncated: true, eventCounts: { total: 390, dev_fixture: 0 } }), <EventsScreen />);
    expect(screen.getByTestId("events-count")).toHaveTextContent("showing latest 200 of 390");
  });
  it("says \"N closed\" when the list holds them all", () => {
    withStore(live({ events: many.slice(0, 12), eventsTruncated: false, eventCounts: { total: 12, dev_fixture: 0 } }), <EventsScreen />);
    expect(screen.getByTestId("events-count")).toHaveTextContent(/^12 closed$/);
  });
  it("offers Show older while events are hidden, and loads the next page (UI review 3, M8)", () => {
    const { store } = withStore(live({ events: many, eventsTruncated: true, eventsOffset: 200, eventCounts: { total: 1024, dev_fixture: 0 } }), <EventsScreen />);
    const more = vi.spyOn(store, "loadOlderEvents").mockResolvedValue();
    // thousands separator; "showing" only from sm up (m3)
    expect(screen.getByTestId("events-count")).toHaveTextContent("latest 200 of 1,024");
    fireEvent.click(screen.getByRole("button", { name: /show older events/i }));
    expect(more).toHaveBeenCalled();
  });
  it("has no Show older when the list holds every event", () => {
    withStore(live({ events: many.slice(0, 12), eventsTruncated: false, eventCounts: { total: 12, dev_fixture: 0 } }), <EventsScreen />);
    expect(screen.queryByRole("button", { name: /show older/i })).toBeNull();
  });
  it("drops Show older once every event of this class is loaded, though the store's other class filled the page", () => {
    // live re-capture: 398 QNX events and 8 dev-fixture ones in the store. Page 2 came back full (200 rows, some of
    // them dev rows the list hides), so "Show older" stayed after all 398 were in the list.
    const all = Array.from({ length: 398 }, (_, i) => ({ id: `ev-${i}`, source: "replay", started_at: 1000 + i }) as StoredEvent);
    withStore(live({ events: all, eventsTruncated: true, eventsOffset: 400, eventCounts: { total: 406, dev_fixture: 8 } }), <EventsScreen />);
    expect(screen.queryByRole("button", { name: /show older/i })).toBeNull();
    expect(screen.getByTestId("events-all-loaded")).toHaveTextContent("All 398 loaded");
    expect(screen.getByTestId("events-count")).toHaveTextContent(/^398 closed$/);
  });
  it("says nothing about loading when the first page already held every event", () => {
    withStore(live({ events: many.slice(0, 12), eventsTruncated: false, eventsOffset: 12, eventCounts: { total: 12, dev_fixture: 0 } }), <EventsScreen />);
    expect(screen.queryByTestId("events-all-loaded")).toBeNull();
  });
  it("says \"latest 200\" without a count, never \"200 closed\"", () => {
    withStore(live({ events: many, eventsTruncated: true }), <EventsScreen />);
    expect(screen.getByTestId("events-count")).toHaveTextContent(/^latest 200$/);
  });
});

// ---------------------------------------------------------------- Settings
const ACTIVE = { sta_s: 0.200000003, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true };
const info = (extra: Partial<SettingsInfo> = {}): SettingsInfo => ({ values: ACTIVE, rev: 3, hash: "a".repeat(64), n: 1, ...extra });

/** Save and apply, then the confirm step's Apply (M3) when the form is valid */
const save = () => {
  fireEvent.click(screen.getByRole("button", { name: /save and apply/i }));
  const apply = screen.queryByRole("button", { name: "Apply" });
  if (apply) fireEvent.click(apply);
};

describe("SettingsForm", () => {
  it("shows inline errors for out-of-range values and does not submit", async () => {
    const onSave = vi.fn();
    render(<SettingsForm info={info()} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    const sta = screen.getByLabelText(/short-term window/i);
    fireEvent.change(sta, { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText(/stations that must agree/i), { target: { value: "4" } });
    save();
    expect(await screen.findByText("Must be between 0.05 and 2 s.")).toBeInTheDocument();
    expect(screen.getByText(/at most the number of stations \(3 stations\)/i)).toBeInTheDocument();
    expect(sta).toHaveAttribute("aria-invalid", "true");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("sends only the changed keys, then shows the detector's rejection and keeps the edits", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const { rerender } = render(<SettingsForm info={info()} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ trigger_ratio: 6 }));
    expect(await screen.findByText(/waiting for the detector/i)).toBeInTheDocument();
    // statusd re-emits the old settings with rejected_rev
    rerender(<SettingsForm info={info({ n: 2, rejectedRev: 4, detail: "detrig_ratio must be below trig_ratio" })} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/the detector rejected revision 4/i);
    expect(alert).toHaveTextContent("detrig_ratio must be below trig_ratio");
    expect(alert).toHaveTextContent(/revision 3 stays active/i);
    expect(screen.getByLabelText(/^trigger ratio/i)).toHaveValue("6");
  });

  it("shows the applied revision and the settings hash the next validation run is recorded under", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const onValidate = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    const { rerender } = render(<SettingsForm info={info()} stations={3} onSave={onSave} onValidate={onValidate} fullRun={{ events: 75, durationMs: 75 * 150_000 }} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    save();
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    rerender(<SettingsForm info={info({ n: 2, rev: 4, values: { ...ACTIVE, trigger_ratio: 6 }, hash: "3f2a9c1e0b7d".padEnd(64, "0") })} stations={3} onSave={onSave} onValidate={onValidate} fullRun={{ events: 75, durationMs: 75 * 150_000 }} />);
    const ok = await screen.findByTestId("settings-applied");
    expect(ok).toHaveTextContent(/applied · revision 4/i);
    expect(ok).toHaveTextContent("3f2a9c1e0b7d");
    fireEvent.click(within(ok).getByRole("button", { name: /run validation/i }));
    // M3: the banner's Run validation asks first; only the confirm starts the replays
    expect(onValidate).not.toHaveBeenCalled();
    const confirm = screen.getByTestId("run-validation-confirm");
    expect(confirm).toHaveTextContent("Replay 75 recorded events on the target, one after another?");
    // N8: the consequence line under the question
    expect(within(confirm).getByTestId("confirm-consequence")).toHaveTextContent("75 events · about 3 h 08 min · each stop is commanded to every asset; Line shows REPLAY during the run.");
    fireEvent.click(within(confirm).getByRole("button", { name: "Run validation" }));
    await waitFor(() => expect(onValidate).toHaveBeenCalledTimes(1));
  });

  it("does not resolve as applied on a hello or on an unrelated settings message", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const props = { stations: 3, onSave, onValidate: vi.fn() };
    const { rerender } = render(<SettingsForm info={info()} {...props} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    save();
    expect(await screen.findByText(/waiting for the detector/i)).toBeInTheDocument();
    // another tab saved lta_s: a new revision that does not carry this patch
    rerender(<SettingsForm info={info({ n: 2, rev: 4, values: { ...ACTIVE, lta_s: 12 } })} {...props} />);
    expect(screen.queryByTestId("settings-applied")).toBeNull();
    expect(screen.getByText(/waiting for the detector/i)).toBeInTheDocument();
    // the same revision again (a resend): still nothing
    rerender(<SettingsForm info={info({ n: 3, rev: 4, values: { ...ACTIVE, lta_s: 12 } })} {...props} />);
    expect(screen.queryByTestId("settings-applied")).toBeNull();
    // the target reconnects (hello settings, no revision): say so, and let the operator retry or discard
    rerender(<SettingsForm info={info({ n: 4, rev: undefined, fromHello: true, values: { ...ACTIVE, lta_s: 12 } })} {...props} />);
    expect(await screen.findByText(/target reconnected/i)).toBeInTheDocument();
    expect(screen.queryByTestId("settings-applied")).toBeNull();
    expect(screen.getByRole("button", { name: /save and apply/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /discard/i })).toBeInTheDocument();
    // the settings line after the hello shows the save did land: applied after all
    rerender(<SettingsForm info={info({ n: 5, rev: 5, values: { ...ACTIVE, lta_s: 12, trigger_ratio: 6 } })} {...props} />);
    expect(await screen.findByTestId("settings-applied")).toHaveTextContent(/revision 5/i);
  });

  it("ignores a rejection of an older revision", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const props = { stations: 3, onSave, onValidate: vi.fn() };
    const { rerender } = render(<SettingsForm info={info()} {...props} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    save();
    expect(await screen.findByText(/waiting for the detector/i)).toBeInTheDocument();
    rerender(<SettingsForm info={info({ n: 2, rejectedRev: 3 })} {...props} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lets the operator retry or stop waiting after the slow timeout", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    render(<SettingsForm info={info()} stations={3} onSave={onSave} onValidate={vi.fn()} confirmMs={30} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    save();
    expect(await screen.findByText(/waiting for the detector/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save and apply/i })).toBeDisabled();
    expect(await screen.findByText(/no confirmation yet/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save and apply/i })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /stop waiting/i }));
    expect(screen.queryByText(/no confirmation yet/i)).toBeNull();
    expect(screen.getByLabelText(/^trigger ratio/i)).toHaveValue("6");
  });

  it("refuses to save while the target can't take it, saying why", () => {
    render(<SettingsForm info={info()} stations={3} onSave={vi.fn()} onValidate={vi.fn()} blocked="A replay is running." />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    expect(screen.getByRole("button", { name: /save and apply/i })).toBeDisabled();
    expect(screen.getByText("A replay is running.")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- Validation
const R = (event_id: string, expected: "stop" | "no_stop", got: "stop" | "no_stop", extra = {}) => ({ event_id, expected, got, warning_s: got === "stop" ? 4.1 : null, decide_to_cmd_us: got === "stop" ? 310 : null, review_id: `ev-${event_id}`, ...extra });
const SUMMARY = { total: 4, correct_stops: 1, correct_no_stops: 2, false_stops: 0, misses: 1, timeouts: 0, errors: 0, worst_decide_to_cmd_us: 540 };
const doneRun: ValidationRunView = {
  id: "run-1", set_id: "validation", settings_hash: "c0ffee".padEnd(64, "1"), started_at: Date.parse("2026-12-10T04:00:00Z"), finished_at: Date.parse("2026-12-10T04:10:00Z"),
  status: "done", planned: 4, summary: SUMMARY,
  results: [R("ls-1", "stop", "stop"), R("ln-1", "no_stop", "no_stop"), R("tel-1", "no_stop", "no_stop"), R("ls-2", "stop", "no_stop")],
};
const CORPUS = [
  { id: "ls-1", class: "local_stop", mag: 7.1, networks: "CI", dist_km: 17.8, site_station_km: 17.7, stations: [], duration_s: 150, site: "Ridgecrest" },
  { id: "ls-2", class: "local_stop", mag: 6.4, networks: "CI", dist_km: 12.0, stations: [], duration_s: 150 },
  { id: "ln-1", class: "local_no_stop", mag: 4.5, networks: "BK,NC", dist_km: 40.2, stations: [], duration_s: 150 },
  { id: "tel-1", class: "teleseism", mag: 8.2, networks: "BK", dist_km: 8334.1, stations: [], duration_s: 150 },
];

describe("ValidationTable", () => {
  it("shows the epicentre to site-station distance, never the site distance (0.0 for an epicentral site)", () => {
    const corpus = CORPUS.map((c) => (c.id === "ls-2" ? { ...c, dist_km: 0, site_station_km: 4.2, site_mode: "epicentral" as const } : c));
    render(<ValidationTable rows={rowsOf(doneRun, undefined, corpus)} />);
    const row = screen.getByTestId("vrow-ls-2");
    // the header names the endpoints and the unit ("Epicentre → site station (km)", N11)
    expect(screen.getByRole("columnheader", { name: "Epicentre → site station (km)" })).toBeInTheDocument();
    expect(row).toHaveTextContent("4.2");
    expect(row).not.toHaveTextContent("0.0");
    expect(screen.getByTestId("vrow-ls-1")).toHaveTextContent("17.7");
    expect(screen.getByTestId("vrow-ls-1")).not.toHaveTextContent("17.8");
  });

  it("hero event: the table's distance is the chart's distance, and sits on the headline's side of the split", () => {
    const HERO = "hero-ridgecrest-38457511";
    const hero = { id: HERO, class: "local_stop", mag: 7.1, networks: "CI", dist_km: 17.8, site_station_km: 17.7, site_station: "CI.SRT", site_mode: "fixed" as const, stations: [], duration_s: 150 };
    // five stops beyond the hero's 17.7 km (all warned) and the hero itself as the blind zone's observed edge
    const others = [18.9, 19.8, 22.1, 22.4, 23.2].map((km, i) => ({ id: `far-${i}`, class: "local_stop", dist_km: km + 0.3, site_station_km: km, site_station: "CI.SRT", site_mode: "fixed" as const, stations: [] }));
    const near = [4.2, 11.5].map((km, i) => ({ id: `near-${i}`, class: "local_stop", dist_km: km + 0.3, site_station_km: km, site_station: "CI.SRT", site_mode: "fixed" as const, stations: [] }));
    const corpus = [hero, ...others, ...near];
    const warn: Record<string, number> = { [HERO]: -1.96, "far-0": 2.27, "far-1": 2.25, "far-2": 13.68, "far-3": 1.77, "far-4": 3.81, "near-0": -0.92, "near-1": -2.27 };
    const runN = { ...doneRun, results: corpus.map((c) => ({ ...R(c.id, "stop", "stop"), warning_s: warn[c.id] })) };
    const points = warningPoints(runN, corpus as never);
    const headline = warningHeadline(points)!;
    const chartKm = points.find((p) => p.event_id === HERO)!.dist_km;
    render(<ValidationTable rows={rowsOf(runN, undefined, corpus as never)} />);
    const cell = within(screen.getByTestId(`vrow-${HERO}`)).getAllByRole("cell")[4];
    expect(cell).toHaveTextContent(chartKm.toFixed(1));
    expect(cell).not.toHaveTextContent("17.8");
    // the headline's edge is this event, so the table's number is the edge and the chart counts it on the "and closer" side
    expect(headline.edgeKm).toBe(chartKm);
    expect(headline.text).toBe(`Beyond ${chartKm.toFixed(1)} km, 5 of 5 warned (median +2.3 s)`);
    expect(headline.inside!.n).toBe(3);
    expect(points.filter((p) => p.dist_km > headline.edgeKm!).map((p) => p.event_id)).not.toContain(HERO);
  });

  it("filters rows by class", () => {
    render(<ValidationTable rows={rowsOf(doneRun, undefined, CORPUS)} />);
    const table = screen.getByRole("table");
    expect(within(table).getAllByTestId(/^vrow-/)).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: /teleseism/i }));
    expect(within(table).getAllByTestId(/^vrow-/).map((r) => r.dataset.testid)).toEqual(["vrow-tel-1"]);
    fireEvent.click(screen.getByRole("button", { name: /local stop/i }));
    expect(within(table).getAllByTestId(/^vrow-/).map((r) => r.dataset.testid)).toEqual(["vrow-ls-1", "vrow-ls-2"]);
    expect(within(table).getByTestId("vrow-ls-2")).toHaveTextContent(/miss/i);
    fireEvent.click(screen.getByRole("button", { name: /^all/i }));
    expect(within(table).getAllByTestId(/^vrow-/)).toHaveLength(4);
  });

  it("fits 880 px without sideways scroll (final captures, defect 4)", () => {
    render(<ValidationTable rows={rowsOf(doneRun, undefined, CORPUS)} />);
    const table = screen.getByRole("table");
    // no fixed minimum width: the table follows its container
    expect(table.className).not.toMatch(/min-w-/);
    // below the wide layout the long headers stay readable without a tooltip (UI review 3, M4): two fixed lines,
    // each kept whole, the same words as everywhere else; the full name stays the accessible name
    const two: [string, string, string][] = [["Magnitude (M)", "Magnitude", "(M)"], ["Epicentre → site station (km)", "Epicentre →", "station (km)"], ["Decision → command", "Decision →", "command"]];
    for (const [name, l1, l2] of two) {
      const th = screen.getByRole("columnheader", { name });
      const compact = th.querySelector("[data-compact]")!;
      expect(compact.className).toMatch(/@min-\[1120px\]:hidden/);
      expect([...compact.children].map((c) => c.textContent)).toEqual([l1, l2]);
      expect(th.className).toMatch(/whitespace-nowrap/);
      expect(th.querySelector("abbr")).toBeNull();
    }
    // column priority: class and network are columns only in a wide container, and fold into the event cell below it
    // (UI review 3: with the chevron column the 880 table overflowed again, so Expected folds too: the Got pill already
    // says whether the outcome matched it)
    for (const name of ["Class", "Network", "Expected"]) expect(screen.getByRole("columnheader", { name }).className).toMatch(/hidden @min-\[1120px\]:table-cell/);
    const fold = within(screen.getByTestId("vrow-ls-2")).getByTestId("event-fold");
    expect(fold.className).toMatch(/@min-\[1120px\]:hidden/);
    expect(fold).toHaveTextContent("Local stop · CI · expected stop");
    expect([...fold.querySelectorAll(":scope > span.whitespace-nowrap")].map((s) => s.textContent)).toEqual(["Local stop", "· CI", "· expected stop"]);
    const expCell = within(screen.getByTestId("vrow-ls-2")).getByText("Stop", { selector: "td" });
    expect(expCell.className).toMatch(/(^| )hidden .*@min-\[1120px\]:table-cell/);
    // the outcome pill and the title's date never break inside
    expect(screen.getByTestId("vrow-ls-2").querySelector("[data-outcome]")!.className).toMatch(/whitespace-nowrap/);
    // the table and the cards switch on the container's width, not the viewport's
    expect(table.closest("[role=region]")!.className).toMatch(/(^| )hidden( .*)? @min-\[720px\]:block/);
  });

  it("marks the rows that open an event review (UI review 3, M7): a chevron, the pointer and hover, a focus style", () => {
    const run = { ...doneRun, results: [...doneRun.results.filter((r) => r.event_id !== "ls-2"), { ...R("ls-2", "stop", "no_stop"), review_id: undefined }] };
    render(<ValidationTable rows={rowsOf(run as never, undefined, CORPUS)} />);
    expect(screen.getByRole("columnheader", { name: "Opens event review" })).toBeInTheDocument();
    const open = screen.getByTestId("vrow-ls-1");
    expect(within(open).getByTestId("row-chevron")).toBeInTheDocument();
    expect(open.className).toMatch(/cursor-pointer/);
    expect(open.className).toMatch(/hover:bg-/);
    expect(open.className).toMatch(/focus-within:bg-/);
    const closed = screen.getByTestId("vrow-ls-2");
    expect(within(closed).queryByTestId("row-chevron")).toBeNull();
    expect(closed.className).not.toMatch(/cursor-pointer|hover:bg-/);
  });

  it("390 cards label the µs figure and keep the network (UI review 3, M5)", () => {
    render(<ValidationTable rows={rowsOf(doneRun, undefined, CORPUS)} />);
    const card = screen.getByTestId("vcard-ls-1");
    expect(card).toHaveTextContent(/decision → command\s*310 µs/);
    expect(within(card).getByTestId("vcard-meta")).toHaveTextContent(/· CI$/);
  });

  it("reads a stop that came after the shaking as late, not as a hyphen (UI review 3, m4)", () => {
    const run = { ...doneRun, results: doneRun.results.map((r) => (r.event_id === "ls-1" ? { ...r, warning_s: -1.6 } : r)) };
    render(<ValidationTable rows={rowsOf(run as never, undefined, CORPUS)} />);
    expect(screen.getByTestId("vrow-ls-1")).toHaveTextContent("late 1.6 s");
    expect(screen.getByTestId("vrow-ls-1")).not.toHaveTextContent("-1.6");
  });

  it("keeps an event title's date in one piece", () => {
    render(<ValidationTable rows={rowsOf(doneRun, undefined, [{ id: "ls-1", class: "local_stop", mag: 5.4, place: "10 km W of Little Lake, CA", origin_time: "2019-07-06T00:00:00Z", networks: "CI", stations: [], duration_s: 60 }] as never)} />);
    // UI review 5, #31: the separator ends the line before, so the date's own span is the date alone
    const date = within(screen.getByTestId("vrow-ls-1")).getByText("2019-07-06");
    expect(date.className).toMatch(/whitespace-nowrap/);
  });

  it("links each finished row to its event review", () => {
    render(<ValidationTable rows={rowsOf(doneRun, undefined, CORPUS)} />);
    const link = within(screen.getByTestId("vrow-ls-1")).getByRole("link");
    expect(link).toHaveAttribute("href", "/events/ev-ls-1");
  });
});

const SET = { set_id: "validation", events: CORPUS.map((c) => ({ id: c.id, expected: c.id.startsWith("ls") ? "stop" : "no_stop", class: c.class })) };

describe("Validation screen", () => {
  it("Start run asks before any replay starts (M3)", async () => {
    const { cmd } = withStore(live({ corpus: CORPUS }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    fireEvent.click(await screen.findByRole("button", { name: /run validation/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Start run" }));
    expect(cmd).not.toHaveBeenCalled();
    const confirm = await screen.findByTestId("run-confirm");
    expect(confirm).toHaveTextContent(/Replay 4 recorded events on the target/);
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("run-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    fireEvent.click(within(screen.getByTestId("run-confirm")).getByRole("button", { name: "Start run" }));
    await waitFor(() => expect(cmd).toHaveBeenCalledWith("validate", ["validation"]));
  });

  it("shows the empty state before any run, with what a run does and how long it takes", async () => {
    withStore(live({ corpus: CORPUS }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    expect(await screen.findByText("No validation run yet")).toBeInTheDocument();
    expect(screen.getByTestId("validation-empty")).toHaveTextContent(/replays each recorded event on the QNX target/i);
    await waitFor(() => expect(screen.getByTestId("validation-empty")).toHaveTextContent(/10 m/)); // 4 x 150 s
    expect(screen.getByRole("button", { name: /run validation/i })).toBeEnabled();
    expect(screen.queryByTestId("hero-correct")).toBeNull();
  });

  it("shows a run in progress: n of planned, the event being replayed and the time left", async () => {
    const running: ValidationRunView = { ...doneRun, id: "run-2", status: "running", finished_at: undefined, planned: 4, started_at: Date.now() - 300_000, current: "tel-1", results: doneRun.results.slice(0, 2), summary: { ...SUMMARY, total: 2, misses: 0, correct_no_stops: 1 } };
    withStore(live({ corpus: CORPUS, runs: [running, doneRun] }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    const prog = await screen.findByTestId("validation-progress");
    expect(prog).toHaveTextContent(/2 of 4/);
    expect(prog).toHaveTextContent("tel-1");
    expect(prog).toHaveTextContent(/5 min left/); // 2 done in 300 s -> 150 s each, 2 left (N16: "min", never "m")
    expect(screen.getByRole("button", { name: /run validation/i })).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId("vrow-tel-1")).toHaveTextContent(/replaying/i));
    expect(screen.getByTestId("vrow-ls-2")).toHaveTextContent(/queued/i);
  });

  it("shows the hero numbers of a finished run", async () => {
    withStore(live({ corpus: CORPUS, runs: [doneRun] }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    // v2: a confusion table (labelled stop 2: 1 stopped, 1 missed; labelled no stop 2: no false stop)
    expect(await screen.findByTestId("hero-correct")).toHaveTextContent(/^1$/);
    expect(screen.getByTestId("hero-correct").parentElement).toHaveTextContent(/Labelled stop 2/);
    expect(screen.getByTestId("hero-false")).toHaveTextContent(/^0$/);
    expect(screen.getByTestId("hero-miss")).toHaveTextContent(/^1\s*miss$/);
    expect(screen.getByTestId("hero-worst")).toHaveTextContent("540 µs");
    expect(screen.getByText(/c0ffee111111/)).toBeInTheDocument();
  });

  it("states coverage first and gives rates over the full run, naming what is unscored (B5)", async () => {
    const errRun: ValidationRunView = {
      ...doneRun,
      id: "run-e",
      results: [...doneRun.results, { event_id: "ls-3", expected: "stop", got: "error", warning_s: null, decide_to_cmd_us: null, detail: "replay refused (E_ARG)" }],
      summary: { ...SUMMARY, total: doneRun.results.length + 1, errors: 1 },
    };
    withStore(live({ corpus: CORPUS, runs: [errRun] }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    const scored = await screen.findByTestId("hero-scored");
    // "Scored n of N" comes first
    const tiles = screen.getAllByTestId(/^hero-/);
    expect(tiles[0]).toBe(scored);
    expect(scored).toHaveTextContent("Scored 4 of 5");
    expect(scored.parentElement).toHaveTextContent(/1 not scored/);
    // counts over the full run: 3 stop-labelled events ran, 1 of them unscored (said in the row label)
    expect(screen.getByTestId("hero-correct")).toHaveTextContent(/^1$/);
    expect(screen.getByTestId("hero-correct").parentElement).toHaveTextContent(/Labelled stop 3\s*1 unscored/);
    // the row gives the reason, never a bare "Error"
    expect(screen.getByTestId("vrow-ls-3")).toHaveTextContent("Not scored · replay refused (E_ARG)");
  });

  it("lists runs newest first as plain buttons, the shown one marked current, and switches runs", async () => {
    const older: ValidationRunView = { ...doneRun, id: "run-0", started_at: doneRun.started_at - 86_400_000, finished_at: doneRun.started_at - 86_000_000, settings_hash: "beef".padEnd(64, "2") };
    withStore(live({ corpus: CORPUS, runs: [doneRun, older] }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    fireEvent.click(await screen.findByRole("button", { name: /^Select run/ }));
    const list = await screen.findByRole("list", { name: /validation runs/i });
    expect(within(list).queryAllByRole("option")).toHaveLength(0);
    const items = within(list).getAllByRole("button");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute("aria-current", "true");
    expect(items[0]).toHaveTextContent("c0ffee111111");
    expect(items[1]).not.toHaveAttribute("aria-current");
    fireEvent.click(items[1]);
    expect(await screen.findByText(/beef22222222/)).toBeInTheDocument();
  });

  it("never shows dev-fixture runs as QNX runs", async () => {
    withStore(live({ corpus: CORPUS, runs: [{ ...doneRun, dev_fixture: true }] }), <ValidationScreen />, (p) => (p.startsWith("/api/sets/") ? SET : undefined));
    expect(await screen.findByText("No validation run yet")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- Event review
const T = (s: number) => String(1_765_200_000_000_000_000n + BigInt(Math.round(s * 1e9)));
const stopEvent: StoredEvent = {
  id: "ev-1765200000000-abc123", source: "replay", corpus_id: "hero-ridgecrest-38457511", started_at: 1765200000000,
  picks: [{ station: "CI.SRT", t: T(0) }, { station: "CI.LRL", t: T(1.87) }],
  vote: { k: 2, n: 3, stations: ["CI.SRT", "CI.LRL"] },
  decision: { t: T(1.873), mode: "vote", level: 1, intensity: 4.2 },
  forecast: [{ est_mmi: 6.9, model: "gbm-c v1", changed: true }],
  commands: [{ asset_id: "T1", t_cmd: T(1.8732), t_safe: T(19) }, { asset_id: "D-CEN", t_cmd: T(1.8734), state: "protection_degraded" }],
  budget: { wave_s: 2.32, link_ms: 120, vote_s: 1.873, decide_to_cmd_us: { T1: 196, "D-CEN": 266 }, decide_to_cmd_us_worst: 266, warning_s: 6.4 },
  final_level: 2, escalated_by_ai: true, settings_rev: 3,
};

describe("EventTimeline", () => {
  it("marks an AI escalation with its label and what it changed", () => {
    render(<EventTimeline event={stopEvent} waves={null} wavesStatus="loading" stations={hello.stations} />);
    const ai = screen.getByTestId("timeline-ai");
    expect(ai).toHaveTextContent(/escalated by AI/i);
    expect(ai).toHaveTextContent(/escalation only/i);
    expect(ai).toHaveTextContent(/slow → stop/i);
    expect(screen.getByTestId("mark-decision")).toHaveTextContent(/slow/i);
  });

  it("says 'no change' when the forecast did not escalate", () => {
    render(<EventTimeline event={{ ...stopEvent, escalated_by_ai: false, final_level: 1, forecast: [{ est_mmi: 3.1, model: "gbm-c v1", changed: false }] }} waves={null} wavesStatus="loading" stations={hello.stations} />);
    expect(screen.getByTestId("timeline-ai")).toHaveTextContent(/no change/i);
    expect(screen.getByTestId("timeline-ai")).not.toHaveTextContent(/escalated by AI/i);
  });

  it("names the fallback model and why, and an escalation the detector did not accept", () => {
    const ev: StoredEvent = { ...stopEvent, escalated_by_ai: false, final_level: 1, forecast: [{ est_mmi: 4.2, model: "tau_c-pd fallback", changed: false, reason: "gap", escalation_sent: true }] };
    render(<EventTimeline event={ev} waves={null} wavesStatus="loading" stations={hello.stations} />);
    const ai = screen.getByTestId("timeline-ai");
    expect(ai).toHaveTextContent(/τc–Pd fallback/);
    expect(ai).toHaveTextContent(/data gap/i);
    expect(ai).toHaveTextContent(/escalation requested, not accepted/i);
    expect(ai).not.toHaveTextContent(/no change/i);
  });

  it("says when the forecaster gave no estimate, with its reason", () => {
    const ev: StoredEvent = { ...stopEvent, escalated_by_ai: false, final_level: 1, forecast: [{ model: "none", changed: false, reason: "timeout" }] };
    render(<EventTimeline event={ev} waves={null} wavesStatus="loading" stations={hello.stations} />);
    const ai = screen.getByTestId("timeline-ai");
    expect(ai).toHaveTextContent(/no estimate/i);
    expect(ai).toHaveTextContent(/timed out/i);
    expect(ai).not.toHaveTextContent(/MMI/);
  });
});

describe("Event review screen", () => {
  const WAVES = { event_id: stopEvent.id, corpus_id: stopEvent.corpus_id, origin_time: "2019-07-06T03:19:53.040Z", mag: 7.1, site: "Ridgecrest", data_centre: "SCEDC", stations: [{ station: "CI.SRT", net: "CI", sta: "SRT", dist_km: 24.1, source_url: "https://service.scedc.caltech.edu/fdsnws/dataselect/1/query?net=CI&sta=SRT", licence: "SCSN, doi:10.7914/SN/CI", missing: true as const }] };

  it("renders an escalated stop: header citation, commands with honest states, replay action", async () => {
    const { cmd } = withStore(live({ events: [stopEvent], corpus: [{ id: stopEvent.corpus_id!, stations: [] }] }), <EventReviewScreen id={stopEvent.id} />, (p) => (p.endsWith("/waves") ? WAVES : undefined));
    expect(await screen.findByText(/SCSN, doi:10\.7914\/SN\/CI/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /FDSN/i })).toHaveAttribute("href", WAVES.stations[0].source_url);
    expect(screen.getByTestId("event-level")).toHaveTextContent(/stop/i);
    expect(screen.getAllByText(/escalated by AI/i).length).toBeGreaterThan(0);
    expect(screen.getByTestId("cmd-D-CEN")).toHaveTextContent(/protection degraded/i);
    expect(screen.getByTestId("cmd-T1")).toHaveTextContent(/confirmed/i);
    fireEvent.click(screen.getByRole("button", { name: /replay this event/i }));
    // M3: the first press only asks; the confirm sends
    expect(cmd).not.toHaveBeenCalledWith("replay", expect.anything());
    fireEvent.click(within(screen.getByTestId("replay-event-confirm")).getByRole("button", { name: "Replay" }));
    await waitFor(() => expect(cmd).toHaveBeenCalledWith("replay", [stopEvent.corpus_id]));
  });

  it("renders a no-decision event without inventing a decision, commands or a forecast", async () => {
    const quiet: StoredEvent = { id: "ev-2", source: "replay", corpus_id: "tel-1", started_at: 1, picks: [{ station: "CI.SRT", t: T(0) }], forecast: [], commands: [], final_level: 0, escalated_by_ai: false };
    withStore(live({ events: [quiet], corpus: [{ id: "tel-1", stations: [] }] }), <EventReviewScreen id="ev-2" />, (p) => (p.endsWith("/waves") ? { event_id: "ev-2", corpus_id: "tel-1", stations: [] } : undefined));
    expect(await screen.findByTestId("event-level")).toHaveTextContent(/no action/i);
    expect(within(screen.getByTestId("no-decision")).getByText(/made no decision/i)).toBeInTheDocument();
    // the sequence sentence says it too, with why (ruling 13)
    expect(screen.getByTestId("event-sequence")).toHaveTextContent(/no decision/i);
    expect(screen.getByText(/nothing was commanded/i)).toBeInTheDocument();
    expect(screen.getByText(/no forecast reported/i)).toBeInTheDocument();
    expect(screen.queryByTestId("mark-decision")).toBeNull();
    expect(screen.getByRole("button", { name: /replay this event/i })).toBeEnabled();
    expect(screen.getByText(/without a decision there is nothing to time/i)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /process restarts · this session/i })).toBeInTheDocument();
  });

  it("says a decided event's budget is missing, not that there was no decision", async () => {
    const nobudget: StoredEvent = { ...stopEvent, id: "ev-nb", budget: undefined };
    withStore(live({ events: [nobudget], corpus: [{ id: stopEvent.corpus_id!, stations: [] }] }), <EventReviewScreen id="ev-nb" />, () => undefined);
    expect(await screen.findByText(/decided, but the target sent no complete budget/i)).toBeInTheDocument();
    expect(screen.queryByText(/without a decision/i)).toBeNull();
  });

  it("disables replay with the reason while a replay runs", async () => {
    withStore(live({ events: [stopEvent], live: { phase: "running", corpus_id: "x", triggers: [], commands: {} } }), <EventReviewScreen id={stopEvent.id} />, (p) => (p.endsWith("/waves") ? WAVES : undefined));
    expect(await screen.findByRole("button", { name: /replay this event/i })).toBeDisabled();
    expect(screen.getByText(/a replay is running/i)).toBeInTheDocument();
  });

  it("shows not found for an unknown event", async () => {
    withStore(live({ events: [] }), <EventReviewScreen id="ev-nope" />, () => undefined);
    expect(await screen.findByText(/event not found/i)).toBeInTheDocument();
  });

  it("shows an error with a retry when the bridge fails", async () => {
    const store = new TestStore({ bridgePort: 4311 });
    store.state = live({ events: [] });
    const gj = vi.spyOn(store, "getJson").mockResolvedValue({ ok: false, status: 500, error: "HTTP 500" });
    render(
      <ConsoleProvider config={cfg} store={store}>
        <EventReviewScreen id="ev-x" />
      </ConsoleProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn.t load/i);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });
    expect(gj.mock.calls.filter(([p]) => p === "/api/events/ev-x").length).toBe(2);
  });
});
