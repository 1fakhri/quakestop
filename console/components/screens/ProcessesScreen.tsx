"use client";
// Processes & drills. Primary action: Run drill. One column (v2): the selected drill first (progress while it runs;
// then its verdict as the section heading, "same decision, same time": the clean baseline vs the drilled replay of the
// same recording), then the supervisor's process table, straight from QNX via statusd, then the drill log.
// At phone width drills are read-only.
import { useEffect, useMemo, useState } from "react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { isDevFixture, phaseOf } from "@/lib/derive";
import { DRILL_LABEL, compareRuns, sortProcs } from "@/lib/drills";
import { DEFAULT_DRILL_DURATION_S, DEFAULT_DRILL_EVENT, type ProcsInfo } from "@/lib/procs";
import { fmtClock, fmtLocalFull } from "@/lib/format";
import { fmtWhen } from "@/lib/validation";
import type { DrillView, StoredEvent } from "@/lib/types";
import { ProcessTable } from "../ProcessTable";
import { SameDecisionCompare } from "../SameDecisionCompare";
import { DrillLog, DrillPicker, DrillProgress, FaultList } from "../DrillPanel";
import { FirstRun } from "../EmptyTarget";
import { Loading, Panel, Skel } from "../ui";

/** statusd sends the process table right after hello; until then (at most this long) the table shows a skeleton */
const TABLE_WAIT_MS = 5000;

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

/** An event record: from the console's list when it has it, else GET /api/events/:id. */
function useEventRecord(id: string | undefined) {
  const s = useConsole();
  const { store } = useConsoleStore();
  const inStore = id ? s.events.find((e) => e.id === id) : undefined;
  const [got, setGot] = useState<{ id: string; ev?: StoredEvent; error?: string }>();
  const need = !!id && !inStore;
  useEffect(() => {
    if (!need || !id) return;
    let live = true;
    void store.getJson<StoredEvent>(`/api/events/${encodeURIComponent(id)}`).then((r) => {
      if (!live) return;
      setGot(r.ok && r.data && r.data.id === id ? { id, ev: r.data } : { id, error: r.ok ? "unexpected response" : r.error });
    });
    return () => {
      live = false;
    };
  }, [need, id, store]);
  const fetched = got?.id === id ? got : undefined;
  return { ev: inStore ?? fetched?.ev, loading: need && !fetched };
}

