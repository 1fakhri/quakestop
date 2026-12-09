// Test-only fake statusd. Follows docs/statusd-protocol.md. Never used outside tests.
import net from "node:net";

export interface Script {
  level: 0 | 1 | 2;
  worst_us?: number;
  /** never emit replay end (to exercise timeouts) */
  hang?: boolean;
  delayMs?: number;
  /** reversed: `replay end` before `budget`; nobudget: budget never sent */
  order?: "reversed" | "nobudget";
  /** emit a provisional budget (`final:false`, no commands yet) right after the decision */
  provisional?: boolean;
  wave_s?: number;
  vote_s?: number;
  link_ms?: number;
  /** budget.warning_s (protocol: only for a level-2 decision; null = never strong shaking) */
  warning_s?: number | null;
}

export interface FakeOptions {
  token: string;
  port?: number;
  ring?: unknown[];
  replays?: Record<string, Script>;
  settings?: unknown;
  /** hello.source (e.g. "dev-fixture") */
  source?: string;
  /** the detector refuses every settings revision: the old object comes back with rejected_rev + detail */
  rejectSettings?: string;
}

export interface FakeStatusd {
  port: number;
  received: any[];
  connections: () => number;
  authFailures: () => number;
  send: (obj: Record<string, unknown>) => void;
  setRing: (events: unknown[]) => void;
  drop: () => void;
  close: () => Promise<void>;
}

export async function startFake(opts: FakeOptions): Promise<FakeStatusd> {
  let seq = 0;
  let ring = opts.ring ?? [];
  const received: any[] = [];
  const socks = new Set<net.Socket>();
  const authed = new Set<net.Socket>();
  let nConn = 0;
  let nAuthFail = 0;
  let evCounter = 0;
  let rev = 0;

  const line = (type: string, body: Record<string, unknown>) =>
    JSON.stringify({ type, seq: seq++, t: String(Date.now() * 1_000_000), ...body }) + "\n";

  const broadcast = (type: string, body: Record<string, unknown>) => {
    const l = line(type, body);
    for (const s of authed) s.write(l);
  };

  const server = net.createServer((sock) => {
    socks.add(sock);
    nConn++;
    sock.on("close", () => {
      socks.delete(sock);
      authed.delete(sock);
    });
    sock.on("error", () => {});
    sock.write(
      line("hello", {
        version: 1,
        boot_id: "boot-1",
        mode: "dense",
        stations: [],
        assets: [],
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
      }),
    );
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: any;
        try {
          msg = JSON.parse(l);
        } catch {
          continue;
        }
        if (!authed.has(sock)) {
          if (msg.auth === opts.token) {
            authed.add(sock);
            sock.write(line("reply", { ok: true }));
            if (opts.settings !== undefined) sock.write(line("settings", { settings: opts.settings, settings_rev: rev }));
            for (const e of ring) sock.write(line("event", { id: (e as any).id, event: e }));
          } else {
            nAuthFail++;
            sock.write(line("reply", { ok: false, error: "E_AUTH" }));
            sock.end();
          }
          continue;
        }
        received.push(msg);
        const ok = { ok: true, ...(msg.req ? { req: msg.req } : {}) };
        if (msg.cmd === "replay") {
          const sc = opts.replays?.[msg.args?.[0]];
          if (!sc) {
            sock.write(line("reply", { ...ok, ok: false, error: "E_ARG" }));
            continue;
          }
          sock.write(line("reply", ok));
          const cid = msg.args[0] as string;
          const eid = `ev-${++evCounter}`;
          setTimeout(() => {
            broadcast("replay", { phase: "start", event_id: eid, corpus_id: cid });
            if (sc.level >= 1) broadcast("decision", { event_id: eid, level: 1, mode: "vote", est_mmi: 3.5 });
            if (sc.level === 2) broadcast("decision", { event_id: eid, level: 2, mode: "vote", est_mmi: 5 });
            if (sc.provisional) broadcast("budget", { event_id: eid, final: false, wave_s: sc.wave_s ?? 10, link_ms: sc.link_ms ?? 100, vote_s: sc.vote_s ?? 2, decide_to_cmd_us: {} });
            if (sc.hang) return;
            const sendBudget = () => broadcast("budget", {
              event_id: eid,
              final: true,
              wave_s: sc.wave_s ?? 10,
              link_ms: sc.link_ms ?? 100,
              vote_s: sc.vote_s ?? 2,
              decide_to_cmd_us: { "train-1": sc.worst_us ?? 0 },
              worst_us: sc.worst_us ?? 0,
              ...(sc.warning_s !== undefined ? { warning_s: sc.warning_s } : {}),
            });
            if (sc.order === "reversed") {
              broadcast("replay", { phase: "end", event_id: eid, corpus_id: cid });
              setTimeout(sendBudget, 100);
            } else {
              if (sc.order !== "nobudget") sendBudget();
              broadcast("replay", { phase: "end", event_id: eid, corpus_id: cid });
            }
          }, sc.delayMs ?? 5);
        } else if (msg.cmd === "settings") {
          sock.write(line("reply", ok));
          if (opts.rejectSettings !== undefined) {
            broadcast("settings", { settings: opts.settings, settings_rev: rev, rejected_rev: rev + 1, detail: opts.rejectSettings });
            continue;
          }
          opts.settings = msg.args[0];
          broadcast("settings", { settings: msg.args[0], settings_rev: ++rev });
        } else {
          sock.write(line("reply", ok));
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    connections: () => nConn,
    authFailures: () => nAuthFail,
    send: (o) => {
      const { type, ...rest } = o as any;
      broadcast(type, rest);
    },
    setRing: (e) => {
      ring = e;
    },
    drop: () => {
      for (const s of socks) s.destroy();
    },
    close: async () => {
      for (const s of socks) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
