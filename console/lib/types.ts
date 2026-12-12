// Console-side view of docs/statusd-protocol.md and the bridge WS/HTTP API (bridge/server.ts).
export type Level = 0 | 1 | 2;
export type AssetKind = "train" | "elevator" | "escalator" | "doors";
/** ISA-101 status classes: color means state. */
/** "degraded": an asset's watchdog tripped (`protection_degraded`): fault family, its own icon and label. */
/** "unknown": the data is stale (target lost): never shown green or safe (UI gate 1, B1). */
export type StatusKind = "normal" | "detecting" | "decision" | "safe" | "fault" | "degraded" | "unknown";

export interface WireLine {
  type: string;
  seq: number;
  t: string; // wall ns as decimal string
  [k: string]: unknown;
}

export interface HelloStation {
  id: string;
  net: string;
  sta: string;
  lat?: number;
  lon?: number;
}
export interface HelloAsset {
  id: string;
  kind: AssetKind;
  station?: string;
  name?: string;
}
/** Optional `hello.line` (console extension, see protocol doc): metro stations along the line. */
export interface LineStation {
  id: string;
  name: string;
  km: number;
}
export interface Hello extends WireLine {
  type: "hello";
  version: number;
  boot_id: string;
  mode: "dense" | "sparse";
  stations: HelloStation[];
  assets: HelloAsset[];
  settings?: Record<string, unknown>;
  /** "dev-fixture" when the dev fake target speaks; absent for the real statusd. */
  source?: string;
  line?: { id?: string; name: string; stations: LineStation[] };
}

export interface StateAsset {
  id: string;
  state: string;
  speed_kmh?: number;
  floor?: number;
  pos_km?: number;
  dir?: 1 | -1;
}
export interface StateLine extends WireLine {
  type: "state";
  level: Level;
  detecting: boolean;
  event_id?: string;
  stations: { id: string; flags: number; ratio: number }[];
  assets: StateAsset[];
  settings_rev?: number;
}

/** GET /api/event-counts: every event the bridge has stored, and how many of them are dev-fixture events */
export interface EventCounts {
  total: number;
  dev_fixture: number;
}

export interface ConnInfo {
  status: "connected" | "disconnected" | "auth_failed" | "identity_failed";
  retry_in_ms?: number;
  last_seen?: number;
  /** bridge ms when its statusd connection authenticated: the link's age, independent of this page (M4) */
  since?: number;
}

export interface WaveChunk {
  station: string;
  t0: string;
  rate_hz: number;
  z: (number | null)[];
  ratio: number | null;
}

export interface Budget {
  wave_s: number;
  link_ms: number;
  vote_s: number;
  decide_to_cmd_us?: Record<string, number>;
  worst_us?: number;
  decide_to_cmd_us_worst?: number;
  /** "Budget timing": false while provisional (from the decision on), true once final; absent = final */
  final?: boolean;
}

export interface EventCommand {
  asset_id: string;
  t_cmd?: string | number;
  t_safe?: string | number;
  /** final asset state, when statusd reports it (e.g. "fault", "protection_degraded") */
  state?: string;
}
/** Event as statusd closes it (spec data model); only `id` is guaranteed. */
export interface StoredEvent {
  id: string;
  source?: "replay" | "live";
  corpus_id?: string;
  started_at?: number | string;
  picks?: { station: string; t: string | number }[];
  vote?: { k?: number; n?: number; stations?: string[] };
  decision?: { t?: string | number; mode?: string; level?: Level; intensity?: number };
  /** statusd keeps the latest forecast: {model, est_mmi, level, station, changed, t}; `reason` and
   *  `escalation_sent` are on the forecast line and shown only when an event carries them */
  forecast?: { est_mmi?: number | null; model?: string; changed?: boolean; level?: Level; station?: string; reason?: string; escalation_sent?: boolean }[];
  commands?: EventCommand[];
  budget?: Budget & { warning_s?: number | null };
  final_level?: Level;
  escalated_by_ai?: boolean;
  mode_fallback?: boolean;
  settings_rev?: number;
  /** from event.conf on replays */
  label?: string;
  mag?: number;
  name?: string;
  dev_fixture?: boolean;
  [k: string]: unknown;
}

