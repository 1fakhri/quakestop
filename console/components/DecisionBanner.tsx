"use client";
// The line-status band above the Line grid. Idle: a calm summary. Detecting: warning tint. Decision: raised surface,
// critical tint, mono headline. All commanded assets safe: the outcome is the headline (M5). After the event: one
// "holding safe state" state with the reset to run on the target (N6, N7). Target lost: "Not monitoring" on a hatch,
// never a green or safe claim (B1). A replay or drill is prefixed (B2). An aborted replay is an inline notice (M11),
// worded for who stopped it (N12).
// Layout (N3): the band grows with its content (min height, never a fixed height or a clip); every tinted state is a
// grid `24px 1fr auto`: the icon in its own column aligned to the first line, never inline in the text.
// Times: seconds after the first trigger, from lib/timeline (the same functions the timeline strip uses, N1).
import { useEffect, useState, type ReactNode } from "react";
import { XIcon } from "@/components/Glyphs";
import type { LiveEvent, StatusKind } from "@/lib/types";
import type { ConsoleMode } from "@/lib/derive";
import { fmtClock, fmtRel, nsCmp, nsDiffS } from "@/lib/format";
import { decisionRel } from "@/lib/timeline";
import { StatusIcon, iconWeight } from "./Status";
import { Button } from "./ui";
import { CodeLine } from "./CodeLine";

export interface HoldingInfo {
  /** short title of the event that commanded the line ("M7.1 Searles Valley") */
  name?: string;
  /** that event was a replay of a recording */
  replay: boolean;
  safe: number;
  total: number;
}

export interface AbortedInfo {
  corpus_id?: string;
  name?: string;
  /** the console's own stop ended it (N12) */
  byOperator?: boolean;
  /** when it ended: s after the first trigger, or into the replay before any trigger */
  rel?: number;
  base?: "trigger" | "replay";
  /** a decision came before the end */
  decided?: boolean;
}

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
  /** the last replay ended aborted */
  aborted?: AbortedInfo;
  /** short event name ("M7.1 Searles Valley") for the current event */
  eventName?: string;
  /** the line holds a safe state and no event is running (N6) */
  holding?: HoldingInfo;
  /** assets whose controller process is down (B3): never called "in normal service" */
  assetsFaulted?: number;
}

// U+2011 non-breaking hyphens: a phone line never breaks inside "SAFE-STOP"
const LEVEL_TEXT = { 1: "SLOW\u2011DOWN COMMANDED", 2: "SAFE\u2011STOP COMMANDED" } as const;
const MODE_PREFIX: Record<ConsoleMode, string> = { live: "", replay: "REPLAY · ", drill: "DRILL · " };

/** Event-relative seconds: after the first trigger (before one, from the event start). */
export function relS(live: LiveEvent, t: string | undefined): number | undefined {
  return nsDiffS(live.triggers[0]?.t_trigger ?? live.started_wall_ns, t);
}

/** The decision on the event's axis: the same value the timeline strip shows (lib/timeline decisionRel). */
export function decisionRelOf(live: LiveEvent): number | undefined {
  return decisionRel(live.triggers[0]?.t_trigger ?? live.started_wall_ns, live.decision?.t, live.budget);
}

/** Latest safe-state confirmation among the commanded assets (wall ns). */
function lastSafeT(live: LiveEvent): string | undefined {
  return Object.values(live.commands).reduce<string | undefined>((m, c) => (c.t_cmd && c.t_safe && /^\d+$/.test(c.t_safe) && (!m || nsCmp(c.t_safe, m) > 0) ? c.t_safe : m), undefined);
}

