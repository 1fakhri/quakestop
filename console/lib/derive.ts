// Selectors: what the screens show, derived from ConsoleState.
import type { ConsoleState } from "./ws";
import type { AssetView, CorpusEvent, LineStation, StatusKind } from "./types";
import { assetStatus, SAFE_STATES } from "./status";
import { fmtClock, fmtRel, nsDiffS, nsToMs } from "./format";
import type { ProcsInfo } from "./procs";
import { procRow } from "./drills";
import type { TargetInfo } from "@/components/StatusStrip";

export type Phase = "loading" | "first-run" | "live" | "stale";

/** loading: no answer yet; first-run: never saw a target this session; stale: had data, lost it. */
export function phaseOf(s: ConsoleState): Phase {
  const targetUp = s.bridge === "open" && s.conn?.status === "connected" && !!s.hello;
  if (targetUp) return "live";
  if (s.everConnected) return "stale";
  if (s.bridge === "connecting" && !s.conn) return "loading";
  if (s.bridge === "open" && !s.conn) return "loading";
  return "first-run";
}

export function targetInfo(s: ConsoleState, addr: string): TargetInfo {
  if (s.bridge !== "open") {
    return { addr, status: s.bridge === "connecting" && !s.everConnected ? "connecting" : "bridge_down", retryAt: s.bridgeRetryAt, lastDataAt: s.lastDataAt };
  }
  const c = s.conn;
  if (!c) return { addr, status: "connecting" };
  if (c.status === "connected") {
    const tMs = nsToMs(s.state?.t);
    const lag = tMs !== undefined && s.stateAt !== undefined ? Math.max(0, s.stateAt - tMs) : undefined;
    // uptime is hidden until the first heartbeat (a state line) after this connect (M4)
    const beat = s.stateAt !== undefined && s.connSince !== undefined && s.stateAt >= s.connSince;
    return { addr, status: "connected", lagMs: lag, connectedAt: beat ? s.connSince : undefined };
  }
  if (c.status === "disconnected" && !s.everConnected) return { addr, status: "connecting" };
  return {
    addr,
    status: c.status,
    retryAt: c.retry_in_ms !== undefined && s.connAt !== undefined ? s.connAt + c.retry_in_ms : undefined,
    lastDataAt: s.lastDataAt,
  };
}

export function assetList(s: ConsoleState): AssetView[] {
  return s.assetOrder.map((id) => s.assets[id]).filter(Boolean);
}

export function commandedCounts(s: ConsoleState): { total: number; safe: number } {
  const live = s.live;
  if (!live) return { total: 0, safe: 0 };
  const ids = Object.keys(live.commands).filter((id) => live.commands[id].t_cmd);
  const safe = ids.filter((id) => live.commands[id].t_safe || SAFE_STATES.has(s.assets[id]?.state ?? "")).length;
  return { total: ids.length, safe };
}

export interface SystemView {
  kind: StatusKind;
  label: string;
  /** the pill links here (process faults link to Processes & drills) */
  href?: string;
  /** while stale: what the line showed last, and when */
  lastKnown?: { kind: StatusKind; label: string; at?: number };
}

/** Supervisor processes in a fault state (dead, crash-restarting, backoff, restart storm). Run-once processes
 *  (replayer, CPU hog) that are not running are idle, not faulted; that needs the shipped procs.conf. */
export function processFaults(s: ConsoleState, procs?: ProcsInfo): string[] {
  const conf = new Map((procs?.procs ?? []).map((c) => [c.name, c]));
  return Object.values(s.processes)
    .filter((p) => procRow(p, conf.get(p.name) ?? inferConf(p.name)).kind === "fault")
    .map((p) => p.name)
    .sort();
}

/** A process row (state kind + label) with the shipped procs.conf, or the run-once roles by name without it. */
export function procView(p: Parameters<typeof procRow>[0], procs?: ProcsInfo) {
  return procRow(p, procs?.procs.find((c) => c.name === p.name) ?? inferConf(p.name));
}

/** Without procs.conf: the run-once roles by their shipped names. */
function inferConf(name: string) {
  if (/^(qs_)?replayer$/.test(name)) return { name, role: "replayer", restart: "never" as const, optional: false };
  if (/^(qs_)?hog$/.test(name)) return { name, role: "hog", restart: "never" as const, optional: false };
  return undefined;
}

/** Asset ids whose controller process is faulted (B3: the twin marks that asset serious). */
export function faultedAssets(s: ConsoleState, procs?: ProcsInfo): Set<string> {
  const conf = new Map((procs?.procs ?? []).map((c) => [c.name, c]));
  const out = new Set<string>();
  for (const name of processFaults(s, procs)) {
    const c = conf.get(name);
    const id = c?.asset ?? (c && c.role !== "asset" ? undefined : /^asset[-_](.+)$/.exec(name)?.[1]);
    if (id) out.add(id);
  }
  return out;
}