export interface ProcessLine extends WireLine {
  type: "process";
  name: string;
  pid: number;
  prio: number;
  policy: string;
  state: "running" | "dead" | "restarting" | "backoff" | "stalled";
  restarts: number;
  /** wall ns of the last restart */
  last_restart?: string;
  /** while restarting / in backoff: the delay before the next start */
  backoff_ms?: number;
  /** 5 restarts within 30 s */
  storm?: true;
  optional?: true;
  /** an optional binary that is not installed */
  missing?: true;
  /** console-side: client ms when this line arrived (a stall's silence ticks from it) */
  rx?: number;
}

export type DrillName = "cpu_hog" | "kill_forecaster" | "flatline_station" | "kill_asset" | "all";
export type FaultName = Exclude<DrillName, "all">;
/** bridge/types.ts DrillRecord, as the console reads it. */
export interface DrillView {
  id: string;
  name: DrillName;
  status: "running" | "pass" | "fail" | "lost";
  started_at?: number;
  t_start?: string;
  start_detail?: string;
  baseline: "first" | "reused" | "unknown";
  baseline_age_s?: number;
  ended_at?: number;
  t_end?: string;
  detail?: string;
  lost_reason?: string;
  replays: { corpus_id?: string; started_t: string; ended_t?: string; event_id?: string; aborted?: true }[];
  observed: { fault: FaultName; t: string; what: string }[];
  link?: { baseline_id: string; drilled_id: string } | { error: string };
  dev_fixture?: true;
}

export type BridgeMsg =
  | ({ kind: "conn" } & ConnInfo)
  /** lag_ms: the state line's lag over the link's fastest delivery; clock_offset_ms: host − target clock (bridge/clock-offset.ts) */
  | { kind: "state"; state: StateLine | null; hello: Hello | null; replaying?: boolean; lag_ms?: number; clock_offset_ms?: number }
  | { kind: "drill"; drill: unknown }
  /** counts: the bridge store's count of events, all and dev-fixture (GET /api/event-counts) */
  | { kind: "event"; event: StoredEvent; counts?: EventCounts }
  | { kind: "run"; run: unknown }
  | { kind: "settings"; settings: Record<string, unknown> | null; settings_hash: string; settings_rev?: number; rejected_rev?: number; deferred_rev?: number; detail?: string; from_hello?: true }
  | { kind: "line"; line: WireLine }
  | { kind: "wave"; waves: WaveChunk[] };

export interface CorpusEvent {
  id: string;
  mag?: number;
  origin_time?: string;
  site?: string;
  class?: string;
  expected?: "stop" | "no_stop";
  stations: string[];
  data_centre?: string;
  networks?: string;
  /** epicentre -> protected site, km */
  dist_km?: number;
  /** recording length; a replay runs this long at 1x */
  duration_s?: number;
  site_mmi?: number;
  /** "epicentral": the site sits at the epicentre, so its distance is not meaningful */
  site_mode?: "fixed" | "epicentral";
  /** the site station (first-listed: where the label's shaking is measured) and its epicentral distance, km */
  site_station?: string;
  site_station_km?: number;
  /** epicentre place name from the issuing catalogue (corpus/out/places.json); absent: titles use the site */
  place?: string;
  place_source_url?: string;
  place_retrieved?: string;
  /** magnitude type ("Mw") and its catalogue ("SCEDC", "GEOFON"), as the corpus manifest states them */
  mag_type?: string;
  mag_catalog?: string;
}

