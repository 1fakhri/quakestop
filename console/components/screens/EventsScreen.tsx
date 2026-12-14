"use client";
// Events (/events): the closed events statusd reported, newest first, as a table (M18). Each opens its review.
// Titles come from the corpus manifest (M13); history is neutral, red is for a live action only (M17).
import { useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CaretRightIcon, WarningOctagonIcon } from "@/components/Glyphs";
import { CautionDiamond } from "../ValidationTable";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { TitleText } from "../TitleText";
import { corpusTitle, eventsCount, isDevFixture, phaseOf, type EventsCount } from "@/lib/derive";
import { EVENTS_LIMIT } from "@/lib/ws";
import { allSafeBy, finalLevel } from "@/lib/review";
import { budgetValues } from "@/lib/budget";
import { fmtRel, fmtUs } from "@/lib/format";
import { noActionReason } from "@/lib/status";
import type { CorpusEvent, StoredEvent } from "@/lib/types";
import { Button, Loading, Panel, Skel } from "../ui";
import { iconWeight } from "../Status";
import { FirstRun } from "../EmptyTarget";
import { fmtStarted } from "./EventReviewScreen";

/**
 * The closed decision as a word (history is neutral: no glyph, no colour; M17). A "No action" close says why, from the
 * event's own picks and vote (ruling 11 after UI review 5): "No action · 1 of 3 stations triggered".
 */
export function DecisionCell({ ev }: { ev: StoredEvent }) {
  const l = finalLevel(ev);
  if (l === 0) {
    const why = noActionReason(ev);
    return (
      <span data-testid="no-action" className="text-ink-2">
        No action{why && <> <span className="whitespace-nowrap">· {why}</span></>}
      </span>
    );
  }
  return <span className="font-semibold text-ink">{l === 2 ? "Stop" : "Slow"}</span>;
}

/** "All safe by": the time, or (abnormal) how many assets never confirmed, with the caution diamond and its word. */
function SafeCell({ ev }: { ev: StoredEvent }) {
  const safe = allSafeBy(ev);
  // one rounding rule for event times: 2 decimals, as on Event review and Line (UI review 5, #29)
  if (safe.rel !== undefined) return <span className="whitespace-nowrap">{fmtRel(safe.rel)}</span>;
  if (safe.total === 0) return <span className="text-ink-2">–</span>;
  // every asset confirmed, but no trigger to time it from: normal, so no marker
  if (safe.safe === safe.total) return <>{safe.total} of {safe.total} safe</>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <CautionDiamond />
      {safe.safe} of {safe.total} safe
    </span>
  );
}

/** Machine IDs for the row's title attribute (taste test 5, ruling 4: corpus IDs stay out of the table). */
const idsOf = (ev: StoredEvent) => (ev.corpus_id ? `${ev.corpus_id} · ${ev.id}` : ev.id);

/**
 * The event's title in ink, the site after it on the same line when the title doesn't name it (one line per row, so
 * rows stay 48 px); with no title, its machine ID.
 */
export function EventName({ ev, corpus }: { ev: StoredEvent; corpus: CorpusEvent[] }) {
  const t = corpusTitle(ev.corpus_id, corpus);
  const name = t?.title ?? ev.corpus_id;
  return (
    <span className="block min-w-0">
      <span className="font-medium text-ink">
        {name ? (
          <TitleText text={name} after={t?.site && !t.siteInTitle ? <span className="text-[15px] font-normal text-ink-2">site {t.site}</span> : undefined} />
        ) : (
          <span className="font-mono">{ev.id}</span>
        )}
        {!name && <span className="ml-2 font-sans text-ink-2">{ev.source === "live" ? "live event" : "recorded event"}</span>}
      </span>
    </span>
  );
}

/** 1,024 (UI review 3, m3) */
const n = (v: number) => v.toLocaleString("en-US");

function EventsCountLabel({ c }: { c: EventsCount }) {
  if (c.kind === "all") return <span data-testid="events-count">{n(c.n)} closed</span>;
  return (
    <span data-testid="events-count">
      {/* "showing" only where there is room for it (m3: at 390 the meta wrapped to two lines) */}
      {c.of !== undefined && <span className="hidden sm:inline">showing </span>}latest {n(c.shown)}
      {c.of !== undefined && <> of {n(c.of)}</>}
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
      <p data-testid="events-all-loaded" role="status" className="border-t border-divider py-3 text-[15px] text-ink-2">
        All {n(count.n)} loaded
      </p>
    );
  }
  return (
    <div className="flex items-center gap-3 border-t border-divider py-3">
      <Button size="sm" onClick={() => void store.loadOlderEvents()} disabled={s.olderLoading} aria-label="Show older events">
        {s.olderLoading ? "Loading…" : "Show older"}
      </Button>
      {s.olderError && <span role="status" className="text-body text-ink-2">Couldn’t load older events ({s.olderError}). Try again.</span>}
    </div>
  );
}

