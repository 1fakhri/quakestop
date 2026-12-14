"use client";
// Event review (/events/[id]). Primary action: Replay this event. One timeline (EventTimeline), the decision, the
// budget, every command with its safe-state confirmation, process restarts, and the source citation of the
// recording (network, station, FDSN URL, licence) in the header.
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeftIcon, ArrowSquareOutIcon, FlaskIcon, WarningOctagonIcon } from "@/components/Glyphs";
import { CautionDiamond } from "../ValidationTable";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { corpusTitle, isDevFixture, phaseOf } from "@/lib/derive";
import { finalLevel, timelineOf } from "@/lib/review";
import { budgetValues } from "@/lib/budget";
import { KIND_LABEL, LEVEL_LABEL, assetLabel, assetStatus } from "@/lib/status";
import { fmtRel, fmtS, fmtUs } from "@/lib/format";
import { CLASS_LABEL } from "@/lib/validation";
import { NEAR_KM, labelReason, networkOf, noVoteReason, siblingEvents, sparseLead, type NetworkView, type SiblingEvent } from "@/lib/network";
import type { EventWaves, StoredEvent } from "@/lib/types";
import { EventTimeline } from "../EventTimeline";
import { TitleText } from "../TitleText";
import { BudgetBar } from "../BudgetBar";
import { Button, Loading, Panel, Skel } from "../ui";
import { ConfirmButton } from "../Confirm";
import { StatusPill, iconWeight } from "../Status";

type Load<T> = { k: "loading" } | { k: "ok"; data: T } | { k: "notfound" } | { k: "error"; error: string };

const ERR: Record<string, string> = {
  E_BUSY: "The target is busy: a replay or drill is running.",
  E_ARG: "The target does not have this recording.",
  E_CMD: "The target refused the command.",
};

/** "2026-12-10 04:31:07" local, from started_at (unix ms, or ns). */
export function fmtStarted(v: unknown): string {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return "";
  const ms = n > 1e15 ? n / 1e6 : n;
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function EventReviewScreen({ id }: { id: string }) {
  const s = useConsole();
  const { store } = useConsoleStore();
  const router = useRouter();
  const phase = phaseOf(s);
  const inStore = s.events.find((e) => e.id === id);

  const [fetched, setFetched] = useState<Load<StoredEvent>>({ k: "loading" });
  const loadEvent = useCallback(async () => {
    setFetched({ k: "loading" });
    const r = await store.getJson<StoredEvent>(`/api/events/${encodeURIComponent(id)}`);
    if (r.ok) setFetched(r.data && typeof r.data.id === "string" ? { k: "ok", data: r.data } : { k: "error", error: "unexpected response" });
    else setFetched(r.status === 404 ? { k: "notfound" } : { k: "error", error: r.error });
  }, [store, id]);
  const needFetch = !inStore;
  useEffect(() => {
    if (needFetch) void loadEvent();
  }, [needFetch, loadEvent]);

  const ev = inStore ?? (fetched.k === "ok" ? fetched.data : undefined);

  const [waves, setWaves] = useState<Load<EventWaves>>({ k: "loading" });
  const loadWaves = useCallback(async () => {
    setWaves({ k: "loading" });
    const r = await store.getJson<EventWaves>(`/api/events/${encodeURIComponent(id)}/waves`);
    if (r.ok && r.data && Array.isArray(r.data.stations)) setWaves({ k: "ok", data: r.data });
    else setWaves({ k: "error", error: r.ok ? "unexpected response" : r.error });
  }, [store, id]);
  const haveEv = !!ev;
  useEffect(() => {
    if (haveEv) void loadWaves();
  }, [haveEv, loadWaves]);

  if (!ev) {
    if (fetched.k === "notfound") {
      return (
        <Shell>
          <Panel title="Event not found">
            <p className="text-em text-ink">
              The bridge has no event <span className="font-mono">{id}</span>.
            </p>
            <p className="mt-1 text-body text-ink-2">
              It keeps the events statusd reported to it. Pick one from the{" "}
              <Link href="/events" className="text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">event list</Link>.
            </p>
          </Panel>
        </Shell>
      );
    }
    if (fetched.k === "error") {
      return (
        <Shell>
          <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-divider pt-3">
            <WarningOctagonIcon size={16} weight={iconWeight(16)} className="shrink-0 text-serious" aria-hidden />
            <p className="min-w-0 flex-1 text-body text-ink">
              Couldn’t load this event from the bridge <span className="font-mono text-ink-2">({fetched.error})</span>.
            </p>
            <Button size="sm" className="border-ink-3!" onClick={() => void loadEvent()}>
              Try again
            </Button>
          </div>
        </Shell>
      );
    }
    return <ReviewSkeleton />;
  }

  return <Review ev={ev} waves={waves} onRetryWaves={() => void loadWaves()} phase={phase} onReplay={async () => {
    const r = await store.command("replay", [ev.corpus_id!]);
    if (r.ok) router.push("/line");
    return r;
  }} />;
}

/** A closed state as a plain word (history is neutral: no glyph, no colour; M17 and v2). */
function Word({ children, testId, status }: { children: React.ReactNode; testId?: string; status?: string }) {
  return <span data-testid={testId} data-status={status} className="inline-flex min-h-6 items-center text-body font-semibold text-ink">{children}</span>;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <h1 className="sr-only">Event</h1>
      <BackLink />
      {children}
    </div>
  );
}