export function DecisionBanner(props: DecisionBannerProps) {
  const { live, commanded, dismissed, onDismiss, stale = false, mode = "live", holding } = props;
  const decision = live?.decision && live.decision.level >= 1 ? live.decision : undefined;
  // the decision banner belongs to the running event; once it ends, the line's state is "holding" (N6)
  const show = !!decision && live?.phase === "running" && !dismissed && !stale;
  const allSafe = commanded.total > 0 && commanded.safe === commanded.total;
  const showHolding = !show && !stale && !!holding && !dismissed && live?.phase !== "running";

  // slide in once per event (transform and opacity only; the band itself never changes height for it)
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
    if (!show && !showHolding) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [show, showHolding, onDismiss]);

  const prefix = MODE_PREFIX[mode];
  const safeBy = live ? lastSafeT(live) : undefined;
  const dRel = live ? decisionRelOf(live) : undefined;

  let body: ReactNode;
  if (stale) body = <Lost lastDataAt={props.lastDataAt} />;
  else if (show && decision && live) {
    body = (
      <Band
        role="alert"
        testId="decision-banner"
        status={allSafe ? "safe" : "decision"}
        raised
        style={{ opacity: entered ? 1 : 0 }}
        onClose={mode === "live" ? undefined : onDismiss}
        action={mode === "live" ? <Button onClick={onDismiss} title="Acknowledge (Esc)" className="!border-white/70 !text-white hover:!bg-black/15">Acknowledge</Button> : undefined}
      >
        {allSafe ? (
          <p data-testid="banner-headline" className="flex flex-wrap items-baseline gap-x-5 text-ink">
            <span className="text-[20px] font-bold leading-7 tracking-[0.02em] md:text-[24px]">{prefix}LINE SAFE</span>
            <span className="sr-only"> · </span>
            <span className="whitespace-nowrap text-[32px] font-semibold leading-none tracking-[-0.01em] md:text-[44px]">
              {commanded.safe}/{commanded.total} safe{safeBy && <> by {fmtRel(relS(live, safeBy), 2)}</>}
            </span>
          </p>
        ) : (
          <p data-testid="banner-headline" className="flex flex-wrap items-baseline gap-x-5 text-white">
            <span className="text-[20px] font-bold leading-7 tracking-[0.02em] md:text-[24px]">{prefix}{LEVEL_TEXT[decision.level as 1 | 2]}</span>
            <span className="sr-only"> · </span>
            <span className="whitespace-nowrap text-[40px] font-semibold leading-none tracking-[-0.01em] md:text-[56px]">{fmtRel(dRel, 2)}</span>
          </p>
        )}
        <p className={`mt-2 text-body md:text-em ${allSafe ? "text-ink" : "text-white"}`}>
          {allSafe ? (
            <>
              {decision.level === 2 ? "Safe-stop" : "Slow-down"} commanded <span className="whitespace-nowrap font-semibold">{fmtRel(dRel, 2)}</span> after the first trigger
            </>
          ) : (
            <>after the first trigger</>
          )}
          {decision.est_mmi !== undefined && <> · est. shaking <span className="whitespace-nowrap font-semibold">MMI {decision.est_mmi.toFixed(1)}</span></>}
          {!allSafe && (
            <>
              {" · "}
              {commanded.total === 0 ? (
                "commands going out to every asset"
              ) : (
                <><span className="font-semibold">{commanded.safe}</span> of <span className="font-semibold">{commanded.total}</span> commanded assets confirmed safe</>
              )}
            </>
          )}
        </p>
      </Band>
    );
  } else if (props.aborted && !show) body = <Aborted {...props.aborted} />;
  else if (showHolding && holding) body = <Holding h={holding} onDismiss={onDismiss} />;
  else body = <Summary {...props} prefix={prefix} />;

  return (
    <section aria-label="Line status" data-testid="line-status" className="-mx-4 -mt-6 md:-mx-6 md:-mt-7">
      {body}
    </section>
  );
}

