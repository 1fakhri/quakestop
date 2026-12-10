"use client";
// M3 (security gate 1): an action that changes the target (replay, drill, stop, settings save) takes an explicit
// second step. The first press only arms it and asks; the confirm button acts; Cancel or Esc disarms. A #hash or a
// keyboard shortcut may open a picker, but nothing ever arrives armed.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ui";

export function ConfirmButton({ children, question, confirmLabel, onConfirm, disabled, variant = "secondary", testId, className = "" }: {
  children: ReactNode;
  /** what will happen, in plain words */
  question: ReactNode;
  confirmLabel: string;
  onConfirm: () => void | Promise<unknown>;
  disabled?: boolean;
  variant?: "primary" | "secondary";
  testId?: string;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!armed) return;
    confirmRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setArmed(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armed]);
  useEffect(() => {
    if (disabled) setArmed(false);
  }, [disabled]);

  if (!armed) {
    return (
      <Button variant={variant} disabled={disabled} onClick={() => setArmed(true)} data-testid={testId} className={className}>
        {children}
      </Button>
    );
  }
  return (
    <span role="group" aria-label="Confirm" data-testid={testId ? `${testId}-confirm` : undefined} className="inline-flex flex-wrap items-center gap-2">
      <span className="text-body text-ink">{question}</span>
      <Button
        ref={confirmRef}
        variant="primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            setBusy(false);
            setArmed(false);
          }
        }}
      >
        {confirmLabel}
      </Button>
      <Button variant="ghost" onClick={() => setArmed(false)}>
        Cancel
      </Button>
    </span>
  );
}
