import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCommand, validateStatusdCommand, MAX_LINE, SETTINGS_SCHEMA } from "../validate.ts";
import { runValidation, settingsHash } from "../runner.ts";
import { StatusdClient } from "../statusd-client.ts";
import { Store } from "../db.ts";
import { startFake, type FakeStatusd, type Script } from "./fake-statusd.ts";

describe("validateCommand", () => {
  const ok = (c: string, a: unknown[]) => validateCommand(c, a).ok;
  it("accepts the allow-list", () => {
    expect(ok("replay", ["hero-napa-72282711"])).toBe(true);
    expect(ok("drill", ["cpu_hog"])).toBe(true);
    expect(ok("drill", ["all"])).toBe(true);
    expect(ok("validate", ["validation"])).toBe(true);
    expect(ok("stop", [])).toBe(true);
    expect(ok("settings", [{ vote_k: 2 }])).toBe(true);
  });
  it("rejects unknown commands with E_CMD", () => {
    expect(validateCommand("rm", [])).toEqual({ ok: false, error: "E_CMD" });
    expect(validateCommand("REPLAY", ["a"])).toEqual({ ok: false, error: "E_CMD" });
    expect(validateCommand(5 as any, [])).toEqual({ ok: false, error: "E_CMD" });
  });
  it("rejects bad ids exactly (no sanitising)", () => {
    for (const bad of ["", "A", "a b", "a/b", "../x", "a\n", "x".repeat(65), " a", "é"])
      expect(validateCommand("replay", [bad])).toEqual({ ok: false, error: "E_ARG" });
    expect(ok("replay", ["x".repeat(64)])).toBe(true);
    expect(ok("replay", [])).toBe(false);
    expect(ok("replay", ["a", "b"])).toBe(false);
    expect(ok("replay", [5])).toBe(false);
  });
  it("drills come from an enum", () => {
    expect(ok("drill", ["format_c"])).toBe(false);
    expect(ok("drill", [])).toBe(false);
  });
  it("stop takes no args", () => {
    expect(ok("stop", ["x"])).toBe(false);
  });
  it("args must be an array", () => {
    expect(validateCommand("stop", "x" as any)).toEqual({ ok: false, error: "E_ARG" });
    expect(validateCommand("stop", undefined as any)).toEqual({ ok: false, error: "E_ARG" });
  });
  it("settings: object with numeric ranges, rejects NaN/strings/arrays/huge", () => {
    expect(ok("settings", [{}])).toBe(false);
    expect(ok("settings", [[1]])).toBe(false);
    expect(ok("settings", [{ vote_k: "2" }])).toBe(false);
    expect(ok("settings", [{ vote_k: Number.NaN }])).toBe(false);
    expect(ok("settings", [{ vote_k: 1e12 }])).toBe(false);
    expect(ok("settings", [{ "bad key!": 1 }])).toBe(false);
    expect(ok("settings", [{ vote_k: 1 }, { vote_k: 2 }])).toBe(false);
  });
  it("reset takes no args; a forced reset is refused as target-local (H2a)", () => {
    expect(ok("reset", [])).toBe(true);
    expect(validateCommand("reset", ["force"])).toEqual({ ok: false, error: "E_ARG", detail: "force reset is target-local (qsctl)" });
    expect(ok("reset", ["FORCE"])).toBe(false);
    expect(ok("reset", ["force", "force"])).toBe(false);
    expect(ok("reset", [1])).toBe(false);
  });
  it("validate is the bridge's: never forwarded to statusd", () => {
    expect(validateStatusdCommand("validate", ["validation"])).toEqual({ ok: false, error: "E_CMD" });
    expect(validateStatusdCommand("reset", ["force"]).ok).toBe(false);
    expect(validateStatusdCommand("reset", []).ok).toBe(true);
    expect(validateStatusdCommand("replay", ["a"]).ok).toBe(true);
  });
  it("settings: statusd's keys with the detector's ranges, nothing else", () => {
    expect(Object.keys(SETTINGS_SCHEMA).sort()).toEqual(
      ["detrig_ratio", "event_close_s", "glitch_veto", "lta_s", "mmi_slow", "mmi_stop", "spike_veto", "sta_s", "trigger_ratio", "vote_k", "vote_window_s"],
    );
    const edges: [string, number, number][] = [
      ["sta_s", 0.05, 2], ["lta_s", 2, 120], ["trigger_ratio", 2, 10], ["detrig_ratio", 1, 10], ["vote_k", 1, 32],
      ["vote_window_s", 0.5, 30], ["mmi_slow", 3, 6], ["mmi_stop", 4, 7], ["event_close_s", 5, 600],
    ];
    for (const [k, lo, hi] of edges) {
      expect(ok("settings", [{ [k]: lo }])).toBe(true);
      expect(ok("settings", [{ [k]: hi }])).toBe(true);
      expect(ok("settings", [{ [k]: lo - 0.01 }])).toBe(false);
      expect(ok("settings", [{ [k]: hi + 0.01 }])).toBe(false);
    }
    expect(ok("settings", [{ vote_k: 2.5 }])).toBe(false);
    for (const k of ["spike_veto", "glitch_veto"]) {
      expect(ok("settings", [{ [k]: true }])).toBe(true);
      expect(ok("settings", [{ [k]: 0 }])).toBe(true);
      expect(ok("settings", [{ [k]: 2 }])).toBe(false);
      expect(ok("settings", [{ [k]: "true" }])).toBe(false);
    }
    expect(ok("settings", [{ mode: 1 }])).toBe(false);               // not a setting
    expect(ok("settings", [{ trig_ratio: 5 }])).toBe(false);         // the conf key, not the wire key
    expect(ok("settings", [{ vote_k: 2, sta_s: 0.2, lta_s: 10, trigger_ratio: 5, mmi_stop: 4 }])).toBe(true);
  });
  it("H2b: no setting can disable or force a stop", () => {
    expect(ok("settings", [{ mmi_stop: 12 }])).toBe(false);      // would disable stops
    expect(ok("settings", [{ mmi_stop: 1 }])).toBe(false);       // would force them
    expect(ok("settings", [{ trigger_ratio: 50 }])).toBe(false);
    expect(ok("settings", [{ trigger_ratio: 1.5 }])).toBe(false);
    expect(ok("settings", [{ mmi_slow: 7 }])).toBe(false);
    // cross-key rules a patch carries both sides of
    expect(ok("settings", [{ mmi_slow: 5, mmi_stop: 5 }])).toBe(false); // stop must be above slow
    expect(ok("settings", [{ mmi_slow: 4.5, mmi_stop: 5 }])).toBe(true);
    expect(ok("settings", [{ trigger_ratio: 4, detrig_ratio: 4 }])).toBe(false);
    expect(ok("settings", [{ trigger_ratio: 4, detrig_ratio: 2 }])).toBe(true);
    expect(ok("settings", [{ sta_s: 1, lta_s: 4 }])).toBe(false);
  });
  it("rejects oversized serialised lines with E_SIZE", () => {
    expect(validateCommand("settings", [{ k: 1 }], "x".repeat(MAX_LINE + 1))).toEqual({ ok: false, error: "E_SIZE" });
  });
});

