"use client";
// Process state as a word (v2, design-direction.md "Colour discipline"): a running process is the plain word in ink,
// with no dot and no heartbeat (looping motion is a template tell; the table's meta line gives the age of the last
// report instead). Expected not running (run-once processes between runs, optional binaries not installed) is the
// word in ink-2. Only an abnormal state carries colour: the fault glyph (shape) and the word in amber.
// Stale (target link down): every state is the last report, in ink-2 with no glyph.
import type { StatusKind } from "@/lib/types";
import { StatusIcon } from "./Status";

export type ProcMark = "running" | "idle" | "fault" | "planned";

export function markOf(kind: StatusKind, label: string): ProcMark {
  if (kind !== "normal") return "fault";
  if (label.startsWith("Running")) return "running";
  if (label.startsWith("Restarting")) return "planned";
  return "idle";
}

/** Caution marker (taste test 4, ruling 6): a small solid amber diamond beside the word. */
export function CautionMark({ className = "" }: { className?: string }) {
  return (
    <svg viewBox="0 0 10 10" width={10} height={10} aria-hidden className={`shrink-0 text-warning ${className}`}>
      <path d="M5 0.5 L9.5 5 L5 9.5 L0.5 5 Z" fill="currentColor" />
    </svg>
  );
}

export function ProcStatePill({ kind, label, stale = false }: { kind: StatusKind; label: string; stale?: boolean }) {
  const mark = markOf(kind, label);
  const fault = mark === "fault" && !stale;
  return (
    <span
      data-status={kind}
      data-mark={mark}
      title={stale ? "Last reported state; the target link is down" : undefined}
      className={`inline-flex items-center gap-1.5 ${fault ? "font-semibold text-warning" : mark === "running" && !stale ? "text-ink" : "text-ink-2"}`}
    >
      {fault && <StatusIcon kind={kind} size={14} />}
      {/* a fault's short label never wraps ("Restart in 100 ms"); a long idle note may */}
      <span className={mark === "fault" ? "whitespace-nowrap" : ""}>{label}</span>
    </span>
  );
}
