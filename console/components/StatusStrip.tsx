"use client";
// Top status strip (40 px): console mode, system state, seismic mode, QNX target connection, event clock.
// The pill never shows green on stale data (B1); a replay or drill gets a hatched top border (B2).
import { useEffect, useState } from "react";
import Link from "next/link";
import { FlaskIcon, PlugsConnectedIcon, PlugsIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import type { StatusKind } from "@/lib/types";
import type { ConsoleMode } from "@/lib/derive";
import { fmtClock, fmtUptime } from "@/lib/format";
import { STATUS_BORDER, STATUS_TINT, StatusIcon, iconWeight } from "./Status";

export interface TargetInfo {
  /** host:port of statusd as the bridge expects it */
  addr: string;
  status: "connecting" | "connected" | "disconnected" | "auth_failed" | "identity_failed" | "bridge_down";
  /** client ms of the next retry */
  retryAt?: number;
  /** client ms of the last data received */
  lastDataAt?: number;
  /**
   * how much later than the link's fastest delivery the latest state line arrived, ms; measured by the bridge against
   * its running estimate of the target-host clock offset and drift (bridge/clock-offset.ts), so it does not depend on
   * the two clocks agreeing
   */
  lagMs?: number;
  /** client ms the latest state line arrived: a link that goes silent reads as lag (see shownLag) */
  stateAt?: number;
  /** host clock − target clock, ms (positive: the target's clock is behind) */
  clockOffsetMs?: number;
  /** client ms when the target connected; set only once the first heartbeat (state line) has arrived */
  connectedAt?: number;
}

export interface StatusStripProps {
  system: StatusKind;
  systemLabel?: string;
  /** the pill links here (e.g. process faults -> Processes & drills) */
  systemHref?: string;
  /** console mode: live data, a replay, or a drill */
  consoleMode?: ConsoleMode;
  /** seismic input mode */
  mode?: "dense" | "sparse";
  target: TargetInfo;
  /** while an event runs: "t+3.80 s" after the first trigger, or "2.1 s" into a replay before one (N1) */
  eventClock?: { text: string; base: "trigger" | "replay" };
  /** short event name, e.g. "M7.1 Searles Valley" (falls back to the id) */
  eventName?: string;
  devFixture?: boolean;
  /** injected clock (tests); otherwise ticks at 1 Hz */
  now?: number;
}

const MODE_LABEL = { dense: "Dense · 2-of-3 vote", sparse: "Sparse · on-site" } as const;
const CONSOLE_MODES: { id: ConsoleMode; label: string }[] = [
  { id: "live", label: "Live" },
  { id: "replay", label: "Replay" },
  { id: "drill", label: "Drill" },
];

function useSecondClock(fixed: number | undefined): number {
  const [now, setNow] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (fixed !== undefined) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [fixed]);
  return fixed ?? now;
}

