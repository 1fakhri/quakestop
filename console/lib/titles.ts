// Event titles (UI gate 2, N10 ruling). Title = `M<mag> <place> · <date>`:
//   - <place> is the catalogue place string without its distance-and-direction prefix ("18km W of "), normalised:
//     "N km" spacing, US states as their 2-letter codes ("11 km SW of Searles Valley, California" → "Searles Valley, CA").
//   - Outside the US: the catalogue region, then "· site <site name>" ("Mw 5.5 Java, Indonesia · site Cianjur · 2022-11-21").
//   - The magnitude names its type when the manifest states one ("Mw 5.5"), else the plain catalogue "M7.1"; the
//     catalogue itself goes beside the number where the magnitude is cited (magLabel).
//   - The full catalogue string stays in the source line (placeFull).
// Nothing is retyped: every part comes from the corpus manifest and places.json.
import type { CorpusEvent } from "./types";

const US_STATES: Record<string, string> = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT", Delaware: "DE",
  Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY",
  Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN", Mississippi: "MS",
  Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM",
  "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA",
  "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT",
  Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY", "Puerto Rico": "PR",
};
const US_CODES = new Set(Object.values(US_STATES));

/** "18km W of Searles Valley, CA" → "18 km W of Searles Valley, CA" (the catalogue string, spacing only). */
export function normaliseKm(place: string): string {
  return place.replace(/(\d)\s*km\b/g, "$1 km");
}

/** The named place of a catalogue string, without its "18 km W of " prefix, with the state as its 2-letter code. */
export function placeName(place: string): { name: string; us: boolean; region?: string } {
  let p = normaliseKm(place.trim()).replace(/^\d+(?:\.\d+)?\s*km\s+[NSEW]{1,3}\s+of\s+/i, "");
  const m = /^(.*),\s*([^,]+)$/.exec(p);
  if (m) {
    const tail = m[2].trim();
    const code = US_STATES[tail] ?? (US_CODES.has(tail) ? tail : undefined);
    if (code) {
      p = `${m[1].trim()}, ${code}`;
      return { name: p, us: true, region: m[1].trim().split(",")[0] };
    }
  }
  return { name: p, us: false };
}

/** "Mw 5.5" when the manifest names the type, else "M7.1". */
export function magText(mag: number, type?: string): string {
  return type ? `${type} ${mag.toFixed(1)}` : `M${mag.toFixed(1)}`;
}

export interface EventTitle {
  /** "M7.1 Searles Valley, CA · 2019-07-06" / "Mw 5.5 Java, Indonesia · site Cianjur · 2022-11-21" */
  title: string;
  /** the strip, banner and clock: "M7.1 Searles Valley" / "Mw 5.5 Java, Indonesia" */
  short: string;
  /** the protected site's name */
  site?: string;
  /** the title already names the site (non-US), so no "site:" line is needed */
  siteInTitle: boolean;
  /** the normalised named place */
  place?: string;
  /** the catalogue's own place string, for the source line */
  placeFull?: string;
  placeSource?: string;
  /** "Mw 5.5 · GEOFON" / "M7.1 · SCEDC": the magnitude with its catalogue, where the magnitude is cited */
  magLabel: string;
}

/** A recorded event's title from its corpus entry; undefined without a magnitude and a place or site. */
export function titleOf(c: CorpusEvent | undefined): EventTitle | undefined {
  if (!c || c.mag === undefined || (!c.site && !c.place)) return undefined;
  const m = magText(c.mag, c.mag_type);
  const date = c.origin_time && /^\d{4}-\d{2}-\d{2}/.test(c.origin_time) ? c.origin_time.slice(0, 10) : undefined;
  const magLabel = c.mag_catalog ? `${m} · ${c.mag_catalog}` : m;
  if (c.place) {
    const p = placeName(c.place);
    const siteBit = !p.us && c.site ? `site ${c.site}` : undefined;
    return {
      title: [`${m} ${p.name}`, siteBit, date].filter(Boolean).join(" · "),
      short: `${m} ${p.us ? p.region ?? p.name : p.name}`,
      site: c.site,
      siteInTitle: !!siteBit,
      place: p.name,
      placeFull: c.place,
      placeSource: c.place_source_url,
      magLabel,
    };
  }
  const short = `${m} ${c.site}`;
  return { title: date ? `${short} · ${date}` : short, short, site: c.site, siteInTitle: true, magLabel };
}
