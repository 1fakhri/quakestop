import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { StatusdClient } from "../statusd-client.ts";
import { Store } from "../db.ts";
import { startFake, type FakeStatusd } from "./fake-statusd.ts";
import { clientAuth, serverProof } from "../statusd-auth.ts";

const token = randomBytes(32).toString("hex");
const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
};
let fake: FakeStatusd | undefined;
let client: StatusdClient | undefined;
afterEach(async () => {
  client?.stop();
  await fake?.close();
  fake = client = undefined;
});

const mk = (port: number, t = token) =>
  new StatusdClient({ addr: `127.0.0.1:${port}`, token: t, backoffMinMs: 20, backoffMaxMs: 80, log: () => {} });

describe("StatusdClient", () => {
  it("connects, authenticates, and emits hello/state/conn", async () => {
    fake = await startFake({ token });
    client = mk(fake.port);
    const conns: string[] = [];
    let hello: any;
    client.on("conn", (c) => conns.push(c.status));
    client.on("hello", (h) => (hello = h));
    client.start();
    await until(() => client!.connected);
    expect(conns).toContain("connected");
    expect(hello.version).toBe(1);
    fake.send({ type: "state", level: 0, detecting: false, stations: [], assets: [] });
    await until(() => client!.lastState?.level === 0);
  });

  it("challenge-response: the raw token never crosses the socket, and a good server proof connects", async () => {
    // a raw TCP server that records what the client sends
    let seen = "";
    const srv = net.createServer((sock) => {
      sock.write(JSON.stringify({ challenge: "0123456789abcdef0123456789abcdef", boot_id: "b-7" }) + "\n");
      sock.on("data", (d) => (seen += d.toString("utf8")));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    client = mk(port);
    client.start();
    await until(() => seen.includes("\n"));
    const answer = JSON.parse(seen.trim());
    expect(Object.keys(answer).sort()).toEqual(["auth", "cnonce"]);
    expect(answer.auth).toBe(clientAuth(token, "0123456789abcdef0123456789abcdef", "b-7"));
    expect(answer.cnonce).toMatch(/^[0-9a-f]{32}$/);
    expect(seen).not.toContain(token);
    expect(Buffer.byteLength(seen)).toBeLessThan(300);
    client.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it("matches the protocol's worked example (docs/statusd-protocol.md, target/statusd/tests/test_cmd.c)", () => {
    const t = "0123456789abcdef0123456789abcdef-token";
    expect(clientAuth(t, "00112233445566778899aabbccddeeff", "0123456789abcdef")).toBe("e68e8c66fb1274f6fe9e36d178ea7da315996baad963a2fccbb23e22ca5219ca");
    expect(serverProof(t, "00112233445566778899aabbccddeeff", "ffeeddccbbaa99887766554433221100", "0123456789abcdef")).toBe(
      "eb4a092b5c250429024ecff00e88dd03c26e216d6ae90c31790f583e66d4d3d5",
    );
  });

  it("a successful reply without server_proof is an identity failure", async () => {
    const srv = net.createServer((sock) => {
      sock.on("error", () => {});
      sock.write(JSON.stringify({ challenge: "0123456789abcdef0123456789abcdef", boot_id: "0123456789abcdef" }) + "\n");
      sock.once("data", () => sock.write('{"type":"reply","seq":0,"t":"1","ok":true}\n{"type":"hello","seq":1,"t":"1","version":1}\n'));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    client = mk((srv.address() as net.AddressInfo).port);
    const conns: string[] = [];
    client.on("conn", (c) => conns.push(c.status));
    client.start();
    await until(() => conns.includes("identity_failed"));
    expect(client.lastHello).toBeUndefined();
    client.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it("rejects a wrong server_proof: never connected, reports the identity check", async () => {
    fake = await startFake({ token, proofToken: randomBytes(32).toString("hex") });
    const logs: string[] = [];
    client = new StatusdClient({ addr: `127.0.0.1:${fake.port}`, token, backoffMinMs: 20, backoffMaxMs: 80, log: (m) => logs.push(m) });
    const conns: string[] = [];
    let hello = false;
    client.on("conn", (c) => conns.push(c.status));
    client.on("hello", () => (hello = true));
    client.start();
    await until(() => conns.includes("identity_failed"));
    expect(client.connected).toBe(false);
    expect(hello).toBe(false);
    expect(logs.some((l) => l.startsWith("statusd identity check failed"))).toBe(true);
  });

  it("acts on no line before the server proof: a fake that sends hello first is cut off", async () => {
    fake = await startFake({ token, helloBeforeProof: true });
    const lines: string[] = [];
    client = mk(fake.port);
    const conns: string[] = [];
    client.on("conn", (c) => conns.push(c.status));
    client.on("line", (l) => lines.push(l.type));
    client.start();
    await until(() => conns.includes("identity_failed"));
    expect(client.connected).toBe(false);
    expect(lines).toEqual([]);
    expect(client.lastHello).toBeUndefined();
  });

  it("reports auth_failed on a wrong token and never becomes connected", async () => {
    fake = await startFake({ token });
    client = mk(fake.port, randomBytes(32).toString("hex"));
    const conns: string[] = [];
    client.on("conn", (c) => conns.push(c.status));
    client.start();
    await until(() => conns.includes("auth_failed"));
    expect(client.connected).toBe(false);
  });

  it("reconnects with backoff after the server drops, re-authenticating each time", async () => {
    fake = await startFake({ token });
    client = mk(fake.port);
    const conns: any[] = [];
    client.on("conn", (c) => conns.push(c));
    client.start();
    await until(() => client!.connected);
    fake.drop();
    await until(() => conns.some((c) => c.status === "disconnected"));
    const d = conns.find((c) => c.status === "disconnected");
    expect(d.retry_in_ms).toBeGreaterThan(0);
    expect(d.retry_in_ms).toBeLessThanOrEqual(80);
    await until(() => client!.connected && fake!.connections() >= 2);
    expect(conns.filter((c) => c.status === "connected")).toHaveLength(2);
  });

  it("backoff grows exponentially up to the cap while the server is down", async () => {
    fake = await startFake({ token });
    const port = fake.port;
    client = mk(port);
    const waits: number[] = [];
    client.on("conn", (c) => c.status === "disconnected" && waits.push(c.retry_in_ms!));
    client.start();
    await until(() => client!.connected);
    await fake.close();
    fake = undefined;
    await until(() => waits.length >= 6, 5000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(80);
    expect(waits[waits.length - 1]).toBeGreaterThanOrEqual(40); // jitter floor of the 80ms cap
    expect(waits[0]).toBeLessThan(waits[waits.length - 1]);
  });

  it("Review Focus 4: resent event ring after reconnect does not duplicate events", async () => {
    const ring = [1, 2, 3].map((n) => ({ id: `ev-${n}`, source: "replay", started_at: n }));
    fake = await startFake({ token, ring });
    client = mk(fake.port);
    const store = new Store(":memory:");
    let inserted = 0;
    client.on("event", (l: any) => {
      if (store.upsertEvent(l.event) === "inserted") inserted++;
    });
    client.start();
    await until(() => store.listEvents().length === 3);
    fake.drop();
    await until(() => fake!.connections() >= 2 && client!.connected);
    // let the resent ring arrive; add one new event to prove ingestion still works
    fake.setRing([...ring, { id: "ev-4", source: "replay", started_at: 4 }]);
    fake.drop();
    await until(() => fake!.connections() >= 3 && store.listEvents().length === 4);
    await new Promise((r) => setTimeout(r, 100));
    expect(store.listEvents()).toHaveLength(4);
    expect(inserted).toBe(4);
  });

  it("handles partial lines and drops lines over 16 KB without breaking the stream", async () => {
    // hand-rolled server so we control byte boundaries
    const srv = net.createServer((s) => {
      s.on("error", () => {});
      const ch = "0123456789abcdef0123456789abcdef";
      // the challenge itself arrives in two pieces
      s.write(`{"challenge":"${ch}","boo`);
      setTimeout(() => s.write('t_id":"b-1"}\n'), 30);
      s.once("data", (d) => setTimeout(() => {
        const { cnonce } = JSON.parse(d.toString("utf8").trim());
        s.write(JSON.stringify({ type: "reply", seq: 0, t: "1", ok: true, server_proof: serverProof(token, ch, cnonce, "b-1") }) + "\n");
        s.write('{"type":"hello","seq":0,"t":"1","vers');
        setTimeout(() => s.write('ion":1}\n'), 30);
        const big = JSON.stringify({ type: "event", seq: 2, t: "1", id: "big", event: { id: "big", pad: "x".repeat(20000) } }) + "\n";
        setTimeout(() => {
          s.write(big.slice(0, 9000));
          setTimeout(() => {
            s.write(big.slice(9000));
            s.write('{"type":"state","seq":3,"t":"1","level":1}\n');
          }, 30);
        }, 60);
      }, 60));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const logs: string[] = [];
    const port = (srv.address() as net.AddressInfo).port;
    client = new StatusdClient({ addr: `127.0.0.1:${port}`, token, backoffMinMs: 20, backoffMaxMs: 80, log: (m) => logs.push(m) });
    const evs: any[] = [];
    client.on("event", (e) => evs.push(e));
    let hello: any;
    client.on("hello", (h) => (hello = h));
    client.start();
    await until(() => client!.lastState?.level === 1);
    expect(hello.version).toBe(1);
    expect(evs).toHaveLength(0);
    expect(logs.some((l) => /16 ?KB|oversize/i.test(l))).toBe(true);
    srv.close();
  });

  it("sendCommand resolves with the matching reply and rejects when disconnected", async () => {
    fake = await startFake({ token });
    client = mk(fake.port);
    await expect(client.sendCommand("stop", [])).rejects.toThrow(/not connected/i);
    client.start();
    await until(() => client!.connected);
    const r = await client.sendCommand("stop", []);
    expect(r.ok).toBe(true);
    expect(fake.received.at(-1).cmd).toBe("stop");
  });

  it("refuses to send an invalid command", async () => {
    fake = await startFake({ token });
    client = mk(fake.port);
    client.start();
    await until(() => client!.connected);
    await expect(client.sendCommand("rm", [])).rejects.toThrow(/E_CMD/);
    expect(fake.received).toHaveLength(0);
  });

  it("tracks settings: hello.settings, then settings lines", async () => {
    fake = await startFake({ token, settings: { vote_k: 2 } });
    client = mk(fake.port);
    client.start();
    await until(() => client!.connected);
    expect(client.lastSettings).toEqual({ vote_k: 2 });
    fake.send({ type: "settings", settings: { vote_k: 3 }, settings_rev: 1 });
    await until(() => (client!.lastSettings as any)?.vote_k === 3);
  });

  it("times out a connection that accepts TCP but never answers, then retries", async () => {
    let accepted = 0;
    const socks: net.Socket[] = [];
    const srv = net.createServer((s) => {
      accepted++;
      socks.push(s);
      s.on("error", () => {});
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    client = new StatusdClient({ addr: `127.0.0.1:${port}`, token, backoffMinMs: 20, backoffMaxMs: 40, connectTimeoutMs: 100, log: () => {} });
    const conns: string[] = [];
    client.on("conn", (c) => conns.push(c.status));
    client.start();
    await until(() => accepted >= 2, 2000);
    expect(conns).toContain("disconnected");
    expect(client.connected).toBe(false);
    srv.close();
    socks.forEach((x) => x.destroy());
  });
});
