"use client";
// One timeline for an event. First the sequence itself, read left to right on one ruled row: origin → first trigger →
// decision → commands out → all safe, each with its real time (v2: a ruled sequence, not cards). Then the recording's Z
// waveforms per station (from the corpus via the bridge), drawn neutral with each station's trigger pick as a short
// amber mark and the decision as the red line, then lanes for the detector (origin, decision), the AI forecaster (escalation only, and
// what it changed), the commands and safe-state confirmations, and process restarts. t = 0 at the first trigger.
import { useEffect, useMemo, useRef, useState } from "react";
import type { EventWaves, HelloStation, ProcessLine, StoredEvent, WaveStation } from "@/lib/types";
import { FORECAST_REASON, ZERO_LABEL, finalLevel, modelLabel, placeLabels, ticksOf, timelineOf, tracesExtent, type LaneMark } from "@/lib/review";
import { LEVEL_LABEL } from "@/lib/status";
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
  const steps: Step[] = [
    { key: "origin", label: "Origin", value: m.origin !== undefined ? fmtRel(m.origin) : "–", detail: m.origin !== undefined ? "catalogue origin" : "not in the event record" },
    { key: "trigger", label: "First trigger", value: m.picks.length > 0 ? fmtRel(0) : "–", detail: m.picks.length > 0 ? triggerCountText(m.picks) : "no station triggered" },
    {
      key: "decision",
      label: "Decision",
      value: m.decision?.rel !== undefined ? fmtRel(m.decision.rel) : "–",
      detail: m.decision ? `${LEVEL_LABEL[m.decision.level]}${m.decision.mode === "vote" ? ` · vote${vote ? ` ${vote}` : ""}` : m.decision.mode === "onsite" ? " · on-site" : ""}` : "none: below the slow threshold",
    },
    {
      key: "commands",
      label: "Commands out",
      value: cmdTimes.length > 0 ? fmtRel(Math.min(...cmdTimes)) : "–",
      detail: cmdTimes.length > 0 ? `${cmdTimes.length} ${cmdTimes.length === 1 ? "asset" : "assets"}${worstD2c >= 0 ? `, all within ${fmtUs(worstD2c).replace(" ", "\u00a0")}` : ""}` : "none sent",
    },
    m.commands.length === 0
      ? { key: "safe", label: "All safe", value: "–", detail: "nothing to confirm" }
      : unconfirmed === 0 && lastSafe !== undefined
        ? { key: "safe", label: "All safe", value: fmtRel(lastSafe, 1), detail: `${m.commands.length} of ${m.commands.length} confirmed` }
        : { key: "safe", label: "All safe", value: `${m.commands.length - unconfirmed} of ${m.commands.length}`, detail: "confirmed safe", caution: true },
  ];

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
            <div className="relative h-7">
              {(() => {
                const marks: LaneMark[] = [];
                if (m.decision && inWin(m.decision.rel))
                  marks.push({ key: "decision", testId: "mark-decision", at: x(m.decision.rel), tone: "critical", label: `${LEVEL_LABEL[m.decision.level]} · ${fmtRel(m.decision.rel)}` });
                if (m.picks.length > 0 && inWin(0)) marks.push({ key: "trig", at: x(0), tone: "warning", label: triggerCountText(m.picks) });
                if (inWin(m.origin)) marks.push({ key: "origin", at: x(m.origin), tone: "muted", label: "origin" });
                // without a decision the lane says so in words (right-aligned, clear of the trigger bar); bar labels go to the sentence
                const side = m.decision ? placeLabels(marks, plotW) : Object.fromEntries(marks.map((mk) => [mk.key, "none" as const]));
                return marks.map((mk) => <Mark key={mk.key} testId={mk.testId} at={mk.at} label={mk.label} tone={mk.tone} side={side[mk.key]} />);
              })()}
              {!m.decision && !narrow && (
                <span className="relative z-[1] flex h-full items-center justify-end">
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

      <p data-testid="timeline-legend" className="mt-2 text-body text-ink-2">
        <span className="mr-4 inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-3 w-0 border-l border-dashed border-ink-2" />origin</span>
        <span className="mr-4 inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-3 w-[2px] bg-warning" />trigger pick</span>
        <span className="mr-4 inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-3 w-[2px] bg-critical" />decision</span>
        <span className="mr-4 inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-4 w-[2px] bg-ink" />first command</span>
        <span className="mr-4 inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-2.5 w-[2px] bg-ink-2" />safe state confirmed</span>
        {restarts.length > 0 && <span className="inline-flex items-center gap-1.5"><span aria-hidden className="inline-block h-3 w-[2px] bg-serious" />process restart</span>}
      </p>
    </div>
  );
}

interface Step { key: string; label: string; value: string; detail: string; caution?: boolean }

/**
 * The event as a sequence on one ruled row (phones: one ruled column), each step its own time on the event's axis.
 * No cards, no numbered circles: the order is the order of time, and a rule divides each step from the next.
 */
function Sequence({ steps }: { steps: Step[] }) {
  return (
    <ol data-testid="event-sequence" aria-label="Event sequence" className="grid grid-cols-1 border-y border-divider sm:grid-cols-5">
      {steps.map((st, i) => (
        <li key={st.key} className={`min-w-0 py-3 sm:pr-4 ${i > 0 ? "border-t border-divider sm:border-l sm:border-t-0 sm:pl-4" : ""} max-sm:grid max-sm:grid-cols-[120px_1fr] max-sm:gap-x-3`}>
          <p className="text-[14px] leading-5 text-ink-2">{st.label}</p>
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 whitespace-nowrap text-[22px] font-semibold leading-7 text-ink max-sm:text-[18px] max-sm:leading-6">
              {st.caution && <CautionDiamond />}
              {st.value}
            </p>
            <p className="text-[14px] leading-5 text-ink-2">{st.detail}</p>
          </div>
        </li>
      ))}
    </ol>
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

function Mark({ at, label, tone, testId, side }: LaneMark & { side?: "right" | "left" | "none" }) {
  const bar = { muted: "bg-ink-2", warning: "bg-warning", critical: "bg-critical", serious: "bg-serious" }[tone];
  const s = side ?? (at > 70 ? "left" : "right");
  return (
    <div data-testid={testId} className="absolute inset-y-0 flex items-center" style={{ left: `${at}%` }} title={s === "none" ? label : undefined}>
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
