// Asset policy (docs/line-conf.md "Policy"): parsed from the shipped target/conf/policy.conf for display.
// statusd's `settings` command carries no policy keys, so the console shows policies read-only with their source.
export interface PolicyInfo {
  /** repo-relative path of the file the values came from */
  source: string;
  values: Record<string, string>;
  error?: string;
}

/** key=value lines, `#` comments, whitespace trimmed (the asset controller's syntax). Unknown shapes are skipped. */
export function parsePolicy(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (/^[a-z0-9_]+\.[a-z0-9_]+$/.test(k) && /^[A-Za-z0-9_.+-]{1,32}$/.test(v)) out[k] = v;
  }
  return out;
}

export interface PolicyRow {
  key: string;
  label: string;
  unit?: string;
  /** enum values -> plain language */
  values?: Record<string, string>;
}
export interface PolicyGroup {
  kind: "train" | "elevator" | "escalator" | "doors" | "protection";
  title: string;
  rows: PolicyRow[];
  /** fixed behaviour, stated (not a policy key) */
  note?: string;
}

export const POLICY_GROUPS: PolicyGroup[] = [
  {
    kind: "train",
    title: "Trains",
    note: "Stop (level 2): brake to a stand at the stop rate.",
    rows: [
      { key: "train.cruise_kmh", label: "Line speed", unit: "km/h" },
      { key: "train.slow_kmh", label: "Slow order (level 1)", unit: "km/h" },
      { key: "train.restricted_kmh", label: "Restricted (watchdog)", unit: "km/h" },
      { key: "train.stop_decel_ms2", label: "Stop braking", unit: "m/s²" },
      { key: "train.service_decel_ms2", label: "Service braking", unit: "m/s²" },
      { key: "train.accel_ms2", label: "Acceleration", unit: "m/s²" },
      { key: "train.turnaround_s", label: "Turnaround", unit: "s" },
    ],
  },
  {
    kind: "elevator",
    title: "Elevators",
    note: "Stop (level 2): park at the next floor, doors open.",
    rows: [
      { key: "level1.elevator", label: "At level 1", values: { continue: "Continue service", park: "Park at the next floor" } },
      { key: "elevator.speed_ms", label: "Car speed", unit: "m/s" },
      { key: "elevator.floor_h_m", label: "Floor height", unit: "m" },
      { key: "elevator.floors", label: "Floors" },
      { key: "elevator.door_open_s", label: "Door opening", unit: "s" },
      { key: "elevator.dwell_s", label: "Dwell", unit: "s" },
    ],
  },
  {
    kind: "escalator",
    title: "Escalators",
    note: "Stop (level 2): ramp down to a stop.",
    rows: [
      { key: "level1.escalator", label: "At level 1", values: { run: "Keep running", stop: "Stop" } },
      { key: "escalator.speed_ms", label: "Step speed", unit: "m/s" },
      { key: "escalator.stop_decel_ms2", label: "Stop deceleration", unit: "m/s²" },
    ],
  },
  {
    kind: "doors",
    title: "Platform doors",
    note: "Stop (level 2): hold.",
    rows: [
      { key: "level1.doors", label: "At level 1", values: { normal: "Normal", hold: "Hold" } },
      { key: "doors.actuation_s", label: "Actuation", unit: "s" },
    ],
  },
  {
    kind: "protection",
    title: "Watchdog and faults",
    note: "The watchdog trips after 200 ms without a detector heartbeat (fixed).",
    rows: [
      { key: "watchdog.recover_s", label: "Heartbeats to recover", unit: "s" },
      { key: "fault.tick_gap_ms", label: "Missed deadline → fault", unit: "ms" },
    ],
  },
];