export function StatusStrip({ system, systemLabel, systemHref, consoleMode = "live", mode, target, eventClock, eventName, devFixture, now: fixedNow }: StatusStripProps) {
  const now = useSecondClock(fixedNow);
  const lost = target.status === "disconnected" || target.status === "bridge_down" || target.status === "auth_failed" || target.status === "identity_failed";
  const retryS = target.retryAt !== undefined ? Math.max(0, Math.ceil((target.retryAt - now) / 1000)) : undefined;
  const who = target.status === "bridge_down" ? "bridge" : "target";
  const retry = retryS === undefined ? "retrying" : retryS === 0 ? "retrying now" : `retrying in ${retryS} s`;
  const since = target.lastDataAt !== undefined ? ` ${fmtClock(target.lastDataAt)}` : "";
  const lostText =
    target.status === "auth_failed"
      ? "Target rejected the token · check QS_TOKEN"
      : target.status === "identity_failed"
        ? `Not monitoring: statusd identity check failed · ${retry}`
        : `Not monitoring: ${who} lost${since} · ${retry}`;
  const notLive = consoleMode !== "live";

  return (
    <header
      data-testid="strip"
      data-conn={lost ? "lost" : target.status === "connected" ? "ok" : "pending"}
      data-mode={consoleMode}
      className={`relative flex h-10 shrink-0 items-center gap-2 border-b px-3 transition-colors duration-200 md:gap-3 md:px-4 ${
        lost ? "border-serious/40 bg-serious/16" : "border-hairline bg-page"
      }`}
    >
      {notLive && <div data-testid="mode-hatch" aria-hidden className="mode-hatch absolute inset-x-0 top-0 h-1" />}
      <ModeSegment mode={consoleMode} />
      <SystemPill kind={system} label={systemLabel} href={systemHref} />

      {lost ? (
        <div role="status" data-testid="lost" className="flex min-w-0 items-center gap-2 text-body text-ink">
          <WarningOctagonIcon size={16} weight={iconWeight(16)} className="hidden shrink-0 text-serious sm:block" aria-hidden />
          <span className="hidden truncate font-medium sm:inline">{lostText}</span>
          <span className="sr-only sm:hidden">{lostText}</span>
        </div>
      ) : (
        mode && <span className="hidden whitespace-nowrap text-body text-ink-2 md:inline">{MODE_LABEL[mode]}</span>
      )}

      {devFixture && (
        <span
          data-testid="dev-chip"
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-control-border px-2 text-body text-ink"
          title="The connected target is the dev fixture player (console/dev/fake-target.ts), replaying a recorded file. Decisions shown are not made by QNX."
        >
          <FlaskIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
          <span className="sm:hidden">Fixture · not QNX</span>
          <span className="hidden sm:inline">Dev fixture · not from QNX</span>
        </span>
      )}

      <div className="ml-auto flex min-w-0 items-center gap-4">
        {eventClock && (
          <span data-testid="event-clock" className="hidden items-baseline gap-2 whitespace-nowrap lg:flex">
            <span className="label-micro">Event</span>
            {eventName && <span className="text-body text-ink-2">{eventName}</span>}
            <span className="text-ink-3" aria-hidden>·</span>
            <span className="font-mono text-em text-ink">{eventClock.text}</span>
            <span className="label-micro">{eventClock.base === "trigger" ? "after first trigger" : "into the replay"}</span>
          </span>
        )}
        <TargetBadge target={target} now={now} lost={lost} />
      </div>
    </header>
  );
}

/** Read-only mode indicator (B2): all three modes at md+, only the active one on phones. */
function ModeSegment({ mode }: { mode: ConsoleMode }) {
  return (
    <span data-testid="mode" data-mode={mode} className="inline-flex h-6 shrink-0 items-center rounded-control border border-control-border p-0.5" aria-label={`Mode: ${mode}`} role="img">
      {CONSOLE_MODES.map((m) => (
        <span
          key={m.id}
          aria-hidden
          className={`h-full items-center rounded-[4px] px-1.5 text-micro font-semibold uppercase tracking-[0.06em] ${
            m.id === mode ? "flex bg-white/[0.14] text-ink" : "hidden text-ink-2 md:flex"
          }`}
        >
          {m.label}
        </span>
      ))}
    </span>
  );
}

function SystemPill({ kind, label, href }: { kind: StatusKind; label?: string; href?: string }) {
  const full = label ?? kind;
  // phones: the state word only ("Unknown", "Fault"); the full label stays in the accessible name
  const short = full.split(" · ")[0];
  const cls = `inline-flex h-6 min-w-0 items-center gap-1.5 rounded-full border px-2.5 text-body font-medium ${kind === "unknown" ? "text-ink-2" : "text-ink"} ${STATUS_BORDER[kind]} ${STATUS_TINT[kind]}`;
  const body = (
    <>
      <StatusIcon kind={kind} size={14} />
      <span className="hidden truncate whitespace-nowrap sm:inline">{full}</span>
      <span className="whitespace-nowrap sm:hidden" aria-hidden>{short}</span>
      <span className="sr-only sm:hidden">{full.slice(short.length)}</span>
    </>
  );
  return href ? (
    <Link href={href} data-testid="system-pill" data-status={kind} className={`${cls} hover:brightness-125`} title="Open Processes & drills">
      {body}
    </Link>
  ) : (
    <span data-testid="system-pill" data-status={kind} className={cls}>
      {body}
    </span>
  );
}

