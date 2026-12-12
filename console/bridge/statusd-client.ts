import net from "node:net";
import { EventEmitter } from "node:events";
import { MAX_LINE, validateStatusdCommand } from "./validate.ts";
import type { ConnInfo, Hello, Line, Reply, StateLine, EventLine } from "./types.ts";
import { IDENTITY_FAILED, MAX_AUTH_LINE, clientAuth, digestEqual, isReply, nonce, parseChallenge, serverProof } from "./statusd-auth.ts";
import { ClockOffset, type LagReading } from "./clock-offset.ts";

export interface StatusdClientOptions {
  addr: string; // host:port
  token: string;
  backoffMinMs?: number; // default 500
  backoffMaxMs?: number; // default 8000
  replyTimeoutMs?: number; // default 10000
  connectTimeoutMs?: number; // connect + auth reply deadline, default 5000
  log?: (msg: string) => void;
}

type Events = {
  conn: [ConnInfo];
  line: [Line];
  hello: [Hello];
  state: [StateLine];
  event: [EventLine];
  settings: [Line];
};

/** Splits a byte stream into lines, dropping (and reporting) any line over `max` bytes. */
export class LineSplitter {
  private chunks: Buffer[] = [];
  private size = 0;
  private discarding = false;
  constructor(private max: number, private onLine: (l: string) => void, private onOversize: () => void) {}
  push(data: Buffer): void {
    let start = 0;
    for (;;) {
      const nl = data.indexOf(0x0a, start);
      if (nl < 0) {
        this.append(data.subarray(start));
        return;
      }
      this.append(data.subarray(start, nl));
      start = nl + 1;
      if (this.discarding) {
        this.discarding = false;
      } else if (this.size > 0) {
        const text = Buffer.concat(this.chunks).toString("utf8");
        if (text.trim()) this.onLine(text);
      }
      this.chunks = [];
      this.size = 0;
    }
  }
  private append(part: Buffer): void {
    if (this.discarding || part.length === 0) return;
    this.size += part.length;
    if (this.size > this.max) {
      this.discarding = true;
      this.chunks = [];
      this.size = 0;
      this.onOversize();
      return;
    }
    this.chunks.push(part);
  }
}

