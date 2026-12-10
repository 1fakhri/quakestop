import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { startBridge, type Bridge } from "../server.ts";
import { COOKIE, DEV_SESSION, sfetch } from "./session-helper.ts";
import { readQsrZ50 } from "../corpus.ts";
import { startFake, type FakeStatusd } from "./fake-statusd.ts";

const token = randomBytes(32).toString("hex");
const CONSOLE = 4310;
const GOOD = `http://127.0.0.1:${CONSOLE}`;
let fake: FakeStatusd;
let bridge: Bridge;
let base: string;
let corpusDir: string;

const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** QSR1: <4s8s8sHIQI header, then n x (Z,N,E) float32, little endian. */
function writeQsr(path: string, net: string, sta: string, z: number[], t0ns = 1_562_383_163_040_000_000n, linkMs = 180) {
  const hdr = Buffer.alloc(38);
  hdr.write("QSR1", 0, "latin1");
  hdr.write(net, 4, "latin1");
  hdr.write(sta, 12, "latin1");
  hdr.writeUInt16LE(100, 20);
  hdr.writeUInt32LE(z.length, 22);
  hdr.writeBigUInt64LE(t0ns, 26);
  hdr.writeUInt32LE(linkMs, 34);
  const body = Buffer.alloc(z.length * 12);
  z.forEach((v, i) => {
    body.writeFloatLE(v, i * 12);
    body.writeFloatLE(0.5, i * 12 + 4);
    body.writeFloatLE(-0.5, i * 12 + 8);
  });
  writeFileSync(path, Buffer.concat([hdr, body]));
}

beforeEach(async () => {
  corpusDir = mkdtempSync(join(tmpdir(), "qs-corpus-"));
  mkdirSync(join(corpusDir, "out", "hero-x"), { recursive: true });
  writeQsr(join(corpusDir, "out", "hero-x", "CI.SRT.qsr"), "CI", "SRT", [0, 2, 4, 6, 8, 10, 12, 14]);
  mkdirSync(join(corpusDir, "out", "hero"), { recursive: true });
  writeFileSync(join(corpusDir, "out", "hero", "manifest.json"), JSON.stringify({ events: [
    { event_id: "hero-x", mag: 7.1, origin_time: "2019-07-06T03:19:53.040Z", site: { name: "Ridgecrest" }, class: "local_stop", expected: "stop", stations: [{ net: "CI", sta: "SRT" }, { net: "../", sta: "x" }] },
    { event_id: "../evil", mag: 1 },
  ] }));
  writeFileSync(join(corpusDir, "out", "manifest.json"), JSON.stringify({ events: [{ event_id: "hero-x", mag: 1 }, { event_id: "ncedc-1", expected: "no_stop", stations: [] }] }));
  fake = await startFake({ token });
  bridge = await startBridge({
    devSession: DEV_SESSION,
    statusdAddr: `127.0.0.1:${fake.port}`, token, port: 0, consolePort: CONSOLE,
    dbPath: ":memory:", corpusDir, backoffMinMs: 20, backoffMaxMs: 80, log: () => {},
  });
  base = `http://127.0.0.1:${bridge.port}`;
  await until(() => bridge.client.connected);
});
afterEach(async () => {
  await bridge.close();
  await fake.close();
});

const openWs = () =>
  new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, { origin: GOOD, headers: { cookie: COOKIE } });
    const msgs: any[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
    ws.on("open", () => resolve({ ws, msgs }));
    ws.on("error", reject);
  });

