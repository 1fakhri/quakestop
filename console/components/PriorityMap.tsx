"use client";
// QNX priority map, straight from statusd `process` lines: the scheduling ladder, highest priority first, each
// priority level with its policy and the processes that run at it (UI review 5 #24: the old bars from 0 were
// near-identical at 70 / 68 / 67 / 65 and carried no information; the sorted list states the order exactly).
// A chart of the ladder, not a second process table: state shows only when it is abnormal (the fault glyph and an
// amber word); a running process is quiet.
import type { ProcessLine } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";
import { procView } from "@/lib/derive";
import { ProcStatePill } from "./ProcState";

interface Level {
  prio: number;
  policy: string;
  procs: ProcessLine[];
}

/** processes grouped by priority and policy, highest priority first, names in order within a level */
export function priorityLevels(processes: ProcessLine[]): Level[] {
  const rows = [...processes].sort((a, b) => b.prio - a.prio || a.policy.localeCompare(b.policy) || a.name.localeCompare(b.name));
  const out: Level[] = [];
  for (const p of rows) {
    const last = out[out.length - 1];
    if (last && last.prio === p.prio && last.policy === p.policy) last.procs.push(p);
    else out.push({ prio: p.prio, policy: p.policy, procs: [p] });
  }
  return out;
}

export function PriorityMap({ processes, procs, stale = false }: { processes: ProcessLine[]; procs?: ProcsInfo; stale?: boolean }) {
  if (processes.length === 0) {
    return <p className="text-[15px] leading-[22px] text-ink-2">No process table from the target yet. statusd sends it right after connecting.</p>;
  }
  const levels = priorityLevels(processes);
  const top = levels[0].procs[0];
  return (
    <div data-stale={stale || undefined}>
      <table className="w-full border-collapse text-[15px] leading-[22px]">
        <caption className="sr-only">QNX processes by scheduling priority, highest first</caption>
        <thead>
          <tr>
            <th scope="col" className="w-px whitespace-nowrap pb-2 pr-6 text-right text-[14px] font-medium text-ink-2">Priority</th>
            <th scope="col" className="pb-2 text-left text-[14px] font-medium text-ink-2">Process</th>
          </tr>
        </thead>
        <tbody>
          {levels.map((l) => (
            <tr key={`${l.prio}-${l.policy}`} data-testid="prio-level" className="border-t border-divider align-baseline">
              <th scope="row" className="whitespace-nowrap py-2 pr-6 text-right font-normal tabular-nums text-ink">
                <span className="font-semibold">{l.prio}</span> <span className="text-ink-2">{l.policy}</span>
              </th>
              <td className="py-2">
                <ul className="flex flex-wrap gap-x-5 gap-y-1" aria-label={`Priority ${l.prio} ${l.policy}`}>
                  {l.procs.map((p) => {
                    const st = procView(p, procs);
                    const abnormal = st.kind !== "normal";
                    return (
                      <li key={p.name} className="whitespace-nowrap">
                        <span className="font-mono text-ink" title={`pid ${p.pid}`}>{p.name}</span>
                        {abnormal && (
                          <span title={st.label} className="ml-2 inline-block text-[14px] leading-5">
                            <ProcStatePill kind={st.kind} label={st.label.split(" · ")[0]} stale={stale} />
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-[14px] leading-5 text-ink-2">
        Higher priority pre-empts lower. Highest: <span className="font-mono text-ink">{top.name}</span> at {top.prio}.
      </p>
    </div>
  );
}
