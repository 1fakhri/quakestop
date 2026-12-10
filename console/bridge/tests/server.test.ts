import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { startBridge, type Bridge } from "../server.ts";
import { consoleKeyFromToken } from "../token.ts";
import { startFake, type FakeStatusd } from "./fake-statusd.ts";

const token = randomBytes(32).toString("hex");
const CONSOLE = 4310;
const KEY = consoleKeyFromToken(token);
const GOOD = `http://127.0.0.1:${CONSOLE}`;
let fake: FakeStatusd;
let bridge: Bridge;
let base: string;

const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function boot(opts: { fakeFirst?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "qs-srv-"));
  mkdirSync(join(dir, "sets"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "sets", "t.json"), JSON.stringify({ set_id: "t", events: [{ event_id: "a" }] }));
  writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify({ set_id: "t", events: [{ event_id: "a", expected: "stop" }] }));
  fake = await startFake({ token, replays: { a: { level: 2, worst_us: 500, delayMs: 150 } }, ring: [{ id: "ev-1", source: "replay", started_at: 1 }] });
  bridge = await startBridge({
    statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE,
    dbPath: ":memory:", corpusDir: dir, backoffMinMs: 20, backoffMaxMs: 80, log: () => {}, validationTimeoutMs: 1000,
  });
  base = `http://127.0.0.1:${bridge.port}`;
  await until(() => bridge.client.connected);
}
beforeEach(boot);
afterEach(async () => {
  await bridge.close();
  await fake.close();
});

