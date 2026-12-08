// DEV ONLY. The demo metro line used by the dev fixture and the dev fake target.
// A fictional 5-station line; the real line comes from statusd's hello.

export const LINE = {
  id: "line-1",
  name: "Line 1",
  stations: [
    { id: "HBR", name: "Harbour", km: 0 },
    { id: "OLD", name: "Old Town", km: 2.2 },
    { id: "CEN", name: "Central", km: 4.4 },
    { id: "UNI", name: "University", km: 6.5 },
    { id: "APR", name: "Airport Rd", km: 8.8 },
  ],
};

export type Kind = "train" | "elevator" | "escalator" | "doors";
export const ASSETS: { id: string; kind: Kind; station?: string }[] = [
  { id: "T1", kind: "train", station: "OLD" },
  { id: "T2", kind: "train", station: "UNI" },
  ...LINE.stations.flatMap((s) => [
    { id: `E-${s.id}`, kind: "elevator" as const, station: s.id },
    { id: `X-${s.id}`, kind: "escalator" as const, station: s.id },
    { id: `D-${s.id}`, kind: "doors" as const, station: s.id },
  ]),
];

/** Line state at replay start (and at fake-target boot). Elevator car heights in m (floors every 4 m). */
export const INITIAL = {
  trains: [
    { id: "T1", pos_km: 3.05, dir: 1 as const, speed_kmh: 80 },
    { id: "T2", pos_km: 6.2, dir: -1 as const, speed_kmh: 80 },
  ],
  elevators: {
    "E-HBR": { height_m: 4 },
    "E-OLD": { height_m: 5.3 },
    "E-CEN": { height_m: 0 },
    "E-UNI": { height_m: 6.8 },
    "E-APR": { height_m: 4 },
  } as Record<string, { height_m: number }>,
};

export const SETTINGS = { vote_k: 2, sta_s: 0.2, lta_s: 10, trigger_ratio: 5, mmi_stop: 4 };

export interface FixtureHeader {
  fixture: string;
  dev_only: true;
  note: string;
  corpus_id: string;
  source: unknown;
  time_fields: string[];
  duration_ms: number;
  origin_ms: number;
  line: typeof LINE;
  assets: typeof ASSETS;
  stations: { id: string; net: string; sta: string }[];
  settings: typeof SETTINGS;
  initial: typeof INITIAL;
}
