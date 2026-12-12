"use client";
// Validation. Primary action: Run validation (the whole set or one class). QNX runs only: before a real run exists
// this is the empty state; dev-fixture runs show only while the dev fake target is connected, labelled as such.
import { useEffect, useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDownIcon, CheckIcon, CircleNotchIcon, PlayIcon, StopIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { isDevFixture, phaseOf } from "@/lib/derive";
import { CLASSES, classesLabel, etaMs, fmtDuration, fmtWhen, rowsOf, setDurationMs } from "@/lib/validation";
import { shortHash } from "@/lib/settings";
import type { CorpusEvent, SetEventView, ValidationRunView } from "@/lib/types";
import { ValidationSummary, type PlannedCounts } from "../ValidationSummary";
import { FirstRun } from "../EmptyTarget";
import { ConfirmBar, ConfirmButton, usePopoverPadding } from "../Confirm";
import { ValidationTable } from "../ValidationTable";
import { WarningByDistance } from "../WarningByDistance";
import { Button, Loading, Panel, Skel } from "../ui";
import { StatusIcon, iconWeight } from "../Status";

export const SET_ID = "validation";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** The validation set (what a run replays); falls back to the corpus manifest when the bridge can't serve it. */
function useValidationSet(corpus: CorpusEvent[]): SetEventView[] | undefined {
  const { store } = useConsoleStore();
  const [set, setSet] = useState<SetEventView[] | undefined>();
  useEffect(() => {
    let live = true;
    void store.getJson<{ events: SetEventView[] }>(`/api/sets/${SET_ID}`).then((r) => {
      if (live && r.ok && Array.isArray(r.data?.events)) setSet(r.data.events.filter((e) => e && typeof e.id === "string"));
    });
    return () => {
      live = false;
    };
  }, [store]);
  return useMemo(
    () => set ?? (corpus.length ? corpus.filter((c) => c.expected && c.class).map((c) => ({ id: c.id, expected: c.expected!, class: c.class })) : undefined),
    [set, corpus],
  );
}

export function ValidationScreen() {
  const s = useConsole();
  const { store } = useConsoleStore();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const runs = useMemo(() => s.runs.filter((r) => !!r.dev_fixture === (s.hello ? dev : false)), [s.runs, s.hello, dev]);
  const [selId, setSelId] = useState<string | null>(null);
  const run = runs.find((r) => r.id === selId) ?? runs[0];
  const running = runs.find((r) => r.status === "running") ?? s.runs.find((r) => r.status === "running");
  const set = useValidationSet(s.corpus);
  const now = useNow(run?.status === "running");
  const rows = useMemo(() => (run ? rowsOf(run, set, s.corpus) : []), [run, set, s.corpus]);
  // the run's events by label, from the set (a stopped or failed run never reached some of them)
  const planned = useMemo((): PlannedCounts | undefined => {
    if (!run || !set) return undefined;
    const evs = set.filter((e) => !run.classes || (e.class !== undefined && run.classes.includes(e.class)));
    if (evs.length !== run.planned) return undefined;
    return { total: evs.length, stop: evs.filter((e) => e.expected === "stop").length, noStop: evs.filter((e) => e.expected === "no_stop").length };
  }, [run, set]);

  const blocked =
    phase !== "live"
      ? "Connect the QNX target to run validation."
      : running
        ? "A validation run is in progress."
        : s.live?.phase === "running"
          ? "A replay is running. Start the run when it ends."
          : undefined;

  const start = async (classes: string[]) => {
    const all = classes.length === CLASSES.length;
    const r = await store.command("validate", all ? [SET_ID] : [SET_ID, classes]);
    if (r.ok && r.run_id) setSelId(r.run_id);
    return r;
  };

  const runButton = <RunValidation set={set} corpus={s.corpus} blocked={blocked} onStart={start} />;
  const loading = phase === "loading" || (s.bridge === "open" && !s.runsLoaded);
  const bridgeDown = s.bridge !== "open" && !s.runsLoaded;

  return (
    <div className="flex flex-col gap-4">
      <div data-seeded-slot className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="text-title font-medium text-ink">Validation</h1>
          <p className="text-body text-ink-2">
            {dev ? "Dev fixture · runs against the fake target, not QNX." : "Every recorded event replayed on the QNX target at real speed, scored against its label."}
          </p>
        </div>
        {runs.length > 0 && (
          <div className="flex w-full min-w-0 items-center gap-2 sm:ml-auto sm:w-auto">
            <RunSelect runs={runs} selected={run} onSelect={setSelId} />
            {runButton}
          </div>
        )}
      </div>

      {loading ? (
        <ValidationSkeleton />
      ) : phase === "first-run" && runs.length === 0 ? (
        <FirstRun what="Validation runs replay the recorded set on the target, so they start once it is connected." />
      ) : bridgeDown ? (
        <Panel title="Validation runs">
          <p className="text-em text-ink">The bridge is not reachable.</p>
          <p className="mt-1 text-body text-ink-2">
            Runs are stored by the bridge on this machine. Start it with <code className="font-mono text-ink">pnpm bridge</code>; the console reconnects on its own.
          </p>
        </Panel>
      ) : s.runsError && runs.length === 0 ? (
        <LoadError error={s.runsError} onRetry={() => store.retryHistory()} />
      ) : !run ? (
        <EmptyRuns set={set} corpus={s.corpus} button={runButton} dev={dev} />
      ) : (
        <>
          {s.runsError && <LoadError error={s.runsError} onRetry={() => store.retryHistory()} />}
          {run.status === "running" && <Progress run={run} rows={rows} now={now} onStop={() => store.command("stop")} canStop={phase === "live"} />}
          {run.status === "error" && (
            <div role="alert" className="flex items-start gap-2 rounded-panel border border-serious/50 bg-serious/16 px-4 py-3 text-body text-ink">
              <WarningOctagonIcon size={16} weight={iconWeight(16)} className="mt-px shrink-0 text-serious" aria-hidden />
              <p>
                This run stopped after <span className="font-mono">{run.results.length}</span> of <span className="font-mono">{run.planned}</span> events: {run.error ?? "unknown error"}. The results it got are below; start a new run to score the rest.
              </p>
            </div>
          )}
          <ValidationSummary run={run} planned={planned} dev={!!run.dev_fixture} />
          <p className="text-body text-ink-2">
            <span className="font-mono">{run.id}</span> · settings <span className="font-mono">{shortHash(run.settings_hash)}</span> · {fmtWhen(run.started_at)}
            {run.finished_at ? <> → {fmtWhen(run.finished_at).slice(11)}</> : null} · <span className="font-mono">{run.planned}</span> events, {classesLabel(run.classes)}
          </p>
          <Panel title="Warning time by distance" titleId="warn-title" meta={<span data-seeded-slot className="flex flex-wrap items-center gap-2">stop-labelled events this run stopped</span>}>
            <WarningByDistance run={run} corpus={s.corpus} titleId="warn-title" />
          </Panel>
          <Panel title="Per event" meta={<span>Rows with › open their event review</span>}>
            <ValidationTable rows={rows} stale={phase === "stale"} />
          </Panel>
        </>
      )}
    </div>
  );
}

function Progress({ run, rows, now, onStop, canStop }: { run: ValidationRunView; rows: ReturnType<typeof rowsOf>; now: number; onStop: () => Promise<{ ok: boolean }>; canStop: boolean }) {
  const n = run.results.length;
  const pct = run.planned > 0 ? Math.min(100, (n / run.planned) * 100) : 0;
  const eta = etaMs(run, rows, now);
  const [stopping, setStopping] = useState(false);
  return (
    <section data-testid="validation-progress" aria-label="Validation in progress" className="rounded-panel border border-hairline bg-raised px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="flex items-center gap-2 text-em font-medium text-ink">
          <CircleNotchIcon size={16} weight={iconWeight(16)} className="shrink-0 text-ink-2" aria-hidden />
          <span>
            <span className="font-mono">{n}</span> of <span className="font-mono">{run.planned}</span> · about <span className="font-mono">{fmtDuration(eta)}</span> left
          </span>
        </p>
        {run.current && (
          <p className="min-w-0 text-body text-ink-2">
            replaying <span className="font-mono text-ink">{run.current}</span>
          </p>
        )}
        <span className="sm:ml-auto">
          <ConfirmButton
            testId="stop-run"
            disabled={!canStop || stopping}
            question="Stop the run?"
            consequence="The event in progress is left unscored; assets that took a command stay in their safe state until reset on the target."
            confirmLabel="Stop run"
            onConfirm={async () => {
              setStopping(true);
              const r = await onStop();
              if (!r.ok) setStopping(false);
            }}
          >
            <StopIcon size={14} weight={iconWeight(14)} aria-hidden />
            {stopping ? "Stopping…" : "Stop run"}
          </ConfirmButton>
        </span>
      </div>
      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-white/[0.08]" role="progressbar" aria-valuemin={0} aria-valuemax={run.planned} aria-valuenow={n} aria-label="Events scored">
        <div className="h-full rounded-full bg-ink transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-2 text-body text-ink-2">
        Each recording replays at real speed (150 s). The run continues if you leave this screen. Stop run ends it now: the event in progress is left unscored.
      </p>
    </section>
  );
}

function EmptyRuns({ set, corpus, button, dev }: { set?: SetEventView[]; corpus: CorpusEvent[]; button: React.ReactNode; dev: boolean }) {
  const n = set?.length;
  return (
    <section data-testid="validation-empty" aria-labelledby="vempty" className="max-w-[720px] rounded-panel border border-hairline bg-panel p-6">
      <h2 id="vempty" className="text-title font-medium text-ink">No validation run yet</h2>
      <p className="mt-2 max-w-[62ch] text-em text-ink-2">
        A run replays each recorded event on the {dev ? "dev fake target" : "QNX target"} at real speed and scores the decision against its label: stop or no stop.
        {n ? (
          <>
            {" "}Each recording is 150 s, so the full set of <span className="font-mono text-ink">{n}</span> events takes about{" "}
            <span className="font-mono text-ink">{fmtDuration(setDurationMs(set!, corpus))}</span>; one class is shorter.
          </>
        ) : (
          " Each recording is 150 s, so a full run takes hours; one class is shorter."
        )}
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-3">{button}</div>
    </section>
  );
}

function RunValidation({ set, corpus, blocked, onStart }: { set?: SetEventView[]; corpus: CorpusEvent[]; blocked?: string; onStart: (classes: string[]) => Promise<{ ok: boolean; status: number; error?: string; detail?: string }> }) {
  const [open, setOpen] = useState(false);
  const padding = usePopoverPadding();
  const [picked, setPicked] = useState<string[]>(CLASSES.map((c) => c.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = (id: string) => set?.filter((e) => e.class === id).length;
  const chosen = set?.filter((e) => e.class !== undefined && picked.includes(e.class)) ?? [];
  const toggle = (id: string) => {
    setArmed(false);
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };
  // M3: Start run only arms the run; the confirm step starts it
  const [armed, setArmed] = useState(false);
  const go = async () => {
    setArmed(false);
    setBusy(true);
    setError(null);
    const r = await onStart(picked);
    setBusy(false);
    if (r.ok) setOpen(false);
    else setError(r.error === "E_BUSY" ? "A validation run is already in progress." : r.status === 503 || r.status === 0 ? "The QNX target is not connected." : `The bridge refused the run (${r.detail ?? r.error ?? `HTTP ${r.status}`}).`);
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <Popover.Root open={open} onOpenChange={(o) => { if (!blocked) setOpen(o); if (!o) setArmed(false); }}>
        <Popover.Trigger asChild>
          <Button variant="primary" disabled={!!blocked} aria-describedby={blocked ? "run-blocked" : undefined}>
            <PlayIcon size={14} weight={iconWeight(14)} aria-hidden />
            Run validation
            <CaretDownIcon size={12} weight={iconWeight(12)} aria-hidden />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          {/* N9/M20: anchored to the button's start edge and kept clear of the 72 px rail */}
          <Popover.Content align="start" sideOffset={8} avoidCollisions collisionPadding={padding} aria-labelledby="classes-title" className="z-50 w-[min(400px,calc(100vw-24px))] rounded-panel border border-control-border bg-raised p-4">
            <p id="classes-title" className="label-micro">Classes to replay</p>
            <ul className="mt-2 flex flex-col">
              {CLASSES.map((c) => {
                const on = picked.includes(c.id);
                return (
                  <li key={c.id}>
                    <label className="flex cursor-pointer items-start gap-3 rounded-control px-1 py-2 hover:bg-white/5">
                      <input type="checkbox" checked={on} onChange={() => toggle(c.id)} className="peer sr-only" />
                      <span aria-hidden className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-[4px] border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ink ${on ? "border-ink bg-ink text-page" : "border-control-border"}`}>
                        {on && <CheckIcon size={11} weight="bold" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline justify-between gap-2 text-body text-ink">
                          {c.label}
                          <span className="font-mono text-ink-2">{count(c.id) ?? "–"}</span>
                        </span>
                        <span className="block text-body text-ink-2">{c.hint}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-divider pt-3">
              <p className="text-body text-ink-2">
                <span className="font-mono text-ink">{chosen.length}</span> events · about <span className="font-mono text-ink">{fmtDuration(setDurationMs(chosen, corpus))}</span>
              </p>
              {!armed && (
                <Button variant="primary" onClick={() => setArmed(true)} disabled={busy || picked.length === 0}>
                  {busy && <CircleNotchIcon size={14} weight={iconWeight(14)} aria-hidden />}
                  Start run
                </Button>
              )}
            </div>
            {armed && (
              <div className="mt-3 rounded-control border border-control-border px-3 py-2.5">
                <ConfirmBar
                  testId="run-confirm"
                  question={<>Replay <span className="font-mono">{chosen.length}</span> recorded {chosen.length === 1 ? "event" : "events"} on the target, one after another?</>}
                  consequence={
                    <>
                      <span className="font-mono">{chosen.length}</span> {chosen.length === 1 ? "event" : "events"} · about <span className="font-mono">{fmtDuration(setDurationMs(chosen, corpus))}</span> · each stop is commanded to every asset; Line shows REPLAY during the run.
                    </>
                  }
                  verb="Start run"
                  busy={busy}
                  onConfirm={go}
                  onCancel={() => setArmed(false)}
                />
              </div>
            )}
            {error && (
              <p role="alert" className="mt-2 flex items-start gap-1.5 text-body text-ink">
                <WarningOctagonIcon size={14} weight={iconWeight(14)} className="mt-0.5 shrink-0 text-serious" aria-hidden />
                {error}
              </p>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {blocked && (
        <p id="run-blocked" className="text-body text-ink-2">
          {blocked}
        </p>
      )}
    </div>
  );
}

function RunSelect({ runs, selected, onSelect }: { runs: ValidationRunView[]; selected?: ValidationRunView; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button className="min-w-0 flex-1 shrink! justify-between sm:flex-none">
          <span className="min-w-0 max-w-64 truncate">
            <span className="sr-only">Select run: </span>
            {selected ? (
              <>
                <span className="font-mono">{fmtWhen(selected.started_at)}</span>
                <span className="text-ink-2"> · {shortHash(selected.settings_hash).slice(0, 8)}</span>
              </>
            ) : (
              "Select run"
            )}
          </span>
          <CaretDownIcon size={12} weight={iconWeight(12)} aria-hidden />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={8} collisionPadding={{ top: 72, bottom: 72, left: 12, right: 12 }} aria-label="Validation runs" className="z-50 max-h-[380px] w-[min(440px,calc(100vw-24px))] overflow-y-auto rounded-panel border border-control-border bg-raised py-1">
          {/* a plain list of buttons (no listbox semantics to fake): the chosen run is aria-current */}
          <ul aria-label="Validation runs, newest first">
            {runs.map((r) => {
              const sel = r.id === selected?.id;
              const kind = r.status === "error" ? "fault" : "normal";
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    aria-current={sel ? "true" : undefined}
                    onClick={() => {
                      onSelect(r.id);
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-3 border-l-2 border-transparent py-2 pl-3.5 pr-4 text-left hover:border-ink focus-visible:border-ink focus-visible:outline-offset-[-2px]"
                  >
                    <span className="grid w-3.5 shrink-0 place-items-center text-ink" aria-hidden>
                      {sel && <CheckIcon size={14} weight={iconWeight(14)} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body text-ink">
                        <span className="font-mono">{fmtWhen(r.started_at)}</span>
                        <span className="text-ink-2"> · {classesLabel(r.classes)}</span>
                      </p>
                      <p className="truncate font-mono text-[12px] leading-4 text-ink-2">
                        settings {shortHash(r.settings_hash)} · {r.results.length}/{r.planned}
                      </p>
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5 text-body text-ink-2">
                      {r.status === "running" ? (
                        <>
                          <CircleNotchIcon size={12} weight={iconWeight(12)} aria-hidden /> running
                        </>
                      ) : (
                        <>
                          <StatusIcon kind={kind} size={12} />
                          <span className="font-mono">
                            {r.summary.correct_stops + r.summary.correct_no_stops}/{r.summary.total}
                          </span>
                        </>
                      )}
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

function LoadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-serious/50 bg-serious/16 px-4 py-3">
      <WarningOctagonIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
      <p className="min-w-0 flex-1 text-body text-ink">
        Couldn’t load validation runs from the bridge <span className="font-mono text-ink-2">({error})</span>.
      </p>
      <Button size="sm" className="border-ink-3!" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function ValidationSkeleton() {
  return (
    <Loading label="Loading validation runs" title="Validation" className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-px sm:grid-cols-3 xl:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skel key={i} className="h-[92px]" />
        ))}
      </div>
      <Skel className="h-4 w-80" />
      <div className="rounded-panel border border-hairline bg-panel p-4">
        <Skel className="h-7 w-96" />
        <div className="mt-3 flex flex-col gap-1">
          {Array.from({ length: 10 }, (_, i) => (
            <Skel key={i} className="h-8" />
          ))}
        </div>
      </div>
    </Loading>
  );
}
