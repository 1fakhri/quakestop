// Host-header check (DNS-rebinding guard): only the loopback console origin is served.
import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";
import { allowedHost } from "../lib/host";

const req = (host: string | null) => {
  const r = new NextRequest("http://127.0.0.1:4310/line");
  if (host === null) r.headers.delete("host");
  else r.headers.set("host", host);
  return r;
};

describe("allowedHost", () => {
  it("accepts only 127.0.0.1:4310 and localhost:4310", () => {
    expect(allowedHost("127.0.0.1:4310")).toBe(true);
    expect(allowedHost("localhost:4310")).toBe(true);
    expect(allowedHost("LOCALHOST:4310")).toBe(true);
    for (const h of [null, "", "evil.example:4310", "127.0.0.1", "127.0.0.1:80", "localhost.evil.example:4310", "192.168.1.5:4310", "[::1]:4310", "127.0.0.1:4310.evil"]) {
      expect(allowedHost(h), String(h)).toBe(false);
    }
  });
});

describe("proxy", () => {
  it("answers 421 for a foreign Host header", async () => {
    const res = proxy(req("evil.example:4310"));
    expect(res.status).toBe(421);
  });

  it("passes loopback requests through", () => {
    const res = proxy(req("127.0.0.1:4310"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
