// Security gate 1, console side: the launch-link session (M1), confirm steps and hash-opened pickers (M3).
import { afterEach, describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConsoleStore, takeLaunchSecret } from "@/lib/ws";
import { ReplayPicker } from "../ReplayPicker";
import { SettingsForm } from "../SettingsForm";
import { ConsoleProvider } from "../ConsoleProvider";
import { Shell } from "../Shell";
import type { ProcessLine, SettingsInfo } from "@/lib/types";
import { initialState, type ConsoleState } from "@/lib/ws";
import { systemOf } from "@/lib/derive";
import { procRow } from "@/lib/drills";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/line" }));

const SECRET = "ab".repeat(32);
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function stubFetch(handler: (url: string, init?: RequestInit) => { status: number; body?: unknown }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
  }));
  return calls;
}

describe("M1 · the launch link", () => {
  it("reads #k=<secret> once and removes it from the address bar", () => {
    history.replaceState(null, "", `/line#k=${SECRET}`);
    expect(takeLaunchSecret()).toBe(SECRET);
    expect(window.location.hash).toBe("");
    expect(takeLaunchSecret()).toBeUndefined();
  });

  it("exchanges the secret at POST /api/session with credentials, never as a header or in the socket URL", async () => {
    history.replaceState(null, "", `/line#k=${SECRET}`);
    const calls = stubFetch((url, init) => (url.endsWith("/api/session") && init?.method === "POST" ? { status: 200 } : { status: 401 }));
    const store = new ConsoleStore({ bridgePort: 4311 });
    store.start();
    await waitFor(() => expect(store.state.session).not.toBe("checking"));
    const post = calls.find((c) => c.init?.method === "POST")!;
    expect(post.url).toBe("http://localhost:4311/api/session"); // the page's own host (jsdom: localhost), so the cookie is same-site
    expect(post.init?.credentials).toBe("include");
    expect(JSON.parse(String(post.init?.body))).toEqual({ secret: SECRET });
    expect(calls.every((c) => !JSON.stringify(c.init?.headers ?? {}).includes(SECRET))).toBe(true);
    store.dispose();
  });

  it("no link and no session: 'needs_link'; a refused link: 'link_used'", async () => {
    stubFetch(() => ({ status: 401 }));
    const a = new ConsoleStore({ bridgePort: 4311 });
    a.start();
    await waitFor(() => expect(a.state.session).toBe("needs_link"));
    a.dispose();
    history.replaceState(null, "", `/line#k=${SECRET}`);
    const b = new ConsoleStore({ bridgePort: 4311 });
    b.start();
    await waitFor(() => expect(b.state.session).toBe("link_used"));
    b.dispose();
  });

  it("a used link in a tab that already holds a session keeps working (the cookie wins)", async () => {
    history.replaceState(null, "", `/line#k=${SECRET}`);
    stubFetch((url, init) => (init?.method === "POST" ? { status: 401 } : { status: 200 }));
    vi.stubGlobal("WebSocket", class { close() {} } as unknown as typeof WebSocket);
    const store = new ConsoleStore({ bridgePort: 4311 });
    store.start();
    await waitFor(() => expect(store.state.session).toBe("ok"));
    store.dispose();
  });

  it("the shell shows only the launch-link screen without a session", () => {
    const store = new (class extends ConsoleStore {
      start() {}
      dispose() {}
    })({ bridgePort: 4311 });
    store.state = { ...store.state, session: "needs_link" };
    render(
      <ConsoleProvider config={{ bridgePort: 4311, statusdAddr: "127.0.0.1:5544" }} store={store}>
        <Shell>
          <p>secret screen</p>
        </Shell>
      </ConsoleProvider>,
    );
    expect(screen.getByTestId("session-gate")).toHaveTextContent("Open the link printed by run-quakestop.sh");
    expect(screen.queryByText("secret screen")).toBeNull();
  });
});

