"use client";
// Timing budget (event detail). Primary action: Export timing (CSV).
// Licence rule: our own software's timings only; never a comparison with another OS.
import { useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDownIcon, CheckIcon } from "@/components/Glyphs";
import Link from "next/link";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { corpusTitle, isDevFixture, phaseOf } from "@/lib/derive";
import { budgetValues } from "@/lib/budget";
import { d2cSamples, d2cStats, timingCsv } from "@/lib/timing";
import { fmtClock, fmtMicros, nsToMs } from "@/lib/format";
import type { CorpusEvent, StoredEvent } from "@/lib/types";
import { BudgetBar } from "../BudgetBar";
import { Distribution } from "../Distribution";
import { PriorityMap } from "../PriorityMap";
import { Button, Loading, Panel, Skel } from "../ui";
import { FirstRun } from "../EmptyTarget";
import { StatusIcon, iconWeight } from "../Status";
import { usePopoverPadding } from "../Confirm";

export const LICENCE_COPY = "Measured on our software in QEMU. No comparison with other operating systems.";
/** Dev-fixture data is synthetic: never label it as measured. */
export const FIXTURE_COPY = "Dev fixture · synthetic timings from a recorded file, not measured on QNX.";

function startedMs(e: StoredEvent): number | undefined {
  const v = e.started_at;
  if (typeof v === "string" && /^\d{16,}$/.test(v)) return nsToMs(v);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? (n > 1e15 ? nsToMs(String(Math.round(n))) : n) : undefined;
}

function eventTitle(e: StoredEvent, corpus: CorpusEvent[]): string {
  return corpusTitle(e.corpus_id, corpus)?.title ?? e.corpus_id ?? e.id;
}

/**
 * A title whose " · " parts never break inside (review 5 #31: "2019-07- / 06" on a phone): each short part is kept on
 * one line, and the line may break only at a separator, with the separator left at the end of the line.
 */
function NoBreakParts({ text }: { text: string }) {
  const parts = text.split(" · ");
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          <span className={p.length <= 28 ? "whitespace-nowrap" : undefined}>{p}</span>
          {i < parts.length - 1 && " · "}
        </span>
      ))}
    </>
  );
}