function BackLink() {
  return (
    <Link href="/events" className="-mb-2 inline-flex w-fit items-center gap-1.5 text-body text-ink-2 hover:text-ink">
      <ArrowLeftIcon size={14} weight={iconWeight(14)} aria-hidden />
      Events
    </Link>
  );
}

function Review({ ev, waves, onRetryWaves, phase, onReplay }: {
  ev: StoredEvent; waves: Load<EventWaves>; onRetryWaves: () => void; phase: ReturnType<typeof phaseOf>;
  onReplay: () => Promise<{ ok: boolean; status: number; error?: string }>;
}) {
  const s = useConsole();
  const w = waves.k === "ok" ? waves.data : null;
  const m = useMemo(() => timelineOf(ev, w), [ev, w]);
  const lvl = finalLevel(ev);
  const dev = ev.dev_fixture === true || isDevFixture(s);
  const assets = s.hello?.assets ?? [];
  const processes = Object.values(s.processes);
  const budget = budgetValues(ev.budget);
  const warning = ev.budget?.warning_s;
  const settings = (s.hello?.settings ?? {}) as Record<string, unknown>;
  const voteK = typeof ev.vote?.k === "number" ? ev.vote.k : typeof settings.vote_k === "number" ? settings.vote_k : 2;
  const windowS = typeof settings.vote_window_s === "number" ? settings.vote_window_s : 3;
  const mmiStop = typeof settings.mmi_stop === "number" ? settings.mmi_stop : 4;
  const net = useMemo(() => networkOf(w, m.picks, voteK), [w, m.picks, voteK]);
  const noVote = !m.decision ? noVoteReason(net, windowS) : undefined;
  const whyLabel = lvl === 0 ? labelReason(w, mmiStop) : undefined;
  const siblings = useMemo(
    () => siblingEvents(ev, s.events, s.corpus.find((c) => c.id === ev.corpus_id)?.duration_s),
    [ev, s.events, s.corpus],
  );

  const [replay, setReplay] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const [armed, setArmed] = useState(false);
  const validating = s.runs.some((r) => r.status === "running");
  const blocked =
    phase !== "live"
      ? "Connect the QNX target to replay."
      : !ev.corpus_id
        ? ev.source === "live" ? "Live event: there is no recording to replay." : "This record names no recording, so it can’t be replayed."
        : s.live?.phase === "running"
          ? "A replay is running."
          : validating
            ? "A validation run is using the target."
            : s.corpusLoaded && s.corpus.length > 0 && !s.corpus.some((c) => c.id === ev.corpus_id)
              ? "This recording is not in the corpus."
              : undefined;
  const doReplay = async () => {
    setReplay({ busy: true });
    const r = await onReplay();
    setReplay(r.ok ? { busy: false } : { busy: false, error: (r.error && ERR[r.error]) ?? (r.status === 503 || r.status === 0 ? "The QNX target is not connected." : `Replay failed (${r.error ?? `HTTP ${r.status}`}).`) });
  };

  // history is neutral (M17): a closed stop is a word, never the live-action red
  const levelPill = lvl === 0 ? <StatusPill testId="event-level" kind="normal" label="No action" /> : <Word testId="event-level" status="history">{lvl === 2 ? "Stop" : "Slow"}</Word>;
  const expected = w?.expected ?? s.corpus.find((c) => c.id === ev.corpus_id)?.expected;
  const title = corpusTitle(ev.corpus_id, s.corpus);
  const mag = w?.mag ?? (typeof ev.mag === "number" ? ev.mag : undefined);
  // N10: the magnitude names its type and catalogue as the manifest states them ("Mw 5.5 · GEOFON")
  const magLabel = title?.magLabel ?? (mag !== undefined ? `M${mag.toFixed(1)}${w?.mag_catalog ? ` · ${w.mag_catalog}` : ""}` : undefined);
  const sub = [
    title?.site && !title.siteInTitle ? `site: ${title.site}` : undefined,
    magLabel,
    w?.origin_time ? `origin ${w.origin_time.slice(0, 19).replace("T", " ")} UTC` : undefined,
    w?.class ? CLASS_LABEL[w.class] ?? w.class : undefined,
  ].filter(Boolean);
  // N21: "replayed" / "live" from the record's own origin field
  const origin = ev.source === "live" ? "live" : ev.source === "replay" || ev.corpus_id ? "replayed" : "recorded";
  const sparse = useMemo(() => (!m.decision ? sparseLead(net, m.origin, w) : undefined), [m.decision, m.origin, net, w]);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <BackLink />
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-[28px] font-semibold leading-[34px] tracking-[-0.01em] text-ink"><TitleText text={title?.title ?? ev.corpus_id ?? (ev.source === "live" ? "Live event" : "Recorded event")} /></h1>
          {/* IDs, dates and date-times never break inside (UI review 5, #31) */}
          <p className="mt-0.5 font-mono text-[14px] leading-5 text-ink-2">
            {ev.corpus_id && <><span className="whitespace-nowrap">{ev.corpus_id} ·</span> </>}
            <span className="whitespace-nowrap">{ev.id}</span>
          </p>
          <p className="mt-1 text-body text-ink-2">
            {sub.map((x, i) => <span key={i}><span className="whitespace-nowrap">{x} ·</span> </span>)}
            <span className="whitespace-nowrap">{origin} {fmtStarted(ev.started_at)}</span>
          </p>
          <div data-seeded-slot className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
            {levelPill}
            {net?.sparse && (
              <span data-testid="sparse-pill" className="inline-flex min-h-6 items-center gap-1.5 text-body font-semibold text-ink">
                <CautionDiamond />
                Sparse network
              </span>
            )}
            {expected && <span data-testid="event-expected" className="text-body text-ink-2">expected: {expected === "stop" ? "stop" : "no stop"}</span>}
            {ev.escalated_by_ai === true && <Word status="history">Escalated by AI</Word>}
            {ev.mode_fallback === true && <Word status="history">On-site fallback</Word>}
            {dev && (
              // per record: a record outlives the connection that produced it
              <span data-testid="record-dev" className="inline-flex min-h-6 items-center gap-1.5 text-body text-ink-2">
                <FlaskIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
                Dev fixture · not from QNX
              </span>
            )}
          </div>
        </div>
        <div className="flex w-full flex-col items-start gap-1 sm:ml-auto sm:w-auto sm:items-end">
          <ConfirmButton
            variant="primary"
            testId="replay-event"
            disabled={!!blocked || replay.busy}
            question={<>Replay {title?.short ?? "this recording"} on the target?</>}
            consequence="Every asset on the line takes the command."
            confirmLabel="Replay"
            onArmedChange={setArmed}
            onConfirm={doReplay}
          >
            Replay this event
          </ConfirmButton>
          {blocked && !armed && <p id="replay-why" className="text-body text-ink-2">{blocked}</p>}
          {replay.error && <p role="alert" className="text-body text-ink">{replay.error}</p>}
        </div>
      </div>

      <Citation ev={ev} waves={waves} />

      {/* N15: columns hug their content (no stretched Timeline); the command table sits under the timeline */}
      <div className="grid grid-cols-1 items-start gap-x-12 gap-y-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Timeline" className="min-w-0">
            <EventTimeline event={ev} waves={w} wavesStatus={waves.k === "ok" ? "ok" : waves.k === "loading" ? "loading" : "error"} onRetryWaves={onRetryWaves} stations={s.hello?.stations ?? []} processes={processes} />
          </Panel>
          <Panel title="Commands and safe states" meta={<span>in the order QNX sent them</span>}>
            <Commands m={m} assets={assets} />
          </Panel>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <Panel title="Decision">
            {m.decision ? (
              <dl className="grid grid-cols-[112px_1fr] gap-x-3 gap-y-2 text-body">
                <dt className="text-ink-2">Level</dt>
                <dd className="text-ink">
                  {LEVEL_LABEL[m.decision.level]}
                  {lvl !== m.decision.level && <span className="text-ink-2"> · raised to {LEVEL_LABEL[lvl]}{ev.escalated_by_ai ? " by the AI forecast" : ""}</span>}
                </dd>
                <dt className="text-ink-2">Mode</dt>
                <dd className="text-ink">{m.decision.mode === "vote" ? "Vote" : m.decision.mode === "onsite" ? "On-site" : m.decision.mode ?? "—"}{ev.mode_fallback ? <span className="text-ink-2"> · fallback</span> : null}</dd>
                {/* N21: a missing value replaces the whole sentence with "—", never "MMI –" or "t+–" */}
                <dt className="text-ink-2">Est. shaking</dt>
                <dd className="text-ink">{typeof m.decision.intensity === "number" ? <>MMI {m.decision.intensity.toFixed(1)} <span className="text-ink-2">at the line</span></> : "—"}</dd>
                <dt className="text-ink-2">Decided at</dt>
                <dd className="text-ink">{typeof m.decision.rel === "number" ? <>{fmtRel(m.decision.rel)} <span className="text-ink-2">after the first trigger</span></> : "—"}</dd>
                {ev.vote && (
                  <>
                    <dt className="text-ink-2">Vote</dt>
                    <dd className="min-w-0 text-ink">
                      {ev.vote.k ?? "–"} of {ev.vote.n ?? "–"} stations
                      {ev.vote.stations?.length ? <span className="text-ink-2"> · {ev.vote.stations.join(", ")}</span> : null}
                    </dd>
                  </>
                )}
                {typeof ev.settings_rev === "number" && (
                  <>
                    <dt className="text-ink-2">Settings</dt>
                    <dd className="text-ink">revision {ev.settings_rev}</dd>
                  </>
                )}
              </dl>
            ) : (
              <div data-testid="no-decision">
                {sparse ? (
                  <>
                    <p data-testid="sparse-lead" className="text-em font-medium text-ink">{sparse.lead}</p>
                    {sparse.label && <p data-testid="sparse-label" className="mt-1 text-em text-ink">{sparse.label}</p>}
                    <p className="mt-2 text-body text-ink-2">No action: the detector made no decision{expected === "stop" ? ", and the label was stop, so this is a miss" : ""}.</p>
                  </>
                ) : (
                  <p className="text-em text-ink">
                    No action{expected === "no_stop" ? ", as labelled" : expected === "stop" ? ": the label was stop, so this is a miss" : ""}. The detector made no decision: it did not reach slow or stop.
                  </p>
                )}
                <p className="mt-1 text-body text-ink-2">
                  {noVote ?? (net && net.triggered > 0
                    ? `${net.triggered} of ${net.n} stations triggered; the vote and the intensity estimate stayed below the slow threshold.`
                    : m.picks.length > 0
                      ? `${m.picks.length} ${m.picks.length === 1 ? "station" : "stations"} triggered; the vote and the intensity estimate stayed below the slow threshold.`
                      : "No station triggered.")}
                </p>
                {siblings.length > 0 && <Siblings siblings={siblings} />}
                {whyLabel && !sparse?.label && <p data-testid="label-reason" className="mt-1 text-body text-ink-2">{whyLabel}</p>}
              </div>
            )}
          </Panel>
          {net && (
            <Panel title="Seismic network" meta={<span>distances from the {w?.site ? `${w.site} site` : "site"}</span>}>
              <Network net={net} site={w?.site} windowS={windowS} mode={s.hello?.mode} />
            </Panel>
          )}
          <Panel title="Budget">
            {budget ? (
              <>
                <BudgetBar budget={budget} source={ev.dev_fixture ? "dev-fixture" : "qnx"} />
                {typeof warning === "number" && (
                  <p className="mt-3 text-body text-ink-2">
                    Warning before strong shaking at the site <span className="whitespace-nowrap font-semibold text-ink">{fmtS(warning, 1)}</span>
                  </p>
                )}
              </>
            ) : (
              <p className="text-body text-ink-2">
                {ev.decision
                  ? "Decided, but the target sent no complete budget for this event (wave travel, vote and decision → command), so its timing is not shown."
                  : "No budget: without a decision there is nothing to time."}
              </p>
            )}
          </Panel>
          <Panel title="Process restarts · this session">
            <Restarts processes={processes} />
          </Panel>
        </div>
      </div>
    </div>
  );
}