describe("M3 · confirm steps", () => {
  const corpus = [{ id: "hero-ridgecrest-38457511", mag: 7.1, site: "Ridgecrest", origin_time: "2019-07-06T03:19:53Z", stations: [], duration_s: 150 }];

  it("#replay opens the picker but arms nothing; a pick asks first, only Replay sends", async () => {
    history.replaceState(null, "", "/line#replay");
    const onReplay = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    render(<ReplayPicker corpus={corpus} loaded onReplay={onReplay} />);
    expect(await screen.findByText("Replay a recorded earthquake")).toBeInTheDocument();
    expect(window.location.hash).toBe("");
    expect(onReplay).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /M7\.1 Ridgecrest/ }));
    expect(onReplay).not.toHaveBeenCalled();
    const confirm = screen.getByTestId("replay-confirm");
    expect(confirm).toHaveTextContent("Replay M7.1 Ridgecrest · 2019-07-06 on the target?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("replay-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /M7\.1 Ridgecrest/ }));
    fireEvent.click(within(screen.getByTestId("replay-confirm")).getByRole("button", { name: "Replay" }));
    await waitFor(() => expect(onReplay).toHaveBeenCalledWith("hero-ridgecrest-38457511"));
  });

  it("Save and apply asks before anything is sent", () => {
    const ACTIVE = { sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true };
    const info: SettingsInfo = { values: ACTIVE, rev: 3, hash: "a".repeat(64), n: 1 };
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    render(<SettingsForm info={info} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: /save and apply/i }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId("settings-confirm")).toHaveTextContent("Apply this change to the detector on the target?");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onSave).toHaveBeenCalledWith({ trigger_ratio: 6 });
  });

  it("deferred_rev: saved as revision N, the active one named (N19), then Applied when the plain line arrives", async () => {
    const ACTIVE = { sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true };
    const onSave = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const base: SettingsInfo = { values: ACTIVE, rev: 3, hash: "a".repeat(64), n: 1 };
    const { rerender } = render(<SettingsForm info={base} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: /save and apply/i }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await screen.findByText(/waiting for the detector/i);
    // the detector holds revision 4 while an event is open: the old values, with deferred_rev
    rerender(<SettingsForm info={{ ...base, n: 2, deferredRev: 4 }} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    // N19: which revision is saved and which stays active; the field reads "pending 6 · active 5", never "was 5"
    const held = await screen.findByTestId("settings-deferred");
    expect(held).toHaveTextContent("Saved as revision 4 · waits for the open event to close. Revision 3 stays active until then.");
    expect(held).toHaveTextContent("this console has not received it yet");
    expect(screen.getByText(/^pending/).closest("span")).toHaveTextContent("pending 6 · active 5");
    expect(screen.queryByTestId("settings-applied")).toBeNull();
    // the event closes: a plain settings line with settings_rev 4
    rerender(<SettingsForm info={{ values: { ...ACTIVE, trigger_ratio: 6 }, rev: 4, hash: "b".repeat(64), n: 3 }} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    expect(await screen.findByTestId("settings-applied")).toHaveTextContent("Applied · revision 4");
  });

  it("the settings form enforces the H2b ranges inline", () => {
    const ACTIVE = { sta_s: 0.2, lta_s: 10, trigger_ratio: 5, detrig_ratio: 2, vote_k: 2, vote_window_s: 3, mmi_slow: 3, mmi_stop: 4, event_close_s: 20, spike_veto: false, glitch_veto: true };
    const onSave = vi.fn();
    render(<SettingsForm info={{ values: ACTIVE, rev: 3, hash: "a".repeat(64), n: 1 }} stations={3} onSave={onSave} onValidate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/stop the line at mmi/i), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText(/^trigger ratio/i), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: /save and apply/i }));
    expect(screen.getByText("Must be between 4 and 7.")).toBeInTheDocument();
    expect(screen.getByText("Must be between 2 and 10.")).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});

describe("M4 · a stalled asset controller", () => {
  it("is a fault, like dead, and counts in the global Fault pill", () => {
    const p: ProcessLine = { type: "process", seq: 1, t: "1", name: "asset-T1", pid: 7, prio: 65, policy: "FIFO", state: "stalled", restarts: 0 };
    expect(procRow(p)).toMatchObject({ kind: "fault", label: "Stalled · silent over 1 s" });
    const s: ConsoleState = {
      ...initialState, bridge: "open", conn: { status: "connected" }, everConnected: true,
      hello: { type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", mode: "dense", stations: [], assets: [] },
      processes: { "asset-T1": p },
    };
    expect(systemOf(s)).toMatchObject({ kind: "fault", label: "Fault · 1 process", href: "/processes" });
  });
});
