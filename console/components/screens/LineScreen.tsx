"use client";
// Line (live / replay). Primary action: Replay event.
// v2 (design-direction.md, Layout v2 + rulings after taste tests 1-6 and UI review 5): the annunciator band across
// the top (dark at rest, the red alarm fill while a stop is commanded), one title row (title, source and the Replay
// button on one line), then the line diagram full width as the screen; under it one unequal row: waveforms | the
// right column (the decision sequence, decision to command as a sentence row, decision, command log).
// Phones: band -> title row -> diagram (vertical) -> decision to command -> sequence -> waveforms -> the rest.
import { useCallback, useState } from "react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { assetList, commandedCounts, corpusTitle, faultedAssets, isDevFixture, lineOf, modeOf, phaseOf } from "@/lib/derive";
import { assetStatus, SAFE_STATES } from "@/lib/status";
import { budgetValues } from "@/lib/budget";
import { fmtClock } from "@/lib/format";
import { useMedia } from "@/lib/useMedia";
import { LineTwin } from "../LineTwin";
import { Waveforms } from "../Waveforms";
import { BudgetBar } from "../BudgetBar";
import { DecisionBanner, type HoldingInfo } from "../DecisionBanner";
import { DecisionPanel } from "../DecisionPanel";
import { DecisionTimeline } from "../DecisionTimeline";
import { firstPickNs, liveTimeline, storedTimeline } from "@/lib/timeline";
import type { LiveEvent, StoredEvent } from "@/lib/types";
import { CommandSummary } from "../AssetTable";
import { EmptyTarget } from "../EmptyTarget";
import { ReplayPicker } from "../ReplayPicker";
import { Loading, Panel, Skel } from "../ui";
import { ConfirmButton } from "../Confirm";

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
  const budgetSource = live ? (isDevFixture(s) ? "dev-fixture" : "qnx") : lastClosed?.dev_fixture ? "dev-fixture" : "qnx";
  const [stopArmed, setStopArmed] = useState(false);
  const onReplay = useCallback((id: string) => store.command("replay", [id]), [store]);
  const onDismiss = useCallback(() => store.dispatch({ type: "dismissBanner" }), [store]);
  const stamp = stale ? <>Last known {fmtClock(s.lastDataAt)}</> : undefined;

  const settings = (s.hello?.settings ?? {}) as Record<string, unknown>;
  const threshold = typeof settings.trigger_ratio === "number" ? settings.trigger_ratio : 5;
  const voteK = typeof settings.vote_k === "number" ? settings.vote_k : 2;

  const subtitle =
    phase === "stale" ? (
      <>Last known state · {fmtClock(s.lastDataAt)}</>
    ) : replaying ? (
      <>
        Replaying {title ? <span className="text-ink">{title.title}</span> : <span className="font-mono text-ink">{live!.corpus_id}</span>}
        {title?.site && !title.siteInTitle && <> · site: {title.site}</>} · recorded, real timing on the QNX target
      </>
    ) : phase === "live" ? (
      isDevFixture(s) ? "Source: dev fixture player · not the QNX target" : "Source: the QNX target, through statusd"
    ) : (
      "Source: waiting for the target"
    );

  // one line on desktop (ruling 1 after UI review 5); phones: title and the Replay button on the first line
  const header = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-[18px] md:flex-nowrap md:items-baseline md:pt-[22px]">
      <h1 className="shrink-0 text-[26px] font-semibold leading-8 tracking-[-0.01em] text-ink md:text-[28px]">{line?.name ?? "Line"}</h1>
      <p data-testid="line-subtitle" className="order-last min-w-0 basis-full text-body text-ink-2 md:order-none md:basis-auto md:truncate">{subtitle}</p>
      <div className="ml-auto flex shrink-0 items-start gap-2 md:self-center">
        {replaying && phase === "live" && (
          <ConfirmButton
            testId="stop-replay"
            question="Stop the replay? The event ends where it is."
            consequence="Assets that already took a command stay in their safe state until reset on the target."
            confirmLabel="Stop replay"
            onArmedChange={setStopArmed}
            onConfirm={() => store.command("stop")}
          >
            Stop replay
          </ConfirmButton>
        )}
        {/* while a replay runs, "Stop replay" beside the button says why it is disabled; the reason stays its description.
            Phones: the disabled button steps aside so "Stop replay" stays on the title row */}
        <div className={replaying && phase === "live" ? "hidden md:block" : "contents"}>
        <ReplayPicker corpus={s.corpus} loaded={s.corpusLoaded} error={s.corpusError} onRetry={() => store.retryHistory()} disabled={phase !== "live" || replaying} onReplay={onReplay}
          reason={phase !== "live" ? "Needs a connected target" : replaying ? "A replay is running" : undefined} hideReason={stopArmed || (replaying && phase === "live")} />
        </div>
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
  const lastEvent = s.events.find((x) => !!x.dev_fixture === isDevFixture(s));
  const lastClosedTitle = lastEvent ? corpusTitle(lastEvent.corpus_id, s.corpus)?.title ?? lastEvent.corpus_id ?? lastEvent.id : undefined;
  // N6: one state for "assets holding a safe state, no event running", whatever the session saw
  const safeNow = assets.filter((a) => assetStatus(a.state) === "safe").length;
  const holdingFrom = live ?? (lastEvent ? { corpus_id: lastEvent.corpus_id, event_id: lastEvent.id } : undefined);
  const holding: HoldingInfo | undefined =
    safeNow > 0 && live?.phase !== "running"
      ? {
          name: corpusTitle(holdingFrom?.corpus_id, s.corpus)?.short ?? holdingFrom?.corpus_id,
          replay: live ? !!live.corpus_id : lastEvent ? lastEvent.source !== "live" && !!lastEvent.corpus_id : true,
          safe: safeNow,
          total: assets.length,
        }
      : undefined;
  // N6: with no event in this session, the Decision panel and the command log show the last closed event
  const shown = live ?? liveFromStored(lastClosed ?? lastEvent);
  const bodyCls = stale ? "stale-hatch" : "";
  // W1: the live event's timeline; between events, the last closed one's (history)
  const liveTl = liveTimeline(live, (id) => SAFE_STATES.has(s.assets[id]?.state ?? ""));
  const histTl = !live ? storedTimeline(lastClosed) : null;

  return (
    <div className="flex flex-col">
      <div className="order-1">
        <DecisionBanner
          live={live}
          stations={s.hello?.stations.length ?? 0}
          detecting={!!s.state?.detecting}
          commanded={commandedCounts(s)}
          assetsTotal={assets.length}
          assetsSafe={safeNow}
          lastClosed={lastClosedTitle}
          dismissed={s.bannerDismissed}
          onDismiss={onDismiss}
          stale={stale}
          lastDataAt={s.lastDataAt}
          mode={mode}
          aborted={s.replayAborted && phase === "live" ? { ...s.replayAborted, name: corpusTitle(s.replayAborted.corpus_id, s.corpus)?.short } : undefined}
          eventName={title?.short}
          holding={holding}
          assetsFaulted={faultedAssets(s, config.procs).size}
        />
      </div>
      <div className="order-2">{header}</div>
      <section aria-label="Line twin" className={`order-3 pb-6 pt-5 md:pb-7 md:pt-6 ${bodyCls}`}>
        <h2 className="sr-only">{first.name} to {last.name}: {line.stations.length} stations, {trains} trains, {last.km.toFixed(1)} km</h2>
        {stale && <p className="mb-2 text-body text-ink-2">{stamp}</p>}
        <LineTwin line={line} assets={assets} orientation={phone ? "vertical" : "horizontal"} stale={stale} faulted={faultedAssets(s, config.procs)} />
      </section>
      <div className="order-4 grid grid-cols-1 gap-x-10 md:grid-cols-[minmax(0,1fr)_400px] xl:grid-cols-[minmax(0,1fr)_440px]">
        <div className="contents md:flex md:min-w-0 md:flex-col">
          <Panel className="order-3 md:order-none" title="Station waveforms" stamp={stamp} bodyClassName={bodyCls} meta={<span>vertical acceleration, 50 Hz</span>}>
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
        <div className="contents md:flex md:min-w-0 md:flex-col">
          {/* ruling 2 after UI review 5: the sequence left the top of Line for the right column */}
          <div className="order-2 md:order-none">
            <DecisionTimeline timeline={liveTl ?? histTl} history={!liveTl && !!histTl} stale={stale} />
          </div>
          <Panel
            className="order-1 md:order-none"
            title="Decision to command"
            stamp={stamp}
            bodyClassName={bodyCls}
            meta={!live && lastClosed && budget ? <span>last event</span> : undefined}
          >
            <BudgetBar budget={budget} animate stale={stale} source={budgetSource} />
          </Panel>
          <Panel className="order-4 md:order-none" title="Decision" stamp={stamp} bodyClassName={bodyCls} meta={!live && shown ? <span>last event</span> : undefined}>
            <DecisionPanel live={shown} mode={s.hello?.mode} stations={s.hello?.stations ?? []} voteK={voteK} />
          </Panel>
          <Panel className="order-5 md:order-none" title="Command log" stamp={stamp} bodyClassName={bodyCls} meta={!live && shown ? <span>last event</span> : undefined}>
            <CommandSummary assets={assets} live={shown} stale={stale} eventHref={lastEv ? `/events/${encodeURIComponent(lastEv)}` : !live && shown?.event_id ? `/events/${encodeURIComponent(shown.event_id)}` : live ? undefined : "/events"} />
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
      <Skel className="h-20 w-full " />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-4">
          <Skel className="h-[300px] " />
          <Skel className="h-[360px] " />
        </div>
        <div className="flex flex-col gap-4">
          <Skel className="h-[330px] " />
          <Skel className="h-[120px] " />
        </div>
      </div>
    </Loading>
  );
}

