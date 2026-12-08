"use client";
// Timing budget (event detail). Primary action: Export timing (CSV).
// Licence rule: our own software's timings only; never a comparison with another OS.
import { useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDownIcon, CheckIcon, DownloadSimpleIcon, WarningIcon } from "@phosphor-icons/react";
import Link from "next/link";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { isDevFixture, phaseOf } from "@/lib/derive";
import { budgetValues } from "@/lib/budget";
import { d2cSamples, d2cStats, timingCsv } from "@/lib/timing";
import { fmtUs, nsToMs } from "@/lib/format";
import type { StoredEvent } from "@/lib/types";
import { BudgetBar } from "../BudgetBar";
import { Distribution } from "../Distribution";
import { PriorityMap } from "../PriorityMap";
import { Button, Panel, Skel } from "../ui";
import { iconWeight } from "../Status";

export const LICENCE_COPY = "Measured on our software in QEMU. No comparison with other operating systems.";
/** Dev-fixture data is synthetic: never label it as measured. */
export const FIXTURE_COPY = "Dev fixture · synthetic timings from a recorded file, not measured on QNX.";

function startedMs(e: StoredEvent): number | undefined {
  const v = e.started_at;
  if (typeof v === "string" && /^\d{16,}$/.test(v)) return nsToMs(v);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? (n > 1e15 ? nsToMs(String(Math.round(n))) : n) : undefined;
}

function eventTitle(e: StoredEvent): string {
  return e.corpus_id ?? e.id;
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
  const { store } = useConsoleStore();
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
  const loadError = s.eventsError && (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-serious/50 bg-serious/16 px-4 py-3">
      <WarningIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
      <p className="min-w-0 flex-1 text-body text-ink">
        Couldn’t load timings from the bridge <span className="font-mono text-ink-2">({s.eventsError})</span>.
        {s.events.length > 0 && <span className="text-ink-2"> Showing what was loaded before.</span>}
      </p>
      <Button size="sm" onClick={() => store.retryHistory()}>
        Try again
      </Button>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="text-title font-medium text-ink">Timing</h1>
          <p data-testid="timing-subtitle" className="text-body text-ink-2">{dev ? FIXTURE_COPY : LICENCE_COPY}</p>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:ml-auto sm:w-auto">
          {events.length > 0 && <EventSelect events={events} selected={sel} onSelect={setSelId} />}
          <Button variant="primary" onClick={exportCsv} disabled={events.length === 0}>
            <DownloadSimpleIcon size={14} weight={iconWeight(14)} aria-hidden />
            Export timing (CSV)
          </Button>
        </div>
      </div>

      {loading ? (
        <TimingSkeleton />
      ) : bridgeDown ? (
        <Panel title="Timing budget">
          <p className="text-em text-ink">The bridge is not reachable.</p>
          <p className="mt-1 text-body text-ink-2">
            Timings are stored by the bridge on this machine. Start it with <code className="font-mono text-ink">pnpm bridge</code>; the console reconnects on its own.
          </p>
        </Panel>
      ) : loadError && s.events.length === 0 ? (
        loadError
      ) : (
        <>
          {loadError}
          <Panel
            title={sel ? <>Budget · <span className="font-mono">{eventTitle(sel)}</span></> : "Budget"}
            meta={sel ? <span className="font-mono">{fmtWhen(sel)}</span> : undefined}
          >
            {sel ? (
              <BudgetBar budget={budgetValues(sel.budget)} size="lg" />
            ) : (
              <div className="py-2">
                <p className="text-em text-ink">No closed events yet.</p>
                <p className="mt-1 text-body text-ink-2">
                  Replay a recorded earthquake on the <Link href="/line" className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">Line</Link> screen; its budget lands here when the event closes.
                </p>
              </div>
            )}
          </Panel>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr]">
            <Panel title="Decision → command across runs" meta={<span><span className="font-mono">{stats.n}</span> samples · <span className="font-mono">{stats.events}</span> {stats.events === 1 ? "event" : "events"}</span>}>
              <dl className="mb-4 grid grid-cols-3 gap-4">
                {([["Median", stats.median], ["p99", stats.p99], ["Worst", stats.worst]] as const).map(([k, v]) => (
                  <div key={k}>
                    <dt className="label-micro">{k}</dt>
                    <dd className="mt-1 font-mono text-hero text-ink">{fmtUs(v)}</dd>
                  </div>
                ))}
              </dl>
              <Distribution samples={samples} selected={sel?.id} median={stats.median} p99={stats.p99} worst={stats.worst} />
              <p className="mt-2 text-body text-ink-3">
                From the decision in <span className="font-mono">detector</span> to the command pulse received by each asset controller. {sel && <>Selected event in white.</>}
              </p>
            </Panel>
            <Panel title="QNX priority map" meta="from statusd process lines">
              <PriorityMap processes={processes} stale={phase === "stale"} />
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}

function EventSelect({ events, selected, onSelect }: { events: StoredEvent[]; selected?: StoredEvent; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button aria-label="Select event" className="min-w-0 flex-1 shrink! justify-between sm:flex-none">
          <span className="min-w-0 max-w-56 truncate font-mono">{selected ? eventTitle(selected) : "Select event"}</span>
          <CaretDownIcon size={12} weight={iconWeight(12)} aria-hidden />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} collisionPadding={12} className="z-50 max-h-[360px] w-[min(400px,calc(100vw-24px))] overflow-y-auto rounded-panel border border-hairline bg-raised py-1">
          <ul role="listbox" aria-label="Closed events">
            {events.map((e) => {
              const b = budgetValues(e.budget);
              return (
                <li key={e.id} role="option" aria-selected={e.id === selected?.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onSelect(e.id);
                      setOpen(false);
                    }}
                    className={`flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-white/5 focus-visible:bg-white/5 ${e.id === selected?.id ? "bg-white/5" : ""}`}
                  >
                    <span className="grid w-3.5 shrink-0 place-items-center text-ink" aria-hidden>
                      {e.id === selected?.id && <CheckIcon size={14} weight={iconWeight(14)} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-body text-ink">{eventTitle(e)}</p>
                      <p className="truncate font-mono text-micro text-ink-3">{fmtWhen(e)} · {e.id}</p>
                    </div>
                    <span className="shrink-0 font-mono text-body text-ink-2">{b ? fmtUs(b.decide_to_cmd_us) : "–"}</span>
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
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading timings">
      <Skel className="h-[190px] rounded-panel" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr]">
        <Skel className="h-[320px] rounded-panel" />
        <Skel className="h-[320px] rounded-panel" />
      </div>
    </div>
  );
}