function fmtWhen(e: StoredEvent): string {
  const ms = startedMs(e);
  if (!ms) return "";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function TimingScreen() {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  // dev-fixture events never mix with real ones: show the set that matches the connected source
  const events = useMemo(
    () => s.events.filter((e) => !!e.dev_fixture === (s.hello ? dev : false) && budgetValues(e.budget)),
    [s.events, s.hello, dev],
  );
  const [selId, setSelId] = useState<string | null>(null);
  const sel = events.find((e) => e.id === selId) ?? events[0];
  const samples = useMemo(() => d2cSamples(events), [events]);
  const stats = d2cStats(samples);
  const processes = Object.values(s.processes);

  const exportCsv = () => {
    const blob = new Blob([timingCsv(events)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `quakestop-timing-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}${dev ? "-dev-fixture" : ""}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const loading = phase === "loading" || (s.bridge === "open" && !s.eventsLoaded);
  const bridgeDown = s.bridge !== "open" && !s.eventsLoaded;
  // M28: a history error belongs to the Budget panel; the priority map is live data and stays as it is
  const loadError = s.eventsError && (
    // v2: no tinted slab; the fault glyph and the words carry it, the retry sits beside them
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <StatusIcon kind="fault" size={16} />
      <p className="min-w-0 flex-1 text-[15px] leading-[22px] text-ink">
        Couldn’t load timings from the bridge <span className="text-ink-2">({s.eventsError})</span>.
        {s.events.length > 0 && <span className="text-ink-2"> Showing what was loaded before.</span>}
      </p>
      <Button size="sm" onClick={() => store.retryHistory()}>
        Try again
      </Button>
    </div>
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-[26px] font-semibold leading-8 tracking-[-0.01em] text-ink md:text-[28px] md:leading-[34px]">Timing</h1>
          <p data-testid="timing-subtitle" className="text-[15px] leading-[22px] text-ink-2">{dev ? FIXTURE_COPY : LICENCE_COPY}</p>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:ml-auto sm:w-auto">
          {events.length > 0 && <EventSelect events={events} corpus={s.corpus} selected={sel} onSelect={setSelId} />}
          <Button variant="primary" onClick={exportCsv} disabled={events.length === 0}>
            Export timing (CSV)
          </Button>
        </div>
      </div>

      {loading ? (
        <TimingSkeleton />
      ) : phase === "first-run" && events.length === 0 ? (
        <FirstRun what="Timings appear once the target has closed an event." />
      ) : bridgeDown ? (
        <Panel title="Timing budget">
          <p className="text-em text-ink">The bridge is not reachable.</p>
          <p className="mt-1 text-[15px] leading-[22px] text-ink-2">
            Timings are stored by the bridge on this machine. Start it with <code className="font-mono text-ink">pnpm bridge</code>; the console reconnects on its own.
          </p>
        </Panel>
      ) : (
        <>
          <Panel
            title={sel ? <><span className="whitespace-nowrap">Budget ·</span> <NoBreakParts text={eventTitle(sel, s.corpus)} /></> : "Budget"}
            // corpus IDs stay out of the visible meta (taste test 5 #4, review 5 #35): the ID is the hover title
            meta={sel ? <span data-testid="budget-when" className="whitespace-nowrap" title={sel.corpus_id ?? sel.id}>{fmtWhen(sel)}</span> : undefined}
          >
            {loadError && <div className={sel ? "mb-4" : ""}>{loadError}</div>}
            {sel ? (
              <BudgetBar budget={budgetValues(sel.budget)} size="lg" source={sel.dev_fixture ? "dev-fixture" : "qnx"} />
            ) : loadError ? null : (
              <div className="py-2">
                <p className="text-em text-ink">No closed events yet.</p>
                <p className="mt-1 text-[15px] leading-[22px] text-ink-2">
                  Replay a recorded earthquake on the <Link href="/line" className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">Line</Link> screen; its budget lands here when the event closes.
                </p>
              </div>
            )}
          </Panel>

          {/* two sections on the one surface, each opened by its rule; the across-runs numbers are a sentence-sized
              ledger, not a second hero: the screen's one big number is the selected event's decision → command above */}
          <div className="grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Panel title="Decision → command across runs" meta={<span>{stats.n} samples · {stats.events} {stats.events === 1 ? "event" : "events"}</span>}>
              <dl className="mb-3 flex flex-wrap gap-x-8 gap-y-1">
                {(stats.n >= 100
                  ? ([["Median", stats.median], ["p99", stats.p99], ["Worst", stats.worst]] as const)
                  : ([["Median", stats.median], [`Max of ${stats.n}`, stats.worst]] as const)
                ).map(([k, v]) => (
                  <div key={k} className="flex items-baseline gap-2">
                    <dt className="text-[15px] text-ink-2" data-testid={`stat-${k.split(" ")[0].toLowerCase()}`}>{k}</dt>
                    <dd className="text-[20px] font-semibold leading-7 text-ink">{fmtMicros(v)}</dd>
                  </div>
                ))}
              </dl>
              <Distribution samples={samples} selected={sel?.id} median={stats.median} p99={stats.p99} worst={stats.worst} />
              <p className="mt-2 text-[14px] leading-5 text-ink-2">
                From the decision in <span className="font-mono text-ink">detector</span> to the command pulse received by each asset controller.
                {stats.n < 100 && stats.n > 0 && <> p99 appears from 100 samples.</>}
              </p>
            </Panel>
            <Panel title="QNX priority map" meta="scheduling priority, from statusd process lines" stamp={phase === "stale" ? <>Last known {fmtClock(s.lastDataAt)}</> : undefined}>
              <PriorityMap processes={processes} procs={config.procs} stale={phase === "stale"} />
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}

function EventSelect({ events, corpus, selected, onSelect }: { events: StoredEvent[]; corpus: CorpusEvent[]; selected?: StoredEvent; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const padding = usePopoverPadding();
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button aria-label={`Select event: ${selected ? eventTitle(selected, corpus) : "none"}`} className="min-w-0 flex-1 shrink! justify-between sm:flex-none">
          <span className="min-w-0 max-w-96 truncate">{selected ? eventTitle(selected, corpus) : "Select event"}</span>
          <CaretDownIcon size={12} weight={iconWeight(12)} aria-hidden />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} avoidCollisions collisionPadding={padding} aria-label="Closed events" className="z-50 max-h-[360px] w-[min(440px,calc(100vw-24px))] overflow-y-auto rounded-panel border border-control-border bg-raised py-1">
          {/* a plain list of buttons: the chosen event is aria-current (no interactive element inside role=option) */}
          <ul aria-label="Closed events, newest first">
            {events.map((e) => {
              const b = budgetValues(e.budget);
              const sel = e.id === selected?.id;
              return (
                <li key={e.id}>
                  <button
                    type="button"
                    aria-current={sel ? "true" : undefined}
                    onClick={() => {
                      onSelect(e.id);
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-3 py-2 pl-3.5 pr-4 text-left hover:bg-white/5 focus-visible:bg-white/5 focus-visible:outline-offset-[-2px]"
                  >
                    <span className="grid w-3.5 shrink-0 place-items-center text-ink" aria-hidden>
                      {sel && <CheckIcon size={14} weight={iconWeight(14)} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[15px] text-ink">{eventTitle(e, corpus)}</p>
                      <p className="truncate text-micro text-ink-2">{fmtWhen(e)} · <span className="font-mono">{e.corpus_id ?? e.id}</span></p>
                    </div>
                    <span className="shrink-0 text-right text-body text-ink-2">
                      worst <span className="text-ink">{b ? fmtMicros(b.decide_to_cmd_us) : "–"}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function TimingSkeleton() {
  return (
    <Loading label="Loading timings" title="Timing" className="flex flex-col gap-6">
      <Skel className="h-[420px]" />
      <div className="grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-[3fr_2fr]">
        <Skel className="h-[340px]" />
        <Skel className="h-[340px]" />
      </div>
    </Loading>
  );
}