/** A closed event as the Line panels read a live one (N6: "Last event" values after a reload, never "no event"). */
export function liveFromStored(ev: StoredEvent | undefined): LiveEvent | null {
  if (!ev) return null;
  const nsOf = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? v : typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : undefined);
  const first = firstPickNs(ev);
  const level = ev.decision?.level ?? ev.final_level;
  const per = ev.budget?.decide_to_cmd_us ?? {};
  const commands: LiveEvent["commands"] = {};
  for (const c of Array.isArray(ev.commands) ? ev.commands : []) {
    if (!c || typeof c.asset_id !== "string") continue;
    commands[c.asset_id] = { t_cmd: nsOf(c.t_cmd), t_safe: nsOf(c.t_safe), d2c_us: typeof per[c.asset_id] === "number" ? per[c.asset_id] : undefined };
  }
  return {
    event_id: ev.id,
    corpus_id: ev.corpus_id,
    phase: "ended",
    triggers: first ? [{ station: ev.picks?.find((p) => nsOf(p.t) === first)?.station ?? "", t_trigger: first }] : [],
    decision: level === 1 || level === 2 ? { level, mode: ev.decision?.mode ?? "vote", est_mmi: typeof ev.decision?.intensity === "number" ? ev.decision.intensity : undefined, t: nsOf(ev.decision?.t) } : undefined,
    budget: ev.budget && typeof ev.budget.vote_s === "number" ? ev.budget : undefined,
    commands,
  };
}
