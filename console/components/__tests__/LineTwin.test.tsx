import { describe, it, expect } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { LineTwin } from "../LineTwin";
import { initialState, reduce, type ConsoleState } from "@/lib/ws";
import type { Hello, StateLine } from "@/lib/types";

const line = {
  name: "Line 1",
  stations: [
    { id: "HBR", name: "Harbour", km: 0 },
    { id: "CEN", name: "Central", km: 4 },
    { id: "APR", name: "Airport Rd", km: 8 },
  ],
};
const hello: Hello = {
  type: "hello", seq: 0, t: "1", version: 1, boot_id: "b1", mode: "dense", stations: [],
  assets: [
    { id: "T1", kind: "train", station: "HBR" },
    { id: "E-CEN", kind: "elevator", station: "CEN" },
    { id: "X-CEN", kind: "escalator", station: "CEN" },
    { id: "D-CEN", kind: "doors", station: "CEN" },
    { id: "E-APR", kind: "elevator", station: "APR" },
  ],
  line,
};
const state: StateLine = {
  type: "state", seq: 1, t: "2", level: 0, detecting: false, stations: [],
  assets: [
    { id: "T1", state: "running", speed_kmh: 80, pos_km: 2, dir: 1 },
    { id: "E-CEN", state: "in_service", floor: 1 },
    { id: "X-CEN", state: "running" },
    { id: "D-CEN", state: "normal" },
    { id: "E-APR", state: "in_service", floor: 0 },
  ],
};

const assetsOf = (s: ConsoleState) => s.assetOrder.map((id) => s.assets[id]);

describe("LineTwin", () => {
  it("updates a train chip's speed label from an asset message", () => {
    let s = reduce(initialState, { type: "msg", msg: { kind: "state", state, hello }, now: 1 });
    const { rerender } = render(<LineTwin line={line} assets={assetsOf(s)} />);
    const chip = screen.getByTestId("train-T1");
    expect(within(chip).getByText("80 km/h")).toBeInTheDocument();

    s = reduce(s, { type: "msg", now: 2, msg: { kind: "line", line: { type: "asset", seq: 2, t: "3", asset: "T1", state: "braking", speed_kmh: 42, t_cmd: "3" } } });
    rerender(<LineTwin line={line} assets={assetsOf(s)} />);
    expect(within(screen.getByTestId("train-T1")).getByText("42 km/h")).toBeInTheDocument();
    expect(screen.getByTestId("train-T1")).toHaveAttribute("data-status", "decision");
  });

  it("collapses a normal asset to a quiet glyph (label for assistive tech only) and gives abnormal ones icon + text", () => {
    const s = reduce(initialState, { type: "msg", msg: { kind: "state", state, hello }, now: 1 });
    const cases: [string, string, string][] = [
      ["in_service", "normal", "In service"],
      ["parking", "decision", "Parking"],
      ["parked", "safe", "Parked · open"],
      ["fault", "fault", "Fault"],
    ];
    for (const [st, status, label] of cases) {
      const assets = assetsOf(s).map((a) => (a.id === "E-CEN" ? { ...a, state: st } : a));
      const { unmount } = render(<LineTwin line={line} assets={assets} />);
      const glyph = screen.getByTestId("asset-E-CEN");
      expect(glyph).toHaveAttribute("data-status", status);
      expect(glyph.querySelector("svg")).not.toBeNull();
      if (status === "normal") expect(glyph).toHaveTextContent(label);
      else expect(within(glyph).getByText(label)).toBeInTheDocument();
      unmount();
    }
  });

  it("labels every station by name and code", () => {
    const s = reduce(initialState, { type: "msg", msg: { kind: "state", state, hello }, now: 1 });
    render(<LineTwin line={line} assets={assetsOf(s)} />);
    for (const st of line.stations) {
      const node = screen.getByTestId(`station-${st.id}`);
      expect(within(node).getByText(st.name)).toBeInTheDocument();
      expect(within(node).getByText(st.id)).toBeInTheDocument();
    }
  });
});
