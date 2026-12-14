"use client";
// "Same decision, same time": the clean baseline replay vs the drilled replay of the same recording, from the two
// event records the bridge linked to the drill. The supervisor's verdict on QNX is authoritative; the green claim
// appears only when it passed AND the console's own check (same level, |Δt| <= 20 ms) agrees. Anything else shows
// the measured deltas with the fault glyph and an amber word (never colour alone).
import { useMemo, type ReactNode } from "react";
import type { DrillView, StoredEvent } from "@/lib/types";
import { DT_LIMIT_MS, compareRuns, fmtDeltaMs, parseDetail, verdictOf, type Comparison, type Verdict } from "@/lib/drills";
import { LEVEL_LABEL } from "@/lib/status";
import { StatusIcon } from "./Status";
import { Skel } from "./ui";

const lvl = (n: number | undefined) => (n === 0 || n === 1 || n === 2 ? LEVEL_LABEL[n] : "–");
/** seconds at 2 decimals, as everywhere else; the difference (ms) is the main value beside them */
const fmtLatency = (ms: number | undefined) => (ms === undefined ? "–" : `${(ms / 1000).toFixed(2)} s`);

/** an abnormal difference: the fault glyph (shape) and the words in amber, never colour alone; no box, no tint */
function Flag({ children }: { children: ReactNode }) {
  return (
    <span data-status="fault" className="inline-flex items-start gap-1.5 text-left font-semibold text-warning">
      <StatusIcon kind="fault" size={14} className="mt-[4px]" />
      <span>{children}</span>
    </span>
  );
}

/**
 * The verdict is the section heading itself (taste test 6, ruling 5): 24 px, no kicker above it, no check icon. Only
 * an abnormal verdict carries a mark: the fault glyph before the words.
 */
function Headline({ kind, children }: { kind: "safe" | "fault" | "normal" | "unknown"; children: ReactNode }) {
  return (
    <h2 data-status={kind} className="flex items-center gap-2 text-[24px] font-semibold leading-[30px] tracking-[-0.005em] text-ink">
      {kind === "fault" && <StatusIcon kind="fault" size={20} />}
      <span>{children}</span>
    </h2>
  );
}

const REASON = "max-w-[78ch] text-[15px] leading-[22px] text-ink-2";

function VerdictLine({ v, d, cmp, levelName, meta }: { v: Verdict; d: DrillView; cmp?: Comparison; levelName: string; meta?: ReactNode }) {
  const det = parseDetail(d.detail);
  const m = meta ? <p className="text-[15px] leading-[22px] text-ink-2">{meta}</p> : null;
  switch (v.k) {
    case "same":
      return (
        <>
          <Headline kind="safe">Same decision, same time</Headline>
          {m}
          <p className={`${REASON} mt-2`}>
            {levelName} in both runs. With the fault, the decision came <span className="font-semibold text-ink">{fmtDeltaMs(cmp?.dtMs)}</span> from the clean run (limit ±{DT_LIMIT_MS} ms). {d.dev_fixture ? "The fake target’s supervisor" : "The supervisor on the QNX target"} passed the drill and the console’s own check agrees.
          </p>
        </>
      );
    case "disagree":
      return (
        <>
          <Headline kind="fault">Disputed</Headline>
          {m}
          <p className={`${REASON} mt-2`}>
            <span className="text-ink">Console and target disagree.</span> {v.why} The target says <span className="text-ink">{d.status === "pass" ? "pass" : "fail"}</span>
            {det.reason ? <> ({det.reason})</> : null}. Check the supervisor log before trusting either.
          </p>
        </>
      );
    case "fail":
      return (
        <>
          <Headline kind="fault">Drill failed</Headline>
          {m}
          <p className={`${REASON} mt-2`}>
            First failed check: <span className="font-mono text-ink">{v.check}</span>
          </p>
        </>
      );
    case "pass-unchecked":
      return (
        <>
          <Headline kind="normal">Target reports pass · not checked here</Headline>
          {m}
          <p className={`${REASON} mt-2`}>The console checks level and time itself only when it can match both runs.</p>
        </>
      );
    case "lost":
      return (
        <>
          <Headline kind="fault">No result</Headline>
          {m}
          <p className={`${REASON} mt-2`}>{v.reason[0].toUpperCase() + v.reason.slice(1)}. The supervisor log on the target has the outcome.</p>
        </>
      );
    default:
      return null;
  }
}

