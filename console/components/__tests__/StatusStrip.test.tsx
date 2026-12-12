import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { StatusStrip } from "../StatusStrip";
import { fmtClock } from "@/lib/format";

const NOW = Date.UTC(2026, 11, 7, 14, 2, 40);
const LAST = NOW - 9_000;

describe("StatusStrip", () => {
  it("says 'Not monitoring: target lost <time> · retrying' when the connection is lost", () => {
    render(
      <StatusStrip system="unknown" systemLabel="Unknown · last known: safe state" mode="dense" now={NOW}
        target={{ addr: "127.0.0.1:5544", status: "disconnected", retryAt: NOW + 3000, lastDataAt: LAST }} />,
    );
    expect(screen.getByTestId("lost")).toHaveTextContent(`Not monitoring: target lost ${fmtClock(LAST)} · retrying in 3 s`);
    expect(screen.getByTestId("strip")).toHaveAttribute("data-conn", "lost");
    // the connection indicator is a status region; on phones it reads "Lost"
    expect(screen.getByTestId("target")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("target")).toHaveTextContent("Lost");
  });

  it("shows host:port, lag and 'up 1 m' when connected, and no disconnect message", () => {
    render(
      <StatusStrip system="normal" mode="dense" now={NOW}
        target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 12, connectedAt: NOW - 65_000 }} />,
    );
    expect(screen.getByText("127.0.0.1:5544")).toBeInTheDocument();
    expect(screen.getByText("12 ms")).toBeInTheDocument();
    expect(screen.getByTestId("uptime")).toHaveTextContent("up1 m");
    expect(screen.queryByText(/not monitoring/i)).toBeNull();
    expect(screen.getByTestId("strip")).toHaveAttribute("data-conn", "ok");
    expect(screen.getByTestId("target")).toHaveTextContent("QNX");
  });

  it("reads a lag under a millisecond as \"<1 ms\", not \"0 ms\" (UI review 3, B1 note)", () => {
    render(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 0.4, connectedAt: NOW - 65_000 }} />);
    expect(screen.getByTestId("lag")).toHaveTextContent("<1 ms");
    expect(screen.getByTestId("target").getAttribute("aria-label")).toMatch(/lag under 1 ms/);
  });

  it("explains lag as delay over the link's fastest, and names the target clock's offset from the host (defect 1)", () => {
    render(
      <StatusStrip system="normal" mode="dense" now={NOW}
        target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 2.6, clockOffsetMs: 171_998.7, connectedAt: NOW - 65_000 }} />,
    );
    expect(screen.getByText("3 ms")).toBeInTheDocument();
    const lag = screen.getByTestId("lag");
    expect(lag.getAttribute("title")).toMatch(/fastest/);
    expect(lag.getAttribute("title")).toMatch(/target clock is 172\.0 s behind this host/);
    expect(screen.getByTestId("target").getAttribute("aria-label")).toMatch(/lag 3 ms/);
  });

  it("counts a silent link as lag: no state line for 3 s reads about 3 s, not the last line's 2 ms", () => {
    // statusd sends a state line every 100 ms; a stalled link delivers nothing, so the bridge has no late line to
    // measure (live re-capture follow-up: a real stall must still show as lag)
    render(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 2, stateAt: NOW - 3_000, connectedAt: NOW - 65_000 }} />);
    expect(screen.getByTestId("lag")).toHaveTextContent("2.9 s");
    expect(screen.getByTestId("target").getAttribute("aria-label")).toMatch(/lag 2\.9 s/);
  });

  it("does not count the normal gap between state lines (or a strip clock that ticks once a second) as lag", () => {
    const { rerender } = render(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 2, stateAt: NOW - 900 }} />);
    expect(screen.getByTestId("lag")).toHaveTextContent(/^lag2 ms$/);
    // the strip's clock ticks at 1 Hz, so it can be older than the latest line
    rerender(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 2, stateAt: NOW + 700 }} />);
    expect(screen.getByTestId("lag")).toHaveTextContent(/^lag2 ms$/);
  });

  it("reads a lag of a second or more in seconds", () => {
    render(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 1_250 }} />);
    expect(screen.getByTestId("lag")).toHaveTextContent("1.3 s");
  });

  it("hides uptime until the first heartbeat", () => {
    render(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 12 }} />);
    expect(screen.queryByTestId("uptime")).toBeNull();
  });

  it("labels an abnormal system state with icon and text; the normal state is text only", () => {
    const { rerender } = render(<StatusStrip system="decision" systemLabel="Decision · stop" mode="dense" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected" }} />);
    const pill = screen.getByTestId("system-pill");
    expect(pill).toHaveTextContent("Decision · stop");
    expect(pill.querySelector("svg")).not.toBeNull();
    rerender(<StatusStrip system="normal" systemLabel="Normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected" }} />);
    expect(screen.getByTestId("system-pill").querySelector("svg")).toBeNull();
  });

  it("shows the dev fixture chip only for a dev-fixture source", () => {
    const { rerender } = render(<StatusStrip system="normal" now={NOW} devFixture target={{ addr: "127.0.0.1:5544", status: "connected" }} />);
    expect(screen.getByText("Dev fixture · not from QNX")).toBeInTheDocument();
    // phones keep the honesty part too, not just "Dev fixture"
    expect(screen.getByText("Fixture · not QNX")).toBeInTheDocument();
    rerender(<StatusStrip system="normal" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected" }} />);
    expect(screen.queryByText("Dev fixture · not from QNX")).toBeNull();
    expect(screen.queryByText("Fixture · not QNX")).toBeNull();
  });
});
