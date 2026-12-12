// The strip's "lag" must not depend on the target's clock agreeing with the host's (final captures, defect 1:
// the QEMU guest ran ~172 s behind, and the strip read "lag 171170 ms"), nor on the guest's clock keeping the host's
// rate (live re-capture: the lag read 74 ms at connect and 312–360 ms two minutes later, as the guest drifted).
import { describe, it, expect } from "vitest";
import { ClockOffset, STEP_CONFIRM_MS } from "../clock-offset.ts";

/** epoch ms around the captures; every stamp and host time below is relative to it */
const H = 1_797_099_015_000;
const ns = (ms: number) => (BigInt(Math.round((H + ms) * 1000)) * 1000n).toString();
const BEHIND = 172_000; // the target's clock, ms behind the host's
/** observe(stamp ms, host receive ms, monotonic ms), all relative to H */
const obs = (c: ClockOffset, stampMs: number, hostMs: number, monoMs: number) => c.observe(ns(stampMs), H + hostMs, monoMs);

/** seeded PRNG (mulberry32), so a failure reproduces */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN_TRANSIT = 0.3;
interface Sim {
  /** host − target clock at host time `s` (ms): offset, drift, steps */
  off: (s: number) => number;
  /** seconds of 10 Hz state lines */
  seconds: number;
  /** extra delay (ms) for a line statusd stamped at host time `s`: queueing; default none */
  extra?: (s: number) => number;
  /** the host time a line sent at `s` and due at `recv` really arrives (a stall holds lines back) */
  deliver?: (s: number, recv: number) => number;
  seed?: number;
}
interface Seen { s: number; recv: number; lag: number; offset: number; /** the delay the line really had over the fastest transit */ truth: number }

/** 10 Hz state lines: each stamped by the target at host time s, in transit 0.3–2.3 ms (plus 3 % queueing spikes of
 *  20–60 ms), fed to the estimator in order. Returns each line's reading next to its true excess delay. */
