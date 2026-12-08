"use client";
// Top status strip (40 px): system state, mode, QNX target connection, event clock.
import { useEffect, useState } from "react";
import { FlaskIcon, PlugsConnectedIcon, PlugsIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import type { StatusKind } from "@/lib/types";
import { fmtClock, fmtUptime } from "@/lib/format";
import { StatusPill, iconWeight } from "./Status";

export interface TargetInfo {
  /** host:port of statusd as the bridge expects it */
  addr: string;
  status: "connecting" | "connected" | "disconnected" | "auth_failed" | "bridge_down";
  /** client ms of the next retry */
  retryAt?: number;
  /** client ms of the last data received */
  lastDataAt?: number;
  /** age of the latest state line, ms */
  lagMs?: number;
  /** client ms when the target connected */
  connectedAt?: number;
}

export interface StatusStripProps {
  system: StatusKind;
  systemLabel?: string;
  mode?: "dense" | "sparse";
  target: TargetInfo;
  /** e.g. "t+3.80 s" while an event runs */
  eventClock?: string;
  eventId?: string;
  devFixture?: boolean;
  /** injected clock (tests); otherwise ticks at 1 Hz */
  now?: number;
}

const MODE_LABEL = { dense: "Dense · 2-of-3 vote", sparse: "Sparse · on-site" } as const;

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

export function StatusStrip({ system, systemLabel, mode, target, eventClock, eventId, devFixture, now: fixedNow }: StatusStripProps) {
  const now = useSecondClock(fixedNow);
  const lost = target.status === "disconnected" || target.status === "bridge_down" || target.status === "auth_failed";
  const retryS = target.retryAt !== undefined ? Math.max(0, Math.ceil((target.retryAt - now) / 1000)) : undefined;
  const who = target.status === "bridge_down" ? "Bridge" : "Target";
  const lostText =
    target.status === "auth_failed"
      ? "Target rejected the token · check QS_TOKEN"
      : `${who} disconnected · ${retryS === undefined ? "retrying" : retryS === 0 ? "retrying now" : `retrying in ${retryS} s`}`;

  return (
    <header
      data-testid="strip"
      data-conn={lost ? "lost" : target.status === "connected" ? "ok" : "pending"}
      className={`flex h-10 shrink-0 items-center gap-3 border-b px-3 transition-colors duration-200 md:px-4 ${
        lost ? "border-serious/40 bg-serious/16" : "border-hairline bg-page"
      }`}
    >
      <StatusPill kind={system} label={systemLabel} testId="system-pill" />

      {lost ? (
        <div role="status" className="flex min-w-0 items-center gap-2 text-body text-ink">
          <WarningOctagonIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
          <span className="hidden truncate font-medium sm:inline">{lostText}</span>
          <span className="truncate font-medium sm:hidden" aria-hidden>
            {target.status === "auth_failed" ? "Token rejected" : `${who} lost · ${retryS === undefined ? "retrying" : `retry ${retryS} s`}`}
          </span>
          {target.lastDataAt !== undefined && (
            <span className="hidden whitespace-nowrap text-ink-2 sm:inline">
              · Last data <span className="font-mono text-ink">{fmtClock(target.lastDataAt)}</span>
            </span>
          )}
        </div>
      ) : (
        mode && <span className="hidden whitespace-nowrap text-body text-ink-2 md:inline">{MODE_LABEL[mode]}</span>
      )}

      {devFixture && (
        <span
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border border-dashed border-ink-3 px-2.5 text-body text-ink"
          title="The connected target is the dev fixture player (console/dev/fake-target.ts), replaying a recorded file. Decisions shown are not made by QNX."
        >
          <FlaskIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
          <span className="sm:hidden">Fixture · not QNX</span>
          <span className="hidden sm:inline">Dev fixture · not from QNX</span>
        </span>
      )}

      <div className="ml-auto flex min-w-0 items-center gap-4">
        {eventClock && (
          <span className="hidden items-baseline gap-2 whitespace-nowrap lg:flex">
            <span className="label-micro">Event</span>
            {eventId && <span className="max-w-48 truncate font-mono text-body text-ink-2">{eventId}</span>}
            <span className="font-mono text-em text-ink">{eventClock}</span>
          </span>
        )}
        <TargetBadge target={target} now={now} lost={lost} />
      </div>
    </header>
  );
}

function TargetBadge({ target, now, lost }: { target: TargetInfo; now: number; lost: boolean }) {
  const Icon = target.status === "connected" ? PlugsConnectedIcon : PlugsIcon;
  return (
    <div className="flex items-center gap-3 whitespace-nowrap text-body" aria-label="QNX target connection">
      <span className="flex items-center gap-1.5">
        <Icon size={16} weight={iconWeight(16)} className={lost ? "text-serious" : target.status === "connected" ? "text-ink-2" : "text-ink-3"} aria-hidden />
        <span className="hidden text-ink-3 lg:inline">QNX target</span>
        <span className="hidden font-mono text-ink-2 sm:inline">{target.addr}</span>
      </span>
      {target.status === "connected" && (
        <>
          {target.lagMs !== undefined && (
            <span className="hidden items-baseline gap-1.5 md:flex">
              <span className="text-ink-3">lag</span>
              <span className="font-mono text-ink">{`${Math.max(0, Math.round(target.lagMs))} ms`}</span>
            </span>
          )}
          {target.connectedAt !== undefined && (
            <span className="hidden items-baseline gap-1.5 xl:flex">
              <span className="text-ink-3">up</span>
              <span className="font-mono text-ink">{fmtUptime(Math.max(0, now - target.connectedAt))}</span>
            </span>
          )}
        </>
      )}
      {target.status === "connecting" && <span className="text-ink-3">waiting for target</span>}
    </div>
  );
}
