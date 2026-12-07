import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { StatusdClient } from "../statusd-client.ts";
import { Store } from "../db.ts";
import { startFake, type FakeStatusd } from "./fake-statusd.ts";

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
      s.write('{"type":"hello","seq":0,"t":"1","vers');
      setTimeout(() => s.write('ion":1}\n'), 30);
      s.once("data", () => setTimeout(() => {
        s.write('{"type":"reply","seq":1,"t":"1","ok":true}\n');
        const big = JSON.stringify({ type: "event", seq: 2, t: "1", id: "big", event: { id: "big", pad: "x".repeat(20000) } }) + "\n";
        s.write(big.slice(0, 9000));
        setTimeout(() => {
          s.write(big.slice(9000));
          s.write('{"type":"state","seq":3,"t":"1","level":1}\n');
        }, 30);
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
