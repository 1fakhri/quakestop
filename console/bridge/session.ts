// Console sessions (security gate 1, M1). run-quakestop.sh mints a one-time launch secret per run and prints
// http://127.0.0.1:4310/#k=<secret>. The console sends it once to POST /api/session; the bridge checks it in
// constant time, burns it, and sets an HttpOnly, SameSite=Strict, Path=/ session cookie: random, held in memory
// only, gone when the bridge exits. Commands, the WebSocket and every other /api/* route require that cookie.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "qs_session";
export const SECRET_RE = /^[0-9a-f]{32,128}$/;
const SESSION_RE = /^[0-9a-f]{64}$/;
const MAX_SESSIONS = 64;

const sha = (x: string) => createHash("sha256").update(x, "utf8").digest();

export class Sessions {
  /** sha256 of each unused launch secret (the browser link's, and the smoke's when run-quakestop.sh minted one) */
  private secrets: Buffer[] = [];
  /** sha256 of each live session value, oldest first */
  private live: string[] = [];

  /**
   * @param launchSecret the one-time secret(s) from run-quakestop.sh (QS_LAUNCH_SECRET; at most two, comma-separated)
   * @param devSession dev/e2e only (QS_DEV_SESSION): a session value accepted without an exchange
   */
  constructor(launchSecret?: string, devSession?: string) {
    if (launchSecret !== undefined) {
      const list = launchSecret.split(",");
      if (list.length > 2 || !list.every((x) => SECRET_RE.test(x))) throw new Error("QS_LAUNCH_SECRET must be one or two secrets of 32 to 128 lowercase hex characters");
      this.secrets = list.map(sha);
    }
    if (devSession !== undefined) {
      if (!SESSION_RE.test(devSession)) throw new Error("QS_DEV_SESSION must be 64 lowercase hex characters");
      this.live.push(sha(devSession).toString("hex"));
    }
  }

  get hasSecret(): boolean {
    return this.secrets.length > 0;
  }

  /** Burns the launch secret and returns a new session value, or undefined (wrong, missing or already used). */
  exchange(presented: unknown): string | undefined {
    if (typeof presented !== "string" || !SECRET_RE.test(presented)) return undefined;
    const h = sha(presented);
    // compare against every unused secret (no early exit), so which one matched does not show in the timing
    let hit = -1;
    this.secrets.forEach((x, i) => {
      if (timingSafeEqual(h, x)) hit = i;
    });
    if (hit < 0) return undefined;
    this.secrets.splice(hit, 1);
    const value = randomBytes(32).toString("hex");
    this.live.push(sha(value).toString("hex"));
    while (this.live.length > MAX_SESSIONS) this.live.shift();
    return value;
  }

  /** True when the request's Cookie header carries a live session. */
  valid(cookieHeader: string | string[] | undefined): boolean {
    const v = cookieValue(cookieHeader);
    if (!v || !SESSION_RE.test(v)) return false;
    const h = sha(v);
    let found = false;
    for (const x of this.live) if (timingSafeEqual(h, Buffer.from(x, "hex"))) found = true;
    return found;
  }
}

export function cookieValue(header: string | string[] | undefined, name = SESSION_COOKIE): string | undefined {
  const all = Array.isArray(header) ? header.join("; ") : header ?? "";
  for (const part of all.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export const setCookie = (value: string) => `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/`;
