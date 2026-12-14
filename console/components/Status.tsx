"use client";
// Status vocabulary: the product's glyph (shape) in the state colour + a plain word in ink, never colour alone.
// v2 (design-direction.md): no pills, no tints behind words; colour lives on the glyph. Normal is a word only.
import { QuestionIcon, ShieldCheckIcon, ShieldWarningIcon, WarningIcon, WarningOctagonIcon, WaveSineIcon, type Icon } from "@/components/Glyphs";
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
  decision: "text-[#ff7a72]",
  safe: "text-[#3fd15a]",
  fault: "text-serious",
  degraded: "text-serious",
  unknown: "text-ink-2",
};

/** v2: no tint behind words (colour lives on the glyph); unknown keeps its hatch, which is a shape, not a colour. */
export const STATUS_TINT: Record<StatusKind, string> = {
  normal: "",
  detecting: "",
  decision: "",
  safe: "",
  fault: "",
  degraded: "",
  unknown: "stale-hatch",
};

/** v2: no outline pills; kept for call sites that still pass it. */
export const STATUS_BORDER: Record<StatusKind, string> = {
  normal: "border-transparent",
  detecting: "border-transparent",
  decision: "border-transparent",
  safe: "border-transparent",
  fault: "border-transparent",
  degraded: "border-transparent",
  unknown: "border-transparent",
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
      className={`inline-flex min-h-6 items-center gap-1.5 text-body font-semibold ${kind === "unknown" ? "text-ink-2" : kind === "normal" ? "font-medium text-ink-2" : "text-ink"} ${className}`}
    >
      <StatusIcon kind={kind} size={14} />
      <span className="whitespace-nowrap">{label ?? STATUS_LABEL[kind]}</span>
    </span>
  );
}

/** Closed or historical stop: neutral outline, Warning icon in ink-2 (red is for a live action only, M17). */
export function HistoryPill({ label, className = "", testId }: { label: string; className?: string; testId?: string }) {
  return (
    <span data-testid={testId} data-status="history" className={`inline-flex min-h-6 items-center gap-1.5 text-body font-medium text-ink ${className}`}>
      <WarningIcon size={14} weight="bold" className="shrink-0 text-ink-2" aria-hidden />
      <span className="whitespace-nowrap">{label}</span>
    </span>
  );
}