function Citation({ ev, waves }: { ev: StoredEvent; waves: Load<EventWaves> }) {
  if (!ev.corpus_id) return null;
  if (waves.k === "loading") return <Skel className="h-6 w-[640px] max-w-full" />;
  const w = waves.k === "ok" ? waves.data : null;
  const cites = (w?.stations ?? []).filter((s) => s.source_url || s.licence);
  const url = cites.find((c) => c.source_url)?.source_url;
  const licences = [...new Set(cites.map((c) => c.licence).filter((x): x is string => !!x))];
  const retrieved = [...new Set(cites.map((c) => c.retrieved).filter(Boolean))];
  return (
    <section aria-label="Source of the recording" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-body">
      <span className="font-semibold text-ink">Source</span>
      {cites.length === 0 ? (
        <span className="text-ink-2">{waves.k === "error" ? "The recording’s source couldn’t be loaded." : "No source citation in the corpus manifest for this recording."}</span>
      ) : (
        <>
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-ink underline decoration-ink-2 underline-offset-2 hover:decoration-ink">
              {w?.data_centre ? `${w.data_centre} FDSN` : "FDSN"}
              <ArrowSquareOutIcon size={12} weight={iconWeight(12)} aria-hidden />
            </a>
          ) : (
            <span className="text-ink">{w?.data_centre ?? "FDSN"}</span>
          )}
          {/* one distance set here, from the epicentre; Seismic network has the set from the site (UI review 5, #29) */}
          <span className="text-ink-2">
            from the epicentre{" "}
            {cites.map((c, i) => (
              <span key={c.station} className="whitespace-nowrap">
                {i > 0 && " · "}
                <span className="font-semibold text-ink">{c.station}</span>
                {typeof c.dist_km === "number" && <> {c.dist_km.toFixed(1)} km</>}
              </span>
            ))}
          </span>
          {licences.length > 0 && <span className="min-w-0 max-w-full truncate text-ink-2" title={licences.join(" · ")}>{licences.join(" · ")}</span>}
          {retrieved.length > 0 && <span className="text-ink-2">retrieved {retrieved.join(", ")}</span>}
          {w?.place && w.place_source_url && (
            <span className="text-ink-2">
              place: <span className="text-ink">{w.place}</span> (
              <a href={w.place_source_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-ink underline decoration-ink-2 underline-offset-2 hover:decoration-ink">
                {/geofon/.test(w.place_source_url) ? "GEOFON" : /usgs/.test(w.place_source_url) ? "USGS ComCat" : "catalogue"}
                <ArrowSquareOutIcon size={12} weight={iconWeight(12)} aria-hidden />
              </a>
              )
            </span>
          )}
        </>
      )}
    </section>
  );
}

