// Bridge acceptance for statusd's real output: fixtures/statusd-core.jsonl is written by the target's
// host test (target/statusd/tests/test_state.c, `HOST=1 make statusd-golden`) from the portable statusd
// core fed a Ridgecrest-like replay. It is served here over TCP, unchanged, to the real StatusdClient,
// runner and console reducer.
import { describe, it, expect, afterEach } from "vitest";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StatusdClient } from "../statusd-client.ts";
import { runValidation } from "../runner.ts";
import { Store } from "../db.ts";
import { initialState, reduce, type ConsoleState } from "../../lib/ws.ts";
import { clientAuth, digestEqual, nonce, replyLine, serverProof } from "../statusd-auth.ts";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN = readFileSync(join(here, "../../fixtures/statusd-core.jsonl"), "utf8").split("\n").filter((l) => l.length > 0);
const CORPUS_ID = "hero-ridgecrest-38457511";
const token = randomBytes(32).toString("hex");

// Lines up to and including the first `{"req":"b1"}` reply are the connect sequence + command reply. The
// golden stream starts with the auth reply; the peer below runs the M2 challenge-response itself and serves
// the golden lines after its own server_proof reply (the auth reply carries no req, so it is skipped).
const B1 = GOLDEN.findIndex((l) => l.includes('"req":"b1"'));
const isAuthReply = (l: string) => {
  const m = JSON.parse(l);
  return (m.type === "reply" || m.kind === "reply") && m.req === undefined;
};
const connectLines = GOLDEN.slice(0, B1).filter((l) => !isAuthReply(l));
const replayLines = GOLDEN.slice(B1 + 1);

let server: net.Server | undefined;
let client: StatusdClient | undefined;
afterEach(async () => {
  client?.stop();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = client = undefined;
});

