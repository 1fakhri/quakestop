// Test-only fake statusd. Follows docs/statusd-protocol.md and the challenge-response of
// build/security-review.md (M2). Never used outside tests.
import net from "node:net";
import { clientAuth, digestEqual, HEX32_RE, nonce, replyLine, serverProof } from "../statusd-auth.ts";

export interface Script {
  level: 0 | 1 | 2;
  worst_us?: number;
  /** never emit replay end (to exercise timeouts) */
  hang?: boolean;
  /** the supervisor's preparation fails: only `replay end` with `aborted:true`, no start (docs/statusd-protocol.md) */
  abort?: boolean;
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
  /** as the real statusd: the start line carries no event_id, and after the first event a second, later
   * detector event opens (`level`: its own decision, if any; `worst_us`/`warning_s`: its own budget). statusd
   * closes the first when the second opens (final budget -> event), then at replay end: the second's final
   * budget -> event -> replay end naming the second. */
  second?: { level?: 0 | 1 | 2; worst_us?: number; warning_s?: number | null };
  /** with `second`: the first event's budget never arrives (its event object carries none) */
  firstNoBudget?: boolean;
  /** as the real statusd for a replay in which the detector opened no event: start and end lines without
   * an event_id, no budget, no event */
  noEvent?: boolean;
}

/** A scripted drill (docs/procs-conf.md "Drills"): baseline replay (unless reused), the faulted replay, then the verdict. */
export interface DrillScript {
  corpus_id?: string;
  baseline: "first" | "reused";
  reused_age_s?: number;
  result: "pass" | "fail";
  detail: string;
  /** decision latency (first trigger -> decision), ms, of the baseline and of the drilled run */
  base_latency_ms?: number;
  drilled_latency_ms?: number;
  /** decision levels of the two runs (default 2) */
  base_level?: 0 | 1 | 2;
  drilled_level?: 0 | 1 | 2;
  /** never send the end line */
  hang?: boolean;
  /** ms between steps (default 5) */
  stepMs?: number;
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
  drill?: DrillScript;
  /** an impostor: answers the client's auth with a server_proof made with this token instead */
  proofToken?: string;
  /** an impostor: sends hello before the server_proof reply */
  helloBeforeProof?: boolean;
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
  let drilling = false;

  const line = (type: string, body: Record<string, unknown>) =>
    JSON.stringify({ type, seq: seq++, t: String(Date.now() * 1_000_000), ...body }) + "\n";

  const broadcast = (type: string, body: Record<string, unknown>) => {
    const l = line(type, body);
    for (const s of authed) s.write(l);
  };

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** one replay inside a drill: replay start, decision, event, replay end. Times in wall ns from Date.now(). */
  async function drillReplay(cid: string, latencyMs: number, level: 0 | 1 | 2, step: number): Promise<string> {
    const eid = `ev-${++evCounter}`;
    const t0 = BigInt(Date.now()) * 1_000_000n;
    const trig = t0 + 2_000_000_000n;
    const dec = trig + BigInt(Math.round(latencyMs * 1e6));
    broadcast("replay", { phase: "start", corpus_id: cid });
    await wait(step);
    if (level > 0) broadcast("decision", { event_id: eid, level, mode: "vote", est_mmi: 6, t_decision: String(dec) });
    const ev = {
      id: eid, source: "replay", corpus_id: cid, started_at: Number(trig / 1_000_000n),
      picks: [{ station: "CI.SRT", t: String(trig) }, { station: "CI.WBM", t: String(trig + 800_000_000n) }],
      ...(level > 0 ? { decision: { t: String(dec), mode: "vote", level, intensity: 6 } } : {}),
      commands: level > 0 ? [{ asset_id: "T1", t_cmd: String(dec + 200_000n), t_safe: String(dec + 17_000_000_000n) }, { asset_id: "D-CEN", t_cmd: String(dec + 260_000n), t_safe: String(dec + 320_000_000n) }] : [],
      final_level: level,
    };
    broadcast("event", { id: eid, event: ev });
    broadcast("replay", { phase: "end", event_id: eid, corpus_id: cid });
    await wait(step);
    return eid;
  }
  async function runDrill(name: string, d: DrillScript) {
    const step = d.stepMs ?? 5;
    const cid = d.corpus_id ?? "hero-x";
    broadcast("drill", { phase: "start", name, detail: d.baseline === "first" ? "baseline: clean replay first" : `baseline: reused (clean replay ${d.reused_age_s ?? 0} s ago)` });
    await wait(step);
    if (d.baseline === "first") await drillReplay(cid, d.base_latency_ms ?? 1873, d.base_level ?? 2, step);
    await drillReplay(cid, d.drilled_latency_ms ?? d.base_latency_ms ?? 1873, d.drilled_level ?? 2, step);
    if (d.hang) return;
    broadcast("drill", { phase: "end", name, result: d.result, detail: d.detail });
  }

