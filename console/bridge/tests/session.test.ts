import { describe, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { Sessions, cookieValue, setCookie } from "../session.ts";

const hex = (n = 32) => randomBytes(n).toString("hex");

describe("Sessions (M1)", () => {
  it("each launch secret works once; a session value is valid only as a cookie", () => {
    const a = hex(), b = hex();
    const s = new Sessions(`${a},${b}`);
    const v1 = s.exchange(a)!;
    expect(v1).toMatch(/^[0-9a-f]{64}$/);
    expect(s.exchange(a)).toBeUndefined(); // burned
    const v2 = s.exchange(b)!;
    expect(v2).not.toBe(v1);
    expect(s.exchange(b)).toBeUndefined();
    expect(s.valid(`qs_session=${v1}`)).toBe(true);
    expect(s.valid(`other=1; qs_session=${v2}`)).toBe(true);
    expect(s.valid(`qs_session=${hex()}`)).toBe(false);
    expect(s.valid(undefined)).toBe(false);
  });

  it("refuses malformed secrets and more than two", () => {
    expect(() => new Sessions("short")).toThrow();
    expect(() => new Sessions(`${hex()},${hex()},${hex()}`)).toThrow();
    expect(() => new Sessions(hex().toUpperCase())).toThrow();
    const s = new Sessions();
    expect(s.exchange(hex())).toBeUndefined(); // no secret at all: nothing to exchange
  });

  it("a dev session is valid without an exchange", () => {
    const d = hex();
    expect(new Sessions(undefined, d).valid(`qs_session=${d}`)).toBe(true);
  });

  it("cookie attributes and parsing", () => {
    expect(setCookie("ab")).toBe("qs_session=ab; HttpOnly; SameSite=Strict; Path=/");
    expect(cookieValue(["a=1", "qs_session=x; b=2"])).toBe("x");
  });
});
