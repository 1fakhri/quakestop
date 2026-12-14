"use client";
// M3 (security gate 1): an action that changes the target (replay, drill, stop, settings save, validation run) takes
// an explicit second step. The first press only arms it; the confirm button acts; Cancel or Esc disarms. A #hash or
// a keyboard shortcut may open a picker, but nothing ever arrives armed.
// N8 (UI gate 2): every confirm step is one ConfirmBar: the question (15/22), what it does to the line (13, ink-2),
// then [verb] [Cancel], in that order. ConfirmButton shows it in a popover anchored to its button; pickers show it in
// place of their list. Popovers keep clear of the 72 px rail (N9/M20).
import { useEffect, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Button } from "./ui";
import { useMedia } from "@/lib/useMedia";

/** Collision padding for every popover: clear of the strip and the rail (desktop) or the tab bar (phones). */
export function usePopoverPadding() {
  const phone = useMedia("(max-width: 767px)");
  return { top: 52, bottom: phone ? 80 : 12, left: phone ? 12 : 84, right: 12 };
}

export interface ConfirmBarProps {
  /** what will happen, as a question */
  question: ReactNode;
  /** what it does to the line, in one line (N8) */
  consequence?: ReactNode;
  /** secondary identification (e.g. a corpus id), mono */
  detail?: ReactNode;
  verb: string;
  busyVerb?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testId?: string;
}

export function ConfirmBar({ question, consequence, detail, verb, busyVerb, busy = false, onConfirm, onCancel, testId }: ConfirmBarProps) {
  return (
    <div data-testid={testId} role="group" aria-label="Confirm" className="flex flex-col gap-3">
      <div>
        <p className="text-em font-medium text-ink">{question}</p>
        {detail && <p className="font-mono text-micro text-ink-2">{detail}</p>}
        {consequence && (
          <p data-testid="confirm-consequence" className="mt-1 text-body text-ink-2">
            {consequence}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button variant="primary" onClick={onConfirm} disabled={busy} autoFocus>
          {busy && busyVerb ? busyVerb : verb}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function ConfirmButton({ children, question, consequence, confirmLabel, onConfirm, disabled, variant = "secondary", testId, className = "", onArmedChange, align = "end" }: {
  children: ReactNode;
  question: ReactNode;
  consequence?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void | Promise<unknown>;
  disabled?: boolean;
  variant?: "primary" | "secondary";
  testId?: string;
  className?: string;
  /** the parent hides a disabled button's reason line while the confirm step is open (N8) */
  onArmedChange?: (armed: boolean) => void;
  align?: "start" | "end";
}) {
  const [armed, setArmedState] = useState(false);
  const [busy, setBusy] = useState(false);
  const padding = usePopoverPadding();
  const setArmed = (a: boolean) => {
    setArmedState(a);
    onArmedChange?.(a);
  };
  useEffect(() => {
    if (disabled && armed) setArmed(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled]);

  return (
    <Popover.Root open={armed} onOpenChange={(o) => !busy && setArmed(o && !disabled)}>
      <Popover.Trigger asChild>
        <Button variant={variant} disabled={disabled} data-testid={testId} data-armed={armed || undefined} className={className}>
          {children}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align={align}
          sideOffset={8}
          avoidCollisions
          collisionPadding={padding}
          aria-label={`Confirm: ${confirmLabel}`}
          className="z-50 w-[min(400px,calc(100vw-24px))] rounded-control border border-control-border bg-raised p-4 shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
        >
          <ConfirmBar
            testId={testId ? `${testId}-confirm` : undefined}
            question={question}
            consequence={consequence}
            verb={confirmLabel}
            busy={busy}
            onCancel={() => setArmed(false)}
            onConfirm={async () => {
              setBusy(true);
              try {
                await onConfirm();
              } finally {
                setBusy(false);
                setArmed(false);
              }
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
