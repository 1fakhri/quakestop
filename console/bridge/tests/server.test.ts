import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { startBridge, type Bridge } from "../server.ts";
import { startFake, type FakeStatusd } from "./fake-statusd.ts";

const token = randomBytes(32).toString("hex");
const CONSOLE = 4310;
const SECRET = randomBytes(32).toString("hex");
/** the session cookie ("qs_session=<hex>") from the launch-secret exchange in boot() */
let KEY = "";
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
    dbPath: ":memory:", corpusDir: dir, backoffMinMs: 20, backoffMaxMs: 80, log: () => {}, validationTimeoutMs: 1000, launchSecret: SECRET,
  });
  base = `http://127.0.0.1:${bridge.port}`;
  const ex = await exchange(SECRET);
  expect(ex.status).toBe(200);
  KEY = ex.headers.get("set-cookie")!.split(";")[0];
  await until(() => bridge.client.connected);
}
beforeEach(boot);
afterEach(async () => {
  await bridge.close();
  await fake.close();
});

const exchange = (secret: unknown, origin = GOOD) =>
  fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ secret }) });
/** GET with the session cookie */
const get = (path: string, cookie: string | null = KEY) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
const post = (body: unknown, headers: Record<string, string> = { origin: GOOD }, raw?: string, key: string | null = KEY) =>
  fetch(`${base}/api/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { cookie: key } : {}), ...headers },
    body: raw ?? JSON.stringify(body),
  });

describe("startBridge", () => {
  it("refuses to start with a bad token", async () => {
    await expect(startBridge({ statusdAddr: "127.0.0.1:1", token: "short", port: 0 })).rejects.toThrow(/QS_TOKEN|32/);
  });

  it("serves events from the resent ring", async () => {
    await until(() => bridge.store.listEvents().length === 1);
    const list = await (await get(`/api/events`)).json();
    expect(list.map((e: any) => e.id)).toEqual(["ev-1"]);
    expect((await get(`/api/events/ev-1`)).status).toBe(200);
    expect((await get(`/api/events/zzz`)).status).toBe(404);
    expect((await get(`/api/runs`)).status).toBe(200);
    expect((await get(`/api/runs/zzz`)).status).toBe(404);
    expect((await get(`/api/nope`)).status).toBe(404);
  });

  it("serves the stored events' count apart from the list's limit (GET /api/event-counts)", async () => {
    await until(() => bridge.store.listEvents().length === 1);
    for (let i = 0; i < 3; i++) bridge.store.upsertEvent({ id: `x${i}`, source: "replay", started_at: 2 + i } as any);
    bridge.store.upsertEvent({ id: "dev1", source: "replay", started_at: 9, dev_fixture: true } as any);
    expect((await (await get(`/api/events?limit=2`)).json())).toHaveLength(2);
    expect(await (await get(`/api/event-counts`)).json()).toEqual({ total: 5, dev_fixture: 1 });
    // older pages: an offset into the newest-first list (Events: Show older); a bad offset is 0
    expect((await (await get(`/api/events?limit=2&offset=2`)).json()).map((e: any) => e.id)).toEqual(["x1", "x0"]);
    expect((await (await get(`/api/events?limit=2&offset=-5`)).json()).map((e: any) => e.id)).toEqual(["dev1", "x2"]);
    expect((await get(`/api/event-counts`, null)).status).toBe(401);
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

  it("requires the session cookie on /api/commands (401), even from the right origin", async () => {
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, null)).status).toBe(401);
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, `qs_session=${"f".repeat(64)}`)).status).toBe(401);
    expect((await post({ cmd: "stop", args: [] }, { origin: GOOD }, undefined, "qs_session=x")).status).toBe(401);
    // a session alone does not defeat the origin check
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
    const r = await fetch(`${base}/api/commands`, { method: "POST", headers: { origin: GOOD, cookie: KEY, "content-type": "text/plain" }, body: '{"cmd":"stop","args":[]}' });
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
    const run = await (await get(`/api/runs/${run_id}`)).json();
    expect(run.summary.correct_stops).toBe(1);
    expect((await (await get(`/api/runs`)).json()).length).toBe(1);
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
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, { ...(origin ? { origin } : {}), headers: key ? { cookie: key } : {} });
      const msgs: any[] = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
      ws.on("open", () => resolve({ ws, msgs }));
      ws.on("error", reject);
      ws.on("unexpected-response", (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });

  it("refuses upgrades with a missing or wrong session cookie", async () => {
    await expect(open(GOOD, null)).rejects.toThrow(/401/);
    await expect(open(GOOD, `qs_session=${"0".repeat(64)}`)).rejects.toThrow(/401/);
    await expect(open(GOOD, "qs_session=short")).rejects.toThrow(/401/);
    const { ws } = await open(GOOD);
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
    // each new event carries the store's count, so the Events count stays true without a refetch
    expect(msgs.find((m) => m.kind === "event" && m.event.id === "ev-9").counts).toEqual({ total: 2, dev_fixture: 0 });
    // a resent identical event is not re-broadcast
    const n = msgs.filter((m) => m.kind === "event").length;
    fake.send({ type: "event", id: "ev-9", event: { id: "ev-9", source: "live", started_at: 9 } });
    await new Promise((r) => setTimeout(r, 100));
    expect(msgs.filter((m) => m.kind === "event").length).toBe(n);
    ws.close();
    const w2 = await open(`http://localhost:${CONSOLE}`);
    w2.ws.close();
  });

  it("measures lag against the estimated clock offset, not the host clock (target 172 s behind)", async () => {
    const { ws, msgs } = await open(GOOD);
    await until(() => msgs.some((m) => m.kind === "conn" && m.status === "connected"));
    const behindNs = (ms: number) => String(BigInt(Date.now() - 172_000 - ms) * 1_000_000n);
    for (let i = 0; i < 5; i++) {
      fake.send({ type: "state", t: behindNs(0), level: 0, detecting: false, stations: [], assets: [], settings_rev: i });
      await new Promise((r) => setTimeout(r, 20));
    }
    await until(() => msgs.some((m) => m.kind === "state" && m.state?.settings_rev === 4));
    const last = msgs.filter((m) => m.kind === "state" && m.state?.settings_rev === 4).at(-1);
    expect(last.lag_ms).toBeGreaterThanOrEqual(0);
    expect(last.lag_ms).toBeLessThan(1_000);
    expect(last.clock_offset_ms).toBeGreaterThan(171_000);
    expect(last.clock_offset_ms).toBeLessThan(173_000);
    // a line stamped 400 ms before it was sent (held up on its way) reads as ~400 ms of lag
    fake.send({ type: "state", t: behindNs(400), level: 0, detecting: false, stations: [], assets: [], settings_rev: 5 });
    await until(() => msgs.some((m) => m.kind === "state" && m.state?.settings_rev === 5));
    const late = msgs.find((m) => m.kind === "state" && m.state?.settings_rev === 5);
    expect(late.lag_ms).toBeGreaterThan(300);
    expect(late.lag_ms).toBeLessThan(1_000);
    // /api/state carries the same reading for a console that loads later
    const st = await (await get("/api/state")).json();
    expect(st.lag_ms).toBe(late.lag_ms);
    ws.close();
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

describe("security gate 1 (bridge side)", () => {
  it("M1: the launch secret works once; the cookie is HttpOnly, SameSite=Strict, Path=/", async () => {
    // boot() already exchanged SECRET: a second exchange (a reused link) is refused
    expect((await exchange(SECRET)).status).toBe(401);
    expect((await exchange("0".repeat(64))).status).toBe(401);
    expect((await exchange(undefined)).status).toBe(401);
    expect(KEY).toMatch(/^qs_session=[0-9a-f]{64}$/);
    // attributes, from a fresh bridge
    await bridge.close();
    const s2 = randomBytes(32).toString("hex");
    bridge = await startBridge({ statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", log: () => {}, launchSecret: s2 });
    base = `http://127.0.0.1:${bridge.port}`;
    const r = await exchange(s2);
    const c = r.headers.get("set-cookie")!;
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Strict/);
    expect(c).toMatch(/Path=\//);
    expect(c).not.toMatch(/Max-Age|Expires/i); // gone when the browser session ends; worthless once the bridge exits
    expect(r.headers.get("access-control-allow-credentials")).toBe("true");
    // the exchange needs the console origin
    const s3 = await startBridge({ statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE, dbPath: ":memory:", log: () => {}, launchSecret: s2 });
    const bad = await fetch(`http://127.0.0.1:${s3.port}/api/session`, { method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example" }, body: JSON.stringify({ secret: s2 }) });
    expect(bad.status).toBe(403);
    await s3.close();
  });

  it("M1: every /api route but the session exchange needs the cookie; GET /api/session reports it", async () => {
    for (const p of ["/api/events", "/api/runs", "/api/drills", "/api/state", "/api/corpus", "/api/events/ev-1", "/api/sets/t"]) {
      expect((await get(p, null)).status, p).toBe(401);
    }
    expect((await get("/api/session", null)).status).toBe(401);
    expect((await get("/api/session")).status).toBe(200);
    expect((await get("/api/events")).status).toBe(200);
  });

  it("M3: every response says it must not be framed", async () => {
    for (const r of [await get("/api/events"), await get("/api/events", null), await post({ cmd: "stop", args: [] })]) {
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    }
  });

  it("H2a: a forced reset is refused as target-local and never forwarded", async () => {
    const r = await post({ cmd: "reset", args: ["force"] });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ ok: false, error: "E_ARG", detail: "force reset is target-local (qsctl)" });
    expect(fake.received.some((m) => m.cmd === "reset")).toBe(false);
  });

  it("H2b: settings outside the new ranges are refused before statusd", async () => {
    for (const patch of [{ mmi_stop: 12 }, { mmi_stop: 1 }, { trigger_ratio: 50 }, { mmi_slow: 5, mmi_stop: 5 }]) {
      const r = await post({ cmd: "settings", args: [patch] });
      expect(r.status, JSON.stringify(patch)).toBe(400);
    }
    expect(fake.received.some((m) => m.cmd === "settings")).toBe(false);
  });

  it("L8: error bodies are generic (no absolute paths)", async () => {
    const r = await get("/api/sets/nope");
    expect(r.status).toBe(404);
    const body = JSON.stringify(await r.json());
    expect(body).not.toMatch(/[A-Za-z]:\\\\|\/tmp\/|qs-srv-|\.json/);
  });
});
