import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ConsoleProvider } from "../ConsoleProvider";
import { TimingScreen, LICENCE_COPY } from "../screens/TimingScreen";
import { ReplayPicker } from "../ReplayPicker";
import { AssetTable } from "../AssetTable";
import ConsoleError from "@/app/(console)/error";
import { ConsoleStore, initialState, type ConsoleState } from "@/lib/ws";
import type { Hello } from "@/lib/types";

class TestStore extends ConsoleStore {
  start() {}
  dispose() {}
}
const cfg = { bridgePort: 4311, consoleKey: "k", statusdAddr: "127.0.0.1:5544" };
const hello = (source?: string): Hello => ({ type: "hello", seq: 0, t: "1", version: 1, boot_id: "b", ...(source ? { source } : {}) }) as Hello;
const live = (extra: Partial<ConsoleState>): ConsoleState => ({
  ...initialState,
  bridge: "open",
  conn: { status: "connected", addr: "127.0.0.1:5544" } as ConsoleState["conn"],
  hello: hello(),
  everConnected: true,
  eventsLoaded: true,
  corpusLoaded: true,
  ...extra,
});
function renderTiming(state: ConsoleState) {
  const store = new TestStore({ bridgePort: 4311, consoleKey: "k" });
  store.state = state;
  const retry = vi.spyOn(store, "retryHistory").mockImplementation(() => {});
  render(
    <ConsoleProvider config={cfg} store={store}>
      <TimingScreen />
    </ConsoleProvider>,
  );
  return { store, retry };
}

describe("Timing screen", () => {
  it("shows the licence copy verbatim for real data", () => {
    renderTiming(live({}));
    expect(screen.getByText(LICENCE_COPY)).toBeInTheDocument();
  });

  it("shows the fixture label instead of 'Measured on our software in QEMU' for dev-fixture data", () => {
    renderTiming(live({ hello: hello("dev-fixture") }));
    expect(screen.queryByText(/Measured on our software in QEMU/)).toBeNull();
    expect(screen.getByTestId("timing-subtitle")).toHaveTextContent(/dev fixture/i);
    expect(screen.getByTestId("timing-subtitle")).toHaveTextContent(/not measured on QNX/i);
  });

  it("renders an error with a retry instead of a skeleton when history fails to load", () => {
    const { retry } = renderTiming(live({ eventsError: "HTTP 500" }));
    expect(screen.queryByLabelText("Loading timings")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/couldn.t load/i);
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("ReplayPicker", () => {
  it("shows the corpus error with a retry instead of 'Loading the corpus…' forever", () => {
    const onRetry = vi.fn();
    render(<ReplayPicker corpus={[]} loaded error="HTTP 500" onRetry={onRetry} onReplay={async () => ({ ok: true, status: 200 })} />);
    fireEvent.click(screen.getByRole("button", { name: /replay event/i }));
    expect(screen.queryByText(/Loading the corpus/)).toBeNull();
    expect(screen.getByText(/couldn.t load the recordings/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("AssetTable", () => {
  it("does not throw on non-decimal command times", () => {
    const assets = [
      { id: "T1", kind: "train" as const, state: "braking", at: 0 },
      { id: "T2", kind: "train" as const, state: "braking", at: 0 },
    ];
    expect(() =>
      render(<AssetTable assets={assets} stationNames={{}} live={{ phase: "running", triggers: [], commands: { T1: { t_cmd: "abc" }, T2: { t_cmd: "1765200000000000000" } } }} />),
    ).not.toThrow();
  });
});

describe("console error boundary", () => {
  it("explains the failure and offers a retry", () => {
    const retry = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ConsoleError error={new Error("boom")} retry={retry} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/this screen hit an error/i);
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
