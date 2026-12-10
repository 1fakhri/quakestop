"use client";
// The line-status band above the Line grid. It has a fixed height, so the decision banner sliding in
// never pushes or covers the twin or the budget. Idle: a calm summary. Detecting: warning tint.
// Decision: raised surface, critical tint, 40/44 mono. All commanded assets safe: the outcome is the headline (M5).
// Target lost: "Not monitoring" on a hatch, never a green or safe claim (B1). A replay or drill is prefixed (B2).
// An aborted replay is an inline serious notice in this slot (M11).
import { useEffect, useState } from "react";
import { XIcon } from "@phosphor-icons/react";
import type { LiveEvent } from "@/lib/types";
import type { ConsoleMode } from "@/lib/derive";
import { fmtClock, fmtRel, nsCmp, nsDiffS } from "@/lib/format";
import { StatusIcon, iconWeight } from "./Status";
import { Button } from "./ui";

export interface DecisionBannerProps {
  live: LiveEvent | null;
  /** number of seismic stations configured */
  stations: number;
  /** stations currently over the STA/LTA threshold (from state) */
  detecting: boolean;
  commanded: { total: number; safe: number };
  /** total station-side + train assets on the line */
  assetsTotal: number;
  /** assets currently holding a safe state (also after a reload, when no event is in this session) */
  assetsSafe: number;
  /** the latest closed event the bridge stored, if no event ran in this session */
  lastClosed?: string;
  dismissed: boolean;
  onDismiss: () => void;
  /** target lost: client ms of the last data */
  stale?: boolean;
  lastDataAt?: number;
  mode?: ConsoleMode;
  /** the last replay ended aborted on the target */
  aborted?: { corpus_id?: string; name?: string };
  /** short event name ("M7.1 Ridgecrest") for the current event */
  eventName?: string;
}

const LEVEL_TEXT = { 1: "SLOW-DOWN COMMANDED", 2: "SAFE-STOP COMMANDED" } as const;
const MODE_PREFIX: Record<ConsoleMode, string> = { live: "", replay: "REPLAY · ", drill: "DRILL · " };

/** Event-relative seconds: from the first trigger (or the event start). */
export function relS(live: LiveEvent, t: string | undefined): number | undefined {
  return nsDiffS(live.triggers[0]?.t_trigger ?? live.started_wall_ns, t);
}

/** Latest safe-state confirmation among the commanded assets (wall ns). */
function lastSafeT(live: LiveEvent): string | undefined {
  return Object.values(live.commands).reduce<string | undefined>((m, c) => (c.t_safe && /^\d+$/.test(c.t_safe) && (!m || nsCmp(c.t_safe, m) > 0) ? c.t_safe : m), undefined);
}