// ---- runner -------------------------------------------------------------
const token = randomBytes(32).toString("hex");
let fake: FakeStatusd | undefined;
let client: StatusdClient | undefined;
afterEach(async () => {
  client?.stop();
  await fake?.close();
  fake = client = undefined;
});

function corpus(events: { id: string; expected: string }[]) {
  const dir = mkdtempSync(join(tmpdir(), "qs-corpus-"));
  mkdirSync(join(dir, "sets"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "sets", "t.json"), JSON.stringify({ set_id: "t", events: events.map((e) => ({ event_id: e.id })) }));
  writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify({ set_id: "t", events: events.map((e) => ({ event_id: e.id, expected: e.expected })) }));
  return dir;
}

async function setup(scripts: Record<string, Script>, settings?: unknown) {
  fake = await startFake({ token, replays: scripts, settings });
  client = new StatusdClient({ addr: `127.0.0.1:${fake.port}`, token, backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });
  client.start();
  const t0 = Date.now();
  while (!client.connected) {
    if (Date.now() - t0 > 3000) throw new Error("not connected");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("runValidation", () => {
  it("counts correct stops, correct no-stops, false stops, misses and timeouts exactly", async () => {
    const evs = [
      { id: "s-ok", expected: "stop" },
      { id: "s-ok2", expected: "stop" },
      { id: "n-ok", expected: "no_stop" },
      { id: "n-fs", expected: "no_stop" },
      { id: "s-miss", expected: "stop" },
      { id: "n-hang", expected: "no_stop" },
    ];
    await setup(
      {
        "s-ok": { level: 2, worst_us: 800, warning_s: 3.5 },
        "s-ok2": { level: 2, worst_us: 1500 },
        "n-ok": { level: 1, worst_us: 0 }, // level 1 only: not a stop
        "n-fs": { level: 2, worst_us: 300 },
        "s-miss": { level: 0 },
        "n-hang": { level: 0, hang: true },
      },
      { vote_k: 2, a: 1 },
    );
    const store = new Store(":memory:");
    const progress: any[] = [];
    const run = await runValidation({
      client: client!, store, setId: "t", corpusDir: corpus(evs), timeoutMs: 400,
      onProgress: (r) => progress.push(structuredClone(r)),
    });
    expect(run.summary).toMatchObject({
      total: 6, correct_stops: 2, correct_no_stops: 1, false_stops: 1, misses: 1, timeouts: 1, errors: 0,
      worst_decide_to_cmd_us: 1500,
    });
    expect(run.status).toBe("done");
    expect(run.results.map((r) => r.got)).toEqual(["stop", "stop", "no_stop", "stop", "no_stop", "timeout"]);
    expect(run.results[0]).toMatchObject({ event_id: "s-ok", expected: "stop", decide_to_cmd_us: 800 });
    expect(run.results[0].warning_s).toBe(3.5);
    // no budget.warning_s: the warning is unknown (null), never derived from the other budget terms
    expect(run.results[1].warning_s).toBeNull();
    // replays were sequential, one per event, in order
    expect(fake!.received.filter((m) => m.cmd === "replay").map((m) => m.args[0])).toEqual(evs.map((e) => e.id));
    // the timed-out replay was followed by a best-effort stop
    expect(fake!.received.at(-1).cmd).toBe("stop");
    // stored, and settings hash is sha256 of canonical (key-sorted) settings
    expect(store.getRun(run.id)).toBeTruthy();
    expect(run.settings_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(progress.length).toBeGreaterThanOrEqual(evs.length);
    expect(progress.at(-1).results).toHaveLength(6);
  });

  it("uses settings_hash 'default' when statusd reported no settings", async () => {
    await setup({ a: { level: 2 } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 500 });
    expect(run.settings_hash).toBe("default");
  });

  it("canonicalises settings: key order does not change the hash", async () => {
    await setup({ a: { level: 2 } }, { b: 1, a: 2 });
    const r1 = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 500 });
    client!.stop(); await fake!.close();
    await setup({ a: { level: 2 } }, { a: 2, b: 1 });
    const r2 = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 500 });
    expect(r1.settings_hash).toBe(r2.settings_hash);
  });

  it("rejects unknown sets and path-traversal set ids", async () => {
    await setup({});
    const store = new Store(":memory:");
    await expect(runValidation({ client: client!, store, setId: "nope", corpusDir: corpus([]) })).rejects.toThrow(/set/i);
    await expect(runValidation({ client: client!, store, setId: "../x", corpusDir: corpus([]) })).rejects.toThrow(/set/i);
  });

  it("fails the run (status error, partial results kept) when statusd disconnects mid-run", async () => {
    await setup({ a: { level: 2 }, b: { level: 0, hang: true } });
    const store = new Store(":memory:");
    const p = runValidation({ client: client!, store, setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }, { id: "b", expected: "no_stop" }]), timeoutMs: 5000 });
    setTimeout(() => fake!.drop(), 150);
    const run = await p;
    expect(run.status).toBe("error");
    expect(run.results[0].got).toBe("stop");
    expect(store.getRun(run.id)).toBeTruthy();
  });

  it("records the new settings_hash after a settings change (no stale hello value)", async () => {
    await setup({ a: { level: 2 } }, { vote_k: 2 });
    const mk = () => runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 500 });
    const r1 = await mk();
    expect(await client!.sendCommand("settings", [{ vote_k: 3 }])).toMatchObject({ ok: true });
    const t0 = Date.now();
    while ((client!.lastSettings as any)?.vote_k !== 3 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
    const r2 = await mk();
    expect(r2.settings_hash).not.toBe(r1.settings_hash);
    expect(r2.settings_hash).toBe(settingsHash({ vote_k: 3 }));
  });

  it("tolerates `replay end` arriving before `budget` (keeps latency and warning)", async () => {
    await setup({ a: { level: 2, worst_us: 700, order: "reversed", warning_s: 2.25 } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 2000 });
    expect(run.results[0]).toMatchObject({ got: "stop", decide_to_cmd_us: 700 });
    expect(run.results[0].warning_s).toBe(2.25);
    expect(run.summary.worst_decide_to_cmd_us).toBe(700);
  });

  it("waits for the final budget when a provisional one (final:false) came first", async () => {
    await setup({ a: { level: 2, worst_us: 700, order: "reversed", provisional: true } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 2000 });
    expect(run.results[0]).toMatchObject({ got: "stop", decide_to_cmd_us: 700 });
  });

  it("gives up waiting for a missing budget after graceMs, leaving latency null", async () => {
    await setup({ a: { level: 2, order: "nobudget" } });
    const t0 = Date.now();
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "stop" }]), timeoutMs: 5000, graceMs: 150 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(run.results[0]).toMatchObject({ got: "stop", decide_to_cmd_us: null, warning_s: null });
  });

  it("records a replay aborted on the target as an error, never as a correct no-stop", async () => {
    await setup({ a: { level: 0, abort: true }, b: { level: 0 } });
    const run = await runValidation({ client: client!, store: new Store(":memory:"), setId: "t", corpusDir: corpus([{ id: "a", expected: "no_stop" }, { id: "b", expected: "no_stop" }]), timeoutMs: 2000 });
    expect(run.results[0]).toMatchObject({ event_id: "a", got: "error", detail: "replay aborted on target" });
    expect(run.results[1]).toMatchObject({ event_id: "b", got: "no_stop" });
    expect(run.summary).toMatchObject({ total: 2, correct_no_stops: 1, errors: 1 });
  });

  it("client.stop() aborts a running validation immediately", async () => {
    await setup({ a: { level: 0, hang: true } });
    const store = new Store(":memory:");
    const p = runValidation({ client: client!, store, setId: "t", corpusDir: corpus([{ id: "a", expected: "no_stop" }]), timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    client!.stop();
    const run = await p;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(run.status).toBe("error");
    expect(store.getRun(run.id)?.status).toBe("error");
  });
});
