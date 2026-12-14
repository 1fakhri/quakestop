// The status strip's "lag".
//
// WHAT LAG MEANS: how much later than the link's fastest delivery the latest statusd state line reached the bridge.
// It is queueing, a stalled link or a busy bridge or target: the part of a line's delay that is not the link's
// constant floor. It is not the absolute one-way delay (which one-way stamps cannot measure, see below).
//
// HOW: statusd stamps every line with the target's CLOCK_REALTIME (`t`). For each line, d = host receive time − stamp
// = (host clock − target clock) + transit. The target's clock need not agree with the host's: the QEMU guest ran
// ~172 s behind during the final captures, and it drifts (it lost ~6 ms a second during the live re-capture, then
// caught up in jumps: 172 s behind one day, 17 s the next). So the bridge never compares a stamp with its own clock
// directly. It estimates the offset as the floor of d, the classic one-way estimate (Moon, Skelly & Towsley, 1999):
//   - Lines are kept as the lowest d per 1 s bucket (the delay floor in that second; queueing only adds to d).
//   - The floor is a line, not a constant, so drift is tracked: its slope is the lower convex hull's edge over the
//     buckets' mean time in the last FIT_WINDOW_MS, and the offset now is the lowest line of that slope under every
//     bucket, extrapolated to now.
//   - lag = this line's d − that offset (never below 0), with the offset taken at the line's send time on a
//     drifting clock.
// Steps (someone sets either clock, or the guest catches up in a jump):
//   - A line more than STEP_MS under the floor cannot be queueing, so the target's clock jumped forward (or the
//     host's back): re-anchor on it at once, keeping the drift rate.
//   - Lines more than STEP_MS over the floor are lag, and do not move the floor. Only a run of them that arrives
//     regularly for STEP_CONFIRM_MS and lies on a straight floor of its own (a clock stepped back, still drifting at a
//     steady rate) is taken as the new floor. A link that stalls delivers nothing and then a burst whose last lines
//     are back on the floor, so a stall always reads as lag. (While nothing arrives at all, the console counts the
//     silence; see StatusStrip.)
// Limits, stated: the constant part of the transit (well under a millisecond over QEMU's loopback) is folded into the
// offset, because one-way delay cannot be separated from clock offset without a round trip. For the same reason a
// delay that holds steady (or grows at a steady rate) for longer than STEP_CONFIRM_MS reads as a clock step (or drift)
// after that time, and a change in the drift rate shows as a bump of a few tens of ms until the new rate is confirmed.

/** width of a floor bucket: its lowest line stands for the floor in that span */
export const BUCKET_MS = 1_000;
/** the drift rate is fitted over this much of the floor */
export const FIT_WINDOW_MS = 30_000;
/** a line further than this from the floor is not jitter: lag (above) or a clock step (below) */
export const STEP_MS = 20;
/** lines above the floor this long, regular and on a straight floor of their own, are a clock stepped back */
export const STEP_CONFIRM_MS = 5_000;
/** a drift rate is fitted over as little as this much floor (two buckets), so lines on a fast-drifting clock keep
 *  feeding the floor from the start instead of all reading as lag; before that the last rate (or 0) stands */
const MIN_FIT_SPAN_MS = BUCKET_MS;
/** a fit beyond this is clamped. 5 % was too tight: QEMU (TCG) on a loaded host was measured 2026-12-14 losing
 *  2 s in 30 s (~7 %, the strip read a lag growing ~90 ms/s while lines arrived on time), so 20 % */
const MAX_DRIFT = 0.2;

export interface LagReading {
  /** ms this line arrived later than the link's fastest delivery, the target's clock offset and drift removed (≥ 0) */
  lagMs: number;
  /** host clock − target clock now, ms (positive: the target's clock is behind), transit's minimum included */
  offsetMs: number;
}

/** a bucket's lowest line: monotonic receive time `x` (ms) and its d (receive − stamp, ms) */
interface Pt {
  x: number;
  d: number;
  /** monotonic start of the bucket */
  b: number;
}

function addTo(list: Pt[], x: number, d: number): void {
  const last = list[list.length - 1];
  if (last && x - last.b < BUCKET_MS) {
    if (d < last.d) {
      last.x = x;
      last.d = d;
    }
  } else list.push({ x, d, b: x });
}

/** Andrew's monotone chain, lower half: points sorted by x */
function lowerHull(p: Pt[]): Pt[] {
  const h: Pt[] = [];
  for (const q of p) {
    while (h.length >= 2) {
      const o = h[h.length - 2], a = h[h.length - 1];
      if ((a.x - o.x) * (q.d - o.d) - (a.d - o.d) * (q.x - o.x) > 0) break;
      h.pop();
    }
    h.push(q);
  }
  return h;
}

