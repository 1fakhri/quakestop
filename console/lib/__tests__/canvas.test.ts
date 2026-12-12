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

describe("placeMarkerLabel (UI review 3, M3: chips covered the other marker)", () => {
  const W = 330;
  it("puts a chip on the side of its line away from the other marker", () => {
    expect(placeMarkerLabel(200, 40, W, 230)).toBe(200 - 4 - 40); // other marker to the right: chip on the left
    expect(placeMarkerLabel(230, 40, W, 200)).toBe(230 + 4); // other marker to the left: chip on the right
    expect(placeMarkerLabel(100, 40, W)).toBe(104); // alone: right, as before
  });
  it("flips to the other side when the away side runs off the strip", () => {
    expect(placeMarkerLabel(320, 40, W, 300)).toBe(320 - 4 - 40);
    expect(placeMarkerLabel(10, 40, W, 50)).toBe(14);
  });
});
