"use client";
// Primary action of the Line screen: pick a recorded earthquake and replay it on the target.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretRightIcon } from "@phosphor-icons/react";
import type { CorpusEvent } from "@/lib/types";
import { Button, Kbd } from "./ui";
import { iconWeight } from "./Status";

export interface ReplayPickerProps {
  corpus: CorpusEvent[];
  loaded: boolean;
  /** the corpus list failed to load (shown with a retry) */
  error?: string;
  onRetry?: () => void;
  disabled?: boolean;
  onReplay: (id: string) => Promise<{ ok: boolean; status: number; error?: string }>;
}

const ERR: Record<string, string> = {
  E_BUSY: "A replay or drill is already running. Stop it first.",
  E_ARG: "The target does not have this recording.",
  E_CMD: "The target refused the command.",
};

function describe(e: CorpusEvent): string {
  const parts = [];
  if (e.mag !== undefined) parts.push(`M${e.mag.toFixed(1)}`);
  if (e.site) parts.push(e.site);
  if (e.origin_time) parts.push(e.origin_time.slice(0, 10));
  return parts.join(" · ");
}

export function ReplayPicker({ corpus, loaded, error: loadError, onRetry, disabled, onReplay }: ReplayPickerProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onOpen = () => !disabled && setOpen(true);
    window.addEventListener("qs:open-replay", onOpen);
    if (typeof window !== "undefined" && window.location.hash === "#replay" && !disabled) {
      setOpen(true);
      history.replaceState(null, "", window.location.pathname);
    }
    return () => window.removeEventListener("qs:open-replay", onOpen);
  }, [disabled]);

  const heroes = corpus.filter((e) => e.id.startsWith("hero-"));
  const rest = corpus.filter((e) => !e.id.startsWith("hero-"));

  const pick = async (id: string) => {
    setBusy(id);
    setError(null);
    const r = await onReplay(id);
    setBusy(null);
    if (r.ok) setOpen(false);
    else setError(r.status === 503 ? "The target is not connected." : r.status === 0 ? "The bridge is not reachable." : ERR[r.error ?? ""] ?? `Refused (${r.error ?? r.status}).`);
  };

  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <Popover.Trigger asChild>
        <Button variant="primary" disabled={disabled} aria-keyshortcuts="R">
          Replay event
          <CaretRightIcon size={12} weight={iconWeight(12)} aria-hidden />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className="z-50 w-[min(440px,calc(100vw-24px))] rounded-panel border border-hairline bg-raised"
        >
          <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
            <p className="text-body font-medium text-ink">Replay a recorded earthquake</p>
            <span className="ml-auto flex items-center gap-1 text-micro text-ink-3"><Kbd>R</Kbd> opens · <Kbd>Esc</Kbd> closes</span>
          </div>
          <div className="max-h-[360px] overflow-y-auto py-1">
            {!loaded ? (
              <p className="px-4 py-3 text-body text-ink-3">Loading the corpus…</p>
            ) : loadError && corpus.length === 0 ? (
              <div className="flex items-center gap-3 px-4 py-3">
                <p className="min-w-0 flex-1 text-body text-ink-2">
                  Couldn’t load the recordings from the bridge <span className="font-mono text-ink-3">({loadError})</span>.
                </p>
                {onRetry && (
                  <Button size="sm" onClick={onRetry}>
                    Try again
                  </Button>
                )}
              </div>
            ) : corpus.length === 0 ? (
              <p className="px-4 py-3 text-body text-ink-3">No recordings found. Build the corpus first (corpus/README).</p>
            ) : (
              <>
                {heroes.length > 0 && <Group title="Hero events" items={heroes} busy={busy} onPick={pick} />}
                {rest.length > 0 && <Group title="Validation set" items={rest} busy={busy} onPick={pick} />}
              </>
            )}
          </div>
          {error && <p role="alert" className="border-t border-divider px-4 py-2.5 text-body text-serious">{error}</p>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Group({ title, items, busy, onPick }: { title: string; items: CorpusEvent[]; busy: string | null; onPick: (id: string) => void }) {
  return (
    <div className="py-1">
      <p className="label-micro px-4 py-1.5">{title}</p>
      <ul>
        {items.map((e) => (
          <li key={e.id}>
            <button
              type="button"
              onClick={() => onPick(e.id)}
              disabled={busy !== null}
              className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-white/5 focus-visible:bg-white/5 disabled:opacity-60"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-body text-ink">{e.id}</p>
                <p className="truncate text-body text-ink-2">{describe(e) || "Recorded event"}</p>
              </div>
              <span className="shrink-0 text-body text-ink-3">{busy === e.id ? "Starting…" : e.expected === "stop" ? "expect stop" : e.expected === "no_stop" ? "expect no stop" : ""}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
