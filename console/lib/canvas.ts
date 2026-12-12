// Canvas text helpers. A canvas `font` string cannot hold `var(...)`: the assignment is ignored and the canvas keeps
// its default 10px sans-serif (UI review 3, M2). So the Geist Mono family is read from its CSS variable here.

/** "<px>px <Geist Mono family>, ui-monospace, monospace", resolved from --font-geist-mono on `el` (or an ancestor). */
export function canvasMono(el: Element, px: number): string {
  const fam = getComputedStyle(el).getPropertyValue("--font-geist-mono").trim();
  return `${px}px ${fam ? `${fam}, ` : ""}ui-monospace, monospace`;
}

/**
 * Left x of a marker's label chip (`tw` wide) beside its line at `x`, on the side away from the other marker (UI review
 * 3, M3), flipped when that side runs off the `w`-wide strip. 4 px from the line.
 */
export function placeMarkerLabel(x: number, tw: number, w: number, otherX?: number): number {
  const right = x + 4;
  const left = x - 4 - tw;
  const fitsR = right + tw <= w;
  const fitsL = left >= 0;
  const preferLeft = otherX !== undefined && otherX > x;
  if (preferLeft) return fitsL ? left : fitsR ? right : Math.max(0, left);
  return fitsR ? right : fitsL ? left : Math.max(0, w - tw);
}