/** What the line is doing, from live data only (no staleness applied). */
function liveSystem(s: ConsoleState, procs?: ProcsInfo): SystemView {
  const assets = assetList(s);
  if (assets.some((a) => assetStatus(a.state) === "fault" && a.state !== "unknown")) return { kind: "fault", label: "Fault" };
  if (assets.some((a) => assetStatus(a.state) === "degraded")) return { kind: "degraded", label: "Protection degraded" };
  const level = Math.max(s.state?.level ?? 0, s.live?.phase === "running" ? s.live.decision?.level ?? 0 : 0);
  const c = commandedCounts(s);
  let safeNow = false;
  if (level >= 1 || (s.live?.decision?.level ?? 0) >= 1) {
    if (c.total > 0 && c.safe === c.total) safeNow = true;
    else if (level >= 1) return { kind: "decision", label: level === 2 ? "Decision · stop" : "Decision · slow" };
  }
  if (!safeNow && (s.state?.detecting || (s.live?.phase === "running" && s.live.triggers.length > 0))) return { kind: "detecting", label: "Detecting" };
  const faults = processFaults(s, procs);
  if (faults.length) return { kind: "fault", label: `Fault · ${faults.length} ${faults.length === 1 ? "process" : "processes"}`, href: "/processes" };
  // after a reload no event is in this session, but the line may still hold its safe state
  if (safeNow || assets.some((a) => assetStatus(a.state) === "safe")) return { kind: "safe", label: "Safe state" };
  return { kind: "normal", label: "Normal" };
}

/**
 * The strip pill. Stale data is never green or safe (B1): once the target is lost the pill reads
 * "Unknown · last known: <state> <time>".
 */
export function systemOf(s: ConsoleState, procs?: ProcsInfo): SystemView {
  if (!s.everConnected) return { kind: "unknown", label: "No target" };
  const sys = liveSystem(s, procs);
  if (phaseOf(s) !== "stale") return sys;
  const at = s.lastDataAt;
  return {
    kind: "unknown",
    label: `Unknown · last known: ${sys.label.toLowerCase()}${at !== undefined ? ` ${fmtClock(at)}` : ""}`,
    lastKnown: { kind: sys.kind, label: sys.label, at },
  };
}

export type ConsoleMode = "live" | "replay" | "drill";

/** B2: a drill (which runs replays) outranks a replay; anything else is live. */
export function modeOf(s: ConsoleState): ConsoleMode {
  if (s.drills.some((d) => d.status === "running")) return "drill";
  if (s.replaying || (s.live?.phase === "running" && !!s.live.corpus_id)) return "replay";
  return "live";
}

/** M13: a recorded event's human title from the corpus manifest (magnitude, site, date); the id stays secondary. */
/**
 * Human title of a corpus event. With a catalogue place (P1): "M7.1 · Ridgecrest Earthquake Sequence · 2019-07-06"
 * (the source's own wording) and `site` for the secondary line ("site: Ridgecrest"); without one, the previous
 * "M7.1 Ridgecrest · 2019-07-06" from the protected-site name. Never invents a place.
 */
export function corpusTitle(
  corpusId: string | undefined,
  corpus: CorpusEvent[],
): { title: string; short: string; site?: string; place?: string; placeSource?: string } | undefined {
  if (!corpusId) return undefined;
  const c = corpus.find((x) => x.id === corpusId);
  if (!c || c.mag === undefined || (!c.site && !c.place)) return undefined;
  const m = `M${c.mag.toFixed(1)}`;
  const date = c.origin_time && /^\d{4}-\d{2}-\d{2}/.test(c.origin_time) ? c.origin_time.slice(0, 10) : undefined;
  if (c.place) {
    return { title: [m, c.place, date].filter(Boolean).join(" · "), short: `${m} ${c.place}`, site: c.site, place: c.place, placeSource: c.place_source_url };
  }
  const short = `${m} ${c.site}`;
  return { title: date ? `${short} · ${date}` : short, short, site: c.site };
}

/** Metro stations: hello.line if statusd sends it, else derived from the assets' station ids (evenly spaced). */
export function lineOf(s: ConsoleState): { name: string; stations: LineStation[] } | null {
  const h = s.hello;
  if (!h) return null;
  if (h.line && Array.isArray(h.line.stations) && h.line.stations.length >= 2) return { name: h.line.name, stations: h.line.stations };
  const ids: string[] = [];
  for (const a of h.assets ?? []) if (a.station && !ids.includes(a.station)) ids.push(a.station);
  if (ids.length < 2) return null;
  return { name: "Line", stations: ids.map((id, i) => ({ id, name: id, km: i })) };
}

export function eventClock(s: ConsoleState): string | undefined {
  const live = s.live;
  if (!live) return undefined;
  const origin = live.triggers[0]?.t_trigger ?? live.started_wall_ns;
  if (live.phase === "ended") return undefined;
  return fmtRel(nsDiffS(origin, s.state?.t), 2);
}

export const isDevFixture = (s: ConsoleState) => s.hello?.source === "dev-fixture";