/** "<1 ms" under half a millisecond (it would round to a misleading "0 ms"), whole ms, then seconds from 1 s */
const lagText = (ms: number) => (ms < 0.5 ? "<1 ms" : ms < 999.5 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** statusd's heartbeat: a state line every 100 ms */
const HEARTBEAT_MS = 100;
/** silence longer than this is a stalled link, not the gap between lines (the strip's clock ticks once a second) */
const SILENT_MS = 1_000;

/**
 * The lag the strip shows. The bridge measures each state line as it arrives; a stalled link delivers none, so the
 * last reading would stand still. After SILENT_MS without a line, the line that is due is at least (silence − one
 * heartbeat) late, on top of the last line's own lag.
 */
export function shownLag(lagMs: number | undefined, stateAt: number | undefined, now: number): number | undefined {
  if (lagMs === undefined) return undefined;
  const silent = stateAt !== undefined ? now - stateAt : 0;
  return silent > SILENT_MS ? lagMs + silent - HEARTBEAT_MS : lagMs;
}

/** The strip's lag, explained (hover): what it measures, and how far the target's clock is from this host's. */
export function lagTitle(offsetMs: number | undefined): string {
  const what = "Delay of the latest state line over the link's fastest delivery (a silent link counts as delay)";
  if (offsetMs === undefined || !Number.isFinite(offsetMs)) return what;
  const s = Math.abs(offsetMs) / 1000;
  const off = s < 0.5 ? "the target clock agrees with this host's" : `the target clock is ${s.toFixed(1)} s ${offsetMs > 0 ? "behind" : "ahead of"} this host`;
  return `${what}, measured against the two clocks' offset and drift, tracked as they change (${off}), so a target clock that differs or drifts does not read as lag`;
}

function TargetBadge({ target, now, lost }: { target: TargetInfo; now: number; lost: boolean }) {
  const Icon = target.status === "connected" ? PlugsConnectedIcon : PlugsIcon;
  const word = lost ? "Lost" : target.status === "connected" ? "QNX" : "Connecting…";
  const lag = shownLag(target.lagMs, target.stateAt, now);
  return (
    <div role="status" data-testid="target" className="flex items-center gap-3 whitespace-nowrap text-body" aria-label={`QNX target ${target.addr}: ${lost ? "lost" : target.status === "connected" ? `connected${lag !== undefined ? `, lag ${lag < 0.5 ? "under 1 ms" : lagText(lag)}` : ""}` : "connecting"}`}>
      {/* phones (M3): a dot plus "QNX" or "Lost" */}
      <span className="flex items-center gap-1.5 sm:hidden" aria-hidden>
        <span className={`h-1.5 w-1.5 rounded-full ${lost ? "bg-serious" : target.status === "connected" ? "bg-ink-2" : "border border-ink-2"}`} />
        <span className={lost ? "font-medium text-ink" : "text-ink-2"}>{word}</span>
      </span>
      <span className="hidden items-center gap-1.5 sm:flex" aria-hidden>
        <Icon size={16} weight={iconWeight(16)} className={lost ? "text-serious" : "text-ink-2"} />
        <span className="hidden text-ink-3 lg:inline">QNX target</span>
        <span className="font-mono text-ink-2">{target.addr}</span>
      </span>
      {target.status === "connected" && (
        <>
          {lag !== undefined && (
            <span data-testid="lag" title={lagTitle(target.clockOffsetMs)} className="hidden items-baseline gap-1.5 md:flex" aria-hidden>
              <span className="text-ink-3">lag</span>
              <span className="font-mono text-ink">{lagText(lag)}</span>
            </span>
          )}
          {target.connectedAt !== undefined && (
            <span data-testid="uptime" className="hidden items-baseline gap-1.5 xl:flex" aria-hidden>
              <span className="text-ink-3">up</span>
              <span className="font-mono text-ink">{fmtUptime(Math.max(0, now - target.connectedAt))}</span>
            </span>
          )}
        </>
      )}
      {target.status === "connecting" && <span className="hidden text-ink-2 sm:inline" aria-hidden>Connecting…</span>}
    </div>
  );
}
