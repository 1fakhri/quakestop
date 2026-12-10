// Station series colour, keyed to the station code (M16): the slot is the code's rank among the codes on show,
// sorted, so the same station keeps its colour whatever row order a screen uses. Max 3 series (dataviz rule).
import { T } from "./tokens";

export function stationSlot(code: string, codes: string[]): number {
  const sorted = [...new Set(codes)].sort();
  const i = sorted.indexOf(code);
  return (i < 0 ? 0 : i) % T.series.length;
}

export const stationColor = (code: string, codes: string[]) => T.series[stationSlot(code, codes)];
