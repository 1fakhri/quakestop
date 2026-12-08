import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { StatusStrip } from "../StatusStrip";
import { fmtClock } from "@/lib/format";

const NOW = Date.UTC(2026, 11, 7, 14, 2, 40);
const LAST = NOW - 9_000;

describe("StatusStrip", () => {
  it("shows 'Target disconnected · retrying' with the last-known timestamp when the connection is lost", () => {
    render(
      <StatusStrip system="normal" mode="dense" now={NOW}
        target={{ addr: "127.0.0.1:5544", status: "disconnected", retryAt: NOW + 3000, lastDataAt: LAST }} />,
    );
    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent("Target disconnected · retrying in 3 s");
    expect(banner).toHaveTextContent(`Last data ${fmtClock(LAST)}`);
    expect(screen.getByTestId("strip")).toHaveAttribute("data-conn", "lost");
  });

  it("shows host:port, lag and uptime when connected, and no disconnect message", () => {
    render(
      <StatusStrip system="normal" mode="dense" now={NOW}
        target={{ addr: "127.0.0.1:5544", status: "connected", lagMs: 12, connectedAt: NOW - 65_000 }} />,
    );
    expect(screen.getByText("127.0.0.1:5544")).toBeInTheDocument();
    expect(screen.getByText("12 ms")).toBeInTheDocument();
    expect(screen.getByText("1 m 05 s")).toBeInTheDocument();
    expect(screen.queryByText(/disconnected/i)).toBeNull();
    expect(screen.getByTestId("strip")).toHaveAttribute("data-conn", "ok");
  });

  it("labels the system state with icon and text", () => {
    render(<StatusStrip system="decision" mode="dense" now={NOW} target={{ addr: "127.0.0.1:5544", status: "connected" }} />);
    const pill = screen.getByTestId("system-pill");
    expect(pill).toHaveTextContent("Decision");
    expect(pill.querySelector("svg")).not.toBeNull();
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
