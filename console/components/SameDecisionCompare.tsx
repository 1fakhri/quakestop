"use client";
// "Same decision, same time": the clean baseline replay vs the drilled replay of the same recording, from the two
// event records the bridge linked to the drill. The supervisor's verdict on QNX is authoritative; the green claim
// appears only when it passed AND the console's own check (same level, |Δt| <= 20 ms) agrees. Anything else shows
// the measured deltas in serious colour with icon and label.
import { useMemo, type ReactNode } from "react";
import type { DrillView, StoredEvent } from "@/lib/types";
import { DT_LIMIT_MS, compareRuns, fmtDeltaMs, parseDetail, verdictOf, type Comparison, type Verdict } from "@/lib/drills";
import { LEVEL_LABEL } from "@/lib/status";
import { StatusIcon, StatusPill } from "./Status";
import { Skel } from "./ui";

const lvl = (n: number | undefined) => (n === 0 || n === 1 || n === 2 ? LEVEL_LABEL[n] : "–");
/** seconds at 2 decimals, as everywhere else; the difference (ms) is the main value beside them */
const fmtLatency = (ms: number | undefined) => (ms === undefined ? "–" : `${(ms / 1000).toFixed(2)} s`);

/** serious mark with icon + label: never colour alone */
function Flag({ children }: { children: ReactNode }) {
  return (
    // a box, not a pill: it wraps cleanly in a narrow column (phone width)
    <span data-status="fault" className="inline-flex items-start gap-1.5 rounded-control bg-serious/16 px-2 py-px text-left text-ink">
      <StatusIcon kind="fault" size={12} className="mt-[3px]" />
      {children}
    </span>
  );
}

/** The verdict as a 28 px headline (M24): icon + words; the status colour is on the icon only. */
function Headline({ kind, children }: { kind: "safe" | "fault" | "normal" | "unknown"; children: ReactNode }) {
  return (
    <p data-status={kind} className="flex items-center gap-2 text-hero font-medium text-ink">
      <StatusIcon kind={kind} size={24} />
      <span>{children}</span>
    </p>
  );
}

function VerdictLine({ v, d, cmp, levelName }: { v: Verdict; d: DrillView; cmp?: Comparison; levelName: string }) {
  const det = parseDetail(d.detail);
  switch (v.k) {
    case "same":
      return (
        <>
          <Headline kind="safe">Same decision, same time</Headline>
          <p className="text-body text-ink-2">
            {levelName} in both runs. With the fault, the decision came <span className="font-mono text-ink">{fmtDeltaMs(cmp?.dtMs)}</span> from the clean run (limit ±{DT_LIMIT_MS} ms). {d.dev_fixture ? "The fake target’s supervisor" : "The supervisor on the QNX target"} passed the drill and the console’s own check agrees.
          </p>
        </>
      );
    case "disagree":
      return (
        <>
          <Headline kind="fault">Disputed</Headline>
          <p className="text-body text-ink-2">
            <span className="text-ink">Console and target disagree.</span> {v.why} The target says <span className="text-ink">{d.status === "pass" ? "pass" : "fail"}</span>
            {det.reason ? <> ({det.reason})</> : null}. Check the supervisor log before trusting either.
          </p>
        </>
      );
    case "fail":
      return (
        <>
          <Headline kind="fault">Drill failed</Headline>
          <p className="text-body text-ink-2">
            First failed check: <span className="font-mono text-ink">{v.check}</span>
          </p>
        </>
      );
    case "pass-unchecked":
      return (
        <>
          <Headline kind="normal">Target reports pass · not checked here</Headline>
          <p className="text-body text-ink-2">The console checks level and time itself only when it can match both runs.</p>
        </>
      );
    case "lost":
      return (
        <>
          <Headline kind="fault">No result</Headline>
          <p className="text-body text-ink-2">{v.reason[0].toUpperCase() + v.reason.slice(1)}. The supervisor log on the target has the outcome.</p>
        </>
      );
    default:
      return null;
  }
}

/** Δ gauge (M24): the decision-time difference on a ±20 ms scale; beyond the scale the mark pins to the edge. */
export function DeltaGauge({ dtMs }: { dtMs: number }) {
  const lim = DT_LIMIT_MS;
  const over = Math.abs(dtMs) > lim;
  const pos = 50 + (Math.max(-lim, Math.min(lim, dtMs)) / lim) * 50;
  return (
    <div data-testid="delta-gauge" className="w-full max-w-[420px]" role="img" aria-label={`Decision time difference ${fmtDeltaMs(dtMs)} on a plus or minus ${lim} ms scale${over ? ", beyond the limit" : ""}`}>
      <div className="relative h-6">
        <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/[0.08]" />
        <div className="absolute top-1 bottom-1 left-1/2 w-px bg-control-border" />
        {[0, 100].map((x) => (
          <div key={x} className="absolute top-0.5 bottom-0.5 w-px bg-ink-2" style={{ left: `${x}%` }} />
        ))}
        <div
          className={`absolute top-1/2 h-4 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full ${over ? "bg-serious" : "bg-ink"}`}
          style={{ left: `${pos}%` }}
        />
      </div>
      <div className="relative h-4 font-mono text-[12px] leading-4 text-ink-2" aria-hidden>
        <span className="absolute left-0">−{lim} ms</span>
        <span className="absolute left-1/2 -translate-x-1/2">0</span>
        <span className="absolute right-0">+{lim} ms</span>
      </div>
    </div>
  );
}

