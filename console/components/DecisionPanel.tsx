"use client";
// How the line decided: the decision (mode and triggers are on the strip and the waveforms), and the fenced AI forecaster
// ("escalation only": a label plus what it changed, or "no change").
import { ShieldIcon } from "@phosphor-icons/react";
import type { HelloStation, LiveEvent } from "@/lib/types";
import { fmtRel } from "@/lib/format";
import { LEVEL_LABEL } from "@/lib/status";
import { decisionRelOf } from "./DecisionBanner";
import { iconWeight } from "./Status";

export interface DecisionPanelProps {
  live: LiveEvent | null;
  mode?: "dense" | "sparse";
  stations: HelloStation[];
  voteK?: number;
}

export function DecisionPanel({ live, mode, stations, voteK = 2 }: DecisionPanelProps) {
  const d = live?.decision;
  const f = live?.forecast;
  return (
    <dl className="grid grid-cols-[112px_1fr] gap-x-3 gap-y-2 text-body">
      <dt className="text-ink-3">Decision</dt>
      <dd className="min-w-0 text-ink">
        {d && live ? (
          <>
            {LEVEL_LABEL[d.level]} <span className="text-ink-3">·</span> {d.mode === "vote" ? `${voteK}-of-${Math.max(stations.length, 3)} vote` : d.mode === "onsite" && mode === "sparse" ? "on-site" : d.mode}
            {d.est_mmi !== undefined && <> <span className="text-ink-3">·</span> est. shaking <span className="font-mono">MMI {d.est_mmi.toFixed(1)}</span></>}{" "}
            {/* the same value the banner and the timeline strip show (N1); a missing time drops the phrase */}
            {decisionRelOf(live) !== undefined && (
              <>
                <span className="text-ink-3">·</span> <span className="font-mono">{fmtRel(decisionRelOf(live))}</span> <span className="text-ink-2">after the first trigger</span>
              </>
            )}
          </>
        ) : (
          <span className="text-ink-3">No decision</span>
        )}
      </dd>

      <dt className="text-ink-3">AI forecaster</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="inline-flex h-5 items-center gap-1 rounded-full border border-control-border px-2 text-micro font-medium uppercase tracking-[0.06em] text-ink-2"
          title="The forecaster can only raise the response level (slow → stop). It can never lower or cancel a decision."
        >
          <ShieldIcon size={12} weight={iconWeight(12)} aria-hidden />
          Escalation only
        </span>
        {f ? (
          <span className="text-ink">
            forecast shaking <span className="font-mono">MMI {f.est_mmi?.toFixed(1) ?? "–"}</span>
            {f.model && <span className="text-ink-3"> · {f.model}</span>}
            <span className="text-ink-3"> · </span>
            {f.changed ? <span className="font-medium">escalated slow → stop</span> : <span>no change</span>}
          </span>
        ) : (
          <span className="text-ink-3">{live?.triggers.length ? "waiting for the first 3 s" : "idle"}</span>
        )}
      </dd>
    </dl>
  );
}
