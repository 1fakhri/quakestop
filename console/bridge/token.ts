import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const EXAMPLE_TOKEN = "replace-with-at-least-32-random-characters";
export const MIN_TOKEN_LEN = 32;
export const MAX_TOKEN_BYTES = 256;

/** Throws unless QS_TOKEN is present, 32..256 bytes, has no whitespace, control characters, quote or
 * backslash, and is not the .env.example value: statusd's qs_token_ok() rules, so the auth line
 * never needs escaping and fits statusd's 300-byte pre-auth cap. Never echoes the value. */
export function assertToken(token: string | undefined): string {
  if (!token) throw new Error("QS_TOKEN is missing: set it in .env (32+ random characters)");
  if (token.trim() === EXAMPLE_TOKEN) throw new Error("QS_TOKEN equals the .env.example value: generate a real one");
  if (token !== token.trim()) throw new Error("QS_TOKEN must not have leading or trailing whitespace");
  if (/[\u0000-\u0020\u007f]/.test(token)) throw new Error("QS_TOKEN contains whitespace or control characters");
  if (/["\\]/.test(token)) throw new Error("QS_TOKEN contains a quote or backslash");
  if (Buffer.byteLength(token, "utf8") > MAX_TOKEN_BYTES) throw new Error(`QS_TOKEN is longer than ${MAX_TOKEN_BYTES} bytes`);
  if (token.length < MIN_TOKEN_LEN) throw new Error(`QS_TOKEN is shorter than ${MIN_TOKEN_LEN} characters`);
  return token;
}

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    let v = line.slice(i + 1).trim();
    if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

/** Credential the console presents to the bridge (header X-QS-Key / WS subprotocol qs-key.<hex>). Derived, never stored or logged. */
export function consoleKeyFromToken(token: string): string {
  return createHmac("sha256", token).update("quakestop-console-v1").digest("hex");
}

/** Constant-time comparison of a presented key against the expected key. */
export function keyMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
