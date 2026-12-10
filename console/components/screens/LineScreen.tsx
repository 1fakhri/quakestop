"use client";
// Line (live / replay). Primary action: Replay event.
// Desktop grid 2fr / 1fr: twin + waveforms | decision + budget (with the µs inset) + command summary, so the twin and
// the budget are both in view at the decision. Phones (M10): banner -> budget with the inset -> twin -> waveforms.
import { useCallback } from "react";
import { StopIcon } from "@phosphor-icons/react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { assetList, commandedCounts, corpusTitle, faultedAssets, isDevFixture, lineOf, modeOf, phaseOf } from "@/lib/derive";
import { assetStatus, SAFE_STATES } from "@/lib/status";
import { budgetValues } from "@/lib/budget";
import { fmtClock } from "@/lib/format";
import { useMedia } from "@/lib/useMedia";
import { LineTwin } from "../LineTwin";
import { Waveforms } from "../Waveforms";
import { BudgetBar } from "../BudgetBar";
import { DecisionBanner } from "../DecisionBanner";
import { DecisionPanel } from "../DecisionPanel";
import { DecisionTimeline } from "../DecisionTimeline";
import { liveTimeline, storedTimeline } from "@/lib/timeline";
import { CommandSummary } from "../AssetTable";
import { EmptyTarget } from "../EmptyTarget";
import { ReplayPicker } from "../ReplayPicker";
import { Loading, Panel, Skel } from "../ui";
import { ConfirmButton } from "../Confirm";
import { iconWeight } from "../Status";