export function ProcessesScreen({ procs }: { procs: ProcsInfo }) {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  const phase = phaseOf(s);
  const dev = isDevFixture(s);
  const processes = useMemo(() => sortProcs(Object.values(s.processes)), [s.processes]);
  const drills = useMemo(() => s.drills.filter((d) => !!d.dev_fixture === (s.hello ? dev : false)), [s.drills, s.hello, dev]);
  const running = s.drills.find((d) => d.status === "running");
  const [selId, setSelId] = useState<string | null>(null);
  const sel = drills.find((d) => d.id === selId) ?? drills.find((d) => d.status === "running") ?? drills[0];
  const drillEvent = procs.drill_event ?? DEFAULT_DRILL_EVENT;
  const hero = s.corpus.find((c) => c.id === drillEvent);
  // the log's marks: the console's own check where both linked runs are in its event list
  const compare = useMemo(() => {
    const byId = new Map(s.events.map((e) => [e.id, e] as const));
    return (d: DrillView) => {
      const l = d.link && "baseline_id" in d.link ? d.link : undefined;
      const b = l && byId.get(l.baseline_id), r = l && byId.get(l.drilled_id);
      return b && r ? compareRuns(b, r) : undefined;
    };
  }, [s.events]);

  const waitingTable = phase === "live" && processes.length === 0 && s.connSince !== undefined;
  const now = useNow(waitingTable);
  const tableLoading = phase === "loading" || (waitingTable && now - (s.connSince ?? 0) < TABLE_WAIT_MS);

  const validating = s.runs.some((r) => r.status === "running");
  const blocked =
    phase === "stale"
      ? `The target is disconnected · drills need a live target (last data ${fmtClock(s.lastDataAt)}).`
      : phase !== "live"
        ? "Connect the QNX target to run a drill."
        : running
          ? "A drill is running."
          : s.replaying || s.live?.phase === "running"
            ? "A replay is running."
            : validating
              ? "A validation run is using the target."
              : undefined;

  const picker = (
    <div className="hidden md:block">
      <DrillPicker blocked={blocked} drillEvent={drillEvent} durationS={procs.drill_duration_s ?? DEFAULT_DRILL_DURATION_S} onRun={(name) => store.command("drill", [name])} />
    </div>
  );
  const readOnlyNote = <p className="text-[15px] text-ink-2 md:hidden">Drills run from the laptop console. This view is read-only.</p>;

  const header = (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-8 tracking-[-0.01em] text-ink md:text-[28px] md:leading-[34px]">Processes & drills</h1>
        <p className="text-[15px] leading-[22px] text-ink-2">
          {dev
            ? "Dev fixture · the process table and drills come from the fake target, not QNX."
            : "Straight from QNX: the supervisor’s process table, and the fault drills it runs and judges on the target."}
        </p>
      </div>
      {drills.length > 0 && <div className="sm:ml-auto">{picker}</div>}
    </div>
  );

  if (phase === "loading") return <ProcessesSkeleton />;
  if (phase === "first-run") {
    return (
      <div className="flex flex-col gap-4">
        {header}
        <FirstRun />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {header}
      {/* one column (taste test 2, ruling 6): the latest drill across the top, the process table full width under it */}
      {!s.drillsLoaded ? (
        <Panel title="Drills">
          <div role="status" aria-busy="true" aria-label="Loading drills" className="flex flex-col gap-2">
            <Skel className="h-8 w-1/3" />
            <Skel className="h-24 w-full" />
          </div>
        </Panel>
      ) : !sel ? (
        <EmptyDrills drillEvent={drillEvent} heroText={hero ? [hero.mag !== undefined ? `M${hero.mag.toFixed(1)}` : "", hero.site ?? "", hero.origin_time?.slice(0, 4) ?? ""].filter(Boolean).join(" · ") : undefined} picker={picker} readOnlyNote={readOnlyNote} dev={dev} error={s.drillsError} />
      ) : (
        <SelectedDrill drill={sel} latest={sel.id === drills[0]?.id} nowT={s.state?.t} onStop={() => void store.command("stop")} readOnlyNote={readOnlyNote} />
      )}

      <Panel
        title="Processes"
        stamp={phase === "stale" ? <>Last known {fmtClock(s.lastDataAt)}</> : undefined}
        meta={
          phase === "stale" ? undefined : processes.length > 0 ? (
            <span>
              {processes.length} processes from the supervisor
              {s.lastDataAt !== undefined && <> · <ReportAge at={s.lastDataAt} /></>}
            </span>
          ) : undefined
        }
      >
        <ProcessTable processes={processes} procs={procs} loading={tableLoading} stale={phase === "stale"} assetStates={Object.fromEntries(Object.values(s.assets).map((a) => [a.id, a.state]))} />
        <p data-testid="proc-dot-note" className="mt-3 max-w-[96ch] text-[14px] leading-5 text-ink-2">
          {phase === "stale" ? "Target link down: states are the last the supervisor reported. " : null}
          Roles and restart policy from the shipped <span className="font-mono text-ink">{procs.source}</span>; priorities, PIDs and states are what the target reports. Each state is the supervisor’s last report, sent on every change, not a per-process heartbeat.
        </p>
      </Panel>

      {sel && (
        <Panel title="Drill log" meta={<span>{drills.length} {drills.length === 1 ? "drill" : "drills"} · the supervisor’s verdicts, newest first</span>}>
          <DrillLog drills={drills} selected={sel.id} onSelect={setSelId} compare={compare} />
        </Panel>
      )}
    </div>
  );
}

/**
 * "last report 0.4 s ago": the age of the target's last line, as a number (v2 replaces the 1 Hz heartbeat dot, a
 * looping-motion tell). Ticks on its own so the table does not re-render.
 */
function ReportAge({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  const s = Math.max(0, now - at) / 1000;
  const txt = s < 10 ? `${s.toFixed(1)} s` : s < 120 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
  return <span title="Time since the target’s last line reached the console">last report {txt} ago</span>;
}

function SelectedDrill({ drill: d, latest, nowT, onStop, readOnlyNote }: { drill: DrillView; latest: boolean; nowT?: string; onStop: () => void; readOnlyNote: React.ReactNode }) {
  const link = d.link && "baseline_id" in d.link ? d.link : undefined;
  const base = useEventRecord(d.status === "running" ? undefined : link?.baseline_id);
  const run = useEventRecord(d.status === "running" ? undefined : link?.drilled_id);
  const name = DRILL_LABEL[d.name] ?? d.name;
  const meta = (
    <>
      {latest ? "Latest drill" : "Drill"}: {d.name === "all" ? "all four faults in one replay" : name.toLowerCase()} · <span className="whitespace-nowrap" title={fmtLocalFull(d.started_at ?? d.ended_at)}>{fmtWhen(d.started_at ?? d.ended_at)}</span>
      {d.status !== "running" && <> · target verdict {d.status === "lost" ? "none" : d.status}</>}
    </>
  );
  // the verdict is the section heading (SameDecisionCompare's h2); the section opens with a full-width rule
  return (
    <section aria-label={`${name} drill`} className="flex flex-col gap-4 border-t border-divider pt-4">
      {d.status === "running" ? (
        <>
          <div>
            <h2 className="text-[24px] font-semibold leading-[30px] text-ink">Drill running</h2>
            <p className="text-[15px] leading-[22px] text-ink-2">{meta}</p>
          </div>
          <div className="grid grid-cols-1 gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
            <DrillProgress drill={d} nowT={nowT} onStop={onStop} />
            <FaultList drill={d} />
          </div>
        </>
      ) : (
        <SameDecisionCompare drill={d} base={base.ev} run={run.ev} loading={base.loading || run.loading} meta={meta} aside={<FaultList drill={d} />} />
      )}
      {readOnlyNote}
    </section>
  );
}

function EmptyDrills({ drillEvent, heroText, picker, readOnlyNote, dev, error }: { drillEvent: string; heroText?: string; picker: React.ReactNode; readOnlyNote: React.ReactNode; dev: boolean; error?: string }) {
  return (
    <section data-testid="drills-empty" aria-labelledby="dempty" className="border-t border-divider pt-4">
      <h2 id="dempty" className="text-[24px] font-semibold leading-[30px] text-ink">No drill run yet</h2>
      <p className="mt-2 max-w-[72ch] text-em text-ink-2">
        A drill replays <span className="font-mono text-ink">{drillEvent}</span>
        {heroText ? <> ({heroText})</> : null} on the {dev ? "dev fake target" : "QNX target"} with one fault injected: a CPU hog, a killed forecaster, a flat-lined station or a killed asset controller.
      </p>
      <p className="mt-2 max-w-[72ch] text-[15px] leading-[22px] text-ink-2">
        It runs a clean baseline replay of the same recording first (or reuses a recent one). The supervisor passes the drill when the decision is the same level within ±20 ms of the baseline, every asset reaches its safe state, and every killed process is restarted.
      </p>
      {error && <p className="mt-2 text-[15px] text-ink-2">Couldn’t load earlier drills from the bridge ({error}).</p>}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {picker}
        {readOnlyNote}
      </div>
    </section>
  );
}

function ProcessesSkeleton() {
  return (
    <Loading label="Loading processes and drills" title="Processes & drills" className="flex flex-col gap-6">
      <Skel className="h-[56px] w-[420px] max-w-full" />
      <div className="flex flex-col gap-3 border-t border-divider pt-4">
        <Skel className="h-8 w-1/3" />
        <Skel className="h-[180px] w-full" />
      </div>
      <div className="flex flex-col gap-2 border-t border-divider pt-4">
        {Array.from({ length: 10 }, (_, i) => <Skel key={i} className="h-8 w-full" />)}
      </div>
    </Loading>
  );
}
