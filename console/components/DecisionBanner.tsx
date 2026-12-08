"use client";
// The line-status band above the Line grid. It has a fixed height, so the decision banner sliding in
// never pushes or covers the twin or the budget. Idle: a calm summary. Detecting: warning tint.
// Decision: raised surface, critical tint, 40/44 mono. All commanded assets safe: good tint.
import { useEffect, useState } from "react";
import { XIcon } from "@phosphor-icons/react";
import type { LiveEvent } from "@/lib/types";
import { fmtRel, nsCmp, nsDiffS } from "@/lib/format";
import { StatusIcon, iconWeight } from "./Status";

export interface DecisionBannerProps {
  live: LiveEvent | null;
  /** number of seismic stations monitored */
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
  stale?: boolean;
}

const LEVEL_TEXT = { 1: "SLOW-DOWN COMMANDED", 2: "SAFE-STOP COMMANDED" } as const;

/** Event-relative seconds: from the first trigger (or the event start). */
export function relS(live: LiveEvent, t: string | undefined): number | undefined {
  return nsDiffS(live.triggers[0]?.t_trigger ?? live.started_wall_ns, t);
}

export function DecisionBanner({ live, stations, detecting, commanded, assetsTotal, assetsSafe, lastClosed, dismissed, onDismiss, stale = false }: DecisionBannerProps) {
  const decision = live?.decision && live.decision.level >= 1 ? live.decision : undefined;
  const show = !!decision && !dismissed;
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

  return (
    <section aria-label="Line status" className={`relative min-h-[80px] overflow-hidden rounded-panel ${stale ? "opacity-60 grayscale" : ""}`}>
      <Summary live={live} stations={stations} detecting={detecting} commanded={commanded} assetsTotal={assetsTotal} assetsSafe={assetsSafe} lastClosed={lastClosed} hidden={show} />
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
            <p className="font-mono text-title font-medium tracking-tight text-ink md:text-banner">
              {LEVEL_TEXT[decision.level as 1 | 2]}
              <span className="text-ink-2"> · </span>
              {fmtRel(relS(live, decision.t), 1)}
              {decision.est_mmi !== undefined && (
                <>
                  <span className="text-ink-2"> · </span>MMI {decision.est_mmi.toFixed(1)} est.
                </>
              )}
            </p>
            <p className="mt-0.5 flex items-center gap-1.5 text-body text-ink md:text-em">
              <StatusIcon kind={allSafe ? "safe" : "decision"} size={14} className="md:hidden" />
              {commanded.total === 0
                ? "Commands going out to every asset"
                : allSafe
                  ? <>All <span className="font-mono">{commanded.total}</span> commanded assets in safe state</>
                  : <><span className="font-mono">{commanded.safe}</span> of <span className="font-mono">{commanded.total}</span> commanded assets confirmed safe</>}
            </p>
          </div>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss banner (Esc)"
            title="Dismiss (Esc)"
            className="grid h-8 w-8 shrink-0 place-items-center self-start rounded-control text-ink-2 hover:bg-white/5 hover:text-ink active:scale-[0.98]"
          >
            <XIcon size={16} weight={iconWeight(16)} aria-hidden />
          </button>
        </div>
      )}
    </section>
  );
}

function Summary({ live, stations, detecting, commanded, assetsTotal, assetsSafe, lastClosed, hidden }: {
  live: LiveEvent | null; stations: number; detecting: boolean; commanded: { total: number; safe: number }; assetsTotal: number; assetsSafe: number; lastClosed?: string; hidden: boolean;
}) {
  const trig = live && live.phase === "running" && !live.decision ? live.triggers.length : 0;
  const isDetecting = !hidden && (trig > 0 || detecting) && !(live?.decision && live.decision.level >= 1);
  return (
    <div
      aria-hidden={hidden}
      className={`flex h-full min-h-[80px] items-center gap-3 border px-4 md:px-5 rounded-panel ${
        isDetecting ? "border-warning/50 bg-warning/16" : "border-hairline bg-panel"
      }`}
    >
      <StatusIcon kind={isDetecting ? "detecting" : "normal"} size={20} />
      <div className="min-w-0">
        <p className="text-em font-medium text-ink md:text-title">
          {isDetecting ? (
            <>Detecting · <span className="font-mono">{trig}</span> of <span className="font-mono">{stations}</span> stations triggered</>
          ) : (
            <>Monitoring <span className="font-mono">{stations}</span> stations · no trigger</>
          )}
        </p>
        <p className="mt-0.5 truncate text-body text-ink-3">
          {lastEventLine(live, commanded, assetsTotal, assetsSafe, lastClosed)}
        </p>
      </div>
    </div>
  );
}

function lastEventLine(live: LiveEvent | null, commanded: { total: number; safe: number }, assetsTotal: number, assetsSafe: number, lastClosed?: string): React.ReactNode {
  if (!live) {
    const last = lastClosed ? <>Last closed event <span className="font-mono">{lastClosed}</span>. </> : null;
    if (assetsSafe > 0) return <>{last}<span className="font-mono">{assetsSafe}</span> of <span className="font-mono">{assetsTotal}</span> assets holding a safe state.</>;
    return <>{last ?? "No event yet. "}All <span className="font-mono">{assetsTotal}</span> assets in normal service.</>;
  }
  const level = live.decision?.level ?? 0;
  const id = live.corpus_id ?? live.event_id ?? "event";
  if (level === 0) return <>Last event <span className="font-mono">{id}</span> · no action taken</>;
  const lastSafe = Object.values(live.commands).reduce<string | undefined>((m, c) => (c.t_safe && /^\d+$/.test(c.t_safe) && (!m || nsCmp(c.t_safe, m) > 0) ? c.t_safe : m), undefined);
  return (
    <>
      Last event <span className="font-mono">{id}</span> · {level === 2 ? "stop" : "slow"} ·{" "}
      <span className="font-mono">{commanded.safe}</span>/<span className="font-mono">{commanded.total}</span> safe
      {lastSafe && <> by <span className="font-mono">{fmtRel(relS(live, lastSafe), 1)}</span></>}
    </>
  );
}
