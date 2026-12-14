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
