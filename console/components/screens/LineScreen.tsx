"use client";
// Line (live / replay). Primary action: Replay event. Grid 2fr / 1fr: twin + command log | waveforms + decision + budget.
import { useCallback } from "react";
import { StopIcon } from "@phosphor-icons/react";
import { useConsole, useConsoleStore } from "../ConsoleProvider";
import { assetList, commandedCounts, isDevFixture, lineOf, phaseOf } from "@/lib/derive";
import { assetStatus } from "@/lib/status";
import { budgetValues } from "@/lib/budget";
import { fmtClock } from "@/lib/format";
import { useMedia } from "@/lib/useMedia";
import { LineTwin } from "../LineTwin";
import { Waveforms } from "../Waveforms";
import { BudgetBar } from "../BudgetBar";
import { DecisionBanner } from "../DecisionBanner";
import { DecisionPanel } from "../DecisionPanel";
import { AssetTable } from "../AssetTable";
import { EmptyTarget } from "../EmptyTarget";
import { ReplayPicker } from "../ReplayPicker";
import { Button, Panel, Skel } from "../ui";
import { StatusIcon, iconWeight } from "../Status";

export function LineScreen() {
  const s = useConsole();
  const { store, config } = useConsoleStore();
  const phone = useMedia("(max-width: 767px)");
  const phase = phaseOf(s);
  const stale = phase === "stale";
  const line = lineOf(s);
  const assets = assetList(s);
  const live = s.live;
  const corpusMeta = live?.corpus_id ? s.corpus.find((c) => c.id === live.corpus_id) : undefined;
  const replaying = live?.phase === "running" && !!live.corpus_id;
  // no event in this session (e.g. after a reload): the budget of the last closed event the bridge stored
  const lastClosed = s.events.find((x) => !!x.dev_fixture === isDevFixture(s) && x.budget);
  const budget = budgetValues(live?.budget) ?? (live ? null : budgetValues(lastClosed?.budget));
  const onReplay = useCallback((id: string) => store.command("replay", [id]), [store]);
  const onDismiss = useCallback(() => store.dispatch({ type: "dismissBanner" }), [store]);

  const settings = (s.hello?.settings ?? {}) as Record<string, unknown>;
  const threshold = typeof settings.trigger_ratio === "number" ? settings.trigger_ratio : 5;
  const voteK = typeof settings.vote_k === "number" ? settings.vote_k : 2;

  const subtitle =
    phase === "stale" ? (
      <>Last known state · <span className="font-mono">{fmtClock(s.lastDataAt)}</span></>
    ) : replaying ? (
      <>Replaying <span className="font-mono text-ink">{live!.corpus_id}</span>{corpusMeta?.mag !== undefined && <> · M{corpusMeta.mag.toFixed(1)} {corpusMeta.site} {corpusMeta.origin_time?.slice(0, 4)} · recorded, real timing</>}</>
    ) : s.replayAborted && phase === "live" ? (
      <span data-testid="replay-aborted" className="inline-flex items-center gap-1.5 text-ink">
        <StatusIcon kind="fault" size={14} />
        Replay {s.replayAborted.corpus_id ? <span className="font-mono">{s.replayAborted.corpus_id}</span> : null} aborted on the target · no result (the supervisor’s log has the reason)
      </span>
    ) : phase === "live" ? (
      isDevFixture(s) ? "Dev fixture player · not the QNX target" : "Live · fed by the QNX target through statusd"
    ) : (
      "Waiting for the QNX target"
    );

  const header = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="text-title font-medium text-ink">{line?.name ?? "Line"}</h1>
        <p className="truncate text-body text-ink-2">{subtitle}</p>
      </div>
      <div className="ml-auto flex items-center gap-2">
        {replaying && phase === "live" && (
          <Button onClick={() => void store.command("stop")}>
            <StopIcon size={14} weight={iconWeight(14)} aria-hidden />
            Stop replay
          </Button>
        )}
        <ReplayPicker corpus={s.corpus} loaded={s.corpusLoaded} error={s.corpusError} onRetry={() => store.retryHistory()} disabled={phase !== "live" || replaying} onReplay={onReplay} />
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

  const stationNames = Object.fromEntries(line.stations.map((st) => [st.id, st.name]));
  const trains = assets.filter((a) => a.kind === "train").length;
  const first = line.stations[0];
  const last = line.stations.at(-1)!;

  return (
    <div className="flex flex-col gap-4 md:h-[calc(100dvh-40px-32px)] md:min-h-[760px]">
      {header}
      <DecisionBanner
        live={live}
        stations={s.hello?.stations.length ?? 0}
        detecting={!!s.state?.detecting}
        commanded={commandedCounts(s)}
        assetsTotal={assets.length}
        assetsSafe={assets.filter((a) => assetStatus(a.state) === "safe").length}
        lastClosed={(() => {
          const e = s.events.find((x) => !!x.dev_fixture === isDevFixture(s));
          return e ? e.corpus_id ?? e.id : undefined;
        })()}
        dismissed={s.bannerDismissed}
        onDismiss={onDismiss}
        stale={stale}
      />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
        <div className="contents md:flex md:min-h-0 md:min-w-0 md:flex-col md:gap-4">
          <Panel
            className="order-1 md:order-none"
            aria-label="Line twin"
            title={<>{first.name} <span className="text-ink-3">→</span> {last.name}</>}
            meta={<span className="font-mono text-micro sm:text-body">{line.stations.length} stations · {trains} trains · {last.km.toFixed(1)} km</span>}
          >
            <LineTwin line={line} assets={assets} orientation={phone ? "vertical" : "horizontal"} stale={stale} />
          </Panel>
          <Panel title="Command log" meta={<span className="hidden sm:inline">decision → command is our software on QNX</span>} className="order-4 min-h-0 md:order-none md:flex-1" bodyClassName="md:overflow-y-auto pt-0">
            <AssetTable assets={assets} live={live} stationNames={stationNames} stale={stale} />
          </Panel>
        </div>
        <div className="contents md:flex md:min-h-0 md:min-w-0 md:flex-col md:gap-4 md:overflow-y-auto">
          <Panel className="order-2 md:order-none" title="Station waveforms" meta={<span>Z accel · 50 Hz</span>}>
            <Waveforms
              stations={s.hello?.stations ?? []}
              waves={store.waves}
              triggers={live?.triggers ?? []}
              decisionT={live?.decision?.t}
              threshold={threshold}
              stale={stale}
            />
          </Panel>
          <Panel className="order-3 md:order-none" title="Decision">
            <DecisionPanel live={live} mode={s.hello?.mode} stations={s.hello?.stations ?? []} voteK={voteK} />
            <div className="mt-3 border-t border-divider pt-3">
              <p className="mb-1 text-body font-medium text-ink">
                Timing budget
                {!live && lastClosed && budget && <span className="font-normal text-ink-3"> · last event <span className="font-mono">{lastClosed.corpus_id ?? lastClosed.id}</span></span>}
              </p>
              <BudgetBar budget={budget} animate stale={stale} />
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

function LineSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading the line">
      <div className="flex items-center gap-4">
        <div className="flex flex-col gap-2">
          <Skel className="h-5 w-40" />
          <Skel className="h-3.5 w-72" />
        </div>
        <Skel className="ml-auto h-8 w-32" />
      </div>
      <Skel className="h-20 w-full rounded-panel" />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
        <div className="flex flex-col gap-4">
          <Skel className="h-[300px] rounded-panel" />
          <Skel className="h-[260px] rounded-panel" />
        </div>
        <div className="flex flex-col gap-4">
          <Skel className="h-[330px] rounded-panel" />
          <Skel className="h-[230px] rounded-panel" />
        </div>
      </div>
    </div>
  );
}
