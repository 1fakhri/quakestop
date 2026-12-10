"use client";
// Primary action of the Line screen: pick a recorded earthquake and replay it on the target.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretRightIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import { corpusTitle } from "@/lib/derive";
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
  /** why the button is disabled: shown beside it */
  reason?: string;
  onReplay: (id: string) => Promise<{ ok: boolean; status: number; error?: string }>;
}

const ERR: Record<string, string> = {
  E_BUSY: "A replay or drill is already running. Stop it first.",
  E_ARG: "The target does not have this recording.",
  E_CMD: "The target refused the command.",
};

function describe(e: CorpusEvent): string {
  const t = corpusTitle(e.id, [e]);
  if (t) return t.title;
  const name = [e.mag !== undefined ? `M${e.mag.toFixed(1)}` : "", e.site ?? ""].filter(Boolean).join(" ");
  return [name, e.origin_time?.slice(0, 10) ?? ""].filter(Boolean).join(" · ");
}

export function ReplayPicker({ corpus, loaded, error: loadError, onRetry, disabled, reason, onReplay }: ReplayPickerProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // M3: picking a recording only arms it; the confirm step below sends the replay
  const [armed, setArmed] = useState<CorpusEvent | null>(null);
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
    if (r.ok) {
      setOpen(false);
      setArmed(null);
    }
    else setError(r.status === 503 ? "The target is not connected." : r.status === 0 ? "The bridge is not reachable." : ERR[r.error ?? ""] ?? `Refused (${r.error ?? r.status}).`);
  };

  return (
    <Popover.Root open={open} onOpenChange={(o) => { setOpen(o); if (!o) { setError(null); setArmed(null); } }}>
      {disabled && reason && <span data-testid="replay-reason" className="hidden text-body text-ink-2 sm:inline">{reason}</span>}
      <Popover.Trigger asChild>
        <Button variant="primary" disabled={disabled} aria-keyshortcuts="R" aria-describedby={disabled && reason ? "replay-reason" : undefined}>
          Replay event
          <CaretRightIcon size={12} weight={iconWeight(12)} aria-hidden />
        </Button>
      </Popover.Trigger>
      {disabled && reason && <span id="replay-reason" className="sr-only">{reason}</span>}
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={{ top: 72, bottom: 72, left: 12, right: 12 }}
          aria-labelledby="replay-title"
          className="z-50 w-[min(480px,calc(100vw-24px))] rounded-panel border border-control-border bg-raised"
        >
          <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
            <p id="replay-title" className="text-body font-medium text-ink">Replay a recorded earthquake</p>
            <span className="ml-auto hidden items-center gap-1 text-body text-ink-2 sm:flex"><Kbd>R</Kbd> opens · <Kbd>Esc</Kbd> closes</span>
          </div>
          <div className="max-h-[360px] overflow-y-auto py-1">
            {!loaded ? (
              <p role="status" className="px-4 py-3 text-body text-ink-2">Loading the corpus…</p>
            ) : loadError && corpus.length === 0 ? (
              <div data-testid="picker-error" className="flex items-start gap-3 px-4 py-4">
                <WarningOctagonIcon size={16} weight={iconWeight(16)} className="mt-0.5 shrink-0 text-serious" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-body font-medium text-ink">Couldn’t load the recordings</p>
                  <p className="mt-0.5 text-body text-ink-2">
                    The bridge answered <span className="font-mono">{loadError}</span>. Nothing can be replayed until the list loads.
                  </p>
                  {onRetry && (
                    <Button variant="secondary" size="sm" className="mt-3" onClick={onRetry}>
                      Try again
                    </Button>
                  )}
                </div>
              </div>
            ) : corpus.length === 0 ? (
              <p className="px-4 py-3 text-body text-ink-2">No recordings found. Build the corpus first (corpus/README).</p>
            ) : armed ? (
              <div data-testid="replay-confirm" className="flex flex-col gap-3 px-4 py-3">
                <div>
                  <p className="text-body font-medium text-ink">Replay {describe(armed) || armed.id} on the target?</p>
                  <p className="font-mono text-[12px] leading-4 text-ink-3">{armed.id}</p>
                  <p className="mt-2 text-body text-ink-2">
                    The recording plays at real speed{armed.duration_s ? <> (<span className="font-mono">{Math.round(armed.duration_s)} s</span>)</> : null}. If the detector decides, every asset on the line takes the command.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="primary" onClick={() => void pick(armed.id)} disabled={busy !== null} autoFocus>
                    {busy ? "Starting…" : "Replay"}
                  </Button>
                  <Button variant="ghost" onClick={() => setArmed(null)} disabled={busy !== null}>
                    Back
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {heroes.length > 0 && <Group title="Hero events" items={heroes} busy={busy} onPick={(id) => setArmed(corpus.find((c) => c.id === id) ?? null)} />}
                {rest.length > 0 && <Group title="Validation set" items={rest} busy={busy} onPick={(id) => setArmed(corpus.find((c) => c.id === id) ?? null)} />}
              </>
            )}
          </div>
          {error && <p role="alert" className="flex items-center gap-2 border-t border-divider px-4 py-2.5 text-body text-ink"><WarningOctagonIcon size={14} weight="bold" className="shrink-0 text-serious" aria-hidden />{error}</p>}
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
              className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-white/5 focus-visible:bg-white/5 disabled:text-ink-off"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-medium text-ink">{describe(e) || "Recorded event"}</p>
                <p className="truncate text-[12px] leading-4 text-ink-3">
                  {e.place && e.site && <>site: {e.site} · </>}
                  <span className="font-mono">{e.id}</span>
                </p>
              </div>
              <span className="shrink-0 text-body text-ink-2">{busy === e.id ? "Starting…" : e.expected === "stop" ? "expect stop" : e.expected === "no_stop" ? "expect no stop" : ""}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
