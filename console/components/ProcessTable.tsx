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
/** the table's last restart: at most "43 min ago" long, so it never wraps; past an hour "2 h ago" (the hover has the time) */
function lastRestartShort(p: ProcessLine, now: number): string {
  if (!p.last_restart) return "–";
  const ms = now - (nsToMs(p.last_restart) ?? NaN);
  return Number.isFinite(ms) && ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)} h ago` : lastRestart(p, now);
}
const lastRestartTitle = (p: ProcessLine) => (p.last_restart ? fmtLocalFull(nsToMs(p.last_restart)) : undefined);
// Priority and policy share a column ("64 FIFO", as on the phone cards and in QNX's pidin): with a column each, the
// 9-digit QNX PIDs and three headers ran into the next cells at 1440 and the state column had no room left.
const HEAD: { label: string; aria?: string }[] = [
  { label: "Process" }, { label: "PID" }, { label: "Priority", aria: "Priority and policy" }, { label: "State" }, { label: "Restarts" }, { label: "Last restart" },
];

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
              {/* breaks only between its " · " parts (a wrapped line starts with "·"), never inside "last restart 43 min ago" */}
              <p className="text-ink-2">
                {roleLabel(p.name, row.conf) ?? "process"}{" "}
                <span className="whitespace-nowrap">· pid <span className="font-mono text-ink-2">{p.pid || "–"}</span></span>{" "}
                <span className="whitespace-nowrap">· restarts <span className="font-mono text-ink-2">{p.restarts}</span></span>
                {p.last_restart ? <>{" "}<span className="whitespace-nowrap">· last restart <span className="font-mono text-ink-2" title={lastRestartTitle(p)}>{lastRestart(p, now)}</span></span></> : null}
              </p>
            </li>
          );
        })}
      </ul>
      <table className="hidden w-full table-fixed border-collapse text-body sm:table">
        {/* widths from the content, measured at 1440 (live re-capture): "asset controller D-CEN" 126.5 px, a 9-digit PID
            70.3, "64 FIFO" 54.7, the RESTARTS and LAST RESTART headers 59.1 and 84.1, plus padding. The state column takes
            the rest: 224 px of the 696 px table at 1440 (N20: at least 220). */}
        <colgroup>
          <col className="w-[136px]" />
          <col className="w-[88px]" />
          <col className="w-[74px]" />
          <col />
          <col className="w-[76px]" />
          <col className="w-[98px]" />
        </colgroup>
        <caption className="sr-only">QNX processes from the supervisor, by scheduling priority</caption>
        <thead>
          <tr className="text-left">
            {HEAD.map((h, i) => (
              <th key={h.label} scope="col" aria-label={h.aria} className={`label-micro h-7 whitespace-nowrap border-b border-hairline font-medium ${i === 0 ? "pr-2" : i === 5 ? "pl-3" : "px-2"} ${[1, 4, 5].includes(i) ? "text-right" : ""}`}>
                {h.label}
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
                  {/* wraps rather than cutting, should a role ever outgrow the column */}
                  {role && <span className="block text-[12px] leading-4 text-ink-2">{role}</span>}
                </td>
                <td className="whitespace-nowrap px-2 text-right font-mono text-ink-2">{p.pid || "–"}</td>
                <td className="whitespace-nowrap px-2 font-mono">
                  <span className="text-ink">{p.prio}</span> <span className="text-[12px] text-ink-2">{p.policy}</span>
                </td>
                <td className="px-2 py-1.5">
                  <div className="flex flex-wrap items-center gap-y-1">
                    <StatePill row={row} stale={stale} />
                    <Tags row={row} />
                  </div>
                </td>
                <td className={`px-2 text-right font-mono ${p.restarts > 0 ? "text-ink" : "text-ink-2"}`}>{p.restarts}</td>
                <td className="whitespace-nowrap pl-3 text-right font-mono text-ink-2" title={lastRestartTitle(p)}>{lastRestartShort(p, now)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
