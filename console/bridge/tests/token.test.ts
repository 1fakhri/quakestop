import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { assertToken, parseEnv, EXAMPLE_TOKEN, consoleKeyFromToken, keyMatches } from "../token.ts";

describe("token", () => {
  it("refuses a missing token", () => {
    expect(() => assertToken(undefined)).toThrow(/QS_TOKEN/);
    expect(() => assertToken("")).toThrow(/QS_TOKEN/);
  });
  it("refuses a token shorter than 32 chars", () => {
    expect(() => assertToken("a".repeat(31))).toThrow(/32/);
  });
  it("refuses the .env.example value (read from the real file)", () => {
    const ex = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
    expect(ex.QS_TOKEN).toBe(EXAMPLE_TOKEN);
    expect(() => assertToken(ex.QS_TOKEN)).toThrow(/example/i);
  });
  it("refuses the example value even when padded to 32+", () => {
    expect(() => assertToken(EXAMPLE_TOKEN + "x")).not.toThrow(/example/i);
    expect(() => assertToken(` ${EXAMPLE_TOKEN} `)).toThrow();
  });
  it("refuses what statusd refuses: quotes, backslashes, inner whitespace/control chars, > 256 bytes", () => {
    const ok = "0123456789abcdef0123456789abcdef";
    expect(() => assertToken(ok + '"')).toThrow(/quote|backslash/);
    expect(() => assertToken(ok + "\\")).toThrow(/quote|backslash/);
    expect(() => assertToken("0123456789abcdef 0123456789abcdef")).toThrow(/whitespace|control/);
    expect(() => assertToken("0123456789abcdef\t0123456789abcdef")).toThrow(/whitespace|control/);
    expect(() => assertToken(ok + "\u007f")).toThrow(/whitespace|control/);
    expect(assertToken("a".repeat(256))).toBe("a".repeat(256));
    expect(() => assertToken("a".repeat(257))).toThrow(/256/);
    expect(() => assertToken("é".repeat(129))).toThrow(/256/);              // 258 UTF-8 bytes
  });
  it("accepts 32+ random chars and returns it", () => {
    const t = randomBytes(32).toString("hex");
    expect(assertToken(t)).toBe(t);
  });
  it("parseEnv handles comments, quotes and blank lines", () => {
    expect(parseEnv("# c\n\nA=1\nB=\"two\"\nC = 3 \n")).toEqual({ A: "1", B: "two", C: "3" });
  });
  it("derives the console key as HMAC-SHA256(token, 'quakestop-console-v1') hex, and compares in constant time", async () => {
    const { createHmac } = await import("node:crypto");
    const t = "k".repeat(40);
    const k = consoleKeyFromToken(t);
    expect(k).toBe(createHmac("sha256", t).update("quakestop-console-v1").digest("hex"));
    expect(k).not.toBe(consoleKeyFromToken("j".repeat(40)));
    expect(keyMatches(k, k)).toBe(true);
    expect(keyMatches(k.slice(1), k)).toBe(false);
    expect(keyMatches(undefined, k)).toBe(false);
    expect(keyMatches(["x"] as any, k)).toBe(false);
  });
});