/** The active settings as the bridge reports them (kind "settings"). */
export interface SettingsInfo {
  values: Record<string, unknown> | null;
  /** settings_rev; absent until the first `settings` line (hello carries no revision) */
  rev?: number;
  /** sha256 of the canonical settings: what a validation run started now is recorded under */
  hash: string;
  /** the detector refused this revision; `values` is the unchanged old object */
  rejectedRev?: number;
  /** H2b: the detector holds this valid revision until its open event closes (`values` is still the old object) */
  deferredRev?: number;
  detail?: string;
  /** from the target's hello (a (re)connect), not a `settings` line: carries no revision */
  fromHello?: boolean;
  /** client counter: increments on every settings message (a save waits for the next one) */
  n: number;
}

export interface RunResultView {
  event_id: string;
  expected: "stop" | "no_stop";
  got: "stop" | "no_stop" | "timeout" | "error";
  warning_s: number | null;
  decide_to_cmd_us: number | null;
  review_id?: string;
  detail?: string;
}
export interface RunSummaryView {
  total: number;
  correct_stops: number;
  correct_no_stops: number;
  false_stops: number;
  misses: number;
  timeouts: number;
  errors: number;
  worst_decide_to_cmd_us: number | null;
}
/** bridge/types.ts ValidationRun, as the console reads it. */
export interface ValidationRunView {
  id: string;
  set_id: string;
  settings_hash: string;
  started_at: number;
  finished_at?: number;
  status: "running" | "done" | "error";
  error?: string;
  planned: number;
  results: RunResultView[];
  summary: RunSummaryView;
  classes?: string[];
  current?: string;
  dev_fixture?: true;
}
export interface SetEventView {
  id: string;
  expected: "stop" | "no_stop";
  class?: string;
  /** recording length (s), from the manifest */
  duration_s?: number;
}

/** GET /api/events/:id/waves */
export interface WaveStation {
  station: string;
  net: string;
  sta: string;
  dist_km?: number;
  /** station -> protected site, km */
  site_dist_km?: number;
  source_url?: string;
  licence?: string;
  retrieved?: string;
  rate_hz?: number;
  t0_ns?: string;
  link_delay_ms?: number;
  n?: number;
  z?: (number | null)[];
  missing?: true;
  error?: string;
}
export interface EventWaves {
  event_id: string;
  corpus_id: string | null;
  origin_time?: string;
  mag?: number;
  site?: string;
  class?: string;
  expected?: "stop" | "no_stop";
  data_centre?: string;
  networks?: string;
  dist_km?: number;
  site_mmi?: number;
  site_mode?: "fixed" | "epicentral";
  site_station?: string;
  site_station_km?: number;
  place?: string;
  place_source_url?: string;
  place_retrieved?: string;
  mag_type?: string;
  mag_catalog?: string;
  stations: WaveStation[];
}

/** What the console shows for one asset (merged from `state` and `asset` lines). */
export interface AssetView {
  id: string;
  kind: AssetKind;
  station?: string;
  name?: string;
  state: string;
  speed_kmh?: number;
  floor?: number;
  pos_km?: number;
  dir?: 1 | -1;
  t_cmd?: string;
  t_safe?: string;
  /** client clock (ms) of the last update: anchors train dead-reckoning */
  at: number;
}

/** The current or last event, as it unfolds on the Line screen. */
export interface LiveEvent {
  event_id?: string;
  corpus_id?: string;
  phase: "running" | "ended";
  started_wall_ns?: string;
  triggers: { station: string; t_trigger: string }[];
  /** t: wall ns of the decision; undefined when the line carried no valid time */
  decision?: { level: Level; mode: string; est_mmi?: number; t?: string };
  forecast?: { est_mmi?: number; model?: string; changed: boolean; t?: string };
  budget?: Budget;
  /** asset id -> command / safe-state wall times (ns strings) */
  commands: Record<string, { t_cmd?: string; t_safe?: string; d2c_us?: number }>;
}
