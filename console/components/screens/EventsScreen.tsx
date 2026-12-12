"use client";
// Events (/events): the closed events statusd reported, newest first, as a table (M18). Each opens its review.
// Titles come from the corpus manifest (M13); history is neutral, red is for a live action only (M17).
import { useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CaretRightIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { TitleText } from "../TitleText";
import { corpusTitle, eventsCount, isDevFixture, phaseOf, type EventsCount } from "@/lib/derive";
import { EVENTS_LIMIT } from "@/lib/ws";
import { allSafeBy, finalLevel } from "@/lib/review";
import { budgetValues } from "@/lib/budget";
import { fmtRel, fmtUs } from "@/lib/format";
import type { CorpusEvent, StoredEvent } from "@/lib/types";
import { Button, Loading, Panel, Skel } from "../ui";
import { HistoryPill, iconWeight } from "../Status";
import { FirstRun } from "../EmptyTarget";
import { fmtStarted } from "./EventReviewScreen";

export function DecisionCell({ ev }: { ev: StoredEvent }) {
  const l = finalLevel(ev);
  if (l === 0) return <span className="text-ink-2">No action</span>;
  return <HistoryPill label={l === 2 ? "Stop" : "Slow"} />;
}

function magnitude(ev: StoredEvent, corpus: CorpusEvent[]): number | undefined {
  const c = ev.corpus_id ? corpus.find((x) => x.id === ev.corpus_id) : undefined;
  return c?.mag ?? (typeof ev.mag === "number" ? ev.mag : undefined);
}

export function EventName({ ev, corpus }: { ev: StoredEvent; corpus: CorpusEvent[] }) {
  const t = corpusTitle(ev.corpus_id, corpus);
  return (
    <span className="block min-w-0">
      <span className="block text-body font-medium text-ink"><TitleText text={t?.title ?? ev.corpus_id ?? (ev.source === "live" ? "Live event" : "Recorded event")} /></span>
      <span className="block truncate text-[12px] leading-4 text-ink-3">
        {t?.site && !t.siteInTitle && <>site: {t.site} · </>}
        <span className="font-mono">{ev.corpus_id && t ? ev.corpus_id : ev.id}</span>
      </span>
    </span>
  );
}

/** 1,024 (UI review 3, m3) */
const n = (v: number) => v.toLocaleString("en-US");

function EventsCountLabel({ c }: { c: EventsCount }) {
  if (c.kind === "all") return <span data-testid="events-count"><span className="font-mono">{n(c.n)}</span> closed</span>;
  return (
    <span data-testid="events-count">
      {/* "showing" only where there is room for it (m3: at 390 the meta wrapped to two lines) */}
      {c.of !== undefined && <span className="hidden sm:inline">showing </span>}latest <span className="font-mono">{n(c.shown)}</span>
      {c.of !== undefined && <> of <span className="font-mono">{n(c.of)}</span></>}
    </span>
  );
}

/**
 * Events: the store keeps more than one fetch holds (UI review 3, M8). The next older page, newest first.
 * Gone once the list holds every event of its class (`count` "all"), even if the last page came back full: the store
 * mixes QNX and dev-fixture events and the list shows one class, so a full page need not mean more of this class
 * (live re-capture: 398 QNX + 8 dev rows; "Show older" stayed at 398 of 398). After paging, it says so instead.
 */
function ShowOlder({ count }: { count: EventsCount }) {
  const { store } = useConsoleStore();
  const s = useConsole();
  if (count.kind === "all" || !s.eventsTruncated) {
    if (count.kind !== "all" || (s.eventsOffset ?? 0) < EVENTS_LIMIT) return null;
    return (
      <p data-testid="events-all-loaded" role="status" className="border-t border-divider px-4 py-3 text-body text-ink-2">
        All <span className="font-mono">{n(count.n)}</span> loaded
      </p>
    );
  }
  return (
    <div className="flex items-center gap-3 border-t border-divider px-4 py-3">
      <Button size="sm" onClick={() => void store.loadOlderEvents()} disabled={s.olderLoading} aria-label="Show older events">
        {s.olderLoading ? "Loading…" : "Show older"}
      </Button>
      {s.olderError && <span role="status" className="text-body text-ink-2">Couldn’t load older events ({s.olderError}). Try again.</span>}
    </div>
  );
}

const HEAD = ["Event", "Magnitude", "Decision", "Decision → command", "All safe by", "Replayed", ""];

export function EventsScreen() {
  const s = useConsole();
  const { store } = useConsoleStore();
  const router = useRouter();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const events = useMemo(() => s.events.filter((e) => !!e.dev_fixture === (s.hello ? dev : false)), [s.events, s.hello, dev]);
  const loading = phase === "loading" || (s.bridge === "open" && !s.eventsLoaded);
  const href = (e: StoredEvent) => `/events/${encodeURIComponent(e.id)}`;
  // the store's count of this class of events (dev fixture or not), beside the list's fetch limit (defect 5)
  const classTotal = s.eventCounts && (dev ? s.eventCounts.dev_fixture : s.eventCounts.total - s.eventCounts.dev_fixture);
  const count = eventsCount(events.length, classTotal, !!s.eventsTruncated);

  if (loading) {
    return (
      <Loading label="Loading events" title="Events" className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Skel className="h-[26px] w-40" />
          <Skel className="h-[18px] w-80" />
        </div>
        <div className="flex flex-col gap-1 rounded-panel border border-hairline bg-panel p-4">
          {Array.from({ length: 8 }, (_, i) => (
            <Skel key={i} className="h-11" />
          ))}
        </div>
      </Loading>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="min-w-0">
        <h1 className="text-title font-medium text-ink">Events</h1>
        <p className="text-body text-ink-2">
          {dev ? "Dev fixture · fake target, not QNX. Newest first; open one for its timeline." : "Every event the QNX target closed, newest first. Open one for its timeline."}
        </p>
      </div>
      {phase === "first-run" && events.length === 0 ? (
        <FirstRun what="Closed events appear here once the target has run one." />
      ) : s.eventsError && events.length === 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-serious/50 bg-serious/16 px-4 py-3">
          <WarningOctagonIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
          <p className="min-w-0 flex-1 text-body text-ink">
            Couldn’t load events from the bridge <span className="font-mono text-ink-2">({s.eventsError})</span>.
          </p>
          <Button size="sm" className="border-ink-3!" onClick={() => store.retryHistory()}>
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
        <Panel title="Closed events" meta={<EventsCountLabel c={count} />} bodyClassName="p-0">
          {/* phones: cards */}
          <ul className="flex flex-col divide-y divide-divider md:hidden">
            {events.map((e) => {
              const b = budgetValues(e.budget);
              const safe = allSafeBy(e);
              const mag = magnitude(e, s.corpus);
              return (
                <li key={e.id}>
                  <Link href={href(e)} className="flex items-start gap-3 px-4 py-3 hover:bg-white/[0.03]">
                    <div className="min-w-0 flex-1">
                      <EventName ev={e} corpus={s.corpus} />
                      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-body">
                        <dt className="text-ink-3">Magnitude (M)</dt>
                        <dd className="font-mono text-ink">{mag !== undefined ? mag.toFixed(1) : "–"}</dd>
                        <dt className="text-ink-3">Decision → command</dt>
                        <dd className="font-mono text-ink">{b?.decide_to_cmd_us != null ? fmtUs(b.decide_to_cmd_us) : "–"}</dd>
                        <dt className="text-ink-3">All safe by</dt>
                        <dd className="font-mono text-ink">{safe.rel !== undefined ? fmtRel(safe.rel) : "–"}</dd>
                        <dt className="text-ink-3">Replayed</dt>
                        <dd className="font-mono text-ink-2">{fmtStarted(e.started_at) || "–"}</dd>
                      </dl>
                    </div>
                    <DecisionCell ev={e} />
                  </Link>
                </li>
              );
            })}
          </ul>
          <table className="hidden w-full table-fixed border-collapse text-body md:table">
            <caption className="sr-only">Closed events, newest first. M is the catalogue magnitude.</caption>
            <colgroup>
              <col />
              <col className="w-[128px]" />
              <col className="w-[112px]" />
              <col className="w-[160px]" />
              <col className="w-[112px]" />
              <col className="w-[168px]" />
              <col className="w-10" />
            </colgroup>
            <thead>
              <tr className="text-left">
                {HEAD.map((h, i) => (
                  <th key={i} scope="col" className={`label-micro h-8 border-b border-hairline px-3 font-medium first:pl-4 ${i === 3 || i === 4 ? "text-right" : ""}`}>
                    {h === "Magnitude" ? <>Magnitude <span className="normal-case tracking-normal">(M)</span></> : h || <span className="sr-only">Open</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {events.map((e) => {
                const b = budgetValues(e.budget);
                const safe = allSafeBy(e);
                const mag = magnitude(e, s.corpus);
                return (
                  <tr key={e.id} className="cursor-pointer border-b border-divider hover:bg-white/[0.03]" onClick={() => router.push(href(e))}>
                    <td className="py-2 pl-4 pr-3">
                      <Link href={href(e)} className="block min-w-0 rounded-control" onClick={(ev) => ev.stopPropagation()}>
                        <EventName ev={e} corpus={s.corpus} />
                      </Link>
                    </td>
                    {/* the header names the scale (M), so the cell is the number only */}
                    <td className="px-3 font-mono text-ink">{mag !== undefined ? mag.toFixed(1) : "–"}</td>
                    <td className="px-3"><DecisionCell ev={e} /></td>
                    <td className="px-3 text-right font-mono text-ink">{b?.decide_to_cmd_us != null ? fmtUs(b.decide_to_cmd_us) : "–"}</td>
                    <td className="px-3 text-right font-mono text-ink">
                      {safe.rel !== undefined ? fmtRel(safe.rel) : safe.total > 0 ? <span className="text-ink-2">{safe.safe}/{safe.total} safe</span> : "–"}
                    </td>
                    <td className="px-3 font-mono text-ink-2">{fmtStarted(e.started_at) || "–"}</td>
                    <td className="pr-4 text-right"><CaretRightIcon size={14} weight={iconWeight(14)} className="inline text-ink-3" aria-hidden /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ShowOlder count={count} />
        </Panel>
      )}
    </div>
  );
}