export class StatusdClient extends EventEmitter<Events> {
  lastHello?: Hello;
  lastState?: StateLine;
  /** Active statusd settings: from hello.settings, refreshed by `settings` lines. */
  lastSettings?: unknown;
  lastSeen?: number;
  /** bridge ms when the current statusd connection authenticated (the link's age: "up" on the console, M4) */
  connectedAt?: number;
  /**
   * The latest state line's lag over the link's fastest delivery, and the estimated host − target clock offset
   * (clock-offset.ts). From the state lines (statusd's 10 Hz heartbeat) only; cleared on every new connection.
   */
  lastStateLag?: LagReading;
  private clock = new ClockOffset();
  private _connected = false;
  private socket?: net.Socket;
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private attempt = 0;
  private reqN = 0;
  private deadline?: NodeJS.Timeout;
  private pending = new Map<string, { resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private host: string;
  private port: number;
  private minMs: number;
  private maxMs: number;
  private log: (m: string) => void;

  constructor(private opts: StatusdClientOptions) {
    super();
    const i = opts.addr.lastIndexOf(":");
    this.host = opts.addr.slice(0, i);
    this.port = Number(opts.addr.slice(i + 1));
    if (!this.host || !Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw new Error("invalid statusd address");
    this.minMs = opts.backoffMinMs ?? 500;
    this.maxMs = opts.backoffMaxMs ?? 8000;
    this.log = opts.log ?? ((m) => console.error(`[statusd] ${m}`));
  }

  get connected(): boolean {
    return this._connected;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    const wasUp = !this.stopped;
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    this.socket?.destroy();
    this.socket = undefined;
    this._connected = false;
    this.failPending(new Error("client stopped"));
    // Tell listeners (e.g. a running validation) so nothing waits on a dead client.
    if (wasUp) this.emit("conn", { status: "disconnected" });
  }

  /** Send an allow-listed command; resolves with statusd's reply. `validate` never goes to statusd. */
  sendCommand(cmd: string, args: unknown[]): Promise<Reply> {
    const line = JSON.stringify({ cmd, args, req: `b${++this.reqN}` });
    const v = validateStatusdCommand(cmd, args, line);
    if (!v.ok) return Promise.reject(new Error(v.error));
    if (!this._connected || !this.socket) return Promise.reject(new Error("statusd not connected"));
    const req = `b${this.reqN}`;
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req);
        reject(new Error("statusd reply timeout"));
      }, this.opts.replyTimeoutMs ?? 10_000);
      this.pending.set(req, { resolve, reject, timer });
      this.socket!.write(line + "\n");
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.socket = sock;
    sock.setNoDelay(true);
    let failure: "auth_failed" | "identity_failed" | undefined;
    // the handshake (statusd-auth.ts): nothing but the challenge, then nothing but the proof reply
    let phase: "challenge" | "proof" | "up" = "challenge";
    let chal: { challenge: string; boot_id: string; cnonce: string } | undefined;
    const identityFailed = (why: string) => {
      this.log(`${IDENTITY_FAILED} (${why})`);
      failure = "identity_failed";
      sock.destroy();
    };
    const handshake = (text: string) => {
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(text);
      } catch {
        return identityFailed("non-JSON line before authentication");
      }
      if (!m || typeof m !== "object" || Array.isArray(m)) return identityFailed("unexpected line before authentication");
      if (phase === "challenge") {
        // a refused 5th client gets one E_BUSY reply before the close: not an identity problem
        if (isReply(m) && m.ok === false && m.error === "E_BUSY") {
          this.log("statusd is busy (connection slots full)");
          return sock.destroy();
        }
        const c = parseChallenge(m);
        if (!c) return identityFailed("no valid challenge");
        chal = { ...c, cnonce: nonce() };
        const answer = JSON.stringify({ auth: clientAuth(this.opts.token, c.challenge, c.boot_id), cnonce: chal.cnonce });
        if (Buffer.byteLength(answer) + 1 > MAX_AUTH_LINE) return identityFailed("auth line too long");
        phase = "proof";
        sock.write(answer + "\n");
        return;
      }
      // phase "proof": the reply, checked before anything else is acted on
      if (!isReply(m)) return identityFailed("a line arrived before the server proof");
      if (m.ok !== true) {
        this.log("statusd rejected authentication");
        failure = "auth_failed";
        return sock.destroy();
      }
      if (!chal || !digestEqual(m.server_proof, serverProof(this.opts.token, chal.challenge, chal.cnonce, chal.boot_id))) return identityFailed("server_proof mismatch");
      phase = "up";
      chal = undefined;
      clearTimeout(this.deadline);
      this.clock.reset();
      this.lastStateLag = undefined;
      this.lastSeen = Date.now();
      this.connectedAt = this.lastSeen;
      this._connected = true;
      this.attempt = 0;
      this.emit("conn", { status: "connected", last_seen: this.lastSeen, since: this.connectedAt });
    };
    const splitter = new LineSplitter(
      MAX_LINE,
      (l) => {
        if (this.socket !== sock || sock.destroyed) return;
        if (phase === "up") this.handleLine(l);
        else handshake(l);
      },
      () => {
        this.log("dropped oversize line (> 16 KB) from statusd");
        if (phase !== "up") identityFailed("oversize line before authentication");
      },
    );
    const deadline = setTimeout(() => {
      this.log("statusd connect/auth timed out");
      sock.destroy();
    }, this.opts.connectTimeoutMs ?? 5000);
    sock.on("close", () => clearTimeout(deadline));
    this.deadline = deadline;
    // the client speaks only after statusd's challenge
    sock.on("data", (d: Buffer) => splitter.push(d));
    sock.on("error", () => {}); // 'close' follows
    sock.on("close", () => {
      if (this.socket !== sock) return;
      this.socket = undefined;
      const wasConnected = this._connected;
      this._connected = false;
      this.connectedAt = undefined;
      this.lastStateLag = undefined;
      this.failPending(new Error("statusd disconnected"));
      if (this.stopped) return;
      const retry = this.nextDelay();
      const info: ConnInfo = { status: failure ?? "disconnected", retry_in_ms: retry };
      if (this.lastSeen) info.last_seen = this.lastSeen;
      void wasConnected;
      this.emit("conn", info);
      this.timer = setTimeout(() => this.connect(), retry);
    });
  }

  private handleLine(text: string): void {
    let msg: Line;
    try {
      msg = JSON.parse(text);
    } catch {
      this.log("dropped non-JSON line from statusd");
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    this.lastSeen = Date.now();
    if (msg.type === "reply") {
      const r = msg as Reply;
      if (typeof r.req === "string") {
        const p = this.pending.get(r.req);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(r.req);
          p.resolve(r);
        }
      }
    } else if (msg.type === "hello") {
      this.lastHello = msg as Hello;
      this.lastSettings = this.lastHello.settings;
      this.emit("hello", this.lastHello);
    } else if (msg.type === "settings") {
      this.lastSettings = (msg as any).settings;
      this.emit("settings", msg);
    } else if (msg.type === "state") {
      this.lastStateLag = this.clock.observe(msg.t, this.lastSeen, performance.now());
      this.lastState = msg as StateLine;
      this.emit("state", this.lastState);
    } else if (msg.type === "event") {
      this.emit("event", msg as EventLine);
    }
    this.emit("line", msg);
  }

  private nextDelay(): number {
    const base = Math.min(this.maxMs, this.minMs * 2 ** this.attempt);
    this.attempt++;
    return Math.max(1, Math.round(base * (0.5 + Math.random() * 0.5)));
  }

  private failPending(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
