"use client";
// "Decisions against labels": a validation run as a confusion table (labelled stop / no stop against got stop / no
// stop), not a row of KPI tiles (design-direction.md, taste test 1 ruling 5). Coverage comes first (B5): "Scored n of
// N". Counts are over the full run, with what is still unscored said in the row label. Cells read "–" until the first
// scored result. A miss or a false stop is a caution result: the amber diamond and a word, never colour alone; the
// correct cells stay neutral. The worst decision → command is one sentence line under the table, not a stat.
import { useId, useState } from "react";
import type { ValidationRunView } from "@/lib/types";
import { fmtUs } from "@/lib/format";
import { CautionDiamond } from "./ValidationTable";

export interface PlannedCounts {
  /** events in the run */
  total: number;
  /** of which stop-labelled / no-stop-labelled */
  stop: number;
  noStop: number;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function ValidationSummary({ run, planned, dev = false }: { run: ValidationRunView; planned?: PlannedCounts; dev?: boolean }) {
  const s = run.summary;
  const scored = run.results.filter((r) => r.got === "stop" || r.got === "no_stop");
  const scoredStop = scored.filter((r) => r.expected === "stop").length;
  const scoredNoStop = scored.filter((r) => r.expected === "no_stop").length;
  const total = Math.max(planned?.total ?? run.planned, run.results.length);
  const ranStop = run.results.filter((r) => r.expected === "stop").length;
  const ranNoStop = run.results.filter((r) => r.expected === "no_stop").length;
  const stopN = Math.max(planned?.stop ?? 0, ranStop);
  const noStopN = Math.max(planned?.noStop ?? 0, ranNoStop);
  const none = scored.length === 0;
  const notScored = run.results.length - scored.length;
  const left = total - run.results.length;
  const coverage = [
    notScored > 0 ? `${notScored} not scored (see the rows)` : "",
    left > 0 ? `${left} ${run.status === "running" ? "still to run" : "never ran"}` : "",
  ].filter(Boolean).join(" · ");
  const coverageBad = notScored > 0 || (left > 0 && run.status !== "running");
  const unscored = (all: number, n: number) => (all - n > 0 ? `${all - n} unscored` : "");

  const misses = s.misses;
  const falses = s.false_stops;
  const errors = misses + falses;
  const [note, setNote] = useState(false);
  const noteId = useId();

  return (
    <div className="flex min-w-0 flex-col">
      <p className="text-[15px] leading-[22px] text-ink">
        {coverageBad && <CautionDiamond className="mr-1.5" />}
        <span data-testid="hero-scored" className="font-semibold">Scored {scored.length} of {total}</span>
        <span className="text-ink-2"> · {coverage || "every event in the run scored"}</span>
      </p>

      {/* counts at 24 px, tabular and right-aligned in their columns; an error's word sits under its count, so every
          count lines up with the one above it (UI review 5, #15; ruling 12). Not a row of hero numbers. */}
      <table className="mt-2 w-full border-collapse text-[16px] leading-[22px]">
        <caption className="sr-only">Decisions against labels: rows are the label, columns what the line did</caption>
        <thead>
          <tr>
            {/* the table's empty corner holds the note's switch: what a miss and a false stop are, on request (a
                disclosure, not two sentences in the lead; UI review 5, #16) */}
            <td className="pb-1 align-bottom">
              {!none && (
                <button type="button" data-testid="errors-note-toggle" aria-expanded={note} aria-controls={noteId} onClick={() => setNote((v) => !v)} className="text-left text-[14px] leading-5 text-ink-2 underline decoration-ink-3 underline-offset-2 hover:text-ink">
                  {note ? "Hide the note" : errors === 0 ? "How errors count" : "What these errors are"}
                </button>
              )}
            </td>
            <th scope="col" className="w-[112px] pb-1 pl-3 text-right text-[14px] font-medium text-ink-2">Got stop</th>
            <th scope="col" className="w-[112px] pb-1 pl-3 text-right text-[14px] font-medium text-ink-2">Got no stop</th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-divider">
            <th scope="row" className="whitespace-nowrap py-2 pr-2 text-left align-top font-normal leading-7 text-ink">
              Labelled stop <span className="text-ink-2">{stopN}</span>
              {unscored(stopN, scoredStop) && <span className="block text-[14px] leading-5 text-ink-2">{unscored(stopN, scoredStop)}</span>}
            </th>
            <td data-testid="hero-correct" className={`py-2 pl-3 text-right align-top ${BIG}`}>
              {none ? "–" : s.correct_stops}
            </td>
            <td className="py-2 pl-3 text-right align-top">
              <Count testId="hero-miss" n={none ? undefined : misses} word={plural(misses, "miss", "misses")} />
            </td>
          </tr>
          <tr className="border-t border-divider">
            <th scope="row" className="whitespace-nowrap py-2 pr-2 text-left align-top font-normal leading-7 text-ink">
              Labelled no stop <span className="text-ink-2">{noStopN}</span>
              {unscored(noStopN, scoredNoStop) && <span className="block text-[14px] leading-5 text-ink-2">{unscored(noStopN, scoredNoStop)}</span>}
            </th>
            <td className="py-2 pl-3 text-right align-top">
              <Count testId="hero-false" n={none ? undefined : falses} word={plural(falses, "false stop", "false stops")} />
            </td>
            <td className={`py-2 pl-3 text-right align-top ${BIG}`}>{none ? "–" : s.correct_no_stops}</td>
          </tr>
        </tbody>
      </table>

      <p className="flex flex-wrap items-baseline gap-x-3 border-t border-divider pt-2 text-[15px] leading-[22px] text-ink">
        <span className="min-w-0 flex-1">
          Worst decision → command <span className="text-ink-2">{dev ? "· synthetic, dev fixture" : "· measured on QNX"}</span>
        </span>
        <span data-testid="hero-worst" className="whitespace-nowrap text-[16px] font-semibold">{fmtUs(s.worst_decide_to_cmd_us)}</span>
      </p>

      {!none && note && (
        <p id={noteId} data-testid="errors-note" className="border-t border-divider py-2 text-[14px] leading-5 text-ink-2">
          A miss is a stop-labelled event the line did not stop for; a false stop is a no-stop event that stopped the line.{" "}
          {errors === 0 ? "This run has neither in its scored events." : <>{plural(errors, "It is", "Each is")} marked in the table below.</>}
        </p>
      )}
    </div>
  );
}

const BIG = "text-[24px] font-semibold leading-7 text-ink";

/** An error cell: neutral "0"; a non-zero count carries its word under it with the amber diamond (caution, never colour alone). */
function Count({ n, word, testId }: { n: number | undefined; word: string; testId: string }) {
  if (n === undefined) return <span data-testid={testId} className={BIG}>–</span>;
  if (n === 0) return <span data-testid={testId} className={BIG}>0</span>;
  return (
    <span data-testid={testId} className="inline-flex flex-col items-end">
      <span className={BIG}>{n}</span>
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[15px] leading-5 text-ink">
        <CautionDiamond />
        {word}
      </span>
    </span>
  );
}
