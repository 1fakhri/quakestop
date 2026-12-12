import { describe, it, expect, beforeEach } from "vitest";
import { Store } from "../db.ts";

const ev = (id: string, extra: object = {}): any => ({ id, source: "replay", started_at: 1, ...extra });

describe("Store", () => {
  let s: Store;
  beforeEach(() => {
    s = new Store(":memory:");
  });

  it("upserts events by id: same id stored once, latest wins", () => {
    expect(s.upsertEvent(ev("a"))).toBe("inserted");
    expect(s.upsertEvent(ev("a"))).toBe("unchanged");
    expect(s.upsertEvent(ev("a", { vote: 2 }))).toBe("updated");
    expect(s.listEvents()).toHaveLength(1);
    expect((s.getEvent("a") as any).vote).toBe(2);
  });
  it("returns undefined for unknown event / run", () => {
    expect(s.getEvent("nope")).toBeUndefined();
    expect(s.getRun("nope")).toBeUndefined();
  });
  it("rejects events without a string id", () => {
    expect(() => s.upsertEvent({} as any)).toThrow();
    expect(() => s.upsertEvent({ id: 5 } as any)).toThrow();
  });
  it("lists events newest first by started_at and honours limit", () => {
    s.upsertEvent(ev("old", { started_at: 1 }));
    s.upsertEvent(ev("new", { started_at: 9 }));
    expect(s.listEvents().map((e: any) => e.id)).toEqual(["new", "old"]);
    expect(s.listEvents(1)).toHaveLength(1);
  });
  it("counts every stored event, and the dev-fixture ones apart (Events: the true count, not the list's limit)", () => {
    for (let i = 0; i < 390; i++) s.upsertEvent(ev(`e${i}`, { started_at: i }));
    s.upsertEvent(ev("d1", { dev_fixture: true }));
    s.upsertEvent(ev("d2", { dev_fixture: true }));
    expect(s.listEvents()).toHaveLength(200);
    expect(s.countEvents()).toEqual({ total: 392, dev_fixture: 2 });
    expect(new Store(":memory:").countEvents()).toEqual({ total: 0, dev_fixture: 0 });
  });
  it("pages events newest first with an offset (Events: Show older)", () => {
    for (let i = 0; i < 5; i++) s.upsertEvent(ev(`e${i}`, { started_at: i }));
    expect(s.listEvents(2).map((e: any) => e.id)).toEqual(["e4", "e3"]);
    expect(s.listEvents(2, 2).map((e: any) => e.id)).toEqual(["e2", "e1"]);
    expect(s.listEvents(2, 4).map((e: any) => e.id)).toEqual(["e0"]);
    expect(s.listEvents(2, 9)).toEqual([]);
  });
  it("stores and updates runs, keeping settings_hash", () => {
    const run = { id: "r1", settings_hash: "h", started_at: 5, results: [], summary: {} };
    s.saveRun(run as any);
    s.saveRun({ ...run, summary: { x: 1 } } as any);
    expect(s.listRuns()).toHaveLength(1);
    expect((s.getRun("r1") as any).summary).toEqual({ x: 1 });
    expect(s.runSettingsHash("r1")).toBe("h");
  });
  it("uses parameterised SQL (hostile ids are just strings)", () => {
    s.upsertEvent(ev("x'; DROP TABLE events;--"));
    expect(s.listEvents()).toHaveLength(1);
  });
});