/**
 * Δ gauge (M24), an ISA analog bar: the decision-time difference against its ±20 ms band, on a ±30 ms scale so the
 * band reads as a band. One marker on the bar (the pointer); the caption, with the value, above the scale; the ticks
 * (−20 ms, 0, +20 ms) under it (UI review 5, #30). Beyond the scale the pointer pins to the edge; outside the band it
 * turns amber and the value carries the fault glyph.
 */
export function DeltaGauge({ dtMs }: { dtMs: number }) {
  const lim = DT_LIMIT_MS;
  const span = lim * 1.5;
  const over = Math.abs(dtMs) > lim;
  const at = (v: number) => 50 + (Math.max(-span, Math.min(span, v)) / span) * 50;
  const pos = at(dtMs);
  const lo = at(-lim), hi = at(lim);
  const ticks: [number, string][] = [[lo, `−${lim} ms`], [50, "0"], [hi, `+${lim} ms`]];
  return (
    <div data-testid="delta-gauge" className="w-full max-w-[520px]" role="img" aria-label={`Decision time difference ${fmtDeltaMs(dtMs)} on a plus or minus ${lim} ms band${over ? ", beyond the limit" : ""}`}>
      <p className="flex items-baseline gap-2 text-[15px] leading-[22px] text-ink-2" aria-hidden>
        Δ decision time
        <span className={`inline-flex items-center gap-1.5 self-center whitespace-nowrap font-semibold ${over ? "text-warning" : "text-ink"}`}>
          {over && <StatusIcon kind="fault" size={14} />}
          {fmtDeltaMs(dtMs)}
        </span>
      </p>
      <div className="relative mt-1.5 h-5" aria-hidden>
        <div className="absolute inset-x-0 top-[5px] h-2.5 bg-btn" />
        <div className="absolute top-[5px] h-2.5 bg-[#3d444c]" style={{ left: `${lo}%`, width: `${hi - lo}%` }} />
        <div className={`absolute top-0 h-5 w-[3px] -translate-x-1/2 ${over ? "bg-warning" : "bg-ink"}`} style={{ left: `${pos}%` }} />
      </div>
      <div className="relative mt-0.5 h-[26px] text-[14px] leading-5 text-ink-2" aria-hidden>
        {ticks.map(([x, t]) => (
          <span key={t} className="absolute top-0 flex -translate-x-1/2 flex-col items-center" style={{ left: `${x}%` }}>
            <span className="h-1 w-px bg-ink-2" />
            <span className="whitespace-nowrap">{t}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

const TH = "pb-2 text-[14px] font-medium leading-5 text-ink-2";
const TD = "border-t border-divider py-2.5";
// phones (UI review 5, #32): each comparison row stacks, its label then one line
// "Clean 2.96 s · Faults 2.96 s · Δ +0.6 ms (within ±20)"; the table's cells become inline runs
const TR = "max-sm:block max-sm:border-t max-sm:border-divider max-sm:py-2";
const RH = "max-sm:block max-sm:border-0 max-sm:py-0 max-sm:pr-0 max-sm:font-semibold";
const CELL = "max-sm:inline max-sm:border-0 max-sm:p-0 max-sm:text-left";
const Lab = ({ children }: { children: ReactNode }) => <span className="text-ink-2 sm:hidden">{children}</span>;

export function SameDecisionCompare({ drill: d, base, run, loading = false, meta, aside }: {
  drill: DrillView; base?: StoredEvent; run?: StoredEvent; loading?: boolean;
  /** the drill's name and time, set under the verdict heading */
  meta?: ReactNode;
  /** left column content under the Δ gauge (the faults injected) */
  aside?: ReactNode;
}) {
  const cmp = useMemo(() => (base && run ? compareRuns(base, run) : undefined), [base, run]);
  // while the two runs load, no verdict (a pass would flash "not checked here" before the console's check)
  const v = verdictOf(d, cmp);
  const checking = loading && d.status !== "lost";
  const det = parseDetail(d.detail);
  const linkErr = d.link && "error" in d.link ? d.link.error : !d.link ? "no link from the bridge" : undefined;
  // when the two checks disagree, the deltas are flagged even where the console's own number is within the limits
  const disagree = v.k === "disagree";
  const targetLevelOk = det.levelRun !== undefined && det.levelRun === det.levelBase;
  const targetDtOk = det.dtMs !== undefined && Math.abs(det.dtMs) <= DT_LIMIT_MS;

  // numbers: the console's own (from the two event records) when matched, else the supervisor's end line
  const levelBase = cmp ? cmp.base.level : det.levelBase;
  const levelRun = cmp ? cmp.run.level : det.levelRun;
  const dtMs = cmp ? cmp.dtMs : det.dtMs;
  const levelOk = levelBase !== undefined && levelBase === levelRun;
  const dtOk = dtMs !== undefined && Math.abs(dtMs) <= DT_LIMIT_MS;
  const worst = cmp?.assets.filter((a) => a.deltaMs !== undefined).sort((a, b) => Math.abs(b.deltaMs!) - Math.abs(a.deltaMs!))[0];
  const levelName = levelRun !== undefined ? lvl(levelRun) : "Same level";
  const withLabel = d.name === "all" ? "With faults" : "With fault";
  const short = d.name === "all" ? "Faults" : "Fault";
  const ofN = (a: number | undefined, b: number | undefined) => (a === undefined ? "–" : `${a} of ${b ?? "–"}`);
  const restarted = det.restarts.filter((r) => r.k >= 1).length;

  return (
    <div className="flex flex-col gap-5">
      <div data-testid="cmp-verdict" className="flex flex-col items-start">
        {checking ? (
          <>
            <h2 data-status="normal" className="text-[24px] font-semibold leading-[30px] text-ink">
              Target reports {d.status === "pass" ? "pass" : "fail"} · checking the two runs
            </h2>
            {meta && <p className="text-[15px] leading-[22px] text-ink-2">{meta}</p>}
            <Skel className="mt-3 h-5 w-3/4" />
          </>
        ) : (
          <VerdictLine v={v} d={d} cmp={cmp} levelName={levelName} meta={meta} />
        )}
      </div>

      <div className="grid grid-cols-1 gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          {!checking && dtMs !== undefined && <DeltaGauge dtMs={dtMs} />}
          {aside}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          {!cmp && !loading && d.status !== "lost" && (
            <p className="text-[15px] leading-[22px] text-ink-2">
              Supervisor’s numbers only: the console couldn’t match this drill to its two replays ({linkErr ?? "the event records could not be loaded"}), so it can’t check them itself.
            </p>
          )}

          {loading ? (
            <div role="status" aria-busy="true" aria-label="Loading the two runs" className="flex flex-col gap-2">
              <Skel className="h-7 w-full" />
              <Skel className="h-7 w-full" />
              <Skel className="h-7 w-full" />
            </div>
          ) : (levelBase !== undefined || dtMs !== undefined) && (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[16px] leading-[22px] max-sm:block max-sm:text-[15px]">
                <caption className="sr-only">Clean replay compared with the drilled replay</caption>
                <thead className="max-sm:hidden">
                  <tr>
                    <th scope="col" className={`${TH} pr-3 text-left`}><span className="sr-only">Measure</span></th>
                    <th scope="col" className={`${TH} whitespace-nowrap px-3 text-right`}>Clean run</th>
                    <th scope="col" className={`${TH} whitespace-nowrap px-3 text-right`}>{withLabel}</th>
                    <th scope="col" className={`${TH} pl-3 text-right`}>Difference</th>
                  </tr>
                </thead>
                <tbody className="max-sm:block">
                  <tr data-testid="cmp-level" className={TR}>
                    <th scope="row" className={`${TD} pr-3 text-left font-normal text-ink ${RH}`}>Decision</th>
                    <td className={`${TD} px-3 text-right text-ink ${CELL}`}><Lab>Clean </Lab>{lvl(levelBase)}</td>
                    <td className={`${TD} px-3 text-right text-ink ${CELL}`}><Lab> · {short} </Lab>{lvl(levelRun)}</td>
                    <td className={`${TD} pl-3 text-right ${CELL}`}><Lab> · </Lab>
                      {!levelOk ? <Flag>level differs</Flag> : disagree && !targetLevelOk ? <Flag>same here · target: level {det.levelRun ?? "–"}={det.levelBase ?? "–"}</Flag> : <span className="text-ink-2">same</span>}
                    </td>
                  </tr>
                  <tr data-testid="cmp-dt" className={TR}>
                    <th scope="row" className={`${TD} pr-3 text-left font-normal text-ink ${RH}`}>First trigger → decision</th>
                    <td className={`${TD} whitespace-nowrap px-3 text-right text-ink ${CELL}`}><Lab>Clean </Lab>{cmp ? fmtLatency(cmp.base.latencyMs) : "–"}</td>
                    <td className={`${TD} whitespace-nowrap px-3 text-right text-ink ${CELL}`}><Lab> · {short} </Lab>{cmp ? fmtLatency(cmp.run.latencyMs) : "–"}</td>
                    <td className={`${TD} pl-3 text-right ${CELL}`}><Lab> · Δ </Lab>
                      {dtOk && disagree && !targetDtOk ? (
                        <span className="inline-flex flex-col items-end gap-0.5">
                          <span className="whitespace-nowrap text-ink">{fmtDeltaMs(dtMs)}</span>
                          <Flag>target measured {fmtDeltaMs(det.dtMs)}</Flag>
                        </span>
                      ) : dtOk ? (
                        <span className="whitespace-nowrap">
                          <span className="text-ink">{fmtDeltaMs(dtMs)}</span>
                          <span className="block text-[14px] leading-5 text-ink-2 max-sm:hidden">within ±{DT_LIMIT_MS} ms</span>
                          <span className="text-ink-2 sm:hidden"> (within ±{DT_LIMIT_MS})</span>
                        </span>
                      ) : (
                        <span className="inline-flex flex-col items-end gap-0.5">
                          <span className="whitespace-nowrap font-semibold text-ink">{fmtDeltaMs(dtMs)}</span>
                          <Flag>{dtMs === undefined ? "no decision to time" : `over the ±${DT_LIMIT_MS} ms limit`}</Flag>
                        </span>
                      )}
                    </td>
                  </tr>
                  <tr className={TR}>
                    <th scope="row" className={`${TD} pr-3 text-left font-normal text-ink ${RH}`}>Safe state confirmed</th>
                    {cmp ? (
                      <>
                        <td className={`${TD} whitespace-nowrap px-3 text-right text-ink ${CELL}`}><Lab>Clean </Lab>{ofN(cmp.base.safe, cmp.base.commanded)}</td>
                        <td className={`${TD} whitespace-nowrap px-3 text-right text-ink ${CELL}`}><Lab> · {short} </Lab>{ofN(cmp.run.safe, cmp.run.commanded)}</td>
                        <td className={`${TD} pl-3 text-right text-ink-2 ${CELL}`}><Lab> · </Lab>{cmp.base.safe === cmp.run.safe && cmp.base.commanded === cmp.run.commanded ? "same" : "commanded assets"}</td>
                      </>
                    ) : (
                      <>
                        <td className={`${TD} px-3 text-right text-ink-2 ${CELL}`}><Lab>Clean </Lab>–</td>
                        <td className={`${TD} whitespace-nowrap px-3 text-right text-ink ${CELL}`}><Lab> · {short} </Lab>{det.safe !== undefined ? ofN(det.safe, det.total) : "–"}</td>
                        <td className={`${TD} pl-3 text-right text-ink-2 ${CELL}`}><Lab> · </Lab>all assets</td>
                      </>
                    )}
                  </tr>
                  <tr className={TR}>
                    <th scope="row" className={`${TD} pr-3 text-left font-normal text-ink ${RH}`}>Restarts</th>
                    <td className={`${TD} px-3 text-right text-ink-2 ${CELL}`}><Lab>Clean </Lab>none</td>
                    <td className={`${TD} px-3 text-right text-ink ${CELL}`}><Lab> · {short} </Lab>{det.restarts.length === 0 ? <span className="text-ink-2">none</span> : restarted}</td>
                    <td className={`${TD} pl-3 text-right ${CELL}`}><Lab> · </Lab>
                      {det.restarts.length === 0 ? <span className="text-ink-2">no process killed</span> : det.restarts.map((r, i) => (
                        <span key={r.name} className="inline-block whitespace-nowrap text-ink-2">
                          {i > 0 && <span className="px-1">·</span>}
                          <span className="font-mono text-ink">{r.name}</span> {r.k >= 1 ? <>×{r.k}</> : <Flag>not restarted</Flag>}
                        </span>
                      ))}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {cmp && cmp.assets.length > 0 && (
            <details className={DISCLOSURE}>
              <Summary title="First trigger → command, per asset">
                <span className="text-ink-2">· {cmp.assets.length} assets</span>
                {worst && <span className="text-ink-2">· largest difference <span className="text-ink">{fmtDeltaMs(worst.deltaMs)}</span> ({worst.id})</span>}
              </Summary>
              <table className="mb-2 w-full border-collapse text-[15px] leading-[22px]">
                <caption className="sr-only">Command time per asset, clean run and with the fault</caption>
                <thead>
                  <tr>
                    {["Asset", "Clean run", withLabel, "Difference"].map((h, i) => (
                      <th key={h} scope="col" className={`${TH} pt-1 ${i === 0 ? "text-left" : "pl-3 text-right"}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {cmp.assets.map((a) => (
                    <tr key={a.id}>
                      <th scope="row" className={`${TD} py-1.5 text-left font-semibold text-ink`}>{a.id}</th>
                      <td className={`${TD} py-1.5 pl-3 text-right text-ink`}>{fmtLatency(a.baseMs)}</td>
                      <td className={`${TD} py-1.5 pl-3 text-right text-ink`}>{fmtLatency(a.runMs)}</td>
                      <td className={`${TD} py-1.5 pl-3 text-right text-ink`}>{fmtDeltaMs(a.deltaMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}

          <TargetReport d={d} first={!(cmp && cmp.assets.length > 0)} />
        </div>
      </div>
    </div>
  );
}

/** The supervisor's end line as labelled cells, with the original text under them (M24); folded: it repeats the table. */
function TargetReport({ d, first = false }: { d: DrillView; first?: boolean }) {
  const det = parseDetail(d.detail);
  const cells: [string, ReactNode][] = [];
  cells.push(["Target verdict", d.status === "running" ? "running" : d.status === "lost" ? "no end line" : d.status]);
  if (det.levelRun !== undefined) cells.push(["Level, fault = clean", `${det.levelRun} = ${det.levelBase}`]);
  if (det.dtMs !== undefined) cells.push(["Δ decision time", fmtDeltaMs(det.dtMs)]);
  if (det.safe !== undefined) cells.push(["Assets safe", `${det.safe} of ${det.total}`]);
  if (det.restarts.length) cells.push(["Restarts", <span key="r">{det.restarts.map((r, i) => <span key={r.name}>{i > 0 && ", "}<span className="font-mono">{r.name}</span> ×{r.k}</span>)}</span>]);
  if (det.reason) cells.push(["Reason", det.reason]);
  return (
    <details data-testid="target-report" className={`${DISCLOSURE} text-[15px] leading-[22px] ${first ? "" : "-mt-4 border-t-0"}`}>
      <Summary title="The supervisor’s own report">
        <span className="text-ink-2">· target verdict {d.status === "running" ? "running" : d.status === "lost" ? "none" : d.status}</span>
      </Summary>
      <dl className="mb-2.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {cells.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-ink-2">{k}</dt>
            <dd className="min-w-0 text-ink">{v}</dd>
          </div>
        ))}
        {d.link && "baseline_id" in d.link && (
          <div className="contents">
            <dt className="text-ink-2">Events</dt>
            <dd className="min-w-0 break-all font-mono text-ink">
              {d.link.baseline_id} <span className="font-sans text-ink-2">→ with fault</span> {d.link.drilled_id}
            </dd>
          </div>
        )}
        <div className="contents">
          <dt className="text-ink-2">Raw line</dt>
          <dd className="min-w-0 break-all font-mono text-ink">{d.detail ?? "no detail"}</dd>
        </div>
      </dl>
    </details>
  );
}

/**
 * The one disclosure pattern on this screen (UI review 5, #30): a ruled row with its title, a short summary, and
 * "Show" / "Hide" at the right; the content opens under it.
 */
const DISCLOSURE = "group border-y border-divider";
function Summary({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-2 py-2.5 text-[15px] text-ink focus-visible:outline-offset-[-2px] [&::-webkit-details-marker]:hidden">
      <span className="font-semibold">{title}</span>
      {children}
      <span className="ml-auto text-ink-2 underline decoration-ink-3 underline-offset-2 group-open:hidden">Show</span>
      <span className="ml-auto hidden text-ink-2 underline decoration-ink-3 underline-offset-2 group-open:inline">Hide</span>
    </summary>
  );
}