describe("wave forwarding", () => {
  it("batches wave lines into kind:wave messages and never passes them through as kind:line", async () => {
    const { ws, msgs } = await openWs();
    for (let i = 0; i < 6; i++) fake.send({ type: "wave", station: "CI.SRT", t0: String(1000 + i * 100), rate_hz: 50, z: [i, i, i, i, i], ratio: 1 + i });
    await until(() => msgs.filter((m) => m.kind === "wave").flatMap((m) => m.waves).length === 6);
    const waves = msgs.filter((m) => m.kind === "wave").flatMap((m) => m.waves);
    expect(waves.map((w: any) => w.ratio)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(waves[0]).toMatchObject({ station: "CI.SRT", t0: "1000", rate_hz: 50, z: [0, 0, 0, 0, 0] });
    // batched: fewer messages than lines
    expect(msgs.filter((m) => m.kind === "wave").length).toBeLessThan(6);
    expect(msgs.some((m) => m.kind === "line" && m.line.type === "wave")).toBe(false);
    ws.close();
  });

  it("drops malformed wave lines", async () => {
    const { ws, msgs } = await openWs();
    fake.send({ type: "wave", station: "../x", t0: "1", rate_hz: 50, z: [1], ratio: 1 });
    fake.send({ type: "wave", station: "CI.SRT", t0: "1", rate_hz: 50, z: "nope", ratio: 1 });
    fake.send({ type: "wave", station: "CI.SRT", t0: "2", rate_hz: 50, z: [1, 2], ratio: 1 });
    await until(() => msgs.some((m) => m.kind === "wave"));
    await new Promise((r) => setTimeout(r, 150));
    const waves = msgs.filter((m) => m.kind === "wave").flatMap((m) => m.waves);
    expect(waves).toHaveLength(1);
    expect(waves[0].t0).toBe("2");
    ws.close();
  });
});

describe("process table cache", () => {
  it("replays the latest process line per name to a newly connected console", async () => {
    fake.send({ type: "process", name: "detector", pid: 12, prio: 40, policy: "FIFO", state: "running", restarts: 0 });
    fake.send({ type: "process", name: "forecaster", pid: 13, prio: 10, policy: "RR", state: "running", restarts: 0 });
    fake.send({ type: "process", name: "forecaster", pid: 14, prio: 10, policy: "RR", state: "running", restarts: 1 });
    await new Promise((r) => setTimeout(r, 100));
    const { ws, msgs } = await openWs();
    await until(() => msgs.filter((m) => m.kind === "line" && m.line.type === "process").length === 2);
    const procs = msgs.filter((m) => m.kind === "line" && m.line.type === "process").map((m) => m.line);
    expect(procs.find((p: any) => p.name === "forecaster")).toMatchObject({ pid: 14, restarts: 1 });
    expect(procs.find((p: any) => p.name === "detector")).toMatchObject({ pid: 12, prio: 40 });
    ws.close();
  });
});

describe("GET /api/corpus", () => {
  it("lists replayable events from both manifests, hero first, ids validated", async () => {
    const r = await sfetch(`${base}/api/corpus`);
    expect(r.status).toBe(200);
    const list = await r.json();
    expect(list.map((e: any) => e.id)).toEqual(["hero-x", "ncedc-1"]);
    expect(list[0]).toMatchObject({ mag: 7.1, site: "Ridgecrest", expected: "stop", stations: ["CI.SRT"] });
  });
});

describe("GET /api/corpus/:id/waves", () => {
  it("returns a 50 Hz decimated Z trace with header metadata", async () => {
    const r = await sfetch(`${base}/api/corpus/hero-x/waves?station=CI.SRT`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ corpus_id: "hero-x", station: "CI.SRT", rate_hz: 50, link_delay_ms: 180, t0_ns: "1562383163040000000" });
    // pairs averaged: (0+2)/2, (4+6)/2, ...
    expect(body.z).toEqual([1, 5, 9, 13]);
  });

  it("reads the same trace through the exported reader", () => {
    const t = readQsrZ50(join(corpusDir, "out", "hero-x", "CI.SRT.qsr"));
    expect(Array.from(t.z)).toEqual([1, 5, 9, 13]);
    expect(t.net).toBe("CI");
    expect(t.sta).toBe("SRT");
  });

  it("validates corpus id and station, refusing traversal", async () => {
    const bad = [
      "/api/corpus/hero-x/waves", // no station
      "/api/corpus/hero-x/waves?station=ci.srt",
      "/api/corpus/hero-x/waves?station=CI.SRT/../../x",
      "/api/corpus/hero-x/waves?station=..%2F..%2Fsecret",
      "/api/corpus/HERO/waves?station=CI.SRT",
      "/api/corpus/..%2F..%2Fetc/waves?station=CI.SRT",
      `/api/corpus/${"a".repeat(65)}/waves?station=CI.SRT`,
    ];
    for (const p of bad) {
      const r = await sfetch(base + p);
      expect(r.status, p).toBe(400);
    }
    expect((await sfetch(`${base}/api/corpus/hero-x/waves?station=CI.ABC`)).status).toBe(404);
    expect((await sfetch(`${base}/api/corpus/nope/waves?station=CI.SRT`)).status).toBe(404);
  });

  it("rejects a truncated or foreign file", async () => {
    writeFileSync(join(corpusDir, "out", "hero-x", "CI.BAD.qsr"), Buffer.from("NOTQSR"));
    expect((await sfetch(`${base}/api/corpus/hero-x/waves?station=CI.BAD`)).status).toBe(422);
  });
});
