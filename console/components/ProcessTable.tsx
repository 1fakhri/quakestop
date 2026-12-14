"use client";
// The supervisor's process table, straight from QNX via statusd `process` lines: name, PID, priority, policy, state,
// restarts, last restart. Roles and restart policy come from the shipped procs.conf (a process line carries neither).
import { useEffect, useState } from "react";
import type { ProcessLine } from "@/lib/types";
import type { ProcsInfo } from "@/lib/procs";
import { procRow, roleLabel, sortProcs, type ProcRow } from "@/lib/drills";
import { fmtAgo, fmtLocalFull, nsToMs } from "@/lib/format";
import { CautionMark, ProcStatePill } from "./ProcState";
import { Skel } from "./ui";

function StateCell({ row, stale, table = false }: { row: ProcRow; stale?: boolean; table?: boolean }) {
  return (
    <span className="flex flex-col items-start gap-0.5">
      <span className={`inline-flex items-center gap-x-1.5 ${table ? "whitespace-nowrap" : "flex-wrap"}`}>
        <ProcStatePill kind={row.kind} label={row.label} stale={stale} />
        {/* extra state words as words, not chips: a restart storm is abnormal (amber), "optional" is a note */}
        {row.tags.map((t) => (
          <span key={t} className={t.startsWith("restart storm") ? "whitespace-nowrap font-semibold text-warning" : "text-ink-2"}>· {t}</span>
        ))}
      </span>
      {row.detail && !stale && <span data-testid={`proc-detail-${row.p.name}`} className={`text-[14px] leading-5 text-ink-2 ${table ? "min-w-[340px] max-w-[460px]" : ""}`}>{row.detail}</span>}
    </span>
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
/** a process that is not running has no PID: "–", never the last one it had (UI review 5, #30) */
const pidOf = (p: ProcessLine) => (p.pid && !p.missing && (p.state === "running" || p.state === "stalled") ? String(p.pid) : "–");
const lastRestartTitle = (p: ProcessLine) => (p.last_restart ? fmtLocalFull(nsToMs(p.last_restart)) : undefined);
// Priority and policy share a column ("64 FIFO", as on the phone cards and in QNX's pidin). The restart count and its
// age share one too ("1 restart · 8 h ago"): a restarted process is the one abnormal thing a row can say at rest.
const HEAD: { label: string; aria?: string }[] = [
  { label: "Process" }, { label: "PID" }, { label: "Priority", aria: "Priority and policy" }, { label: "State" }, { label: "Restarts" },
];

/**
 * Column widths: the table reads across the page instead of ending half way (UI review 5, #30). The name, PID and
 * priority get room for their content, State takes the spare width, Restarts a fixed column at the end.
 */
const COL_W = ["w-[30%] pr-10", "w-[9%] pr-10", "w-[12%] pr-10", "pr-10", "w-[20%]"];

/** "1 restart · 43 min ago" with a caution diamond, or a quiet 0 */
function Restarts({ p, now }: { p: ProcessLine; now: number }) {
  if (p.restarts <= 0) return <span className="text-ink-2">0</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-semibold text-ink" title={lastRestartTitle(p)}>
      <CautionMark />
      {p.restarts} {p.restarts === 1 ? "restart" : "restarts"}
      {p.last_restart ? <span className="font-normal text-ink-2">· {lastRestartShort(p, now)}</span> : null}
    </span>
  );
}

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
      <ul aria-label="Processes" className="flex flex-col divide-y divide-divider border-t border-divider text-[15px] leading-[22px] sm:hidden">
        {rows.map((row) => {
          const p = row.p;
          const role = roleLabel(p.name, row.conf);
          return (
            <li key={p.name} className="flex flex-col gap-0.5 py-2.5">
              <div className="flex items-baseline gap-2">
                <span className="truncate font-mono font-medium text-ink">{p.name}</span>
                {role && role !== p.name && <span className="min-w-0 truncate text-[14px] text-ink-2">{role}</span>}
                <span className="ml-auto shrink-0 pl-2 text-ink">{p.prio} {p.policy}</span>
              </div>
              <StateCell row={row} stale={stale} />
              {/* breaks only between its " · " parts (a wrapped line starts with "·"), never inside "last restart 43 min ago" */}
              <p className="text-[14px] leading-5 text-ink-2">
                <span className="whitespace-nowrap">pid <span className="font-mono text-ink">{pidOf(p)}</span></span>{" "}
                <span className={`whitespace-nowrap ${p.restarts > 0 ? "font-semibold text-ink" : ""}`}>· {p.restarts > 0 && <CautionMark className="mr-1 inline" />}restarts {p.restarts}</span>
                {p.last_restart ? <>{" "}<span className="whitespace-nowrap">· last restart <span title={lastRestartTitle(p)}>{lastRestartShort(p, now)}</span></span></> : null}
              </p>
            </li>
          );
        })}
      </ul>
      {/* fixed shares for the identifying columns (COL_W); State takes the spare width, so the table reads
          across the page instead of ending half way (UI review 5, #30); below lg the region scrolls on its own */}
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full border-collapse text-[16px] leading-[22px]">
          <caption className="sr-only">QNX processes from the supervisor, by scheduling priority</caption>
          <thead>
            <tr className="text-left">
              {HEAD.map((h, i) => (
                <th key={h.label} scope="col" aria-label={h.aria} className={`h-8 whitespace-nowrap pb-2 align-bottom text-[14px] font-medium text-ink-2 ${COL_W[i]} ${i === 1 ? "text-right" : ""}`}>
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
                <tr key={p.name} className="border-t border-divider align-baseline">
                  <td className="whitespace-nowrap py-2.5 pr-10">
                    <span className="font-mono font-medium text-ink">{p.name}</span>
                    {/* the role only where it adds something to the name ("asset controller T2", not "detector detector") */}
                    {role && role !== p.name && <span className="ml-2.5 text-[14px] text-ink-2">{role}</span>}
                  </td>
                  <td className="whitespace-nowrap pr-10 text-right font-mono text-ink">{pidOf(p)}</td>
                  <td className="whitespace-nowrap pr-10 text-ink">{p.prio} {p.policy}</td>
                  <td className="py-2.5 pr-10">
                    <StateCell row={row} stale={stale} table />
                  </td>
                  <td className="whitespace-nowrap">
                    <Restarts p={p} now={now} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
