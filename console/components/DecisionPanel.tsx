"use client";
// How the line decided: mode, triggers in order, the decision, and the fenced AI forecaster
// ("escalation only": a label plus what it changed, or "no change").
import { ShieldIcon } from "@phosphor-icons/react";
import type { HelloStation, LiveEvent } from "@/lib/types";
import { fmtRel, staCode } from "@/lib/format";
import { LEVEL_LABEL } from "@/lib/status";
import { T } from "@/lib/tokens";
import { relS } from "./DecisionBanner";
import { iconWeight } from "./Status";

export interface DecisionPanelProps {
  live: LiveEvent | null;
  mode?: "dense" | "sparse";
  stations: HelloStation[];
  voteK?: number;
}

export function DecisionPanel({ live, mode, stations, voteK = 2 }: DecisionPanelProps) {
  const order = stations.map((s) => `${s.net}.${s.sta}`);
  const d = live?.decision;
  const f = live?.forecast;
  return (
    <dl className="grid grid-cols-[112px_1fr] gap-x-3 gap-y-2 text-body">
      <dt className="text-ink-3">Mode</dt>
      <dd className="text-ink">
        {mode === "sparse" ? "Sparse · on-site τc–Pd" : `Dense · ${voteK}-of-${Math.max(stations.length, 3)} vote`}
      </dd>

      <dt className="text-ink-3">Triggers</dt>
      <dd className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {live && live.triggers.length > 0 ? (
          live.triggers.map((t) => {
            const i = order.indexOf(t.station);
            return (
              <span key={t.station} className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
                <span aria-hidden className="inline-block h-2 w-2 self-center rounded-[2px]" style={{ background: i >= 0 && i < 3 ? T.series[i] : T.ink3 }} />
                <span className="font-mono text-ink">{staCode(t.station)}</span>
                <span className="font-mono text-ink-2">{fmtRel(relS(live, t.t_trigger))}</span>
              </span>
            );
          })
        ) : (
          <span className="text-ink-3">None</span>
        )}
      </dd>

      <dt className="text-ink-3">Decision</dt>
      <dd className="min-w-0 text-ink">
        {d && live ? (
          <>
            {LEVEL_LABEL[d.level]} <span className="text-ink-3">·</span> {d.mode}
            {d.est_mmi !== undefined && <> <span className="text-ink-3">·</span> MMI <span className="font-mono">{d.est_mmi.toFixed(1)}</span> est.</>}{" "}
            <span className="text-ink-3">·</span> <span className="font-mono">{fmtRel(relS(live, d.t))}</span>
          </>
        ) : (
          <span className="text-ink-3">No decision</span>
        )}
      </dd>

      <dt className="text-ink-3">AI forecaster</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="inline-flex h-5 items-center gap-1 rounded-full border border-hairline px-2 text-micro font-medium uppercase tracking-[0.06em] text-ink-2"
          title="The forecaster can only raise the response level (slow → stop). It can never lower or cancel a decision."
        >
          <ShieldIcon size={11} weight={iconWeight(11)} aria-hidden />
          Escalation only
        </span>
        {f ? (
          <span className="text-ink">
            MMI <span className="font-mono">{f.est_mmi?.toFixed(1) ?? "–"}</span>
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
