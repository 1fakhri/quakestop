// The status strip's "lag": how much later than the link's fastest delivery the latest statusd line reached the
// bridge. statusd stamps every line with the target's CLOCK_REALTIME (`t`), and the target's clock need not agree
// with the host's (the QEMU guest ran ~172 s behind during the final captures). So the bridge never compares a stamp
// with its own clock directly: it estimates the offset between the two clocks as the smallest (host receive time −
// stamp) seen over the last `windowMs` of the connection, and reports each line's lag relative to that.
//
// What that does and does not measure: (receive − stamp) = clock offset + transit time. The minimum over the window
// is the offset plus the fastest transit seen; lag is the excess over it, i.e. queueing, a stalled link or a busy
// bridge. The constant part of the transit (well under a millisecond over QEMU's loopback) is folded into the offset;
// one-way delay cannot be separated from clock offset without a round trip. A delay that stays up for longer than the
// window is absorbed into the offset; the window also lets the estimate recover from a target clock stepped back.
// A clock stepped forward (run-quakestop.sh setting it from the host) is followed at once.

export const CLOCK_WINDOW_MS = 60_000;

export interface LagReading {
  /** ms this line arrived later than the fastest line in the window (≥ 0) */
  lagMs: number;
  /** host clock − target clock, ms (positive: the target's clock is behind), transit's minimum included */
  offsetMs: number;
}

export class ClockOffset {
  /** monotonic deque: increasing `d` (receive − stamp, ms), oldest first */
  private win: { at: number; d: number }[] = [];
  constructor(private readonly windowMs = CLOCK_WINDOW_MS) {}

  /** Forget everything (a new statusd connection). */
  reset(): void {
    this.win = [];
  }

  /** The current estimate of host − target, ms; undefined before the first stamped line. */
  get offsetMs(): number | undefined {
    return this.win[0]?.d;
  }

  /**
   * One line: its stamp (`t`, ns as a decimal string), the host's wall-clock receive time (ms) and a monotonic time
   * (ms, for the window: unaffected by host clock steps). Undefined for a line without a usable stamp.
   */
  observe(tNs: unknown, hostMs: number, monoMs: number): LagReading | undefined {
    if (typeof tNs !== "string" || !/^\d{1,20}$/.test(tNs) || !Number.isFinite(hostMs) || !Number.isFinite(monoMs)) return undefined;
    const tMs = Number(BigInt(tNs) / 1000n) / 1000;
    const d = hostMs - tMs;
    while (this.win.length && monoMs - this.win[0].at > this.windowMs) this.win.shift();
    while (this.win.length && this.win[this.win.length - 1].d >= d) this.win.pop();
    this.win.push({ at: monoMs, d });
    const offsetMs = this.win[0].d;
    return { lagMs: Math.max(0, d - offsetMs), offsetMs };
  }
}
