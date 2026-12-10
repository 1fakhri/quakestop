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
const fmtLatency = (ms: number | undefined) => (ms === undefined ? "–" : `${(ms / 1000).toFixed(4)} s`);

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

function VerdictLine({ v, d, cmp, levelName }: { v: Verdict; d: DrillView; cmp?: Comparison; levelName: string }) {
  const det = parseDetail(d.detail);
  switch (v.k) {
    case "same":
      return (
        <>
          <StatusPill kind="safe" label="Same decision, same time" />
          <p className="text-body text-ink-2">
            {levelName} in both runs. With the fault, the decision came <span className="font-mono text-ink">{fmtDeltaMs(cmp?.dtMs)}</span> from the clean run (limit ±{DT_LIMIT_MS} ms). {d.dev_fixture ? "The fake target’s supervisor" : "The supervisor on the QNX target"} passed the drill and the console’s own check agrees.
          </p>
        </>
      );
    case "disagree":
      return (
        <>
          <StatusPill kind="fault" label="Console and target disagree" />
          <p className="text-body text-ink-2">
            {v.why} The target says <span className="text-ink">{d.status === "pass" ? "pass" : "fail"}</span>
            {det.reason ? <> ({det.reason})</> : null}. Check the supervisor log before trusting either.
          </p>
        </>
      );
    case "fail":
      return (
        <>
          <StatusPill kind="fault" label="Drill failed" />
          <p className="text-body text-ink-2">
            First failed check: <span className="font-mono text-ink">{v.check}</span>
          </p>
        </>
      );
    case "pass-unchecked":
      return (
        <>
          <StatusPill kind="normal" label="Target reports pass · not checked here" />
          <p className="text-body text-ink-2">The console checks level and time itself only when it can match both runs.</p>
        </>
      );
    case "lost":
      return (
        <>
          <StatusPill kind="fault" label="No result" />
          <p className="text-body text-ink-2">{v.reason[0].toUpperCase() + v.reason.slice(1)}. The supervisor log on the target has the outcome.</p>
        </>
      );
    default:
      return null;
  }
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
      </div>

      {!cmp && !loading && d.status !== "lost" && (
        <p className="rounded-control border border-hairline px-3 py-2 text-body text-ink-2">
          Supervisor’s numbers only: the console couldn’t match this drill to its two replays ({linkErr ?? "the event records could not be loaded"}), so it can’t check them itself.
        </p>
      )}

      {loading ? (
        <div aria-busy="true" aria-label="Loading the two runs" className="flex flex-col gap-2">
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
              <td className="whitespace-nowrap px-2 text-right font-mono text-ink">{cmp ? fmtLatency(cmp.base.latencyMs) : "–"}</td>
              <td className="whitespace-nowrap px-2 text-right font-mono text-ink">{cmp ? fmtLatency(cmp.run.latencyMs) : "–"}</td>
              <td className="pl-2 text-right">
                {dtOk && disagree && !targetDtOk ? (
                  <span className="inline-flex flex-col items-end gap-0.5">
                    <span className="font-mono text-ink">{fmtDeltaMs(dtMs)}</span>
                    <Flag>target measured {fmtDeltaMs(det.dtMs)}</Flag>
                  </span>
                ) : dtOk ? (
                  <span className="whitespace-nowrap">
                    <span className="font-mono text-ink">{fmtDeltaMs(dtMs)}</span>
                    <span className="block text-micro text-ink-3">within ±{DT_LIMIT_MS} ms</span>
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
                  <td className="pl-2 text-right text-ink-3">commanded assets</td>
                </>
              ) : (
                <>
                  <td className="px-2 text-right text-ink-3">–</td>
                  <td className="px-2 text-right font-mono text-ink">{det.safe !== undefined ? `${det.safe}/${det.total}` : "–"}</td>
                  <td className="pl-2 text-right text-ink-3">all assets</td>
                </>
              )}
            </tr>
            <tr className="border-b border-divider">
              <th scope="row" className="py-2 pr-2 text-left font-normal text-ink-2">Restarts</th>
              <td className="px-2 text-right text-ink-3">–</td>
              <td className="px-2 text-right text-ink" colSpan={2}>
                {det.restarts.length === 0 ? <span className="text-ink-3">no process killed</span> : det.restarts.map((r) => (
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
        <details className="group rounded-control border border-hairline">
          <summary className="flex cursor-pointer list-none flex-wrap items-baseline gap-x-2 px-3 py-2 text-body text-ink">
            <span>First trigger → command, per asset</span>
            <span className="text-ink-3">· {cmp.assets.length} assets</span>
            {worst && <span className="text-ink-3">· largest difference <span className="font-mono text-ink">{fmtDeltaMs(worst.deltaMs)}</span> ({worst.id})</span>}
            <span className="ml-auto text-ink-3 group-open:hidden">Show</span>
            <span className="ml-auto hidden text-ink-3 group-open:inline">Hide</span>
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

      <p className="text-body text-ink-3">
        {d.link && "baseline_id" in d.link && (
          <>
            Baseline <span className="font-mono text-ink-2">{d.link.baseline_id}</span> · with fault <span className="font-mono text-ink-2">{d.link.drilled_id}</span> ·{" "}
          </>
        )}
        Target: <span className="font-mono text-ink-2">{d.detail ?? "no detail"}</span>
      </p>
    </div>
  );
}
