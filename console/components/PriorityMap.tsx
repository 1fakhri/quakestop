"use client";
// QNX priority map, straight from statusd `process` lines: process, priority, policy, state, restarts.
import type { ProcessLine } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";
import { procView } from "@/lib/derive";
import { StatusIcon } from "./Status";
import { ProcStatePill } from "./ProcState";

export function PriorityMap({ processes, procs, stale = false }: { processes: ProcessLine[]; procs?: ProcsInfo; stale?: boolean }) {
  if (processes.length === 0) {
    return <p className="text-body text-ink-2">No process table from the target yet. statusd sends it right after connecting.</p>;
  }
  const rows = [...processes].sort((a, b) => b.prio - a.prio || a.name.localeCompare(b.name));
  // bar scale: the usual application range 1-63, widened if a process runs higher
  const scale = Math.max(63, ...rows.map((r) => r.prio));
  return (
    <div data-stale={stale || undefined}>
    <ul className="flex flex-col divide-y divide-divider text-body sm:hidden">
      {rows.map((p) => {
        const st = procView(p, procs);
        return (
          <li key={p.name} className="flex items-center gap-3 py-2">
            <StatusIcon kind={st.kind} size={14} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-ink">{p.name}</p>
              <p className="text-ink-2">{st.label} · pid <span className="font-mono">{p.pid}</span> · restarts <span className="font-mono">{p.restarts}</span></p>
            </div>
            <div className="text-right">
              <p className="font-mono text-em text-ink">{p.prio}</p>
              <p className="font-mono text-[12px] text-ink-2">{p.policy}</p>
            </div>
          </li>
        );
      })}
    </ul>
    <table className="hidden w-full table-fixed border-collapse text-body sm:table">
      <colgroup>
        <col />
        <col className="w-[112px]" />
        <col className="w-[64px]" />
        <col className="w-[120px]" />
        <col className="w-[72px]" />
      </colgroup>
      <caption className="sr-only">QNX processes by scheduling priority</caption>
      <thead>
        <tr className="text-left">
          {["Process", "Priority", "Policy", "State", "Restarts"].map((h, i) => (
            <th key={h} scope="col" className={`label-micro h-7 border-b border-hairline font-medium ${i === 0 ? "pr-2" : "px-2"} ${i === 1 || i === 4 ? "text-right" : ""}`}>{h}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => {
          const st = procView(p, procs);
          return (
            <tr key={p.name} className="h-8 border-b border-divider">
              <td className="pr-2">
                <span className="block truncate font-mono text-ink" title={`pid ${p.pid}`}>{p.name}</span>
              </td>
              <td className="px-2">
                <div className="flex items-center justify-end gap-2">
                  <span className="hidden h-1 w-16 overflow-hidden rounded-full bg-white/[0.08] sm:block" aria-hidden>
                    <span className="block h-full bg-ink-2" style={{ width: `${(p.prio / scale) * 100}%` }} />
                  </span>
                  <span className="w-8 text-right font-mono text-ink">{p.prio}</span>
                </div>
              </td>
              <td className="px-2 font-mono text-ink-2">{p.policy}</td>
              <td className="px-2">
                <span title={st.label} className="block truncate"><ProcStatePill kind={st.kind} label={st.label.split(" · ")[0]} stale={stale} /></span>
              </td>
              <td className="pl-2 text-right font-mono text-ink-2">{p.restarts}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
    </div>
  );
}
