"use client";
// Hero numbers of a validation run: correct stops, false stops, misses, worst decision -> command.
// A non-zero false stop / miss count is abnormal: it carries the decision status icon and label.
import type { ValidationRunView } from "@/lib/types";
import { fmtUs } from "@/lib/format";
import { StatusIcon } from "./Status";

export function ValidationSummary({ run, dev = false }: { run: ValidationRunView; dev?: boolean }) {
  const s = run.summary;
  // denominators count scored events only: a timeout or error says nothing about the detector
  const scored = run.results.filter((r) => r.got === "stop" || r.got === "no_stop");
  const stopN = scored.filter((r) => r.expected === "stop").length;
  const noStopN = scored.filter((r) => r.expected === "no_stop").length;
  const off = s.timeouts + s.errors;
  const tiles = [
    {
      id: "correct",
      label: "Correct stops",
      value: (
        <>
          {s.correct_stops}
          <span className="text-ink-3">/{stopN}</span>
        </>
      ),
      sub: `stop-labelled events stopped${s.correct_no_stops ? ` · ${s.correct_no_stops}/${noStopN} correct no-stops` : ""}`,
      bad: false,
    },
    { id: "false", label: "False stops", value: <>{s.false_stops}</>, sub: `of ${noStopN} no-stop events stopped the line`, bad: s.false_stops > 0 },
    { id: "miss", label: "Misses", value: <>{s.misses}</>, sub: `of ${stopN} stop-labelled events not stopped`, bad: s.misses > 0 },
    {
      id: "worst",
      label: "Worst decision → command",
      value: <>{fmtUs(s.worst_decide_to_cmd_us)}</>,
      sub: dev ? "dev fixture · synthetic, not measured on QNX" : "measured on the QNX target, every command of the run",
      bad: false,
    },
  ];
  return (
    <div>
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-panel border border-hairline bg-hairline lg:grid-cols-4">
        {tiles.map((t) => (
          <div key={t.id} className="flex min-w-0 flex-col bg-panel px-4 py-3">
            <dt className="label-micro flex items-center gap-1.5">
              {t.bad && <StatusIcon kind="decision" size={12} />}
              {t.label}
            </dt>
            <dd data-testid={`hero-${t.id}`} className="mt-1 font-mono text-hero text-ink">
              {t.value}
            </dd>
            <dd className="mt-1 text-body text-ink-2">{t.sub}</dd>
          </div>
        ))}
      </dl>
      {off > 0 && (
        <p className="mt-2 flex items-center gap-1.5 text-body text-ink">
          <StatusIcon kind="fault" size={14} />
          <span>
            {[
              s.timeouts > 0 && `${s.timeouts} ${s.timeouts === 1 ? "timeout" : "timeouts"}`,
              s.errors > 0 && `${s.errors} ${s.errors === 1 ? "error" : "errors"}`,
            ]
              .filter(Boolean)
              .join(" and ")}
            : {off === 1 ? "this event is not scored. Its row says why." : "these events are not scored. Their rows say why."}
          </span>
        </p>
      )}
    </div>
  );
}
