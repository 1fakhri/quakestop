// Canvas text helpers. A canvas `font` string cannot hold `var(...)`: the assignment is ignored and the canvas keeps
// its default 10px sans-serif (UI review 3, M2). So the families are read from their CSS variables here.

/** "<px>px <mono family>", resolved from --font-mono on `el` (or an ancestor): machine data only (v2). */
export function canvasMono(el: Element, px: number): string {
  const fam = getComputedStyle(el).getPropertyValue("--font-mono").trim();
  return `${px}px ${fam || "ui-monospace, monospace"}`;
}

/** "<weight> <px>px <sans family>" (Barlow, tabular figures come from the font): labels and numbers on canvases (v2). */
export function canvasSans(el: Element, px: number, weight = 500): string {
  const fam = getComputedStyle(el).getPropertyValue("--font-sans").trim();
  return `${weight} ${px}px ${fam || "Barlow, system-ui, sans-serif"}`;
}

/**
 * Where a marker's label chip goes: its left x (the chip is `tw` wide, drawn from lx − 2 to lx + tw + 2) beside its
 * line at `x` in a `w`-wide strip, never over any marker line (`others`: the other markers' x).
 * In order: 4 px from its own line on the side away from the nearest other marker (UI review 3, M3), then the other
 * side, then past every marker line (the live re-capture's CI.LRL: the decision line 33 px from the right edge and
 * 23 px right of the trigger, so its chip could go neither right nor left of its own line). Only that last placement
 * stands apart from its line, so it asks for a `leader` from the chip to the line. If no placement is clear, the
 * first that fits the strip.
 */
export function placeMarkerLabel(x: number, tw: number, w: number, others: number[]): { lx: number; leader: boolean } {
  const lines = [x, ...others];
  const fits = (lx: number) => lx >= 0 && lx + tw <= w;
  const clear = (lx: number) => lines.every((l) => l < lx - 3 || l > lx + tw + 3);
  const nearest = others.reduce<number | undefined>((n, o) => (n === undefined || Math.abs(o - x) < Math.abs(n - x) ? o : n), undefined);
  const preferLeft = nearest !== undefined && nearest > x;
  const right = x + 4, left = x - 4 - tw;
  const pastRight = Math.max(...lines) + 4, pastLeft = Math.min(...lines) - 4 - tw;
  const beside = preferLeft ? [left, right] : [right, left];
  const past = (preferLeft ? [pastLeft, pastRight] : [pastRight, pastLeft]).filter((lx) => !beside.includes(lx));
  for (const lx of beside) if (fits(lx) && clear(lx)) return { lx, leader: false };
  for (const lx of past) if (fits(lx) && clear(lx)) return { lx, leader: true };
  const lx = beside.find(fits) ?? Math.max(0, w - tw);
  return { lx, leader: false };
}

/**
 * Barlow's average advance per character, in em, for chart labels (digits, "µs", lower case): measured in Chromium at
 * 14 px ("worst 96 µs" 68.8 px, "median 51 µs" 76.5 px, "1000 µs" 45.8 px) and rounded up, so an estimate never
 * undershoots. It replaces the stale Geist Mono advance (0.6 em) the µs inset used to assume.
 */
export const BARLOW_EM_PER_CH = 0.48;

let measureCtx: CanvasRenderingContext2D | null | undefined;

/**
 * A label's width in px, set in Barlow at `px` and `weight`: measured with a canvas where there is one (the browser),
 * else estimated from BARLOW_EM_PER_CH (jsdom, server render). Semibold runs about 5 % wider.
 */
export function textWidth(text: string, px: number, weight = 400): number {
  const estimate = text.length * px * BARLOW_EM_PER_CH * (weight >= 600 ? 1.05 : 1);
  if (typeof document === "undefined" || (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))) return estimate;
  if (measureCtx === undefined) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
    } catch {
      measureCtx = null;
    }
  }
  if (!measureCtx) return estimate;
  measureCtx.font = canvasSans(document.documentElement, px, weight);
  const w = measureCtx.measureText(text).width;
  return w > 0 ? w : estimate;
}
