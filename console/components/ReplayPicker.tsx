"use client";
// Primary action of the Line screen: pick a recorded earthquake and replay it on the target.
import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDownIcon, WarningOctagonIcon } from "@/components/Glyphs";
import { corpusTitle } from "@/lib/derive";
import type { CorpusEvent } from "@/lib/types";
import { Button, Kbd } from "./ui";
import { iconWeight } from "./Status";
import { ConfirmBar, usePopoverPadding } from "./Confirm";

export interface ReplayPickerProps {
  corpus: CorpusEvent[];
  loaded: boolean;
  /** the corpus list failed to load (shown with a retry) */
  error?: string;
  onRetry?: () => void;
  disabled?: boolean;
  /** why the button is disabled: shown under it */
  reason?: string;
  /** another confirm step is open next to it: its reason line steps aside (N8) */
  hideReason?: boolean;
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

export function ReplayPicker({ corpus, loaded, error: loadError, onRetry, disabled, reason, hideReason = false, onReplay }: ReplayPickerProps) {
  const padding = usePopoverPadding();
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
      <div className="flex flex-col items-end gap-1">
        <Popover.Trigger asChild>
          <Button variant="primary" disabled={disabled} aria-keyshortcuts="R" aria-describedby={disabled && reason ? "replay-reason" : undefined}>
            Replay event
            {/* it opens a menu of recordings: the one kind of button that carries a caret (UI review 5, #22) */}
            <CaretDownIcon size={12} weight={iconWeight(12)} aria-hidden />
          </Button>
        </Popover.Trigger>
        {/* the reason sits under the disabled button (design direction), never in the same run of text */}
        {disabled && reason && (
          <span id="replay-reason" data-testid="replay-reason" className={`text-body text-ink-2 ${hideReason ? "sr-only" : ""}`}>
            {reason}
          </span>
        )}
      </div>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          avoidCollisions
          collisionPadding={padding}
          aria-labelledby="replay-title"
          className="z-50 w-[min(480px,calc(100vw-24px))] rounded-control border border-control-border bg-raised shadow-[0_8px_24px_rgba(0,0,0,0.45)]"
        >
          <div className="flex items-center gap-2 border-b border-divider px-4 py-3">
            <p id="replay-title" className="text-body font-medium text-ink">Replay a recorded earthquake</p>
            <span className="ml-auto hidden items-center gap-1 text-body text-ink-2 sm:flex"><Kbd>R</Kbd> opens · <Kbd>Esc</Kbd> closes</span>
          </div>
          <div className="relative max-h-[360px] overflow-y-auto pt-1">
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
              <div className="px-4 py-3">
                <ConfirmBar
                  testId="replay-confirm"
                  question={<>Replay {describe(armed) || armed.id} on the target?</>}
                  detail={<>{armed.id}{armed.duration_s ? ` · plays at real speed, ${Math.round(armed.duration_s)} s` : ""}</>}
                  consequence="Every asset on the line takes the command."
                  verb="Replay"
                  busyVerb="Starting…"
                  busy={busy !== null}
                  onConfirm={() => void pick(armed.id)}
                  onCancel={() => setArmed(null)}
                />
              </div>
            ) : (
              <>
                {heroes.length > 0 && <Group title="Hero events" items={heroes} busy={busy} onPick={(id) => setArmed(corpus.find((c) => c.id === id) ?? null)} />}
                {rest.length > 0 && <Group title="Validation set" items={rest} busy={busy} onPick={(id) => setArmed(corpus.find((c) => c.id === id) ?? null)} />}
                {/* a 16 px fade says the list goes on below the edge */}
                <div aria-hidden className="pointer-events-none sticky bottom-0 h-4 bg-linear-to-t from-raised to-transparent" />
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
              className="flex w-full items-center gap-3 border-l-2 border-transparent py-2 pl-3.5 pr-4 text-left hover:border-ink focus-visible:border-ink focus-visible:outline-offset-[-2px] disabled:text-ink-off"
            >
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-ink">{describe(e) || "Recorded event"}</p>
                <p className="truncate text-micro text-ink-2">
                  {(() => {
                    const t = corpusTitle(e.id, [e]);
                    return t?.site && !t.siteInTitle ? <>site: {t.site} · </> : null;
                  })()}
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