  const server = net.createServer((sock) => {
    socks.add(sock);
    nConn++;
    sock.on("close", () => {
      socks.delete(sock);
      authed.delete(sock);
    });
    sock.on("error", () => {});
    const hello = () =>
      line("hello", {
        version: 1,
        boot_id: "0123456789abcdef",
        mode: "dense",
        stations: [],
        assets: [],
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.settings !== undefined ? { settings: opts.settings } : {}),
      });
    // the challenge-response: nothing but the challenge before auth
    const challenge = nonce();
    const bootId = "0123456789abcdef";
    sock.write(JSON.stringify({ challenge, boot_id: bootId }) + "\n");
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
          const good = typeof msg.cnonce === "string" && HEX32_RE.test(msg.cnonce) && digestEqual(msg.auth, clientAuth(opts.token, challenge, bootId));
          if (good) {
            authed.add(sock);
            if (opts.helloBeforeProof) sock.write(hello());
            sock.write(replyLine(seq++, { ok: true, server_proof: serverProof(opts.proofToken ?? opts.token, challenge, msg.cnonce, bootId) }) + "\n");
            sock.write(hello());
            if (opts.settings !== undefined) sock.write(line("settings", { settings: opts.settings, settings_rev: rev }));
            for (const e of ring) sock.write(line("event", { id: (e as any).id, event: e }));
          } else {
            nAuthFail++;
            sock.write(replyLine(seq++, { ok: false, error: "E_AUTH" }) + "\n");
            sock.end();
          }
          continue;
        }
        received.push(msg);
        const ok = { ok: true, ...(msg.req ? { req: msg.req } : {}) };
        if (msg.cmd === "drill") {
          if (drilling) {
            sock.write(line("reply", { ...ok, ok: false, error: "E_BUSY", detail: "a replay or drill is running" }));
            continue;
          }
          const d = opts.drill;
          if (!d) {
            sock.write(line("reply", { ...ok, ok: false, error: "E_BUSY", detail: "no supervisor" }));
            continue;
          }
          sock.write(line("reply", ok));
          drilling = true;
          void runDrill(msg.args[0], d).finally(() => (drilling = d.hang === true));
          continue;
        }
        if (msg.cmd === "replay" && drilling) {
          sock.write(line("reply", { ...ok, ok: false, error: "E_BUSY", detail: "a replay or drill is running" }));
          continue;
        }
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
            if (sc.abort) return broadcast("replay", { phase: "end", corpus_id: cid, aborted: true });
            if (sc.noEvent) {
              broadcast("replay", { phase: "start", corpus_id: cid });
              broadcast("replay", { phase: "end", corpus_id: cid });
              return;
            }
            broadcast("replay", sc.second ? { phase: "start", corpus_id: cid } : { phase: "start", event_id: eid, corpus_id: cid });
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
            if (sc.second) {
              if (!sc.firstNoBudget) sendBudget();
              broadcast("event", { id: eid, event: { id: eid, source: "replay", corpus_id: cid, final_level: sc.level } });
              const s2 = sc.second;
              const eid2 = `ev-${++evCounter}`;
              broadcast("trigger", { event_id: eid2, station: "CI.SRT", ratio: 5.1 });
              if ((s2.level ?? 0) >= 1) broadcast("decision", { event_id: eid2, level: 1, mode: "vote", est_mmi: 3.5 });
              if (s2.level === 2) broadcast("decision", { event_id: eid2, level: 2, mode: "vote", est_mmi: 5 });
              const d2c = s2.worst_us !== undefined ? { "train-1": s2.worst_us } : {};
              const b2 = {
                wave_s: 106.75, link_ms: 0.3, vote_s: (s2.level ?? 0) >= 1 ? 2.9 : null, decide_to_cmd_us: d2c,
                ...(s2.worst_us !== undefined ? { worst_us: s2.worst_us } : {}),
                ...(s2.warning_s !== undefined ? { warning_s: s2.warning_s } : {}),
              };
              broadcast("budget", { event_id: eid2, final: true, ...b2 });
              broadcast("event", { id: eid2, event: { id: eid2, source: "replay", corpus_id: cid, final_level: s2.level ?? 0, budget: { wave_s: b2.wave_s, decide_to_cmd_us: d2c, ...(s2.worst_us !== undefined ? { decide_to_cmd_us_worst: s2.worst_us } : {}) } } });
              broadcast("replay", { phase: "end", event_id: eid2, corpus_id: cid });
              return;
            }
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
