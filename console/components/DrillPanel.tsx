"use client";
// Drills: the picker (primary action "Run drill"), a running drill's progress, the faults it injected as the target's
// own lines show them, and the drill log. The supervisor on QNX runs and judges every drill; nothing here simulates one.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDownIcon, CheckIcon, CircleIcon, CircleNotchIcon, WarningIcon } from "@/components/Glyphs";
import type { DrillName, DrillView } from "@/lib/types";
import { DRILLS, DRILL_LABEL, faultRows, fmtDeltaMs, logResult, parseDetail, progressOf, type Comparison, type FaultRow, type StepState } from "@/lib/drills";
import { LEVEL_LABEL } from "@/lib/status";
import { fmtLocalFull } from "@/lib/format";
import { fmtWhen } from "@/lib/validation";
import { Button, Kbd } from "./ui";
import { ConfirmBar, ConfirmButton, usePopoverPadding } from "./Confirm";
import { StatusIcon, iconWeight } from "./Status";

export type CmdResult = { ok: boolean; status: number; error?: string; detail?: string };

/** Plain words for a refused drill; E_BUSY carries statusd's detail inline. */
export function refusal(r: CmdResult): string {
  if (r.status === 0) return "The bridge is not reachable.";
  if (r.status === 503) return "The QNX target is not connected.";
  if (r.error === "E_BUSY") {
    if (r.detail === "no supervisor") return "The target refused the drill: no supervisor is running (E_BUSY).";
    return `The target is busy: ${r.detail ?? "a replay or drill is running"} (E_BUSY).`;
  }
  if (r.error === "E_ARG") return `The target refused this drill (E_ARG${r.detail ? `: ${r.detail}` : ""}).`;
  return `The drill was refused (${r.error ?? `HTTP ${r.status}`}${r.detail ? `: ${r.detail}` : ""}).`;
}

/** drills are run from the laptop console only: at phone width (below md) the picker never opens */
const WIDE = "(min-width: 768px)";
const wide = () => typeof window.matchMedia !== "function" || window.matchMedia(WIDE).matches;

export function DrillPicker({ blocked, drillEvent, durationS, onRun }: { blocked?: string; drillEvent: string; durationS: number; onRun: (name: DrillName) => Promise<CmdResult> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<DrillName | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onOpen = () => {
      if (!blocked && wide()) setOpen(true);
    };
    window.addEventListener("qs:open-drill", onOpen);
    // #drill (D from another screen) is used once: cleared whether or not it opens, so it can't pop open later
    if (window.location.hash === "#drill") {
      history.replaceState(null, "", window.location.pathname + window.location.search);
      onOpen();
    }
    return () => window.removeEventListener("qs:open-drill", onOpen);
  }, [blocked]);

  // M3: picking a drill only arms it; the confirm step runs it
  const [armed, setArmed] = useState<DrillName | null>(null);
  const padding = usePopoverPadding();
  const pick = async (name: DrillName) => {
    setBusy(name);
    setError(null);
    const r = await onRun(name);
    setBusy(null);
    setOpen(false);
    setArmed(null);
    if (!r.ok) setError(refusal(r));
  };

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) setArmed(null); }}>
        <Popover.Trigger asChild>
          <Button variant="primary" disabled={!!blocked} aria-keyshortcuts="D" aria-describedby={blocked ? "drill-why" : undefined}>
            Run drill
            {/* a menu button: the one place a caret belongs (taste test 2, ruling 4) */}
            <CaretDownIcon size={14} weight={iconWeight(14)} aria-hidden />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content align="end" sideOffset={8} avoidCollisions collisionPadding={padding} aria-labelledby="drill-title" className="z-50 w-[min(480px,calc(100vw-24px))] rounded-panel border border-control-border bg-raised">
            <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
              <p id="drill-title" className="text-[15px] font-semibold text-ink">Run a fault drill</p>
              <span className="ml-auto hidden items-center gap-1 text-body text-ink-2 sm:flex"><Kbd>D</Kbd> opens · <Kbd>Esc</Kbd> closes</span>
            </div>
            <p className="px-4 pt-3 text-body text-ink-2">
              Replays <span className="font-mono text-ink">{drillEvent}</span> with the fault, after a clean baseline replay of it (reused when the last clean one is recent). Each replay runs <span className="text-ink">{durationS} s</span>.
            </p>
            {armed ? (
              <div className="px-4 py-3">
                <ConfirmBar
                  testId="drill-confirm"
                  question={armed === "all" ? "Run all four faults as one drill on the target?" : `Run the ${DRILLS.find((d) => d.id === armed)?.label.toLowerCase()} drill on the target?`}
                  consequence={<>{DRILLS.find((d) => d.id === armed)?.fault} The supervisor injects it for real and judges the result; every asset on the line takes the replay’s commands.</>}
                  verb="Run drill"
                  busyVerb="Starting…"
                  busy={busy !== null}
                  onConfirm={() => void pick(armed)}
                  onCancel={() => setArmed(null)}
                />
              </div>
            ) : (
            <ul className="py-2">
              {DRILLS.map((d) => (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => setArmed(d.id)}
                    disabled={busy !== null}
                    className="flex w-full items-start gap-3 px-4 py-2 text-left hover:bg-white/5 focus-visible:bg-white/5 focus-visible:outline-offset-[-2px] disabled:text-ink-off"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[15px] font-semibold text-ink">{d.label}</span>
                      <span className="block text-body text-ink-2">{d.fault}</span>
                    </span>
                    <span className="shrink-0 pt-0.5 font-mono text-micro text-ink-2">{busy === d.id ? "Starting…" : d.id}</span>
                  </button>
                </li>
              ))}
            </ul>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {blocked && <p id="drill-why" className="text-body text-ink-2">{blocked}</p>}
      {error && (
        <p role="alert" className="flex max-w-[52ch] items-start gap-1.5 text-body text-ink">
          <StatusIcon kind="fault" size={14} className="mt-0.5" />
          {error}
        </p>
      )}
    </div>
  );
}