export function SameDecisionCompare({ drill: d, base, run, loading = false }: { drill: DrillView; base?: StoredEvent; run?: StoredEvent; loading?: boolean }) {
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

  return (
    <div className="flex flex-col gap-3">
      <div data-testid="cmp-verdict" className="flex flex-col items-start gap-1.5">
        {checking ? (
          <>
            <StatusPill kind="normal" label={`Target reports ${d.status === "pass" ? "pass" : "fail"} · checking the two runs`} />
            <Skel className="h-5 w-3/4" />
          </>
        ) : (
          <VerdictLine v={v} d={d} cmp={cmp} levelName={levelName} />
        )}
        {!checking && dtMs !== undefined && <DeltaGauge dtMs={dtMs} />}
      </div>

      {!cmp && !loading && d.status !== "lost" && (
        <p className="rounded-control border border-hairline px-3 py-2 text-body text-ink-2">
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
        <table className="w-full border-collapse text-body">
          <caption className="sr-only">Baseline replay compared with the drilled replay</caption>
          <thead>
            <tr className="text-left">
              <th scope="col" className="label-micro h-7 border-b border-hairline pr-2 font-medium"><span className="sr-only">Measure</span></th>
              <th scope="col" className="label-micro h-7 border-b border-hairline px-2 text-right font-medium">Baseline</th>
              <th scope="col" className="label-micro h-7 border-b border-hairline px-2 text-right font-medium">With fault</th>
              <th scope="col" className="label-micro h-7 border-b border-hairline pl-2 text-right font-medium">Difference</th>
            </tr>
          </thead>
          <tbody>
            <tr data-testid="cmp-level" className="border-b border-divider">
              <th scope="row" className="py-2 pr-2 text-left font-normal text-ink-2">Decision</th>
              <td className="px-2 text-right text-ink">{lvl(levelBase)}</td>
              <td className="px-2 text-right text-ink">{lvl(levelRun)}</td>
              <td className="pl-2 text-right">
                {!levelOk ? <Flag>level differs</Flag> : disagree && !targetLevelOk ? <Flag>same here · target: level {det.levelRun ?? "–"}={det.levelBase ?? "–"}</Flag> : <span className="text-ink-2">same</span>}
              </td>
            </tr>
            <tr data-testid="cmp-dt" className="border-b border-divider">
              <th scope="row" className="py-2 pr-2 text-left font-normal text-ink-2">First trigger → decision</th>
              <td className="whitespace-nowrap px-2 text-right font-mono text-ink-2">{cmp ? fmtLatency(cmp.base.latencyMs) : "–"}</td>
              <td className="whitespace-nowrap px-2 text-right font-mono text-ink-2">{cmp ? fmtLatency(cmp.run.latencyMs) : "–"}</td>
              <td className="pl-2 text-right">
                {dtOk && disagree && !targetDtOk ? (
                  <span className="inline-flex flex-col items-end gap-0.5">
                    <span className="font-mono text-ink">{fmtDeltaMs(dtMs)}</span>
                    <Flag>target measured {fmtDeltaMs(det.dtMs)}</Flag>
                  </span>
                ) : dtOk ? (
                  <span className="whitespace-nowrap">
                    <span className="font-mono text-ink">{fmtDeltaMs(dtMs)}</span>
                    <span className="block text-[12px] leading-4 text-ink-2">within ±{DT_LIMIT_MS} ms</span>
                  </span>
                ) : (
                  <span className="inline-flex flex-col items-end gap-0.5">
                    <span className="font-mono text-ink">{fmtDeltaMs(dtMs)}</span>
                    <Flag>{dtMs === undefined ? "no decision to time" : `over the ±${DT_LIMIT_MS} ms limit`}</Flag>
                  </span>
                )}
              </td>
            </tr>
            <tr className="border-b border-divider">
              <th scope="row" className="py-2 pr-2 text-left font-normal text-ink-2">Safe state confirmed</th>
              {cmp ? (
                <>
                  <td className="px-2 text-right font-mono text-ink">{cmp.base.safe}/{cmp.base.commanded}</td>
                  <td className="px-2 text-right font-mono text-ink">{cmp.run.safe}/{cmp.run.commanded}</td>
                  <td className="pl-2 text-right text-ink-2">commanded assets</td>
                </>
              ) : (
                <>
                  <td className="px-2 text-right text-ink-2">–</td>
                  <td className="px-2 text-right font-mono text-ink">{det.safe !== undefined ? `${det.safe}/${det.total}` : "–"}</td>
                  <td className="pl-2 text-right text-ink-2">all assets</td>
                </>
              )}
            </tr>
            <tr className="border-b border-divider">
              <th scope="row" className="py-2 pr-2 text-left font-normal text-ink-2">Restarts</th>
              <td className="px-2 text-right text-ink-2">–</td>
              <td className="px-2 text-right text-ink" colSpan={2}>
                {det.restarts.length === 0 ? <span className="text-ink-2">no process killed</span> : det.restarts.map((r) => (
                  <span key={r.name} className="ml-2 inline-block">
                    <span className="font-mono">{r.name}</span> {r.k >= 1 ? <span className="font-mono">×{r.k}</span> : <Flag>not restarted</Flag>}
                  </span>
                ))}
              </td>
            </tr>
          </tbody>
        </table>
      )}

      {cmp && cmp.assets.length > 0 && (
        <details className="group rounded-control border border-control-border">
          <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-2 px-3 py-2 text-body text-ink">
            <span>First trigger → command, per asset</span>
            <span className="text-ink-2">· {cmp.assets.length} assets</span>
            {worst && <span className="text-ink-2">· largest difference <span className="font-mono text-ink">{fmtDeltaMs(worst.deltaMs)}</span> ({worst.id})</span>}
            <span className="ml-auto text-ink-2 group-open:hidden">Show</span>
            <span className="ml-auto hidden text-ink-2 group-open:inline">Hide</span>
          </summary>
          <table className="w-full border-collapse text-body">
            <caption className="sr-only">Command time per asset, baseline and with the fault</caption>
            <thead>
              <tr>
                {["Asset", "Baseline", "With fault", "Difference"].map((h, i) => (
                  <th key={h} scope="col" className={`label-micro h-7 border-y border-hairline font-medium ${i === 0 ? "pl-3 text-left" : "px-2 text-right"} ${i === 3 ? "pr-3" : ""}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cmp.assets.map((a) => (
                <tr key={a.id} className="border-b border-divider last:border-b-0">
                  <th scope="row" className="h-7 pl-3 text-left font-mono font-normal text-ink">{a.id}</th>
                  <td className="px-2 text-right font-mono text-ink-2">{fmtLatency(a.baseMs)}</td>
                  <td className="px-2 text-right font-mono text-ink-2">{fmtLatency(a.runMs)}</td>
                  <td className="px-2 pr-3 text-right font-mono text-ink">{fmtDeltaMs(a.deltaMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <TargetReport d={d} />
    </div>
  );
}

/** The supervisor's end line as labelled cells, with "Show raw" for the original text (M24). */
function TargetReport({ d }: { d: DrillView }) {
  const det = parseDetail(d.detail);
  const cells: [string, ReactNode][] = [];
  cells.push(["Target verdict", d.status === "running" ? "running" : d.status === "lost" ? "no end line" : d.status]);
  if (det.levelRun !== undefined) cells.push(["Level, fault = clean", <span key="l" className="font-mono">{det.levelRun} = {det.levelBase}</span>]);
  if (det.dtMs !== undefined) cells.push(["Δ decision time", <span key="t" className="font-mono">{fmtDeltaMs(det.dtMs)}</span>]);
  if (det.safe !== undefined) cells.push(["Assets safe", <span key="s" className="font-mono">{det.safe}/{det.total}</span>]);
  if (det.restarts.length) cells.push(["Restarts", <span key="r" className="font-mono">{det.restarts.map((r) => `${r.name} ×${r.k}`).join(", ")}</span>]);
  if (det.reason) cells.push(["Reason", det.reason]);
  return (
    <div data-testid="target-report" className="text-body">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {cells.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-ink-2">{k}</dt>
            <dd className="min-w-0 text-ink">{v}</dd>
          </div>
        ))}
        {d.link && "baseline_id" in d.link && (
          <div className="contents">
            <dt className="text-ink-2">Events</dt>
            <dd className="min-w-0 truncate font-mono text-ink">
              {d.link.baseline_id} <span className="font-sans text-ink-2">→ with fault</span> {d.link.drilled_id}
            </dd>
          </div>
        )}
      </dl>
      <details className="mt-2">
        <summary className="cursor-pointer text-ink-2 hover:text-ink">Show raw</summary>
        <p className="mt-1 break-all font-mono text-ink-2">Target: {d.detail ?? "no detail"}</p>
      </details>
    </div>
  );
}
