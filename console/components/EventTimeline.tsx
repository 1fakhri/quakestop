"use client";
// One timeline for an event. First the sequence itself as one sentence at body size: origin → first trigger →
// decision → commands out → all safe, each with its real time (ruling 13 after UI review 5: no five-cell strip; the
// markers on the shared time axis carry the steps). Then the recording's Z
// waveforms per station (from the corpus via the bridge), drawn neutral with each station's trigger pick as a short
// amber mark and the decision as the red line, then lanes for the detector (origin, decision), the AI forecaster (escalation only, and
// what it changed), the commands and safe-state confirmations, and process restarts. t = 0 at the first trigger.
import { useEffect, useMemo, useRef, useState } from "react";
import type { EventWaves, HelloStation, ProcessLine, StoredEvent, WaveStation } from "@/lib/types";
import { FORECAST_REASON, ZERO_LABEL, finalLevel, modelLabel, placeLabels, ticksOf, timelineOf, tracesExtent, type LaneMark } from "@/lib/review";
import { LEVEL_LABEL, noActionReason } from "@/lib/status";
import { fmtRel, fmtUs } from "@/lib/format";
import { ns } from "@/lib/ws";
import { T } from "@/lib/tokens";
import { Button, Segmented, Skel } from "./ui";
import { CautionDiamond } from "./ValidationTable";
import { triggerCountText } from "@/lib/network";
import { canvasSans } from "@/lib/canvas";

export interface EventTimelineProps {
  event: StoredEvent;
  waves: EventWaves | null;
  wavesStatus: "loading" | "ok" | "error";
  onRetryWaves?: () => void;
  stations: HelloStation[];
  processes?: ProcessLine[];
}

const LABEL_W = 112;
const STRIP_H = 56;
const MAX_STRIPS = 3;

