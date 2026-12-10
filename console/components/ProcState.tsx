"use client";
// Process state marks (M26): running = a filled 6 px dot; it ticks at 1 Hz while the target link is live (P3: the
// tick says the link to statusd is live, not that this process answered; the state is the supervisor's last report,
// sent on every change). Expected not running
// (run-once processes between runs, optional binaries not installed) = a dashed circle; faults = the status icon.
import type { StatusKind } from "@/lib/types";
import { StatusIcon, STATUS_TINT } from "./Status";

export type ProcMark = "running" | "idle" | "fault" | "planned";

export function markOf(kind: StatusKind, label: string): ProcMark {
  if (kind !== "normal") return "fault";
  if (label.startsWith("Running")) return "running";
  if (label.startsWith("Restarting")) return "planned";
  return "idle";
}

export function ProcStatePill({ kind, label, stale = false }: { kind: StatusKind; label: string; stale?: boolean }) {
  const mark = markOf(kind, label);
  return (
    <span data-status={kind} data-mark={mark} className={`inline-flex min-h-5 items-center gap-1.5 rounded-full ${mark === "fault" && !stale ? `px-2 ${STATUS_TINT[kind]} text-ink` : "text-ink-2"}`}>
      {mark === "running" ? (
        <span
          aria-hidden
          title={stale ? "Last reported running; the target link is down" : "Ticks while the target link is live. The state is the supervisor’s last report, not a per-process heartbeat."}
          className={`h-1.5 w-1.5 shrink-0 rounded-full bg-ink-2 ${stale ? "" : "qs-heartbeat"}`}
        />
      ) : mark === "fault" ? (
        stale ? null : <StatusIcon kind={kind} size={12} />
      ) : (
        <span aria-hidden className="h-2 w-2 shrink-0 rounded-full border border-dashed border-ink-2" />
      )}
      {/* a fault's short label never wraps ("Restart in 100 ms"); a long idle note may */}
      <span className={mark === "fault" ? "whitespace-nowrap" : ""}>{label}</span>
    </span>
  );
}
