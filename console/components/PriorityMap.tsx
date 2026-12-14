"use client";
// QNX priority map, straight from statusd `process` lines: each process's scheduling priority as a bar on one shared
// axis (higher pre-empts lower), with its policy. A chart, not a second process table: state shows only when it is
// abnormal (the fault glyph and an amber word); a running process is quiet. Bars are neutral: no colour carries meaning.
import type { ProcessLine } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";
import { procView } from "@/lib/derive";
import { ProcStatePill } from "./ProcState";

/** the axis end: the usual application range (up to 63), widened in steps of 20 if a process runs higher */
const axisMax = (top: number) => Math.max(80, Math.ceil(top / 20) * 20);

export function PriorityMap({ processes, procs, stale = false }: { processes: ProcessLine[]; procs?: ProcsInfo; stale?: boolean }) {
  if (processes.length === 0) {
    return <p className="text-[15px] leading-[22px] text-ink-2">No process table from the target yet. statusd sends it right after connecting.</p>;
  }
  const rows = [...processes].sort((a, b) => b.prio - a.prio || a.name.localeCompare(b.name));
  const max = axisMax(Math.max(...rows.map((r) => r.prio)));
  const ticks = Array.from({ length: max / 20 + 1 }, (_, i) => i * 20);
  const pct = (v: number) => `${(Math.max(0, Math.min(max, v)) / max) * 100}%`;
  // the tick gridlines, drawn per row so they run unbroken through the bar column
  const grid = (
    <span aria-hidden className="pointer-events-none absolute inset-0">
      {ticks.map((t) => (
        <span key={t} className={`absolute inset-y-0 w-px ${t === 0 ? "bg-track" : "bg-divider"}`} style={{ left: pct(t) }} />
      ))}
    </span>
  );
  return (
    <div data-stale={stale || undefined}>
      <table className="w-full border-collapse text-[15px] leading-[22px]">
        <caption className="sr-only">QNX processes by scheduling priority</caption>
        <thead>
          <tr>
            <th scope="col" className="w-px whitespace-nowrap pb-2 pr-4 text-left text-[14px] font-medium text-ink-2">Process</th>
            <th scope="col" aria-label="Priority and policy" className="w-px whitespace-nowrap pb-2 pr-4 text-right text-[14px] font-medium text-ink-2">Priority</th>
            <th scope="col" className="pb-2"><span className="sr-only">Priority on the shared axis</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const st = procView(p, procs);
            const abnormal = st.kind !== "normal";
            return (
              <tr key={p.name} className="align-middle">
                <td className="whitespace-nowrap py-1 pr-4">
                  <span className="font-mono text-ink" title={`pid ${p.pid}`}>{p.name}</span>
                  {abnormal && (
                    <span title={st.label} className="block text-[14px] leading-5">
                      <ProcStatePill kind={st.kind} label={st.label.split(" · ")[0]} stale={stale} />
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap py-1 pr-4 text-right text-ink">
                  {p.prio} <span className="text-ink-2">{p.policy}</span>
                </td>
                <td className="relative min-w-[96px] p-0">
                  {grid}
                  <span aria-hidden className="relative block h-2 bg-ink-2" style={{ width: pct(p.prio) }} />
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot aria-hidden>
          <tr>
            <td colSpan={2} />
            <td className="relative h-7 p-0">
              <span className="absolute inset-x-0 top-0 h-px bg-track" />
              {ticks.map((t, i) => (
                <span
                  key={t}
                  className={`absolute top-1.5 text-[14px] leading-5 text-ink-2 ${i === 0 ? "" : i === ticks.length - 1 ? "-translate-x-full" : "-translate-x-1/2"}`}
                  style={{ left: pct(t) }}
                >
                  {t}
                </span>
              ))}
            </td>
          </tr>
        </tfoot>
      </table>
      <p className="mt-2 text-[14px] leading-5 text-ink-2">
        Higher priority pre-empts lower. Highest: <span className="font-mono text-ink">{rows[0].name}</span> at {rows[0].prio}.
      </p>
    </div>
  );
}
