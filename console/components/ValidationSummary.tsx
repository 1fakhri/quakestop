"use client";
// Hero numbers of a validation run. Coverage comes first (B5): "Scored n / N". Every rate is over the full run,
// with what is still unscored said in the same breath ("1 / 20 stop-labelled, 19 unscored"). Tiles read "–" until
// the first scored result. A non-zero false stop / miss count is a result, not a live action: neutral Warning icon.
import { WarningIcon } from "@phosphor-icons/react";
import type { ValidationRunView } from "@/lib/types";
import { fmtUs } from "@/lib/format";

export interface PlannedCounts {
  /** events in the run */
  total: number;
  /** of which stop-labelled / no-stop-labelled */
  stop: number;
  noStop: number;
}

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
  const unscored = (all: number, n: number) => (all - n > 0 ? `, ${all - n} unscored` : "");
  const notScored = run.results.length - scored.length;
  const left = total - run.results.length;

  const tiles = [
    {
      id: "scored",
      label: "Scored",
      value: (
        <>
          {scored.length}
          <span className="text-ink-2"> / {total}</span>
        </>
      ),
      sub: [
        notScored > 0 ? `${notScored} not scored (see the rows)` : "",
        left > 0 ? `${left} ${run.status === "running" ? "still to run" : "never ran"}` : "",
      ].filter(Boolean).join(" · ") || "every event in the run scored",
      bad: notScored > 0 || (left > 0 && run.status !== "running"),
    },
    {
      id: "correct",
      label: "Correct stops",
      value: none ? "–" : (
        <>
          {s.correct_stops}
          <span className="text-ink-2"> / {stopN}</span>
        </>
      ),
      sub: `stop-labelled${unscored(stopN, scoredStop)}`,
      bad: false,
    },
    {
      id: "false",
      label: "False stops",
      value: none ? "–" : (
        <>
          {s.false_stops}
          <span className="text-ink-2"> / {noStopN}</span>
        </>
      ),
      sub: `no-stop events that stopped the line${unscored(noStopN, scoredNoStop)}`,
      bad: !none && s.false_stops > 0,
    },
    {
      id: "miss",
      label: "Misses",
      value: none ? "–" : (
        <>
          {s.misses}
          <span className="text-ink-2"> / {stopN}</span>
        </>
      ),
      sub: `stop-labelled events not stopped${unscored(stopN, scoredStop)}`,
      bad: !none && s.misses > 0,
    },
    {
      id: "worst",
      label: "Worst decision → command",
      value: <>{fmtUs(s.worst_decide_to_cmd_us)}</>,
      sub: dev ? "dev fixture · synthetic, not measured on QNX" : "measured on the QNX target, every command of the run",
      bad: false,
    },
  ];
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-panel border border-hairline bg-hairline sm:grid-cols-3 xl:grid-cols-5">
      {tiles.map((t) => (
        <div key={t.id} className={`flex min-w-0 flex-col bg-panel px-4 py-3 ${t.id === "scored" ? "col-span-2 sm:col-span-1" : ""}`}>
          <dt className="label-micro flex items-center gap-1.5">
            {t.bad && <WarningIcon size={12} weight="bold" className="shrink-0 text-ink-2" aria-label="needs attention" />}
            {t.label}
          </dt>
          <dd data-testid={`hero-${t.id}`} className="mt-1 font-mono text-hero text-ink">
            {t.value}
          </dd>
          <dd className="mt-1 text-body text-ink-2">{t.sub}</dd>
        </div>
      ))}
    </dl>
  );
}
