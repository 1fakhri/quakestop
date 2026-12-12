// The strip's "lag" must not depend on the target's clock agreeing with the host's (final captures, defect 1:
// the QEMU guest ran ~172 s behind, and the strip read "lag 171170 ms").
import { describe, it, expect } from "vitest";
import { ClockOffset } from "../clock-offset.ts";

/** epoch ms around the captures; every stamp and host time below is relative to it */
const H = 1_797_099_015_000;
const ns = (ms: number) => (BigInt(Math.round((H + ms) * 1000)) * 1000n).toString();
const BEHIND = 172_000; // the target's clock, ms behind the host's
/** observe(stamp ms, host receive ms, monotonic ms), all relative to H */
const obs = (c: ClockOffset, stampMs: number, hostMs: number, monoMs: number) => c.observe(ns(stampMs), H + hostMs, monoMs);

describe("ClockOffset", () => {
  it("reads 0 lag on a target clock 172 s behind the host, and reports the offset", () => {
    const c = new ClockOffset();
    let r;
    // 10 Hz state lines, each 0.4 ms in transit
    for (let i = 0; i < 20; i++) {
      const host = i * 100;
      r = obs(c, host - BEHIND - 0.4, host, i * 100);
    }
    expect(r!.lagMs).toBeCloseTo(0, 6);
    expect(r!.offsetMs).toBeCloseTo(BEHIND + 0.4, 3);
  });

  it("reads 0 lag on a target clock ahead of the host", () => {
    const c = new ClockOffset();
    obs(c, 1_000_000 + 5_000, 1_000_000, 0);
    const r = obs(c, 1_000_100 + 5_000, 1_000_100, 100);
    expect(r!.lagMs).toBe(0);
    expect(r!.offsetMs).toBe(-5_000);
  });

  it("shows a line that arrives late as lag over the link's fastest delivery", () => {
    const c = new ClockOffset();
    for (let i = 0; i < 10; i++) obs(c, i * 100 - BEHIND, i * 100 + 1, i * 100);
    // statusd stamped this line at 1000 (its clock), it reached the host 250 ms later than the others did
    const r = obs(c, 1000 - BEHIND, 1000 + 1 + 250, 1000);
    expect(r!.lagMs).toBe(250);
    expect(r!.offsetMs).toBe(BEHIND + 1);
  });

  it("follows a target clock that is stepped forward (run-quakestop.sh setting it from the host) at once", () => {
    const c = new ClockOffset();
    for (let i = 0; i < 10; i++) obs(c, i * 100 - BEHIND, i * 100 + 1, i * 100);
    const r = obs(c, 1000, 1000 + 1, 1000);
    expect(r!.lagMs).toBe(0);
    expect(r!.offsetMs).toBe(1);
  });

  it("forgets the old offset after the window, so a clock stepped back stops reading as lag", () => {
    const c = new ClockOffset(60_000);
    obs(c, 0, 1, 0);
    // the target's clock jumps 5 s back: it reads as 5 s of lag until the old minimum leaves the window
    expect(obs(c, 100 - 5_000, 101, 100)!.lagMs).toBe(5_000);
    let r;
    for (let t = 200; t <= 61_000; t += 100) r = obs(c, t - 5_000, t + 1, t);
    expect(r!.lagMs).toBe(0);
    expect(r!.offsetMs).toBe(5_001);
  });

  it("starts over on reset (a new connection), and ignores lines without a usable stamp", () => {
    const c = new ClockOffset();
    obs(c, 0, 1, 0);
    c.reset();
    expect(c.offsetMs).toBeUndefined();
    expect(c.observe("not a number", 5, 5)).toBeUndefined();
    expect(c.observe(undefined, 5, 5)).toBeUndefined();
    expect(obs(c, 10 - BEHIND, 10, 10)).toEqual({ lagMs: 0, offsetMs: BEHIND });
  });
});