// no Magnitude column: the title already says "M7.1" (taste test 8)
const HEAD = ["Event", "Decision", "Decision → command", "All safe by", "Replayed", ""];

/** A close with no action because fewer stations triggered than the vote needs (one station alone). */
function loneTrigger(e: StoredEvent): boolean {
  if (finalLevel(e) !== 0 || !Array.isArray(e.picks)) return false;
  const k = typeof e.vote?.k === "number" ? e.vote.k : 2;
  return new Set(e.picks.map((p) => p.station)).size < k;
}

/**
 * A replay often closes a lone-trigger event first (one station trips alone as the recording starts; the 2-of-3 vote
 * correctly does nothing), then the event that decides. The pair is one replay, so the list folds the lone close into
 * the next event of the same recording within 30 s, which links to it (taste test 8: pairs of identical titles,
 * alternating "Stop" and "No action", read as a test-data dump). Keys: the kept event's id → the folded event.
 */
export function foldLoneTriggers(events: StoredEvent[]): Map<string, StoredEvent> {
  const m = new Map<string, StoredEvent>();
  for (let i = 1; i < events.length; i++) {
    const e = events[i], next = events[i - 1];
    if (m.has(next.id) || !loneTrigger(e) || !e.corpus_id || next.corpus_id !== e.corpus_id) continue;
    const dt = Number(next.started_at) - Number(e.started_at);
    if (Number.isFinite(dt) && dt >= 0 && dt <= 30_000) m.set(next.id, e);
  }
  return m;
}

function FoldedNote({ ev, href }: { ev: StoredEvent; href: string }) {
  return (
    <Link href={href} onClick={(x) => x.stopPropagation()} className="whitespace-nowrap text-[15px] text-ink-2 underline decoration-ink-3 underline-offset-2 hover:text-ink" title={`${noActionReason(ev) ?? "no action"}: the vote ignored it`}>
      after a lone trigger
    </Link>
  );
}