export function DecisionBanner(props: DecisionBannerProps) {
  const { live, commanded, dismissed, onDismiss, stale = false, mode = "live" } = props;
  const decision = live?.decision && live.decision.level >= 1 ? live.decision : undefined;
  const show = !!decision && !dismissed && !stale;
  const allSafe = commanded.total > 0 && commanded.safe === commanded.total;

  // slide in once per event
  const key = show ? `${live?.event_id}|${decision?.t}` : "";
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (!key) {
      setEntered(false);
      return;
    }
    const id = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(id);
  }, [key]);

  useEffect(() => {
    if (!show) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [show, onDismiss]);

  const prefix = MODE_PREFIX[mode];
  const safeBy = live ? lastSafeT(live) : undefined;

  return (
    <section aria-label="Line status" className="relative min-h-[80px] overflow-hidden rounded-panel">
      {stale ? (
        <Lost lastDataAt={props.lastDataAt} />
      ) : props.aborted && !show ? (
        <Aborted {...props.aborted} />
      ) : (
        <Summary {...props} hidden={show} prefix={prefix} />
      )}
      {show && decision && live && (
        <div
          role="alert"
          data-testid="decision-banner"
          data-status={allSafe ? "safe" : "decision"}
          className={`absolute inset-0 flex items-center gap-4 border bg-raised px-4 transition-[transform,background-color,border-color] duration-[760ms] ease-spring md:px-5 ${
            allSafe ? "border-good/50" : "border-critical/60"
          } rounded-panel`}
          style={{
            transform: entered ? "translateY(0)" : "translateY(-100%)",
            backgroundImage: `linear-gradient(${allSafe ? "rgba(10,172,35,0.16)" : "rgba(220,60,61,0.16)"}, ${allSafe ? "rgba(10,172,35,0.16)" : "rgba(220,60,61,0.16)"})`,
          }}
        >
          <StatusIcon kind={allSafe ? "safe" : "decision"} size={32} className="hidden md:block" />
          <div className="min-w-0 flex-1">
            {allSafe ? (
              <p className="font-mono text-em font-medium tracking-tight text-ink sm:text-title md:text-banner">
                {prefix}LINE SAFE<span className="text-ink-2"> · </span>
                <span className="whitespace-nowrap">{commanded.safe}/{commanded.total} assets safe</span>
                {safeBy && <> <span className="whitespace-nowrap">by {fmtRel(relS(live, safeBy), 2)}</span></>}
              </p>
            ) : (
              <p className="font-mono text-em font-medium tracking-tight text-ink sm:text-title md:text-banner">
                {prefix}{LEVEL_TEXT[decision.level as 1 | 2]}<span className="text-ink-2"> · </span>
                <span className="whitespace-nowrap">{fmtRel(relS(live, decision.t), 2)}</span>
              </p>
            )}
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-body text-ink md:text-em">
              <StatusIcon kind={allSafe ? "safe" : "decision"} size={14} className="md:hidden" />
              {allSafe ? (
                <span>{decision.level === 2 ? "Safe-stop" : "Slow-down"} commanded <span className="font-mono">{fmtRel(relS(live, decision.t), 2)}</span> after first trigger</span>
              ) : (
                <span>after first trigger</span>
              )}
              {decision.est_mmi !== undefined && <span>· est. shaking <span className="font-mono">MMI {decision.est_mmi.toFixed(1)}</span></span>}
              {!allSafe && (
                <span>
                  ·{" "}
                  {commanded.total === 0 ? (
                    "commands going out to every asset"
                  ) : (
                    <><span className="font-mono">{commanded.safe}</span> of <span className="font-mono">{commanded.total}</span> commanded assets confirmed safe</>
                  )}
                </span>
              )}
            </p>
          </div>
          {mode === "live" ? (
            <Button onClick={onDismiss} className="self-center" title="Acknowledge (Esc)">
              Acknowledge
            </Button>
          ) : (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close banner (Esc)"
              title="Close (Esc)"
              className="grid h-8 w-8 shrink-0 place-items-center self-start rounded-control text-ink-2 hover:bg-white/5 hover:text-ink active:scale-[0.98]"
            >
              <XIcon size={16} weight={iconWeight(16)} aria-hidden />
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function Lost({ lastDataAt }: { lastDataAt?: number }) {
  return (
    <div data-testid="banner-lost" className="stale-hatch flex h-full min-h-[80px] items-center gap-3 rounded-panel border border-control-border bg-panel px-4 md:px-5">
      <StatusIcon kind="unknown" size={20} />
      <div className="min-w-0">
        <p className="text-em font-medium text-ink md:text-title">
          Not monitoring: target lost{lastDataAt !== undefined && <> <span className="font-mono">{fmtClock(lastDataAt)}</span></>}
        </p>
        <p className="mt-0.5 text-body text-ink-2">Everything below is the last known state, frozen at that time. The line’s real state is unknown.</p>
      </div>
    </div>
  );
}

function Aborted({ corpus_id, name }: { corpus_id?: string; name?: string }) {
  return (
    <div role="status" data-testid="replay-aborted" className="flex h-full min-h-[80px] items-center gap-3 rounded-panel border border-serious/50 bg-serious/16 px-4 md:px-5">
      <StatusIcon kind="fault" size={20} />
      <div className="min-w-0">
        <p className="text-em font-medium text-ink md:text-title">
          Replay {name ?? (corpus_id ? <span className="font-mono">{corpus_id}</span> : null)} aborted on the target · no result
        </p>
        <p className="mt-0.5 text-body text-ink-2">The supervisor’s log has the reason. Nothing was decided or commanded for this replay.</p>
      </div>
    </div>
  );
}

function Summary({ live, stations, detecting, commanded, assetsTotal, assetsSafe, lastClosed, hidden, prefix, mode = "live", eventName }: DecisionBannerProps & { hidden: boolean; prefix: string }) {
  const trig = live && live.phase === "running" && !live.decision ? live.triggers.length : 0;
  const isDetecting = !hidden && (trig > 0 || detecting) && !(live?.decision && live.decision.level >= 1);
  const replayRunning = mode !== "live" && live?.phase === "running";
  return (
    <div
      aria-hidden={hidden}
      data-testid="banner-summary"
      className={`flex h-full min-h-[80px] items-center gap-3 border px-4 md:px-5 rounded-panel ${
        isDetecting ? "border-warning/50 bg-warning/16" : "border-hairline bg-panel"
      }`}
    >
      {isDetecting && <StatusIcon kind="detecting" size={20} />}
      <div className="min-w-0">
        <p className="text-em font-medium text-ink md:text-title">
          {isDetecting ? (
            <>{prefix ? prefix.replace(" · ", "") + " · " : ""}Detecting · <span className="font-mono">{trig}</span> of <span className="font-mono">{stations}</span> stations triggered</>
          ) : replayRunning ? (
            <>{prefix.replace(" · ", "")} · {eventName ?? "recorded event"} · no trigger yet · <span className="font-mono">{stations}</span> stations</>
          ) : (
            <>Idle · no live feed · <span className="font-mono">{stations}</span> stations configured</>
          )}
        </p>
        <p className="mt-0.5 truncate text-body text-ink-2">{lastEventLine(live, commanded, assetsTotal, assetsSafe, lastClosed)}</p>
      </div>
    </div>
  );
}

function lastEventLine(live: LiveEvent | null, commanded: { total: number; safe: number }, assetsTotal: number, assetsSafe: number, lastClosed?: string): React.ReactNode {
  if (!live) {
    const last = lastClosed ? <>Last closed event {lastClosed}. </> : null;
    if (assetsSafe > 0) return <>{last}<span className="font-mono">{assetsSafe}</span> of <span className="font-mono">{assetsTotal}</span> assets holding a safe state.</>;
    return <>{last ?? "No event yet. "}All <span className="font-mono">{assetsTotal}</span> assets in normal service.</>;
  }
  const level = live.decision?.level ?? 0;
  const id = live.corpus_id ?? live.event_id ?? "event";
  if (live.phase === "running" && level === 0) return <>Assets in normal service until a decision.</>;
  if (level === 0) return <>Last event <span className="font-mono">{id}</span> · no action taken</>;
  const lastSafe = lastSafeT(live);
  return (
    <>
      Last event <span className="font-mono">{id}</span> · {level === 2 ? "stop" : "slow"} ·{" "}
      <span className="font-mono">{commanded.safe}</span>/<span className="font-mono">{commanded.total}</span> safe
      {lastSafe && <> by <span className="font-mono">{fmtRel(relS(live, lastSafe), 2)}</span></>}
    </>
  );
}
