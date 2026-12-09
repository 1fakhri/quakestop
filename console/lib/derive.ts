// Selectors: what the screens show, derived from ConsoleState.
import type { ConsoleState } from "./ws";
import type { AssetView, LineStation, StatusKind } from "./types";
import { assetStatus, SAFE_STATES } from "./status";
import { fmtRel, nsDiffS, nsToMs } from "./format";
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
    return { addr, status: "connected", lagMs: lag, connectedAt: s.connSince };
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

export function systemOf(s: ConsoleState): { kind: StatusKind; label: string } {
  if (!s.everConnected) return { kind: "normal", label: "No target" };
  const assets = assetList(s);
  if (assets.some((a) => assetStatus(a.state) === "fault" && a.state !== "unknown")) return { kind: "fault", label: "Fault" };
  if (assets.some((a) => assetStatus(a.state) === "degraded")) return { kind: "degraded", label: "Protection degraded" };
  const level = Math.max(s.state?.level ?? 0, s.live?.phase === "running" ? s.live.decision?.level ?? 0 : 0);
  const c = commandedCounts(s);
  if (level >= 1 || (s.live?.decision?.level ?? 0) >= 1) {
    if (c.total > 0 && c.safe === c.total) return { kind: "safe", label: "Safe state" };
    if (level >= 1) return { kind: "decision", label: level === 2 ? "Decision · stop" : "Decision · slow" };
  }
  if (s.state?.detecting || (s.live?.phase === "running" && s.live.triggers.length > 0)) return { kind: "detecting", label: "Detecting" };
  // after a reload no event is in this session, but the line may still hold its safe state
  if (assets.some((a) => assetStatus(a.state) === "safe")) return { kind: "safe", label: "Safe state" };
  return { kind: "normal", label: "Normal" };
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
  return fmtRel(nsDiffS(origin, s.state?.t), 1);
}

export const isDevFixture = (s: ConsoleState) => s.hello?.source === "dev-fixture";