const post = (body: unknown, headers: Record<string, string> = { origin: GOOD }, raw?: string, key: string | null = KEY) =>
  fetch(`${base}/api/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-qs-key": key } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });

describe("startBridge", () => {
  it("refuses to start with a bad token", async () => {
    await expect(startBridge({ statusdAddr: "127.0.0.1:1", token: "short", port: 0 })).rejects.toThrow(/QS_TOKEN|32/);
  });

  it("serves events from the resent ring", async () => {
    await until(() => bridge.store.listEvents().length === 1);
    const list = await (await fetch(`${base}/api/events`)).json();
    expect(list.map((e: any) => e.id)).toEqual(["ev-1"]);
    expect((await fetch(`${base}/api/events/ev-1`)).status).toBe(200);
    expect((await fetch(`${base}/api/events/zzz`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs`)).status).toBe(200);
    expect((await fetch(`${base}/api/runs/zzz`)).status).toBe(404);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
  });

  it("forwards a valid command from the console origin and returns statusd's reply", async () => {
    const r = await post({ cmd: "stop", args: [] });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true);
    expect(fake.received.at(-1).cmd).toBe("stop");
    expect(r.headers.get("access-control-allow-origin")).toBe(GOOD);
  });

  it("accepts the localhost console origin too", async () => {
    const r = await post({ cmd: "stop", args: [] }, { origin: `http://localhost:${CONSOLE}` });
    expect(r.status).toBe(200);
  });

  it("rejects commands whose Origin is wrong or missing (CSRF guard)", async () => {
    for (const origin of ["http://evil.example", `http://127.0.0.1:${CONSOLE + 1}`, `${GOOD}/`, "null", `https://127.0.0.1:${CONSOLE}`]) {
      const r = await post({ cmd: "stop", args: [] }, { origin });
      expect(r.status, origin).toBe(403);
    }
    const none = await post({ cmd: "stop", args: [] }, {});
    expect(none.status).toBe(403);
    expect(fake.received).toHaveLength(0);
  });

  it("requires the console key on /api/commands (401), even from the right origin", async () => {
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, null)).status).toBe(401);
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, "f".repeat(64))).status).toBe(401);
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, "x")).status).toBe(401);
    // a key alone does not defeat the origin check
    expect((await post({ cmd: "stop", args: [] }, { origin: "http://evil.example" })).status).toBe(403);
    expect(fake.received).toHaveLength(0);
  });

  it("close() while a validation is running aborts it cleanly (no timers, no closed-DB writes)", async () => {
    await bridge.close();
    await fake.close();
    fake = await startFake({ token, replays: { a: { level: 0, hang: true } } });
    const dir = mkdtempSync(join(tmpdir(), "qs-srv-"));
    mkdirSync(join(dir, "sets"));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "sets", "t.json"), JSON.stringify({ set_id: "t", events: [{ event_id: "a" }] }));
    writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify({ set_id: "t", events: [{ event_id: "a", expected: "stop" }] }));
    bridge = await startBridge({ statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", corpusDir: dir, log: () => {}, validationTimeoutMs: 60_000 });
    await until(() => bridge.client.connected);
    const p = bridge.runValidation("t");
    const settled = p.then((r) => r, (e) => e);
    await until(() => fake.received.some((m) => m.cmd === "replay"));
    const t0 = Date.now();
    await bridge.close();
    const run = await settled;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(run.status).toBe("error");
    expect(bridge.validating).toBe(false);
    bridge = await startBridge({ statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", log: () => {} }); // afterEach closes this one
  });

  it("rejects a wrong Host header (DNS rebinding)", async () => {
    const r = await new Promise<number>((res) => {
      import("node:http").then(({ request }) => {
        const q = request({ host: "127.0.0.1", port: bridge.port, path: "/api/events", headers: { host: "evil.example" } }, (m) => res(m.statusCode!));
        q.end();
      });
    });
    expect(r).toBe(403);
  });

  it("returns 400 with the statusd error code for invalid commands, not forwarded", async () => {
    let r = await post({ cmd: "rm", args: [] });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("E_CMD");
    r = await post({ cmd: "replay", args: ["../x"] });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("E_ARG");
    r = await post(null, { origin: GOOD }, "not json");
    expect(r.status).toBe(400);
    expect(fake.received).toHaveLength(0);
  });

  it("caps the /api/commands body at 16 KB (413)", async () => {
    const r = await post(null, { origin: GOOD }, JSON.stringify({ cmd: "settings", args: [{ pad: "x".repeat(17000) }] }));
    expect(r.status).toBe(413);
    expect(fake.received).toHaveLength(0);
  });

  it("requires application/json", async () => {
    const r = await fetch(`${base}/api/commands`, { method: "POST", headers: { origin: GOOD, "x-qs-key": KEY, "content-type": "text/plain" }, body: '{"cmd":"stop","args":[]}' });
    expect(r.status).toBe(415);
  });

  it("answers CORS preflight only for the console origin", async () => {
    const ok = await fetch(`${base}/api/commands`, { method: "OPTIONS", headers: { origin: GOOD, "access-control-request-method": "POST" } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(GOOD);
    const bad = await fetch(`${base}/api/commands`, { method: "OPTIONS", headers: { origin: "http://evil.example", "access-control-request-method": "POST" } });
    expect(bad.status).toBe(403);
  });

  it("returns 503 when statusd is not connected", async () => {
    fake.drop();
    await fake.close();
    await until(() => !bridge.client.connected);
    const r = await post({ cmd: "stop", args: [] });
    expect(r.status).toBe(503);
  });

  it("runs validation via POST validate and returns the stored run", async () => {
    const r = await post({ cmd: "validate", args: ["t"] });
    expect(r.status).toBe(202);
    const { run_id } = await r.json();
    await until(() => bridge.store.getRun(run_id)?.status === "done");
    const run = await (await fetch(`${base}/api/runs/${run_id}`)).json();
    expect(run.summary.correct_stops).toBe(1);
    expect((await (await fetch(`${base}/api/runs`)).json()).length).toBe(1);
  });

  it("a stop command during a validation run ends the run, leaves the interrupted event unscored", async () => {
    fake.setRing([]);
    const a = await post({ cmd: "validate", args: ["t"] });
    expect(a.status).toBe(202);
    const { run_id } = await a.json();
    const s = await post({ cmd: "stop", args: [] });
    expect(s.status).toBe(200);
    await until(() => !bridge.validating);
    const run = bridge.store.getRun(run_id)!;
    expect(run.status).toBe("error");
    expect(run.error).toBe("stopped by the operator");
    expect(run.results).toHaveLength(0);
  });

  it("rejects a second validation while one is running (409)", async () => {
    fake.setRing([]);
    const a = await post({ cmd: "validate", args: ["t"] });
    const b = await post({ cmd: "validate", args: ["t"] });
    expect(a.status).toBe(202);
    expect(b.status).toBe(409);
    await until(() => !bridge.validating);
  });
});

describe("WebSocket", () => {
  const open = (origin?: string, key: string | null = KEY) =>
    new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, key === null ? [] : [`qs-key.${key}`], origin ? { origin } : {});
      const msgs: any[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
      ws.on("open", () => resolve({ ws, msgs }));
      ws.on("error", reject);
      ws.on("unexpected-response", (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });

  it("refuses upgrades with a missing or wrong console key", async () => {
    await expect(open(GOOD, null)).rejects.toThrow(/401/);
    await expect(open(GOOD, "0".repeat(64))).rejects.toThrow(/401/);
    await expect(open(GOOD, "short")).rejects.toThrow(/401/);
    const { ws } = await open(GOOD);
    expect(ws.protocol).toBe(`qs-key.${KEY}`);
    ws.close();
  });

  it("rejects connections from other origins or with no Origin", async () => {
    await expect(open("http://evil.example")).rejects.toThrow(/403/);
    await expect(open(`http://127.0.0.1:${CONSOLE + 1}`)).rejects.toThrow(/403/);
    await expect(open()).rejects.toThrow(/403/);
  });

  it("accepts the console origins and sends conn + event snapshot, then live updates", async () => {
    const { ws, msgs } = await open(GOOD);
    await until(() => msgs.some((m) => m.kind === "conn" && m.status === "connected"));
    fake.send({ type: "state", level: 1, detecting: true, stations: [], assets: [] });
    await until(() => msgs.some((m) => m.kind === "state" && m.state?.level === 1));
    fake.send({ type: "event", id: "ev-9", event: { id: "ev-9", source: "live", started_at: 9 } });
    await until(() => msgs.some((m) => m.kind === "event" && m.event.id === "ev-9"));
    // a resent identical event is not re-broadcast
    const n = msgs.filter((m) => m.kind === "event").length;
    fake.send({ type: "event", id: "ev-9", event: { id: "ev-9", source: "live", started_at: 9 } });
    await new Promise((r) => setTimeout(r, 100));
    expect(msgs.filter((m) => m.kind === "event").length).toBe(n);
    ws.close();
    const w2 = await open(`http://localhost:${CONSOLE}`);
    w2.ws.close();
  });

  it("pushes run progress and a conn disconnected message", async () => {
    const { ws, msgs } = await open(GOOD);
    await post({ cmd: "validate", args: ["t"] });
    await until(() => msgs.some((m) => m.kind === "run" && m.run.status === "done"));
    fake.drop();
    await until(() => msgs.some((m) => m.kind === "conn" && m.status === "disconnected" && m.retry_in_ms > 0));
    ws.close();
  });
});
