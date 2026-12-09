"use client";
// Event list (/events): the closed events statusd reported, newest first. Each opens its Event review.
import { useMemo } from "react";
import Link from "next/link";
import { CaretRightIcon, WarningIcon } from "@phosphor-icons/react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { isDevFixture, phaseOf } from "@/lib/derive";
import { finalLevel } from "@/lib/review";
import { budgetValues } from "@/lib/budget";
import { fmtS, fmtUs } from "@/lib/format";
import type { StoredEvent } from "@/lib/types";
import { Button, Panel, Skel } from "../ui";
import { StatusPill, iconWeight } from "../Status";
import { fmtStarted } from "./EventReviewScreen";

function LevelPill({ ev }: { ev: StoredEvent }) {
  const l = finalLevel(ev);
  return l === 0 ? <StatusPill kind="normal" label="No action" /> : <StatusPill kind="decision" label={l === 2 ? "Stop" : "Slow"} />;
}

export function EventsScreen() {
  const s = useConsole();
  const { store } = useConsoleStore();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const events = useMemo(() => s.events.filter((e) => !!e.dev_fixture === (s.hello ? dev : false)), [s.events, s.hello, dev]);
  const loading = phase === "loading" || (s.bridge === "open" && !s.eventsLoaded);

  return (
    <div className="flex flex-col gap-4">
      <div className="min-w-0">
        <h1 className="text-title font-medium text-ink">Event review</h1>
        <p className="text-body text-ink-2">{dev ? "Dev fixture · events from the fake target, not QNX." : "Every event the QNX target closed, newest first. Open one for its timeline."}</p>
      </div>
      {loading ? (
        <div className="flex flex-col gap-1 rounded-panel border border-hairline bg-panel p-4" aria-busy="true" aria-label="Loading events">
          {Array.from({ length: 8 }, (_, i) => (
            <Skel key={i} className="h-8" />
          ))}
        </div>
      ) : s.eventsError && events.length === 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-serious/50 bg-serious/16 px-4 py-3">
          <WarningIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-ink">
            Couldn’t load events from the bridge <span className="font-mono text-ink-2">({s.eventsError})</span>.
          </p>
          <Button size="sm" onClick={() => store.retryHistory()}>
            Try again
          </Button>
        </div>
      ) : events.length === 0 ? (
        <Panel title="Events">
          <p className="text-em text-ink">No closed events yet.</p>
          <p className="mt-1 text-body text-ink-2">
            Replay a recorded earthquake on the{" "}
            <Link href="/line" className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">Line</Link> screen, or run a validation; each event lands here when it closes.
          </p>
        </Panel>
      ) : (
        <Panel title="Events" meta={<span><span className="font-mono">{events.length}</span> closed</span>}>
          <ul className="flex flex-col divide-y divide-divider">
            {events.map((e) => {
              const b = budgetValues(e.budget);
              return (
                <li key={e.id}>
                  <Link href={`/events/${encodeURIComponent(e.id)}`} className="flex items-center gap-3 py-2.5 hover:bg-white/[0.03]">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-body text-ink">{e.corpus_id ?? "Live event"}</p>
                      <p className="truncate font-mono text-micro text-ink-3">{fmtStarted(e.started_at)} · {e.id}</p>
                    </div>
                    <div className="hidden items-center gap-4 text-body text-ink-2 sm:flex">
                      {e.escalated_by_ai && <StatusPill kind="decision" label="Escalated by AI" />}
                      {typeof e.budget?.warning_s === "number" && (
                        <span>
                          warning <span className="font-mono text-ink">{fmtS(e.budget.warning_s, 1)}</span>
                        </span>
                      )}
                      <span className="text-right">
                        decision <span aria-hidden>→</span> command <span className="inline-block w-16 font-mono text-ink">{b?.decide_to_cmd_us != null ? fmtUs(b.decide_to_cmd_us) : "–"}</span>
                      </span>
                    </div>
                    <LevelPill ev={e} />
                    <CaretRightIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
        </Panel>
      )}
    </div>
  );
}