const STEP_TEXT: Record<StepState, string> = {
  reused: "reused",
  waiting: "waiting",
  preparing: "preparing",
  running: "running",
  done: "done",
  aborted: "aborted",
};
function StepMark({ state }: { state: StepState }) {
  if (state === "done" || state === "reused") return <CheckIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink" aria-hidden />;
  if (state === "running" || state === "preparing") return <CircleNotchIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-2" aria-hidden />;
  if (state === "aborted") return <StatusIcon kind="fault" size={14} />;
  return <CircleIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-hidden />;
}

const capital = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

export function DrillProgress({ drill: d, nowT, onStop, readOnly }: { drill: DrillView; nowT?: string; onStop?: () => void; readOnly?: boolean }) {
  const p = progressOf(d, nowT);
  const steps: { label: string; state: StepState; note?: string }[] = [
    { label: "Baseline replay, no fault", state: p.baseline.state, note: p.baseline.state === "reused" && p.baseline.ageS !== undefined ? `clean replay ${p.baseline.ageS} s before the drill` : undefined },
    { label: "Replay with the fault", state: p.faulted.state },
    { label: "Verdict from the supervisor", state: p.faulted.state === "done" ? "running" : "waiting" },
  ];
  return (
    <section data-testid="drill-progress" aria-label="Drill in progress" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="flex items-center gap-2 text-em font-semibold text-ink">
          <CircleNotchIcon size={16} weight={iconWeight(16)} className="shrink-0 text-ink-2" aria-hidden />
          {p.now}
          {p.elapsedS !== undefined && <span className="font-normal text-ink-2">· {Math.floor(p.elapsedS)} s</span>}
        </p>
        {!readOnly && onStop && (
          // read-only at phone width, like the picker
          <span className="hidden md:ml-auto md:block">
            <ConfirmButton testId="stop-drill" question="Stop the drill?" consequence="It ends without a verdict; assets that took a command stay in their safe state until reset on the target." confirmLabel="Stop drill" onConfirm={onStop}>
              Stop drill
            </ConfirmButton>
          </span>
        )}
      </div>
      <p className="text-body text-ink-2">
        {d.start_detail ? capital(d.start_detail) : "Baseline: not stated by the target"}
        {p.corpusId && <> · replaying <span className="font-mono text-ink">{p.corpusId}</span></>}
      </p>
      <ol className="flex flex-col gap-1.5 text-[15px]">
        {steps.map((s) => (
          <li key={s.label} className="flex items-center gap-2">
            <StepMark state={s.state} />
            <span className={s.state === "waiting" ? "text-ink-2" : "text-ink"}>{s.label}</span>
            <span className="text-ink-2">· {s.note ?? STEP_TEXT[s.state]}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** "forecaster restarted, 0 → 1": a "0 → 1" never breaks inside (UI review 5, #31) */
export function NoBreakArrows({ text }: { text: string }) {
  const parts = text.split(/(\S+ → \S+)/);
  return <>{parts.map((x, i) => (i % 2 === 1 ? <span key={i} className="whitespace-nowrap">{x}</span> : x))}</>;
}

// "seen" = injected as planned: no mark (normal stays quiet; taste test 8), never green (M25)
const FAULT_KIND = { scheduled: "normal", seen: "normal", inferred: "normal", failed: "fault", "not-seen": "normal" } as const;
export function FaultList({ drill: d }: { drill: DrillView }) {
  const rows: FaultRow[] = faultRows(d);
  return (
    <div>
      <h3 className="text-[15px] font-semibold text-ink">{d.name === "all" ? "Faults injected · four in one replay" : "Fault injected"}</h3>
      <ul data-testid="drill-faults" className="mt-2 flex flex-col divide-y divide-divider border-y border-divider text-[15px] leading-[22px]">
        {rows.map((r) => (
          <li key={r.fault} data-state={r.state} data-status={FAULT_KIND[r.state]} className="grid grid-cols-[16px_minmax(0,9.5rem)_minmax(0,1fr)] items-start gap-x-2.5 py-2">
            {r.state === "seen" ? (
              // normal stays quiet (taste test 8: a tick on every passing row said nothing); the evidence text beside it
              // is the verification, the accessible name keeps the state
              <span><span className="sr-only">injected as planned</span></span>
            ) : r.state === "failed" ? (
              <StatusIcon kind="fault" size={14} className="mt-1" />
            ) : (
              <span aria-hidden />
            )}
            <span className="text-ink">{DRILL_LABEL[r.fault]}</span>
            <span className={`min-w-0 ${r.state === "failed" ? "font-semibold text-warning" : "text-ink-2"}`}>
              {r.state === "failed" ? <>failed: <span className="font-mono">{r.text}</span></> : <NoBreakArrows text={r.text} />}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DrillLog({ drills, selected, onSelect, compare }: { drills: DrillView[]; selected?: string; onSelect: (id: string) => void; compare?: (d: DrillView) => Comparison | undefined }) {
  return (
    <ul className="-mx-2 flex flex-col">
      {drills.map((d) => {
        const r = logResult(d, compare?.(d));
        return (
          <li key={d.id} data-status={r.kind}>
            <button
              type="button"
              onClick={() => onSelect(d.id)}
              aria-current={d.id === selected ? "true" : undefined}
              className={`flex w-full items-start gap-3 rounded-control px-2 py-2 text-left focus-visible:outline-offset-[-2px] ${d.id === selected ? "bg-raised" : "hover:bg-white/5"}`}
            >
              <span className="mt-0.5 w-3.5 shrink-0">
                {/* history: neutral marks (M17); the words carry the result */}
                {d.status === "running" ? (
                  <CircleNotchIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
                ) : r.kind === "safe" ? (
                  <CheckIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
                ) : r.kind === "fault" || r.kind === "decision" ? (
                  <WarningIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
                ) : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-[15px] font-semibold text-ink">{DRILL_LABEL[d.name] ?? d.name}</span>
                  <span className="text-[15px] text-ink">{r.label}</span>
                  <span className="ml-auto whitespace-nowrap text-body text-ink-2" title={fmtLocalFull(d.started_at ?? d.ended_at)}>{fmtWhen(d.started_at ?? d.ended_at)}</span>
                </span>
                <DetailCells detail={d.detail} fallback={d.lost_reason ?? d.start_detail} />
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The supervisor's end-line detail as labelled cells (as in the verdict panel), never the raw "level 2=2, dt …". */
function DetailCells({ detail, fallback }: { detail?: string; fallback?: string }) {
  const det = parseDetail(detail);
  const lvl = (n: number | undefined) => (n === 0 || n === 1 || n === 2 ? LEVEL_LABEL[n] : "–");
  const cells: { k: string; v: string }[] = [];
  if (det.levelRun !== undefined) cells.push({ k: "decision", v: det.levelRun === det.levelBase ? `${lvl(det.levelRun)} in both` : `${lvl(det.levelRun)} vs ${lvl(det.levelBase)} baseline` });
  if (det.dtMs !== undefined) cells.push({ k: "Δt", v: fmtDeltaMs(det.dtMs) });
  if (det.safe !== undefined && det.total !== undefined) cells.push({ k: "safe", v: `${det.safe}/${det.total}` });
  for (const r of det.restarts) cells.push({ k: `${r.name} restarts`, v: String(r.k) });
  if (cells.length === 0) {
    const text = det.reason ?? fallback ?? "";
    return text ? <span className="block text-body text-ink-2">{text}</span> : null;
  }
  return (
    <span data-testid="drill-detail" className="flex flex-wrap gap-x-3 text-body text-ink-2">
      {cells.map((c) => (
        <span key={c.k} className="whitespace-nowrap">
          {c.k} <span className="text-ink">{c.v}</span>
        </span>
      ))}
      {det.reason && <span className="text-ink">{det.reason}</span>}
    </span>
  );
}
