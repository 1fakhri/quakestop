// Timing data for the Timing screen and its CSV export (our own software's timings only).
import type { StoredEvent } from "./types";
import { nsToMs, percentile } from "./format";

export interface D2cSample {
  event_id: string;
  asset: string;
  us: number;
}

export function d2cSamples(events: StoredEvent[]): D2cSample[] {
  const out: D2cSample[] = [];
  for (const e of events) {
    const b = e.budget;
    if (!b) continue;
    const per = b.decide_to_cmd_us && typeof b.decide_to_cmd_us === "object" ? Object.entries(b.decide_to_cmd_us) : [];
    if (per.length) {
      for (const [asset, us] of per) if (typeof us === "number" && Number.isFinite(us)) out.push({ event_id: e.id, asset, us });
    } else {
      const w = b.worst_us ?? b.decide_to_cmd_us_worst;
      if (typeof w === "number" && Number.isFinite(w)) out.push({ event_id: e.id, asset: "worst", us: w });
    }
  }
  return out;
}

export function d2cStats(samples: D2cSample[]) {
  const xs = samples.map((s) => s.us);
  return {
    n: xs.length,
    events: new Set(samples.map((s) => s.event_id)).size,
    median: percentile(xs, 50),
    p99: percentile(xs, 99),
    worst: xs.length ? Math.max(...xs) : undefined,
  };
}

const esc = (v: unknown) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per event x asset: the budget segments plus each asset's decision -> command and safe time. */
export function timingCsv(events: StoredEvent[]): string {
  const head = ["event_id", "corpus_id", "source", "started_at_iso", "wave_s", "link_ms", "vote_s", "asset", "decide_to_cmd_us", "t_cmd_ns", "t_safe_ns"];
  const rows = [head.join(",")];
  for (const e of events) {
    const b = e.budget;
    const started = typeof e.started_at === "string" && /^\d{16,}$/.test(e.started_at) ? nsToMs(e.started_at) : Number(e.started_at);
    const iso = Number.isFinite(started) && started ? new Date(started as number).toISOString() : "";
    const cmds = new Map((e.commands ?? []).map((c) => [c.asset_id, c]));
    const per = b?.decide_to_cmd_us ? Object.entries(b.decide_to_cmd_us) : [];
    const assets = per.length ? per.map(([a]) => a) : [...cmds.keys()];
    if (assets.length === 0) assets.push("");
    for (const a of assets) {
      const c = cmds.get(a);
      rows.push([e.id, e.corpus_id, e.dev_fixture ? "dev-fixture" : e.source, iso, b?.wave_s, b?.link_ms, b?.vote_s, a, b?.decide_to_cmd_us?.[a], c?.t_cmd, c?.t_safe].map(esc).join(","));
    }
  }
  return rows.join("\n") + "\n";
}