export function LineScreen() {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  const phone = useMedia("(max-width: 767px)");
  const phase = phaseOf(s);
  const stale = phase === "stale";
  const line = lineOf(s);
  const assets = assetList(s);
  const live = s.live;
  const title = corpusTitle(live?.corpus_id, s.corpus);
  const replaying = live?.phase === "running" && !!live.corpus_id;
  const mode = modeOf(s);
  // no event in this session (e.g. after a reload): the budget of the last closed event the bridge stored
  const lastClosed = s.events.find((x) => !!x.dev_fixture === isDevFixture(s) && x.budget);
  const budget = budgetValues(live?.budget) ?? (live ? null : budgetValues(lastClosed?.budget));
  const onReplay = useCallback((id: string) => store.command("replay", [id]), [store]);
  const onDismiss = useCallback(() => store.dispatch({ type: "dismissBanner" }), [store]);
  const stamp = stale ? <>Last known <span className="font-mono">{fmtClock(s.lastDataAt)}</span></> : undefined;

  const settings = (s.hello?.settings ?? {}) as Record<string, unknown>;
  const threshold = typeof settings.trigger_ratio === "number" ? settings.trigger_ratio : 5;
  const voteK = typeof settings.vote_k === "number" ? settings.vote_k : 2;

  const subtitle =
    phase === "stale" ? (
      <>Last known state · <span className="font-mono">{fmtClock(s.lastDataAt)}</span></>
    ) : replaying ? (
      <>
        Replaying {title ? <span className="text-ink">{title.title}</span> : <span className="font-mono text-ink">{live!.corpus_id}</span>}
        {title?.place && title.site && <> · site: {title.site}</>} · recorded, real timing
        {title && <> · <span className="font-mono">{live!.corpus_id}</span></>}
      </>
    ) : phase === "live" ? (
      isDevFixture(s) ? "Source: dev fixture player · not the QNX target" : "Source: the QNX target, through statusd"
    ) : (
      "Source: waiting for the target"
    );

  const header = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-title font-medium text-ink">{line?.name ?? "Line"}</h1>
        <p data-testid="line-subtitle" className="truncate text-body text-ink-2">{subtitle}</p>
      </div>
      <div className="ml-auto flex items-center gap-2">
        {replaying && phase === "live" && (
          <ConfirmButton testId="stop-replay" question="Stop the replay? The event ends where it is." confirmLabel="Stop replay" onConfirm={() => store.command("stop")}>
            <StopIcon size={14} weight={iconWeight(14)} aria-hidden />
            Stop replay
          </ConfirmButton>
        )}
        <ReplayPicker corpus={s.corpus} loaded={s.corpusLoaded} error={s.corpusError} onRetry={() => store.retryHistory()} disabled={phase !== "live" || replaying} onReplay={onReplay}
          reason={phase !== "live" ? "Needs a connected target" : replaying ? "A replay is running" : undefined} />
      </div>
    </div>
  );

  if (phase === "loading") return <LineSkeleton />;
  if (phase === "first-run" || !line) {
    return (
      <div className="flex flex-col gap-4">
        {header}
        {phase === "first-run" || s.conn?.status !== "connected" ? (
          <EmptyTarget
            statusdAddr={config.statusdAddr}
            bridgeAddr={`127.0.0.1:${config.bridgePort}`}
            bridgeUp={s.bridge === "open"}
            authFailed={s.conn?.status === "auth_failed"}
            onCheckAgain={() => store.retryNow()}
          />
        ) : (
          <Panel title="Line">
            <p className="text-body text-ink-2">The target reported no line: its hello has no stations with assets.</p>
          </Panel>
        )}
      </div>
    );
  }

  const trains = assets.filter((a) => a.kind === "train").length;
  const first = line.stations[0];
  const last = line.stations.at(-1)!;
  const lastEv = live?.event_id && s.events.some((e) => e.id === live.event_id) ? live.event_id : undefined;
  const lastClosedTitle = (() => {
    const e = s.events.find((x) => !!x.dev_fixture === isDevFixture(s));
    return e ? corpusTitle(e.corpus_id, s.corpus)?.title ?? e.corpus_id ?? e.id : undefined;
  })();
  const bodyCls = stale ? "stale-hatch" : "";
  // W1: the live event's timeline; between events, the last closed one's (history)
  const liveTl = liveTimeline(live, (id) => SAFE_STATES.has(s.assets[id]?.state ?? ""));
  const histTl = !live ? storedTimeline(lastClosed) : null;

  return (
    <div className="flex flex-col gap-4">
      {header}
      <DecisionBanner
        live={live}
        stations={s.hello?.stations.length ?? 0}
        detecting={!!s.state?.detecting}
        commanded={commandedCounts(s)}
        assetsTotal={assets.length}
        assetsSafe={assets.filter((a) => assetStatus(a.state) === "safe").length}
        lastClosed={lastClosedTitle}
        dismissed={s.bannerDismissed}
        onDismiss={onDismiss}
        stale={stale}
        lastDataAt={s.lastDataAt}
        mode={mode}
        aborted={s.replayAborted && phase === "live" ? { corpus_id: s.replayAborted.corpus_id, name: corpusTitle(s.replayAborted.corpus_id, s.corpus)?.short } : undefined}
        eventName={title?.short}
      />
      <DecisionTimeline timeline={liveTl ?? histTl} history={!liveTl && !!histTl} stale={stale} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
        <div className="contents md:flex md:min-w-0 md:flex-col md:gap-4">
          <Panel
            className="order-3 md:order-none"
            aria-label="Line twin"
            title={<>{first.name} <span className="text-ink-2">→</span> {last.name}</>}
            stamp={stamp}
            bodyClassName={bodyCls}
            meta={<span className="text-body"><span className="font-mono">{line.stations.length}</span> stations · <span className="font-mono">{trains}</span> trains · <span className="font-mono">{last.km.toFixed(1)}</span> km</span>}
          >
            <LineTwin line={line} assets={assets} orientation={phone ? "vertical" : "horizontal"} stale={stale} faulted={faultedAssets(s, config.procs)} />
          </Panel>
          <Panel className="order-4 md:order-none" title="Station waveforms" stamp={stamp} bodyClassName={bodyCls} meta={<span>Z accel · 50 Hz</span>}>
            <Waveforms
              stations={s.hello?.stations ?? []}
              waves={store.waves}
              triggers={live?.triggers ?? []}
              decisionT={live?.decision?.t}
              threshold={threshold}
              stale={stale}
            />
          </Panel>
        </div>
        <div className="contents md:flex md:min-w-0 md:flex-col md:gap-4">
          <Panel
            className="order-2 md:order-none"
            title="Timing budget"
            stamp={stamp}
            bodyClassName={bodyCls}
            meta={!live && lastClosed && budget ? <span>last event</span> : undefined}
          >
            <BudgetBar budget={budget} animate stale={stale} />
          </Panel>
          <Panel className="order-5 md:order-none" title="Decision" stamp={stamp} bodyClassName={bodyCls}>
            <DecisionPanel live={live} mode={s.hello?.mode} stations={s.hello?.stations ?? []} voteK={voteK} />
          </Panel>
          <Panel className="order-6 md:order-none" title="Command log" stamp={stamp} bodyClassName={bodyCls}>
            <CommandSummary assets={assets} live={live} stale={stale} eventHref={lastEv ? `/events/${encodeURIComponent(lastEv)}` : live ? undefined : "/events"} />
            {!stale && live?.phase !== "running" && assets.some((x) => assetStatus(x.state) === "safe") && <ResetNote />}
          </Panel>
        </div>
      </div>
    </div>
  );
}

function LineSkeleton() {
  return (
    <Loading label="Loading the line" title="Line" className="flex flex-col gap-4">
      <div className="flex items-center gap-4">
        <div className="flex flex-col gap-2">
          <Skel className="h-[26px] w-40" />
          <Skel className="h-[18px] w-72" />
        </div>
        <Skel className="ml-auto h-8 w-32" />
      </div>
      <Skel className="h-20 w-full rounded-panel" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-4">
          <Skel className="h-[300px] rounded-panel" />
          <Skel className="h-[360px] rounded-panel" />
        </div>
        <div className="flex flex-col gap-4">
          <Skel className="h-[330px] rounded-panel" />
          <Skel className="h-[120px] rounded-panel" />
        </div>
      </div>
    </Loading>
  );
}

/**
 * H2a (security gate 1): no reset is sent from the console. A forced reset is root-only and target-local; assets
 * accept it only when the detector is lost. This replaces any reset control with the command to run.
 */
function ResetNote() {
  return (
    <p data-testid="reset-note" className="mt-3 border-t border-divider pt-3 text-body text-ink-2">
      Assets hold their safe state until a reset, and resets are not sent from this console. On the target, as root:{" "}
      <code className="whitespace-nowrap font-mono text-ink">/data/quakestop/bin/qsctl reset</code>; a forced reset (
      <code className="whitespace-nowrap font-mono text-ink">qsctl reset force</code>) is accepted only when the detector is lost.
    </p>
  );
}