const fmtTick = (t: number) => (t === 0 ? "0" : `${t > 0 ? "+" : "−"}${Math.abs(t)} s`);

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number | undefined] {
  const ref = useRef<T>(null);
  const [w, setW] = useState<number | undefined>();
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || undefined));
    ro.observe(el);
    setW(el.clientWidth || undefined);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Restarts the supervisor reported inside the window (the latest one per process, from this session's table). */
function restartsIn(processes: ProcessLine[] | undefined, anchor: string | undefined, win: [number, number]) {
  if (!processes || !anchor) return [];
  const out: { name: string; rel: number; restarts: number }[] = [];
  for (const p of processes) {
    const t = ns((p as unknown as Record<string, unknown>).last_restart);
    if (!t) continue;
    const rel = Number(BigInt(t) - BigInt(anchor)) / 1e9;
    if (rel >= win[0] && rel <= win[1]) out.push({ name: p.name, rel, restarts: p.restarts });
  }
  return out;
}

export function EventTimeline({ event, waves, wavesStatus, onRetryWaves, stations, processes }: EventTimelineProps) {
  const m = useMemo(() => timelineOf(event, waves), [event, waves]);
  const extent = useMemo(() => (waves ? tracesExtent(m, waves.stations) : undefined), [m, waves]);
  const [whole, setWhole] = useState(false);
  const win: [number, number] = whole && extent ? extent : m.window;
  const [from, to] = win;
  const x = (t: number) => ((t - from) / (to - from)) * 100;
  const inWin = (t: number | undefined): t is number => typeof t === "number" && t >= from && t <= to;
  const [axisRef, plotW] = useWidth<HTMLDivElement>();
  const narrow = plotW !== undefined && plotW < 420;

  const anchor = useMemo(() => {
    const ts = (event.picks ?? []).map((p) => ns(p.t)).filter((t): t is string => !!t);
    return ts.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))[0];
  }, [event.picks]);
  const restarts = restartsIn(processes, anchor, win);

  // station rows: the recording's stations (hello order fixes the series colour), plus any picked station
  const order = stations.map((s) => `${s.net}.${s.sta}`);
  const ids = [...(waves?.stations.map((s) => s.station) ?? []), ...m.picks.map((p) => p.station)].filter((v, i, a) => a.indexOf(v) === i);
  ids.sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  const shownIds = ids.slice(0, MAX_STRIPS);
  // v2 (taste test 3, ruling 4): every trace is neutral; a station is named by its label, never by a colour

  const lvl = finalLevel(event);
  const escalated = event.escalated_by_ai === true;
  const forecasts = Array.isArray(event.forecast) ? event.forecast : [];
  const cmds = m.commands.filter((c) => c.cmd !== undefined || c.safe !== undefined);
  const cmdTimes = cmds.map((c) => c.cmd).filter((t): t is number => t !== undefined);
  const safeTimes = cmds.map((c) => c.safe).filter((t): t is number => t !== undefined);
  const unconfirmed = m.commands.filter((c) => c.safe === undefined).length;
  const lastSafe = safeTimes.length ? Math.max(...safeTimes) : undefined;
  const worstD2c = Math.max(...m.commands.map((c) => c.d2c ?? -1));
  const vote = event.vote && typeof event.vote.k === "number" && typeof event.vote.n === "number" ? `${event.vote.k} of ${event.vote.n}` : undefined;
  const firstPick = [...m.picks].sort((a, b) => a.rel - b.rel)[0];
  // one sentence, each step's time on the event's axis (2 decimals everywhere, UI review 5 #29)
  const steps: Step[] = [];
  if (m.origin !== undefined) steps.push({ key: "origin", text: "Origin", value: fmtRel(m.origin) });
  steps.push(firstPick ? { key: "trigger", text: "first trigger", value: fmtRel(0), after: `(${firstPick.station})` } : { key: "trigger", text: "no station triggered" });
  if (m.decision) {
    const how = m.decision.mode === "vote" ? (vote ? `by ${vote}` : "by vote") : m.decision.mode === "onsite" ? "on-site" : undefined;
    steps.push({ key: "decision", text: `${LEVEL_LABEL[m.decision.level].toLowerCase()} decided`, value: m.decision.rel !== undefined ? fmtRel(m.decision.rel) : undefined, after: how });
  } else if (firstPick) {
    const why = noActionReason(event);
    steps.push({ key: "decision", text: `no decision${why ? ` · ${why}` : ""}` });
  }
  if (cmdTimes.length > 0) {
    steps.push(worstD2c >= 0 ? { key: "commands", text: "commands out within", value: fmtUs(worstD2c) } : { key: "commands", text: "commands out", value: fmtRel(Math.min(...cmdTimes)) });
  }
  if (m.commands.length > 0) {
    steps.push(
      unconfirmed === 0 && lastSafe !== undefined
        ? { key: "safe", text: `${m.commands.length} of ${m.commands.length} safe by`, value: fmtRel(lastSafe) }
        : { key: "safe", text: `${m.commands.length - unconfirmed} of ${m.commands.length} safe`, after: `(${unconfirmed} not confirmed)`, caution: true },
    );
  }

  return (
    <div>
      <Sequence steps={steps} />
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="text-body text-ink-2">
          Time axis: <span className="text-ink">{ZERO_LABEL[m.zero]}</span>
          {m.zero === "trigger" && m.origin !== undefined && <> · origin at <span className="text-ink">{fmtRel(m.origin)}</span></>}
        </p>
        <div className="ml-auto">
          <Segmented
            label="Time window"
            value={whole}
            onChange={setWhole}
            options={[
              { value: false, label: "Event window" },
              { value: true, label: "Whole recording", disabled: !extent },
            ]}
          />
        </div>
      </div>

      <div className="relative mt-3">
        <div className="relative">
        {/* event-wide vertical marks, clipped to the waveform strips (M15) */}
        <div aria-hidden data-testid="strip-marks" className="pointer-events-none absolute inset-y-0 right-0 z-[1] overflow-hidden" style={{ left: LABEL_W + 12 }}>
          {inWin(m.origin) && <div className="absolute inset-y-0 border-l border-dashed border-ink-2" style={{ left: `${x(m.origin)}%` }} />}
          {m.decision && inWin(m.decision.rel) && <div className="absolute inset-y-0 w-0 border-l-[1.5px] border-critical" style={{ left: `${x(m.decision.rel)}%` }} />}
        </div>

        <ol className="flex flex-col">
          {wavesStatus === "loading" && !waves
            ? [0, 1, 2].map((i) => (
                <li key={i} className="grid items-center gap-3 border-t border-divider" style={{ gridTemplateColumns: `${LABEL_W}px 1fr` }}>
                  <Skel className="h-4 w-20" />
                  <Skel className="h-[56px]" />
                </li>
              ))
            : shownIds.map((id, i) => {
                const st = waves?.stations.find((s) => s.station === id);
                const pick = m.picks.find((p) => p.station === id);
                return (
                  <li key={id} data-testid={`strip-${id}`} className="grid items-center gap-3 border-t border-divider first:border-t-0" style={{ gridTemplateColumns: `${LABEL_W}px 1fr` }}>
                    <div className="min-w-0">
                      <p className="truncate text-body font-semibold text-ink">{id}</p>
                      <p className="text-[14px] leading-5 text-ink-2">
                        {pick ? (
                          <>
                            pick {fmtRel(pick.rel)}
                          </>
                        ) : (
                          "no pick"
                        )}
                      </p>
                    </div>
                    <div className="relative" style={{ height: STRIP_H }}>
                      <TraceStrip st={st} start={st ? m.traceStart(st) : undefined} from={from} to={to} color={T.trace} label={id} quiet={!pick && m.picks.length > 0} />
                      {pick && inWin(pick.rel) && (
                        <div aria-hidden className="absolute top-0 h-3 w-0 border-l-2 border-warning" style={{ left: `${x(pick.rel)}%` }}>
                          <span className="absolute left-1 -top-0.5 bg-panel px-1 text-[13px] font-semibold leading-4 text-ink-2">P</span>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
        </ol>
        </div>
        {ids.length > MAX_STRIPS && <p className="mt-1 text-body text-ink-2" style={{ marginLeft: LABEL_W + 12 }}>+{ids.length - MAX_STRIPS} more stations in the recording, not drawn (3 per chart).</p>}
        {wavesStatus === "error" && (
          <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-body text-ink" style={{ marginLeft: LABEL_W + 12 }}>
            Couldn’t load the recording from the bridge.
            {onRetryWaves && (
              <Button size="sm" onClick={onRetryWaves}>
                Try again
              </Button>
            )}
          </p>
        )}
        {wavesStatus === "ok" && waves && waves.corpus_id === null && (
          <p className="text-body text-ink-2" style={{ marginLeft: LABEL_W + 12 }}>
            Live event: the stations streamed to the target; there is no recording on this machine to draw.
          </p>
        )}
        {wavesStatus === "ok" && waves && waves.corpus_id !== null && m.zero === "trigger" && m.origin === undefined && waves.stations.some((s) => s.z) && (
          <p className="mt-1 text-body text-ink-2" style={{ marginLeft: LABEL_W + 12 }}>
            The event has no origin time (budget wave_s), so the recording can’t be placed under the picks.
          </p>
        )}

        <div className="mt-3 flex flex-col divide-y divide-divider border-y border-divider">
          <Lane title="Detector">
            {/* two label rows, so no label crosses another mark: the decision above, the first trigger and the origin
                below; each bar spans only its own row (UI review 5, #29: the amber tick is labelled "first trigger") */}
            <div className="relative h-12">
              {(() => {
                const top: LaneMark[] = [];
                const bottom: LaneMark[] = [];
                if (m.decision && inWin(m.decision.rel))
                  top.push({ key: "decision", testId: "mark-decision", at: x(m.decision.rel), tone: "critical", label: `${LEVEL_LABEL[m.decision.level]} decided ${fmtRel(m.decision.rel)}` });
                if (m.picks.length > 0 && inWin(0)) bottom.push({ key: "trig", testId: "mark-trigger", at: x(0), tone: "warning", label: "first trigger" });
                if (inWin(m.origin)) bottom.push({ key: "origin", testId: "mark-origin", at: x(m.origin), tone: "muted", label: "origin" });
                // the origin's label goes in whichever row has room for it (bottom first)
                const originMk = bottom.find((mk) => mk.key === "origin");
                const trig = bottom.filter((mk) => mk.key !== "origin");
                let sideTop = placeLabels(top, plotW);
                let sideBottom = placeLabels(bottom, plotW);
                if (originMk && sideBottom.origin === "none") {
                  const up = placeLabels([...top, originMk], plotW);
                  if (up.origin !== "none") {
                    sideTop = up;
                    sideBottom = placeLabels(trig, plotW);
                    bottom.splice(bottom.indexOf(originMk), 1);
                    top.push(originMk);
                  }
                }
                return (
                  <>
                    {top.map((mk) => <Mark key={mk.key} testId={mk.testId} at={mk.at} label={mk.label} tone={mk.tone} side={sideTop[mk.key]} row="top" />)}
                    {bottom.map((mk) => <Mark key={mk.key} testId={mk.testId} at={mk.at} label={mk.label} tone={mk.tone} side={sideBottom[mk.key]} row="bottom" />)}
                  </>
                );
              })()}
              {!m.decision && !narrow && (
                <span className="absolute inset-x-0 top-0 z-[1] flex h-6 items-center justify-end">
                  <span data-testid="detector-sentence" className="rounded-[3px] bg-panel pl-1 text-body text-ink-2">
                    {m.picks.length > 0 ? `${triggerCountText(m.picks)}; ` : ""}no level: the detector did not reach slow or stop.
                  </span>
                </span>
              )}
            </div>
            {/* phones: the sentence stacks under the lane's marks, never over them */}
            {!m.decision && narrow && (
              <p data-testid="detector-sentence" className="pb-1 text-body text-ink-2">
                {m.picks.length > 0 ? `${triggerCountText(m.picks)}; ` : ""}no level: the detector did not reach slow or stop.
              </p>
            )}
          </Lane>

          <Lane title="AI forecast">
            <div data-testid="timeline-ai" className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 py-1">
              <span
                className="text-body text-ink-2 underline decoration-dotted decoration-ink-2/60 underline-offset-4"
                title="The forecaster can only raise the response level (slow → stop). It can never create, delay, lower or cancel a decision."
              >
                Escalation only
              </span>
              <span aria-hidden className="text-ink-2">·</span>
              {/* history is neutral (M17): an outline pill, never the live-action red */}
              {escalated && <span data-testid="escalated-pill" data-status="history" className="text-body font-semibold text-ink">Escalated by AI · slow → stop</span>}
              {forecasts.length > 0 ? (
                forecasts.map((f, i) => {
                  const none = f.model === "none" || f.est_mmi === null;
                  const why = f.reason ? FORECAST_REASON[f.reason] ?? f.reason : undefined;
                  const model = modelLabel(f.model);
                  // what it changed: accepted (changed), requested but not accepted, or nothing
                  const effect = f.changed ? "escalated slow → stop" : f.escalation_sent ? "escalation requested, not accepted" : "no change";
                  return (
                    <span key={i} className="text-body text-ink">
                      {none ? (
                        <>No estimate{why && <span className="text-ink-2"> ({why})</span>}</>
                      ) : (
                        <>
                          MMI {typeof f.est_mmi === "number" ? f.est_mmi.toFixed(1) : "–"} est.
                          {model && <span className="text-ink-2"> · {model}</span>}
                          {why && <span className="text-ink-2"> ({why})</span>}
                        </>
                      )}
                      {!escalated && <span className={f.escalation_sent && !f.changed ? "text-ink" : "text-ink-2"}> · {effect}</span>}
                    </span>
                  );
                })
              ) : (
                <span className="text-body text-ink-2">{escalated ? "Forecast details not in the event record." : "No forecast reported for this event."}</span>
              )}
              {!escalated && forecasts.length > 0 && lvl === 2 && <span className="text-body text-ink-2">· the stop came from the detector</span>}
            </div>
          </Lane>

          <Lane title="Commands">
            <div className={`relative h-7 ${narrow && cmds.length > 0 ? "mb-5" : ""}`}>
              {cmds.length > 0 ? (
                <>
                  {cmdTimes.length > 0 && (
                    <div
                      aria-hidden
                      className="absolute top-1/2 h-1 -translate-y-1/2 bg-white/20"
                      style={{ left: `${x(Math.max(from, Math.min(...cmdTimes)))}%`, width: `${Math.max(0.4, x(Math.min(to, lastSafe ?? Math.max(...cmdTimes))) - x(Math.max(from, Math.min(...cmdTimes))))}%` }}
                    />
                  )}
                  {cmdTimes.filter(inWin).slice(0, 1).map((t) => (
                    <div key="c" aria-hidden className="absolute inset-y-1 w-[2px] bg-ink" style={{ left: `${x(t)}%` }} />
                  ))}
                  {safeTimes.filter(inWin).map((t, i) => (
                    <div key={i} aria-hidden className="absolute top-1/2 h-3 w-[2px] -translate-y-1/2 bg-ink-2" style={{ left: `${x(t)}%` }} />
                  ))}
                  <span className={narrow ? "absolute left-0 top-full whitespace-nowrap text-body text-ink-2" : "absolute right-0 top-1/2 -translate-y-1/2 bg-panel pl-1 text-body text-ink-2"}>
                    <span className="text-ink">{m.commands.length}</span> {m.commands.length === 1 ? "command" : "commands"}
                    {unconfirmed === 0 && lastSafe !== undefined ? (
                      <> · all safe by <span className="text-ink">{fmtRel(lastSafe)}</span></>
                    ) : (
                      <> · <span className="text-ink">{unconfirmed}</span> not confirmed safe</>
                    )}
                  </span>
                </>
              ) : (
                <span className="absolute inset-y-0 left-0 flex items-center text-body text-ink-2">No commands.</span>
              )}
            </div>
          </Lane>

          {restarts.length > 0 && (
            <Lane title="Restarts">
              <div className="relative h-7">
                {(() => {
                  const marks: LaneMark[] = restarts.map((r) => ({ key: r.name, at: x(r.rel), tone: "serious", label: `${r.name} restarted` }));
                  const side = placeLabels(marks, plotW);
                  return marks.map((mk) => <Mark key={mk.key} at={mk.at} tone={mk.tone} label={mk.label} side={side[mk.key]} />);
                })()}
              </div>
            </Lane>
          )}
        </div>

        <div ref={axisRef} className="relative mt-1.5 h-5" style={{ marginLeft: LABEL_W + 12 }} aria-hidden>
          {ticksOf(from, to, plotW).map((t) => (
            <span key={t} className="absolute -translate-x-1/2 whitespace-nowrap text-[14px] leading-5 text-ink-2" style={{ left: `${x(t)}%` }}>
              {fmtTick(t)}
            </span>
          ))}
        </div>
      </div>

      {/* each glyph in its own 8 × 14 box, every item centred on one line (UI review 5, #29: the first glyph was
          clipped and "first command" sat on a higher baseline) */}
      <p data-testid="timeline-legend" className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 pl-1 text-body text-ink-2">
        <LegendItem label="origin"><span className="h-full border-l border-dashed border-ink-2" /></LegendItem>
        <LegendItem label="trigger pick, first trigger"><span className="h-full w-[2px] bg-warning" /></LegendItem>
        <LegendItem label="decision"><span className="h-full w-[2px] bg-critical" /></LegendItem>
        <LegendItem label="first command"><span className="h-full w-[2px] bg-ink" /></LegendItem>
        <LegendItem label="safe state confirmed"><span className="h-2.5 w-[2px] self-center bg-ink-2" /></LegendItem>
        {restarts.length > 0 && <LegendItem label="process restart"><span className="h-full w-[2px] bg-serious" /></LegendItem>}
      </p>
    </div>
  );
}

function LegendItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 leading-[22px]">
      <span aria-hidden className="inline-flex h-3.5 w-2 shrink-0 justify-center">{children}</span>
      {label}
    </span>
  );
}

interface Step { key: string; text: string; value?: string; after?: string; caution?: boolean }

/**
 * The event as one sentence at body size, steps joined by arrows in the order of time (ruling 13 after UI review 5;
 * no cells). Each step is kept whole, so a line breaks only at an arrow.
 */
function Sequence({ steps }: { steps: Step[] }) {
  return (
    <p data-testid="event-sequence" aria-label="Event sequence" className="border-y border-divider py-2.5 text-body text-ink-2">
      {steps.map((st, i) => (
        <span key={st.key}>
          {i > 0 && <span aria-hidden> → </span>}
          {i > 0 && <span className="sr-only">, then </span>}
          <span data-step={st.key} className="whitespace-nowrap">
            {st.caution && <CautionDiamond className="mr-1.5" />}
            {st.text}
            {st.value && <> <span className="font-semibold text-ink">{st.value}</span></>}
            {st.after && <> {st.after}</>}
          </span>
        </span>
      ))}
    </p>
  );
}

function Lane({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="grid items-center gap-3 py-1" style={{ gridTemplateColumns: `${LABEL_W}px 1fr` }}>
      <p className="text-[14px] leading-5 text-ink-2">{title}</p>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function Mark({ at, label, tone, testId, side, row }: LaneMark & { side?: "right" | "left" | "none"; row?: "top" | "bottom" }) {
  const bar = { muted: "bg-ink-2", warning: "bg-warning", critical: "bg-critical", serious: "bg-serious" }[tone];
  const s = side ?? (at > 70 ? "left" : "right");
  const pos = row === "top" ? "top-0 h-6" : row === "bottom" ? "bottom-0 h-6" : "inset-y-0";
  return (
    <div data-testid={testId} className={`absolute flex items-center ${pos}`} style={{ left: `${at}%` }} title={s === "none" ? label : undefined}>
      <span aria-hidden className={`absolute inset-y-1 w-[2px] -translate-x-1/2 ${bar}`} />
      {s === "none" ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span className={`absolute whitespace-nowrap bg-panel px-1 text-body ${tone === "critical" ? "font-medium text-ink" : "text-ink-2"} ${s === "left" ? "right-1" : "left-1"}`}>
          {label}
        </span>
      )}
    </div>
  );
}

/**
 * Static Z trace drawn min/max per pixel column over [from, to]. `quiet`: a station that never triggered while others
 * did (N14): drawn at half-tone ink-3 and labelled "no trigger · auto-scaled", so auto-scaled noise doesn't read as
 * strong shaking next to "no pick".
 */
function TraceStrip({ st, start, from, to, color, label, quiet = false }: { st?: WaveStation; start?: number; from: number; to: number; color: string; label: string; quiet?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const placed = !!st?.z && !!st.rate_hz && start !== undefined;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    let raf = 0;
    const draw = () => {
      raf = 0;
      const dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth;
      const h = STRIP_H;
      if (!w) return;
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = T.divider;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h / 2 + 0.5);
      ctx.lineTo(w, h / 2 + 0.5);
      ctx.stroke();
      if (!placed || !st?.z || !st.rate_hz || start === undefined) return;
      const z = st.z;
      const dt = 1 / st.rate_hz;
      const i0 = Math.max(0, Math.floor((from - start) / dt));
      const i1 = Math.min(z.length, Math.ceil((to - start) / dt));
      let peak = 0;
      for (let i = i0; i < i1; i++) {
        const v = z[i];
        if (typeof v === "number" && Math.abs(v) > peak) peak = Math.abs(v);
      }
      const scale = Math.max(peak, 1e-4);
      const span = to - from;
      ctx.strokeStyle = quiet ? "rgba(195,200,205,0.45)" : color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      let col = -1, lo = 0, hi = 0, started = false;
      const flush = () => {
        if (col < 0) return;
        const y1 = h / 2 - (hi / scale) * (h / 2 - 3);
        const y2 = h / 2 - (lo / scale) * (h / 2 - 3);
        if (!started) {
          ctx.moveTo(col + 0.5, y1);
          started = true;
        }
        ctx.lineTo(col + 0.5, y1);
        ctx.lineTo(col + 0.5, y2);
      };
      for (let i = i0; i < i1; i++) {
        const v = z[i];
        if (typeof v !== "number") continue;
        const px = Math.floor(((start + i * dt - from) / span) * w);
        if (px !== col) {
          flush();
          col = px;
          lo = hi = v;
        } else {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      flush();
      ctx.stroke();
      // a plain decimal, never an exponent: "±0.00015 m/s²"
      const amp = `±${scale < 0.01 ? String(Number(scale.toPrecision(2))) : scale.toFixed(scale < 1 ? 3 : 2)} m/s²`;
      // 13 px Barlow, resolved from the CSS variable (a canvas font string cannot hold var(...); UI review 3, M2)
      ctx.font = canvasSans(c, 13);
      const tw = ctx.measureText(amp).width;
      ctx.fillStyle = "rgba(15,17,19,0.85)";
      ctx.fillRect(w - tw - 7, 1, tw + 6, 17);
      ctx.fillStyle = T.ink2;
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillText(amp, w - 4, 3);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(c);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [st, start, from, to, color, placed, quiet]);

  return (
    <>
      <canvas ref={canvas} className="block h-full w-full" role="img" aria-label={placed ? `${label} vertical acceleration from the recording${quiet ? ", no trigger, auto-scaled" : ""}` : `${label}: no recording`} />
      {placed && quiet && (
        // bottom-left, clear of the amplitude chip in the top-right corner
        <span data-testid="strip-quiet" className="absolute bottom-1 left-1.5 bg-panel px-1 text-[13px] leading-[18px] text-ink-2">no trigger · auto-scaled</span>
      )}
      {!placed && (
        <span className="absolute inset-0 flex items-center justify-center text-body text-ink-2">
          {st?.missing ? "Recording not on this machine" : st?.error ? `Recording unreadable (${st.error})` : st && start === undefined && st.z ? "Can’t be placed on this axis" : "No recording"}
        </span>
      )}
    </>
  );
}