function simulate(c: ClockOffset, sim: Sim): Seen[] {
  const r = rng(sim.seed ?? 7);
  const lines: { s: number; stamp: number; recv: number }[] = [];
  for (let i = 0; i < sim.seconds * 10; i++) {
    const s = i * 100;
    const spike = r() < 0.03 ? 20 + r() * 40 : 0;
    const due = s + MIN_TRANSIT + r() * 2 + spike + (sim.extra?.(s) ?? 0);
    const recv = sim.deliver ? sim.deliver(s, due) : due;
    // one TCP stream: a line held up holds up the lines behind it, and none overtakes another
    lines.push({ s, stamp: s - sim.off(s), recv: Math.max(recv, lines.at(-1)?.recv ?? -Infinity) });
  }
  return lines.map((l) => {
    const rd = obs(c, l.stamp, l.recv, l.recv)!;
    return { s: l.s, recv: l.recv, lag: rd.lagMs, offset: rd.offsetMs, truth: l.recv - l.s - MIN_TRANSIT };
  });
}
const worstError = (seen: Seen[]) => Math.max(...seen.map((x) => Math.abs(x.lag - x.truth)));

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

  it("starts over on reset (a new connection), and ignores lines without a usable stamp", () => {
    const c = new ClockOffset();
    obs(c, 0, 1, 0);
    c.reset();
    expect(c.offsetMs).toBeUndefined();
    expect(c.observe("not a number", 5, 5)).toBeUndefined();
    expect(c.observe(undefined, 5, 5)).toBeUndefined();
    expect(obs(c, 10 - BEHIND, 10, 10)).toEqual({ lagMs: 0, offsetMs: BEHIND });
  });

  // ------------------------------------------------------------------ drift (live re-capture: 74 ms → 360 ms)
  it("tracks a target clock that loses 6 ms per second: the lag stays the line's real delay for 5 minutes", () => {
    const c = new ClockOffset();
    const seen = simulate(c, { seconds: 300, off: (s) => BEHIND + 0.006 * s });
    // the first seconds have no drift estimate yet; after that, every line within a few ms of its real delay
    expect(worstError(seen.filter((x) => x.s >= 5_000))).toBeLessThan(8);
    // the spikes still read as lag (queueing is what the strip is for)
    expect(Math.max(...seen.map((x) => x.lag))).toBeGreaterThan(20);
    // and the offset follows the drift: 172 s + 1.8 s after 5 minutes
    expect(seen.at(-1)!.offset).toBeGreaterThan(BEHIND + 1_790);
    expect(seen.at(-1)!.offset).toBeLessThan(BEHIND + 1_801);
  });

  it("tracks a target clock that gains 4 ms per second (drift the other way)", () => {
    const c = new ClockOffset();
    const seen = simulate(c, { seconds: 180, off: (s) => BEHIND - 0.004 * s, seed: 11 });
    expect(worstError(seen.filter((x) => x.s >= 5_000))).toBeLessThan(8);
  });

  it("follows a change in the drift rate (the guest slows down under load) with a bounded bump", () => {
    const c = new ClockOffset();
    const seen = simulate(c, { seconds: 150, off: (s) => BEHIND + (s < 60_000 ? 0 : 0.006 * (s - 60_000)), seed: 3 });
    expect(worstError(seen.filter((x) => x.s >= 5_000))).toBeLessThan(100);
    expect(worstError(seen.filter((x) => x.s >= 80_000))).toBeLessThan(8);
  });

  // ------------------------------------------------------------------ steps
  it("re-anchors on clock steps: forward at once, back after the step is confirmed, drift tracked throughout", () => {
    const c = new ClockOffset();
    // drifting 5 ms/s; at 60 s the target's clock is stepped 2 s forward, at 150 s 3 s back
    const off = (s: number) => BEHIND + 0.005 * s - (s >= 60_000 ? 2_000 : 0) + (s >= 150_000 ? 3_000 : 0);
    const seen = simulate(c, { seconds: 240, off, seed: 5 });
    // forward: the very next line reads its real delay
    expect(worstError(seen.filter((x) => x.s >= 5_000 && x.s < 150_000))).toBeLessThan(8);
    // back: indistinguishable from a sudden 3 s delay at first, so it reads as lag (no line is hidden)...
    const first = seen.find((x) => x.s >= 150_000)!;
    // (read as a held line, so scaled by 1 / (1 − drift): 3 s / 0.995)
    expect(first.lag).toBeGreaterThan(2_990);
    expect(first.lag).toBeLessThan(3_030);
    // ...until it has held steady for STEP_CONFIRM_MS of regular lines; then the offset moves and lag is real again
    expect(worstError(seen.filter((x) => x.s >= 150_000 + STEP_CONFIRM_MS + 1_000))).toBeLessThan(8);
  });

  // ------------------------------------------------------------------ a real transport stall must still show
  it("shows a transport stall as lag and keeps the offset: lines held 3 s arrive 3 s late", () => {
    const c = new ClockOffset();
    const off = (s: number) => BEHIND + 0.006 * s;
    // the link halts from 100 s to 103 s: every line sent meanwhile arrives at 103 s, in a burst
    const seen = simulate(c, { seconds: 200, off, deliver: (s, recv) => (s >= 100_000 && s < 103_000 ? 103_000 + (recv - s) : recv), seed: 9 });
    const oldest = seen.find((x) => x.s === 100_000)!;
    expect(oldest.lag).toBeGreaterThan(2_990);
    expect(oldest.lag).toBeLessThan(3_010);
    // each held line reads its own hold time, and nothing is absorbed into the offset
    expect(worstError(seen.filter((x) => x.s >= 5_000))).toBeLessThan(8);
    const after = seen.find((x) => x.s >= 103_000)!;
    expect(Math.abs(after.offset - (off(after.s) + MIN_TRANSIT))).toBeLessThan(8);
  });

  it("shows a sustained 400 ms delay as lag for as long as it lasts (3 s)", () => {
    const c = new ClockOffset();
    const seen = simulate(c, { seconds: 120, off: (s) => BEHIND + 0.006 * s, extra: (s) => (s >= 60_000 && s < 63_000 ? 400 : 0), seed: 13 });
    const slow = seen.filter((x) => x.s >= 60_000 && x.s < 63_000);
    expect(Math.min(...slow.map((x) => x.lag))).toBeGreaterThan(390);
    expect(worstError(seen.filter((x) => x.s >= 5_000))).toBeLessThan(8);
  });

  it("documents the limit: a delay that holds steady for longer than STEP_CONFIRM_MS is read as a clock step", () => {
    // one-way stamps cannot tell a link that is late by a constant amount from a clock that is behind by it
    const c = new ClockOffset();
    const seen = simulate(c, { seconds: 120, off: () => BEHIND, extra: (s) => (s >= 60_000 ? 400 : 0), seed: 17 });
    expect(seen.find((x) => x.s >= 60_000)!.lag).toBeGreaterThan(390);
    expect(seen.at(-1)!.lag).toBeLessThan(70);
  });
});
