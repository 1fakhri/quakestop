"use client";
// Status vocabulary: color + Phosphor icon + plain label, never color alone. The normal state is text only
// (ISA-101: icons for abnormal and acting states only).
import { QuestionIcon, ShieldCheckIcon, ShieldWarningIcon, WarningIcon, WarningOctagonIcon, WaveSineIcon, type Icon } from "@phosphor-icons/react";
import type { StatusKind } from "@/lib/types";
import { STATUS_LABEL } from "@/lib/status";

export const STATUS_ICON: Record<StatusKind, Icon | null> = {
  normal: null,
  detecting: WaveSineIcon,
  decision: WarningIcon,
  safe: ShieldCheckIcon,
  fault: WarningOctagonIcon,
  degraded: ShieldWarningIcon,
  unknown: QuestionIcon,
};

/** Icon color per status (marks only; text stays primary ink on a tint). */
export const STATUS_TEXT: Record<StatusKind, string> = {
  normal: "text-ink-2",
  detecting: "text-warning",
  decision: "text-critical",
  safe: "text-good",
  fault: "text-serious",
  degraded: "text-serious",
  unknown: "text-ink-2",
};

/** 16% tint of the status color over the surface; normal and unknown have no tint. */
export const STATUS_TINT: Record<StatusKind, string> = {
  normal: "",
  detecting: "bg-warning/16",
  decision: "bg-critical/16",
  safe: "bg-good/16",
  fault: "bg-serious/16",
  degraded: "bg-serious/16",
  unknown: "stale-hatch",
};

export const STATUS_BORDER: Record<StatusKind, string> = {
  normal: "border-hairline",
  detecting: "border-warning/50",
  decision: "border-critical/60",
  safe: "border-good/50",
  fault: "border-serious/50",
  degraded: "border-serious/50",
  unknown: "border-control-border",
};

export function StatusIcon({ kind, size = 16, className = "" }: { kind: StatusKind; size?: number; className?: string }) {
  const I = STATUS_ICON[kind];
  if (!I) return null;
  return <I size={size} weight={iconWeight(size)} className={`${STATUS_TEXT[kind]} shrink-0 ${className}`} aria-hidden />;
}

/** Phosphor weights by size so the rendered stroke stays ~1.5 px (bold = 24/256 of the box, regular = 16/256). */
export const iconWeight = (size: number) => (size <= 18 ? "bold" : "regular") as "bold" | "regular";

export function StatusPill({ kind, label, className = "", testId }: { kind: StatusKind; label?: string; className?: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      data-status={kind}
      className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-body font-medium ${kind === "unknown" ? "text-ink-2" : "text-ink"} ${STATUS_BORDER[kind]} ${STATUS_TINT[kind]} ${className}`}
    >
      <StatusIcon kind={kind} size={14} />
      <span className="whitespace-nowrap">{label ?? STATUS_LABEL[kind]}</span>
    </span>
  );
}

/** Closed or historical stop: neutral outline, Warning icon in ink-2 (red is for a live action only, M17). */
export function HistoryPill({ label, className = "", testId }: { label: string; className?: string; testId?: string }) {
  return (
    <span data-testid={testId} data-status="history" className={`inline-flex h-6 items-center gap-1.5 rounded-full border border-control-border px-2.5 text-body font-medium text-ink ${className}`}>
      <WarningIcon size={14} weight="bold" className="shrink-0 text-ink-2" aria-hidden />
      <span className="whitespace-nowrap">{label}</span>
    </span>
  );
}
