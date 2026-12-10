// statusd mutual challenge-response (security gate 1, M2; docs/statusd-protocol.md "Authentication", the source of
// truth). H(k, m) = lowercase hex(HMAC-SHA-256(key = the token's bytes as written, m)); parts joined with "|".
//   statusd -> {"challenge":"<32 hex>","boot_id":"<boot_id>"}
//   client  -> {"auth":H(token, "qs-c|" + challenge + "|" + boot_id),"cnonce":"<32 hex>"}
//   statusd -> {"type":"reply",seq,t,ok:false,error:"E_AUTH"} and close, or
//              {"type":"reply",seq,t,ok:true,server_proof:H(token, "qs-s|" + challenge + "|" + cnonce + "|" + boot_id)}
// The client checks server_proof in constant time before it acts on any other line. The raw token never crosses
// the socket. Shared by the bridge (client), the test fake and the dev fake target (server side).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const HEX32_RE = /^[0-9a-f]{32}$/;
/** boot_id goes into the HMAC message: printable, no separator, bounded */
export const BOOT_ID_RE = /^[\x21-\x7b\x7d\x7e]{1,128}$/;
/** the client's answer must stay under statusd's 300-byte pre-auth cap */
export const MAX_AUTH_LINE = 300;
export const IDENTITY_FAILED = "statusd identity check failed";

export const hmacHex = (token: string, msg: string) => createHmac("sha256", Buffer.from(token, "utf8")).update(msg, "utf8").digest("hex");
export const clientAuth = (token: string, challenge: string, bootId: string) => hmacHex(token, `qs-c|${challenge}|${bootId}`);
export const serverProof = (token: string, challenge: string, cnonce: string, bootId: string) => hmacHex(token, `qs-s|${challenge}|${cnonce}|${bootId}`);
export const nonce = () => randomBytes(16).toString("hex");

/** Constant-time comparison of two hex digests (64 chars); anything else is false. */
export function digestEqual(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string" || !/^[0-9a-f]{64}$/.test(presented) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(presented, "hex"), Buffer.from(expected, "hex"));
}

export type Challenge = { challenge: string; boot_id: string };
export function parseChallenge(m: unknown): Challenge | undefined {
  if (!m || typeof m !== "object") return undefined;
  const { challenge, boot_id } = m as Record<string, unknown>;
  if (typeof challenge !== "string" || !HEX32_RE.test(challenge)) return undefined;
  if (typeof boot_id !== "string" || !BOOT_ID_RE.test(boot_id)) return undefined;
  return { challenge, boot_id };
}

/** The auth reply is the standard reply line (docs/statusd-protocol.md: its kind field is `type`). */
export const isReply = (m: Record<string, unknown>) => m.type === "reply";

/** A standard reply line, as the fakes send it (seq and t like every statusd line). */
export const replyLine = (seq: number, body: Record<string, unknown>) =>
  JSON.stringify({ type: "reply", seq, t: String(BigInt(Date.now()) * 1_000_000n), ...body });