/** Later (or earlier) events the same replay of this recording opened: said plainly, each linked. */
function Siblings({ siblings }: { siblings: SiblingEvent[] }) {
  return (
    <ul data-testid="sibling-events" className="mt-1 flex flex-col gap-1 text-body text-ink-2">
      {siblings.map((x) => (
        <li key={x.id}>
          {x.t_s >= 0 ? "Later" : "Earlier"} in the same recording, a trigger at <span className="text-ink">{x.stations.join(", ")}</span> (
          <span>{x.fromOrigin ? `origin ${x.t_s < 0 ? "−" : "+"}${Math.abs(x.t_s).toFixed(1)} s` : `${x.t_s < 0 ? "−" : "+"}${Math.abs(x.t_s).toFixed(1)} s after this event’s first trigger`}</span>) opened a{" "}
          <Link href={`/events/${encodeURIComponent(x.id)}`} className="text-ink underline decoration-ink-2 underline-offset-2 hover:decoration-ink">separate event</Link>
          {x.level === 0 ? ", which closed with no action." : `, which closed at ${x.level === 2 ? "stop" : "slow"}.`}
        </li>
      ))}
    </ul>
  );
}

/** Typical crustal P-wave speed, for the sparse-network caption's travel-time estimate (stated in the caption). */
const P_KM_S = 6;