/** One tinted band: grid `24px 1fr auto`, the icon in its own column aligned to the first line (N3). */
function Band({ status, children, action, onClose, testId, role, raised = false, style }: {
  status: StatusKind; children: ReactNode; action?: ReactNode; onClose?: () => void; testId?: string; role?: "alert" | "status"; raised?: boolean; style?: React.CSSProperties;
}) {
  return (
    <div
      role={role}
      data-testid={testId}
      data-status={status}
      className={`grid grid-cols-[24px_1fr_auto] items-start gap-x-3 px-4 py-4 transition-opacity duration-150 ease-out md:gap-x-4 md:px-6 md:py-5 ${status === "decision" ? "bg-alarm text-white" : "bg-raised"}`}
      style={style}
    >
      <span className="flex h-7 items-center md:mt-[25px]" aria-hidden>
        <StatusIcon kind={status} size={22} className={status === "decision" ? "!text-white" : status === "safe" ? "!text-ink" : undefined} />
      </span>
      <div className="min-w-0 self-center">{children}</div>
      <div className="flex items-start gap-2">
        {action}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close banner (Esc)"
            title="Close (Esc)"
            className={`grid h-9 w-9 shrink-0 place-items-center rounded-control ${status === "decision" ? "text-white hover:bg-black/15" : "text-ink-2 hover:bg-white/5 hover:text-ink"}`}
          >
            <XIcon size={16} weight={iconWeight(16)} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/** N6 + N7: the assets hold their safe state after the event; the reset is run on the target, never from here. */
function Holding({ h, onDismiss }: { h: HoldingInfo; onDismiss: () => void }) {
  const after = h.name ? `after ${h.replay ? "replay of " : ""}${h.name}` : `after the last ${h.replay ? "replay" : "event"}`;
  return (
    <Band role="status" testId="banner-holding" status="safe" onClose={onDismiss}>
      <p className="text-[20px] font-bold leading-7 tracking-[0.02em] text-ink md:text-[24px]">HOLDING SAFE STATE</p>
      <p className="mt-1 text-em text-ink">
        {after} · <span className="font-semibold">{h.safe}</span> of <span className="font-semibold">{h.total}</span> assets · reset on the target
      </p>
      <div data-testid="reset-note" className="mt-3 flex flex-col gap-2 border-t border-divider pt-3">
        <p className="text-body text-ink-2">Assets hold their safe state until a reset on the target (as root). Resets are not sent from this console.</p>
        <div className="grid gap-2 sm:grid-cols-2">
          <CodeLine code="qsctl reset" title="/data/quakestop/bin/qsctl reset" />
          <CodeLine code="qsctl reset force" title="/data/quakestop/bin/qsctl reset force" />
        </div>
        <p className="text-body text-ink-2">
          <code className="font-mono text-ink" title="/data/quakestop/bin/qsctl reset force">qsctl reset force</code> skips the detector’s confirmation; it is refused unless the detector process is down.{" "}
          <span className="text-ink-2">qsctl is in <code className="font-mono">/data/quakestop/bin/</code>.</span>
        </p>
      </div>
    </Band>
  );
}

function Lost({ lastDataAt }: { lastDataAt?: number }) {
  return (
    <div data-testid="banner-lost" className="stale-hatch grid grid-cols-[24px_1fr] items-start gap-x-3 bg-raised px-4 py-4 md:gap-x-4 md:px-6">
      <span className="flex h-[26px] items-center" aria-hidden>
        <StatusIcon kind="unknown" size={20} />
      </span>
      <div className="min-w-0 self-center">
        <p className="text-em font-medium text-ink md:text-title">
          Not monitoring: target lost{lastDataAt !== undefined && <> <span className="font-semibold">{fmtClock(lastDataAt)}</span></>}
        </p>
        <p className="mt-0.5 text-body text-ink-2">Everything below is the last known state, frozen at that time. The line’s real state is unknown.</p>
      </div>
    </div>
  );
}

/** "stopped by you at t+0.21 s" / "0.2 s into the replay" / "before it started". */
function when(a: AbortedInfo): ReactNode {
  if (a.rel === undefined) return "before it started";
  return a.base === "trigger" ? <>at <span className="font-semibold">{fmtRel(a.rel, 2)}</span></> : <><span className="font-semibold">{Math.max(0, a.rel).toFixed(1)} s</span> into the replay</>;
}

function Aborted(a: AbortedInfo) {
  const name = a.name ?? (a.corpus_id ? <span className="font-mono">{a.corpus_id}</span> : null);
  const outcome = a.decided ? "assets that took a command stay in their safe state until reset on the target" : "nothing was decided or commanded";
  if (a.byOperator) {
    // the operator's own stop: a neutral notice, not a fault
    return (
      <div role="status" data-testid="replay-aborted" data-by="operator" className="grid grid-cols-[24px_1fr] items-start gap-x-3 bg-raised px-4 py-4 md:gap-x-4 md:px-6">
        <span aria-hidden />
        <div className="min-w-0 self-center">
          <p className="text-em font-medium text-ink md:text-title">
            Replay {name} stopped by you {when(a)}
          </p>
          <p className="mt-0.5 text-body text-ink-2">No result for this replay: {outcome}.</p>
        </div>
      </div>
    );
  }
  return (
    <div role="status" data-testid="replay-aborted" data-by="target" className="grid grid-cols-[24px_1fr] items-start gap-x-3 bg-raised px-4 py-4 md:gap-x-4 md:px-6">
      <span className="flex h-[26px] items-center" aria-hidden>
        <StatusIcon kind="fault" size={20} />
      </span>
      <div className="min-w-0 self-center">
        <p className="text-em font-medium text-ink md:text-title">Replay {name} aborted on the target · no result</p>
        <p className="mt-0.5 text-body text-ink-2">The supervisor’s log has the reason. {a.decided ? "Assets that took a command stay in their safe state until reset on the target." : "Nothing was decided or commanded for this replay."}</p>
      </div>
    </div>
  );
}

function Summary({ live, stations, detecting, commanded, assetsTotal, assetsSafe, lastClosed, prefix, mode = "live", eventName, assetsFaulted = 0 }: DecisionBannerProps & { prefix: string }) {
  const running = live?.phase === "running";
  const trig = running && !live!.decision ? live!.triggers.length : 0;
  const isDetecting = (trig > 0 || detecting) && !(live?.decision && live.decision.level >= 1 && running);
  const replayRunning = mode !== "live" && running;
  const holding = !running && assetsSafe > 0;
  return (
    <div
      data-testid="banner-summary"
      className={`grid grid-cols-[24px_1fr] items-start gap-x-3 px-4 py-3 md:gap-x-4 md:px-6 ${isDetecting ? "bg-raised" : "border-b border-divider"}`}
    >
      <span className="flex h-6 items-center" aria-hidden>
        {isDetecting && <StatusIcon kind="detecting" size={18} />}
      </span>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 self-center">
        <p className={`text-em ${isDetecting ? "font-semibold text-ink" : "font-medium text-ink"}`}>
          {isDetecting ? (
            <>{prefix ? prefix.replace(" · ", "") + " · " : ""}Detecting · <span className="font-semibold">{trig}</span> of <span className="font-semibold">{stations}</span> stations triggered</>
          ) : replayRunning ? (
            <>{prefix.replace(" · ", "")} · {eventName ?? "recorded event"} · no trigger yet · <span className="font-semibold">{stations}</span> stations</>
          ) : holding ? (
            <>Holding safe state · <span className="font-semibold">{assetsSafe}</span> of <span className="font-semibold">{assetsTotal}</span> assets · reset on the target</>
          ) : (
            <>Idle · no live feed · <span className="font-semibold">{stations}</span> stations configured</>
          )}
        </p>
        <p className="text-body text-ink-2">{lastEventLine(live, commanded, assetsTotal, assetsSafe, eventName, lastClosed, assetsFaulted)}</p>
      </div>
    </div>
  );
}

function lastEventLine(live: LiveEvent | null, commanded: { total: number; safe: number }, assetsTotal: number, assetsSafe: number, eventName?: string, lastClosed?: string, assetsFaulted = 0): ReactNode {
  if (!live) {
    const last = lastClosed ? <>Last closed event {lastClosed}. </> : null;
    if (assetsSafe > 0) return <>{last}<span className="font-semibold">{assetsSafe}</span> of <span className="font-semibold">{assetsTotal}</span> assets holding a safe state.</>;
    if (assetsFaulted > 0) return <>{last}<span className="font-semibold">{assetsFaulted}</span> of <span className="font-semibold">{assetsTotal}</span> assets have their controller down: see Processes &amp; drills.</>;
    return <>{last ?? "No event yet. "}All <span className="font-semibold">{assetsTotal}</span> assets in normal service.</>;
  }
  const level = live.decision?.level ?? 0;
  const name = eventName ?? <span className="font-mono">{live.corpus_id ?? live.event_id ?? "event"}</span>;
  if (live.phase === "running" && level === 0) return <>Assets in normal service until a decision.</>;
  if (level === 0) return <>Last event {name} · no action taken</>;
  const lastSafe = lastSafeT(live);
  return (
    <>
      Last event {name} · {level === 2 ? "stop" : "slow"} · <span className="font-semibold">{commanded.safe}</span>/<span className="font-semibold">{commanded.total}</span> safe
      {lastSafe && <> by <span className="font-semibold">{fmtRel(relS(live, lastSafe), 2)}</span></>}
    </>
  );
}