/** the drift rate of a floor (ms per ms): the lower hull's edge over the points' mean time; undefined if too short */
function fitSlope(p: Pt[], minSpan: number): number | undefined {
  if (p.length < 2 || p[p.length - 1].x - p[0].x < minSpan) return undefined;
  const h = lowerHull(p);
  if (h.length < 2) return undefined;
  const mx = p.reduce((s, q) => s + q.x, 0) / p.length;
  let i = 0;
  while (i < h.length - 2 && h[i + 1].x < mx) i++;
  const slope = (h[i + 1].d - h[i].d) / (h[i + 1].x - h[i].x);
  return Math.max(-MAX_DRIFT, Math.min(MAX_DRIFT, slope));
}

/** the lowest line of `slope` under every point, at time `at` */
function floorAt(p: Pt[], slope: number, at: number): number {
  let best = Infinity;
  for (const q of p) best = Math.min(best, q.d + slope * (at - q.x));
  return best;
}

export class ClockOffset {
  /** buckets accepted as the delay floor, oldest first */
  private floor: Pt[] = [];
  /** buckets of the current run of lines above the floor (lag, or a clock stepped back) */
  private high: Pt[] = [];
  private highSince?: number;
  /** drift: change of (host − target) per ms of host time; kept across re-anchors */
  private slope = 0;
  private last?: number;

  /** Forget everything (a new statusd connection). */
  reset(): void {
    this.floor = [];
    this.high = [];
    this.highSince = undefined;
    this.slope = 0;
    this.last = undefined;
  }

  /** The current estimate of host − target, ms; undefined before the first stamped line. */
  get offsetMs(): number | undefined {
    return this.last;
  }

  /**
   * One line: its stamp (`t`, ns as a decimal string), the host's wall-clock receive time (ms) and a monotonic time
   * (ms, for the buckets and the drift: unaffected by host clock steps). Undefined for a line without a usable stamp.
   */
  observe(tNs: unknown, hostMs: number, monoMs: number): LagReading | undefined {
    if (typeof tNs !== "string" || !/^\d{1,20}$/.test(tNs) || !Number.isFinite(hostMs) || !Number.isFinite(monoMs)) return undefined;
    const tMs = Number(BigInt(tNs) / 1000n) / 1000;
    const d = hostMs - tMs;
    const at = monoMs;
    // the floor's window; its newest bucket always stays, so a long run above it is still measured against it
    while (this.floor.length > 1 && at - this.floor[0].x > FIT_WINDOW_MS) this.floor.shift();

    const pred = this.floor.length ? floorAt(this.floor, this.slope, at) : undefined;
    if (pred === undefined || d < pred - STEP_MS) {
      // the first line, or a floor that dropped further than any jitter: a clock step; re-anchor, keep the rate
      this.floor = [];
      this.clearHigh();
      addTo(this.floor, at, d);
    } else if (d > pred + STEP_MS) {
      // above the floor: lag. A run that lasts, arrives regularly and sits on a straight floor is a step back.
      this.highSince ??= at;
      addTo(this.high, at, d);
      while (this.high.length > 1 && at - this.high[0].x > STEP_CONFIRM_MS) this.high.shift();
      if (at - this.highSince >= STEP_CONFIRM_MS && this.high.length >= (0.6 * STEP_CONFIRM_MS) / BUCKET_MS && this.straight(this.high)) {
        this.slope = fitSlope(this.high, BUCKET_MS) ?? this.slope;
        this.floor = this.high;
        this.clearHigh();
      }
    } else {
      addTo(this.floor, at, d);
      this.clearHigh();
    }
    this.slope = fitSlope(this.floor, MIN_FIT_SPAN_MS) ?? this.slope;
    const offsetMs = floorAt(this.floor, this.slope, at);
    this.last = offsetMs;
    // the floor is due at the line's send time (now − lag), not now: on a drifting clock, d − floor(now) is short by
    // slope × lag (18 ms on a 3 s stall at 6 ms/s), so lag = (d − floor(now)) / (1 − slope)
    return { lagMs: Math.max(0, (d - offsetMs) / (1 - this.slope)), offsetMs };
  }

  private clearHigh(): void {
    this.high = [];
    this.highSince = undefined;
  }

  /** a run of buckets that lie on one floor line (within STEP_MS), at a drift rate a clock could have */
  private straight(p: Pt[]): boolean {
    const slope = fitSlope(p, BUCKET_MS) ?? this.slope;
    const base = p[0];
    const off = floorAt(p, slope, base.x);
    return p.every((q) => q.d - (off + slope * (q.x - base.x)) <= STEP_MS);
  }
}
