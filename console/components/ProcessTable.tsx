"use client";
// The supervisor's process table, straight from QNX via statusd `process` lines: name, PID, priority, policy, state,
// restarts, last restart. Roles and restart policy come from the shipped procs.conf (a process line carries neither).
import { useEffect, useState } from "react";
import type { ProcessLine } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";
import { procRow, roleLabel, sortProcs, type ProcRow } from "@/lib/drills";
import { fmtAgo, fmtLocalFull, nsToMs } from "@/lib/format";
import { ProcStatePill } from "./ProcState";
import { Skel } from "./ui";

function StatePill({ row, stale }: { row: ProcRow; stale?: boolean }) {
  return (
    <span className="flex flex-col items-start gap-0.5">
      <ProcStatePill kind={row.kind} label={row.label} stale={stale} />
      {row.detail && !stale && <span data-testid={`proc-detail-${row.p.name}`} className="pl-2 text-[12px] leading-4 text-ink-2">{row.detail}</span>}
    </span>
  );
}

function Tags({ row }: { row: ProcRow }) {
  if (row.tags.length === 0) return null;
  return (
    <>
      {row.tags.map((t) => (
        <span key={t} className={`ml-1.5 inline-flex h-5 items-center rounded-full border px-2 text-[12px] ${t.startsWith("restart storm") ? "border-serious/50 text-ink" : "border-control-border text-ink-2"}`}>
          {t}
        </span>
      ))}
    </>
  );
}

/** the last restart as its age, with the local time and zone on hover (a bare "00:12:32" names no zone) */
const lastRestart = (p: ProcessLine, now: number) => (p.last_restart ? fmtAgo(nsToMs(p.last_restart), now) : "–");
const lastRestartTitle = (p: ProcessLine) => (p.last_restart ? fmtLocalFull(nsToMs(p.last_restart)) : undefined);
const HEAD = ["Process", "PID", "Priority", "Policy", "State", "Restarts", "Last restart"];

export function ProcessTable({ processes, procs, loading = false, stale = false, assetStates = {} }: {
  processes: ProcessLine[]; procs?: ProcsInfo; loading?: boolean; stale?: boolean;
  /** asset id -> its last state (a stalled controller's second line says what its asset holds) */
  assetStates?: Record<string, string>;
}) {
  // a stalled process's silence ticks once a second (N20)
  const anyStalled = processes.some((p) => p.state === "stalled" || !!p.last_restart);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!anyStalled || stale) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [anyStalled, stale]);
  if (loading) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading the process table" className="flex flex-col gap-2">
        {Array.from({ length: 9 }, (_, i) => (
          <Skel key={i} className="h-7 w-full" />
        ))}
      </div>
    );
  }
  if (processes.length === 0) {
    return (
      <p className="text-body text-ink-2">
        No process table from the target yet. The supervisor sends it when it starts, and statusd repeats it to every new connection; if it stays empty, the supervisor is not running.
      </p>
    );
  }
  const conf = new Map((procs?.procs ?? []).map((c) => [c.name, c]));
  const rows = sortProcs(processes).map((p) => {
    const c = conf.get(p.name);
    return procRow(p, c, { now, assetState: c?.asset ? assetStates[c.asset] : undefined });
  });
  return (
    <div data-stale={stale || undefined}>
      <ul aria-label="Processes" className="flex flex-col divide-y divide-divider text-body sm:hidden">
        {rows.map((row) => {
          const p = row.p;
          return (
            <li key={p.name} className="flex flex-col gap-1 py-2.5">
              <div className="flex items-baseline gap-2">
                <span className="min-w-0 truncate font-mono text-ink">{p.name}</span>
                <span className="ml-auto font-mono text-ink">
                  {p.prio} <span className="text-[12px] text-ink-2">{p.policy}</span>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-y-1">
                <StatePill row={row} stale={stale} />
                <Tags row={row} />
              </div>
              <p className="text-ink-2">
                {roleLabel(p.name, row.conf) ?? "process"} · pid <span className="font-mono text-ink-2">{p.pid || "–"}</span> · restarts <span className="font-mono text-ink-2">{p.restarts}</span>
                {p.last_restart ? <> · last restart <span className="font-mono text-ink-2" title={lastRestartTitle(p)}>{lastRestart(p, now)}</span></> : null}
              </p>
            </li>
          );
        })}
      </ul>
      <table className="hidden w-full table-fixed border-collapse text-body sm:table">
        <colgroup>
          <col className="w-[19%]" />
          <col className="w-[8%]" />
          <col className="w-[9%]" />
          <col className="w-[8%]" />
          {/* the state column: at least 220 px at 1440 (N20) */}
          <col className="min-w-[220px]" />
          <col className="w-[9%]" />
          <col className="w-[12%]" />
        </colgroup>
        <caption className="sr-only">QNX processes from the supervisor, by scheduling priority</caption>
        <thead>
          <tr className="text-left">
            {HEAD.map((h, i) => (
              <th key={h} scope="col" className={`label-micro h-7 whitespace-nowrap border-b border-hairline font-medium ${i === 0 ? "pr-2" : i === 6 ? "pl-3" : "px-2"} ${[1, 2, 5, 6].includes(i) ? "text-right" : ""}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const p = row.p;
            const role = roleLabel(p.name, row.conf);
            return (
              <tr key={p.name} className="border-b border-divider">
                <td className="py-1.5 pr-2">
                  <span className="block truncate font-mono text-ink">{p.name}</span>
                  {role && <span className="block truncate text-[12px] leading-4 text-ink-2">{role}</span>}
                </td>
                <td className="px-2 text-right font-mono text-ink-2">{p.pid || "–"}</td>
                <td className="px-2 text-right font-mono text-ink">{p.prio}</td>
                <td className="px-2 font-mono text-ink-2">{p.policy}</td>
                <td className="px-2 py-1.5">
                  <div className="flex flex-wrap items-center gap-y-1">
                    <StatePill row={row} stale={stale} />
                    <Tags row={row} />
                  </div>
                </td>
                <td className={`px-2 text-right font-mono ${p.restarts > 0 ? "text-ink" : "text-ink-2"}`}>{p.restarts}</td>
                <td className="pl-3 text-right font-mono text-ink-2" title={lastRestartTitle(p)}>{lastRestart(p, now)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