/** A TCP peer that speaks only the golden lines: auth reply + connect lines, then the replay on `replay`. */
async function serveGolden(seen: string[]): Promise<number> {
  server = net.createServer((sock) => {
    const challenge = nonce();
    const bootId = "0123abcd4567ef89";
    sock.write(JSON.stringify({ challenge, boot_id: bootId }) + "\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        seen.push(line);
        const msg = JSON.parse(line);
        if (msg.auth !== undefined) {
          if (!digestEqual(msg.auth, clientAuth(token, challenge, bootId))) { sock.end(replyLine(0, { ok: false, error: "E_AUTH" }) + "\n"); return; }
          const proof = replyLine(1, { ok: true, server_proof: serverProof(token, challenge, msg.cnonce, bootId) });
          sock.write([proof, ...connectLines].join("\n") + "\n");
        } else if (msg.cmd === "replay" && msg.args?.[0] === CORPUS_ID) {
          // the golden reply carries req "b1": the client's first request id
          sock.write([GOLDEN[B1], ...replayLines].join("\n") + "\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return (server!.address() as net.AddressInfo).port;
}

describe("statusd core output (fixtures/statusd-core.jsonl)", () => {
  it("is well-formed JSON lines with a seq that only grows and string ns times", () => {
    expect(GOLDEN.length).toBeGreaterThan(20);
    let prev = -1;
    for (const l of GOLDEN) {
      expect(Buffer.byteLength(l)).toBeLessThan(16 * 1024);
      const m = JSON.parse(l);
      expect(typeof m.type).toBe("string");
      expect(m.seq).toBeGreaterThan(prev);
      prev = m.seq;
      expect(m.t).toMatch(/^\d{1,20}$/);
    }
    const types = GOLDEN.map((l) => JSON.parse(l).type);
    for (const t of ["reply", "hello", "settings", "process", "replay", "wave", "state", "trigger", "decision", "budget", "asset", "health", "event"])
      expect(types).toContain(t);
    // order at the end of a replay: final budget -> event -> replay end
    const fin = types.lastIndexOf("budget");
    expect(JSON.parse(GOLDEN[fin]).final).toBe(true);
    expect(types[fin + 1]).toBe("event");
    expect(JSON.parse(GOLDEN[fin + 2])).toMatchObject({ type: "replay", phase: "end", corpus_id: CORPUS_ID });
  });

  it("is accepted unchanged by StatusdClient, the validation runner and the console reducer", async () => {
    const seen: string[] = [];
    const port = await serveGolden(seen);
    client = new StatusdClient({ addr: `127.0.0.1:${port}`, token, backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });
    const lines: any[] = [];
    const events: any[] = [];
    let hello: any;
    let settings: any;
    client.on("line", (l) => lines.push(l));
    client.on("event", (e) => events.push(e));
    client.on("hello", (h) => (hello = h));
    client.on("settings", (s) => (settings = s));
    client.start();
    const t0 = Date.now();
    while (!(client.connected && hello && settings)) {
      if (Date.now() - t0 > 3000) throw new Error("not connected");
      await new Promise((r) => setTimeout(r, 10));
    }
    const first = JSON.parse(seen[0]);                              // the challenge answer is the first line sent
    expect(Object.keys(first).sort()).toEqual(["auth", "cnonce"]);
    expect(seen.join("\n")).not.toContain(token);
    expect(hello).toMatchObject({ version: 1, mode: "dense", line: { id: "line-1" } });
    expect(hello.assets.map((a: any) => a.id)).toEqual(["T1", "E-CEN", "X-CEN", "D-CEN"]);
    expect(client.lastSettings).toMatchObject({ vote_k: 2, trigger_ratio: 5 });

    const dir = mkdtempSync(join(tmpdir(), "qs-core-"));
    mkdirSync(join(dir, "sets"));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "sets", "t.json"), JSON.stringify({ set_id: "t", events: [{ event_id: CORPUS_ID }] }));
    writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify({ set_id: "t", events: [{ event_id: CORPUS_ID, expected: "stop" }] }));
    const run = await runValidation({ client, store: new Store(":memory:"), setId: "t", corpusDir: dir, timeoutMs: 3000, graceMs: 200 });
    expect(JSON.parse(seen[1])).toMatchObject({ cmd: "replay", args: [CORPUS_ID], req: "b1" });
    expect(run.status).toBe("done");
    expect(run.results[0]).toMatchObject({ event_id: CORPUS_ID, expected: "stop", got: "stop", decide_to_cmd_us: 490 });
    expect(run.summary.correct_stops).toBe(1);

    // every line the client received went through the console's reducer
    expect(lines.length).toBe(GOLDEN.filter((l) => !isAuthReply(l)).length); // none dropped (the auth reply is the handshake)
    let s: ConsoleState = initialState;
    s = reduce(s, { type: "msg", msg: { kind: "state", hello } as any, now: 1 });
    for (const l of lines) s = reduce(s, { type: "msg", msg: { kind: "line", line: l } as any, now: 2 });
    for (const e of events) s = reduce(s, { type: "msg", msg: { kind: "event", event: e.event } as any, now: 3 });
    expect(s.live).toMatchObject({ event_id: "ev-1765400007320-0123ab", corpus_id: CORPUS_ID, phase: "ended" });
    expect(s.live!.triggers.map((t) => t.station)).toEqual(["CI.SRT", "CI.LRL", "CI.WBM"]);
    expect(s.live!.decision).toMatchObject({ level: 2, mode: "vote", est_mmi: 6.33 });
    expect(s.live!.budget).toMatchObject({ final: true, wave_s: 2.32, link_ms: 120, vote_s: 1.873, worst_us: 490 });
    expect(Object.keys(s.live!.commands).sort()).toEqual(["D-CEN", "E-CEN", "T1", "X-CEN"]);
    expect(s.assets["T1"]).toMatchObject({ state: "stopped", speed_kmh: 0 });
    expect(s.processes["detector"]).toMatchObject({ prio: 60, policy: "FIFO", state: "running" });
    expect(s.health["CI.LRL"]).toBe(1);
    expect(s.events.map((e) => e.id)).toEqual(["ev-1765400007320-0123ab"]);
  });
});
