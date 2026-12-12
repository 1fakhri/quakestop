// UI review 3, M2: canvas annotations measured ~10 px in a sans face. A canvas `font` string cannot resolve
// `var(--font-geist-mono)`, so the whole assignment was ignored and the canvas kept its default "10px sans-serif".
import { describe, it, expect, afterEach } from "vitest";
import { canvasMono, placeMarkerLabel } from "../canvas";

afterEach(() => document.documentElement.style.removeProperty("--font-geist-mono"));

describe("canvasMono", () => {
  it("resolves the Geist Mono family from its CSS variable into a font string a canvas accepts", () => {
    document.documentElement.style.setProperty("--font-geist-mono", "'GeistMono', 'GeistMono Fallback'");
    const f = canvasMono(document.documentElement, 12);
    expect(f).toBe("12px 'GeistMono', 'GeistMono Fallback', ui-monospace, monospace");
    expect(f).not.toMatch(/var\(/);
  });
  it("falls back to the system monospace without the variable", () => {
    expect(canvasMono(document.documentElement, 12)).toBe("12px ui-monospace, monospace");
  });
});

describe("placeMarkerLabel: a chip never covers a marker line (UI review 3, M3; live re-capture, CI.LRL)", () => {
  const W = 330;
  /** chip rectangle as drawn: lx − 2 … lx + tw + 2 */
  const covers = (lx: number, tw: number, x: number) => x >= lx - 3 && x <= lx + tw + 3;
  it("puts a chip on the side of its line away from the other marker", () => {
    expect(placeMarkerLabel(200, 40, W, [230])).toEqual({ lx: 200 - 4 - 40, leader: false }); // other to the right: left
    expect(placeMarkerLabel(230, 40, W, [200])).toEqual({ lx: 230 + 4, leader: false }); // other to the left: right
    expect(placeMarkerLabel(100, 40, W, [])).toEqual({ lx: 104, leader: false }); // alone: right, as before
  });
  it("flips to the other side when the away side runs off the strip and the other side is clear", () => {
    expect(placeMarkerLabel(320, 40, W, [200])).toEqual({ lx: 320 - 4 - 40, leader: false });
    expect(placeMarkerLabel(10, 40, W, [150])).toEqual({ lx: 14, leader: false });
  });
  it("goes past the other marker, with a leader, when both sides of its own line are blocked (CI.LRL: decision 23 px right of the trigger, 33 px from the edge)", () => {
    const w = 849, trig = 793, dec = 816, tw = 58;
    const d = placeMarkerLabel(dec, tw, w, [trig]);
    expect(d).toEqual({ lx: trig - 4 - tw, leader: true });
    expect(covers(d.lx, tw, trig)).toBe(false);
    // the trigger's own chip still sits beside its line, away from the decision
    expect(placeMarkerLabel(trig, 50, w, [dec])).toEqual({ lx: trig - 4 - 50, leader: false });
    // mirrored at the left edge
    expect(placeMarkerLabel(10, 40, W, [50])).toEqual({ lx: 54, leader: true });
  });
  it("never covers a marker line when any clear place exists (property over widths and marker pairs)", () => {
    for (const w of [280, 330, 420, 560, 700, 849]) {
      for (const tw of [50, 58]) {
        for (let a = 0; a <= w; a += 7) {
          for (let b = 0; b <= w; b += 11) {
            if (a === b) continue;
            const { lx } = placeMarkerLabel(a, tw, w, [b]);
            // brute force: is there any lx inside the strip that clears both lines?
            let any = false;
            for (let t = 0; t + tw <= w && !any; t++) any = !covers(t, tw, a) && !covers(t, tw, b);
            if (any) {
              expect(covers(lx, tw, a) || covers(lx, tw, b), `w ${w} tw ${tw} own ${a} other ${b} -> ${lx}`).toBe(false);
              expect(lx >= 0 && lx + tw <= w, `inside: w ${w} own ${a} other ${b} -> ${lx}`).toBe(true);
            }
          }
        }
      }
    }
  });
});