function Network({ net, site, windowS, mode }: { net: NetworkView; site?: string; windowS: number; mode?: "dense" | "sparse" }) {
  const siteName = site ?? "the site";
  const epi = net.stations.map((x) => x.epi_km).filter((x): x is number => x !== undefined);
  const nearestEpi = epi.length ? Math.min(...epi) : undefined;
  return (
    <div data-testid="network" data-sparse={net.sparse || undefined}>
      <p className="text-body text-ink">
        {net.near} of {net.n} stations within <span className="whitespace-nowrap">{NEAR_KM} km</span> of {siteName}
        {net.nearestKm !== undefined && <> · nearest <span className="whitespace-nowrap">{net.nearestKm.toFixed(1)} km</span> from the site</>}
      </p>
      <ul className="mt-2 flex flex-col gap-1 text-body">
        {net.stations.map((st) => (
          <li key={st.station} className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate">
              <span className="font-semibold text-ink">{st.station}</span>{" "}
              <span className="text-ink-2">{st.site_km !== undefined ? `${st.site_km.toFixed(1)} km` : "–"}</span>
            </span>
            <span className="shrink-0 text-ink-2">{st.rel !== undefined ? <>triggered <span className="text-ink">{fmtRel(st.rel)}</span></> : "no trigger in this event"}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-body text-ink-2">
        {mode === "sparse" ? (
          <>Mode: on-site (sparse), each station can decide on its own first seconds of P wave.</>
        ) : (
          <>Mode: vote, {net.voteK} of {net.n} stations within <span className="whitespace-nowrap">{windowS} s</span>.</>
        )}
        {net.sparse && (
          <span data-testid="sparse-caption" className="mt-1 block text-ink">
            Sparse network: fewer than {net.voteK} stations near {siteName}.{" "}
            {nearestEpi !== undefined ? (
              <>The P wave needs about <span className="whitespace-nowrap">{Math.round(nearestEpi / P_KM_S)} s</span> (at {P_KM_S} km/s) to reach the nearest station, <span className="whitespace-nowrap">{nearestEpi.toFixed(1)} km</span> from the epicentre, so a site nearer the epicentre than that gets little or no warning.</>
            ) : (
              <>Detection waits for the P wave to reach a distant station, so a site nearer the epicentre gets little or no warning.</>
            )}
          </span>
        )}
      </p>
    </div>
  );
}

function Commands({ m, assets }: { m: ReturnType<typeof timelineOf>; assets: { id: string; kind: keyof typeof KIND_LABEL; station?: string }[] }) {
  if (m.commands.length === 0) return <p className="text-body text-ink-2">No commands: nothing was commanded in this event.</p>;
  const rows = [...m.commands].sort((a, b) => (a.cmd ?? Infinity) - (b.cmd ?? Infinity) || a.asset_id.localeCompare(b.asset_id));
  const meta = (id: string) => assets.find((a) => a.id === id);
  const confirm = (c: (typeof rows)[number]) => {
    // history: neutral (M17); the words carry the outcome, and only an abnormal one carries the caution diamond
    const flag = (label: string) => (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-semibold text-ink">
        <CautionDiamond />
        {label}
      </span>
    );
    if (c.state && assetStatus(c.state) === "degraded") return flag(assetLabel(c.state));
    if (c.state && assetStatus(c.state) === "fault") return flag(`${assetLabel(c.state)} · fail-safe taken`);
    if (c.safe !== undefined) return <span className="whitespace-nowrap text-ink">Confirmed {fmtRel(c.safe)}</span>;
    return flag("Not confirmed");
  };
  return (
    <div>
      <table className="hidden w-full border-collapse text-[16px] leading-[22px] md:table">
        <caption className="sr-only">Commands and safe-state confirmations</caption>
        <thead>
          <tr className="text-left">
            {["Asset", "Station", "Command", "Decision → command", "Safe state"].map((h, i) => (
              <th key={h} scope="col" className={`whitespace-nowrap px-2.5 pb-2 text-[14px] font-medium text-ink-2 ${i === 0 ? "pl-0" : ""} ${i === 2 || i === 3 ? "text-right" : ""}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const a = meta(c.asset_id);
            return (
              <tr key={c.asset_id} data-testid={`cmd-${c.asset_id}`} className="border-t border-divider">
                <td className="py-2.5 pl-0 pr-2.5">
                  <span className="font-semibold text-ink">{c.asset_id}</span>
                  {a && <span className="ml-2 text-ink-2">{KIND_LABEL[a.kind]}</span>}
                </td>
                <td className="px-2.5 text-ink">{a?.station ?? "–"}</td>
                <td className="whitespace-nowrap px-2.5 text-right text-ink">{c.cmd !== undefined ? fmtRel(c.cmd) : "–"}</td>
                <td className={`whitespace-nowrap px-2.5 text-right ${c.d2c !== undefined ? "text-ink" : "text-ink-2"}`}>{fmtUs(c.d2c)}</td>
                <td className="pl-2.5">{confirm(c)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ul className="flex flex-col md:hidden">
        {rows.map((c) => {
          const a = meta(c.asset_id);
          return (
            <li key={c.asset_id} data-testid={`cmdcard-${c.asset_id}`} className="flex items-start gap-3 border-t border-divider py-2.5 first:border-t-0">
              <div className="min-w-0 flex-1">
                <p className="text-body">
                  <span className="font-semibold text-ink">{c.asset_id}</span>
                  {a && <span className="ml-2 text-ink-2">{KIND_LABEL[a.kind]} · {a.station ?? "line"}</span>}
                </p>
                <p className="mt-0.5 text-body">{confirm(c)}</p>
              </div>
              <div className="text-right text-body">
                <p className="text-ink">{fmtUs(c.d2c)}</p>
                <p className="text-ink-2">{c.cmd !== undefined ? `sent ${fmtRel(c.cmd)}` : "no command"}</p>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Restarts({ processes }: { processes: { name: string; restarts: number; state: string }[] }) {
  if (processes.length === 0) return <p className="text-body text-ink-2">The process table is not available in this session.</p>;
  const restarted = processes.filter((p) => p.restarts > 0);
  if (restarted.length === 0) return <p className="text-body text-ink-2">No process has restarted since the supervisor started.</p>;
  return (
    <ul className="flex flex-col gap-1.5 text-body">
      {restarted.map((p) => (
        <li key={p.name} className="flex items-center justify-between gap-3">
          <span className="font-mono text-ink">{p.name}</span>
          <span className="inline-flex items-center gap-1.5 text-ink">
            <CautionDiamond />
            {p.restarts} {p.restarts === 1 ? "restart" : "restarts"} <span className="text-ink-2">· {p.state}</span>
          </span>
        </li>
      ))}
      <li className="text-ink-2">Restarts inside this event’s window are marked on the timeline.</li>
    </ul>
  );
}

function ReviewSkeleton() {
  return (
    <Loading label="Loading event" title="Event" className="flex flex-col gap-4">
      <Skel className="h-4 w-20" />
      <div className="flex items-start gap-4">
        <div className="flex flex-col gap-2">
          <Skel className="h-6 w-72" />
          <Skel className="h-4 w-96" />
          <Skel className="h-6 w-40" />
        </div>
        <Skel className="ml-auto h-8 w-40" />
      </div>
      <Skel className="h-6 w-[640px] max-w-full" />
      <div className="grid grid-cols-1 gap-x-12 gap-y-5 lg:grid-cols-[2fr_1fr]">
        <Skel className="h-[420px]" />
        <div className="flex flex-col gap-5">
          <Skel className="h-[180px]" />
          <Skel className="h-[120px]" />
          <Skel className="h-[100px]" />
        </div>
      </div>
    </Loading>
  );
}