export function EventsScreen() {
  const s = useConsole();
  const { store } = useConsoleStore();
  const router = useRouter();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const events = useMemo(() => s.events.filter((e) => !!e.dev_fixture === (s.hello ? dev : false)), [s.events, s.hello, dev]);
  const folded = useMemo(() => foldLoneTriggers(events), [events]);
  const rows = useMemo(() => {
    const hidden = new Set([...folded.values()].map((e) => e.id));
    return events.filter((e) => !hidden.has(e.id));
  }, [events, folded]);
  const loading = phase === "loading" || (s.bridge === "open" && !s.eventsLoaded);
  const href = (e: StoredEvent) => `/events/${encodeURIComponent(e.id)}`;
  // the store's count of this class of events (dev fixture or not), beside the list's fetch limit (defect 5)
  const classTotal = s.eventCounts && (dev ? s.eventCounts.dev_fixture : s.eventCounts.total - s.eventCounts.dev_fixture);
  const count = eventsCount(events.length, classTotal, !!s.eventsTruncated);

  if (loading) {
    return (
      <Loading label="Loading events" title="Events" className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Skel className="h-[34px] w-40" />
          <Skel className="h-[20px] w-96" />
        </div>
        <div className="flex flex-col gap-1 border-t border-divider pt-4">
          {Array.from({ length: 8 }, (_, i) => (
            <Skel key={i} className="h-11" />
          ))}
        </div>
      </Loading>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="min-w-0">
        <h1 className="text-[28px] font-semibold leading-[34px] tracking-[-0.01em] text-ink">Events</h1>
        <p className="text-[15px] leading-[22px] text-ink-2">
          {dev ? "Dev fixture · fake target, not QNX. Newest first; open one for its timeline." : "Every event the QNX target closed, newest first. Open one for its timeline."}
        </p>
      </div>
      {phase === "first-run" && events.length === 0 ? (
        <FirstRun what="Closed events appear here once the target has run one." />
      ) : s.eventsError && events.length === 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-divider pt-3">
          <WarningOctagonIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
          <p className="min-w-0 flex-1 text-[15px] text-ink">
            Couldn’t load events from the bridge <span className="font-mono text-ink-2">({s.eventsError})</span>.
          </p>
          <Button size="sm" className="border-ink-3!" onClick={() => store.retryHistory()}>
            Try again
          </Button>
        </div>
      ) : events.length === 0 ? (
        <Panel title="Events">
          <p className="text-em text-ink">No closed events yet.</p>
          <p className="mt-1 text-[15px] leading-[22px] text-ink-2">
            Replay a recorded earthquake on the{" "}
            <Link href="/line" className="text-ink underline decoration-ink-2 underline-offset-2 hover:decoration-ink">Line</Link> screen, or run a validation; each event lands here when it closes.
          </p>
        </Panel>
      ) : (
        <Panel title="Closed events" meta={<EventsCountLabel c={count} />} bodyClassName="pb-0 pt-2">
          {/* phones: the rows stack (title, then the decision and its numbers), no sideways scroll */}
          <ul className="flex flex-col xl:hidden">
            {rows.map((e) => {
              const b = budgetValues(e.budget);
              const lone = folded.get(e.id);
              return (
                <li key={e.id} title={idsOf(e)} className="border-t border-divider">
                  <Link href={href(e)} className="flex items-center gap-3 py-3 hover:bg-white/[0.03]">
                    <div className="min-w-0 flex-1 text-[15px] leading-[22px]">
                      <EventName ev={e} corpus={s.corpus} />
                      <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-ink-2">
                        <DecisionCell ev={e} />
                        {lone && <FoldedNote ev={lone} href={href(lone)} />}
                        {b?.decide_to_cmd_us != null && <span>decision → command <span className="text-ink">{fmtUs(b.decide_to_cmd_us)}</span></span>}
                        {finalLevel(e) > 0 && (allSafeBy(e).rel !== undefined ? <span>all safe by <span className="text-ink"><SafeCell ev={e} /></span></span> : <span className="text-ink"><SafeCell ev={e} /></span>)}
                      </p>
                      <p className="text-[14px] leading-5 text-ink-2">replayed <span className="whitespace-nowrap">{fmtStarted(e.started_at) || "–"}</span></p>
                    </div>
                    <CaretRightIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-2" aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
          {/* the Event column is capped (≈480 px at 1440) so the data columns read beside it; the Decision column, which
              says why a close took no action, takes the rest (UI review 5, #28; ruling 11) */}
          <table className="hidden w-full table-fixed border-collapse text-[16px] leading-[22px] xl:table">
            <caption className="sr-only">Closed events, newest first. M is the catalogue magnitude. A lone-trigger close the vote ignored is folded into the event that followed it in the same replay, and linked from it.</caption>
            <colgroup>
              <col className="w-[320px] min-[1400px]:w-[480px]" />
              <col />
              <col className="w-[168px]" />
              <col className="w-[120px]" />
              <col className="w-[184px]" />
              <col className="w-10" />
            </colgroup>
            <thead>
              <tr className="text-left">
                {HEAD.map((h, i) => (
                  <th key={i} scope="col" className={`h-9 px-2.5 pb-2 align-bottom text-[14px] font-medium leading-5 text-ink-2 ${i === 2 || i === 3 ? "text-right" : ""}`}>
                    {h || <span className="sr-only">Open</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const b = budgetValues(e.budget);
                const lone = folded.get(e.id);
                return (
                  <tr key={e.id} title={idsOf(e)} className="cursor-pointer border-t border-divider hover:bg-white/[0.04] focus-within:bg-white/[0.04]" onClick={() => router.push(href(e))}>
                    <td className="h-[48px] py-2 pl-2.5 pr-2.5">
                      <Link href={href(e)} className="block min-w-0 rounded-control" onClick={(ev) => ev.stopPropagation()}>
                        <EventName ev={e} corpus={s.corpus} />
                      </Link>
                    </td>
                    <td className="px-2.5">
                      <span className="flex flex-wrap items-baseline gap-x-3"><DecisionCell ev={e} />{lone && <FoldedNote ev={lone} href={href(lone)} />}</span>
                    </td>
                    <td className={`px-2.5 text-right ${b?.decide_to_cmd_us != null ? "text-ink" : "text-ink-2"}`}>{b?.decide_to_cmd_us != null ? fmtUs(b.decide_to_cmd_us) : "–"}</td>
                    <td className="px-2.5 text-right text-ink"><SafeCell ev={e} /></td>
                    <td className="whitespace-nowrap px-2.5 text-ink-2">{fmtStarted(e.started_at) || "–"}</td>
                    <td className="pr-2.5 text-right"><CaretRightIcon size={14} weight={iconWeight(14)} className="inline text-ink-2" aria-hidden /></td>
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
