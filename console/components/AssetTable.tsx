"use client";
// Command log: every asset, in the order QNX commanded it, with its state, command time,
// decision -> command latency (our software) and safe-state confirmation time.
import Link from "next/link";
import type { AssetView, LiveEvent } from "@/lib/types";
import { fmtRel, fmtUs, nsCmp } from "@/lib/format";
import { KIND_LABEL, assetLabel, assetStatus } from "@/lib/status";
import { StatusIcon, STATUS_TINT } from "./Status";
import { relS } from "./DecisionBanner";

export interface AssetTableProps {
  assets: AssetView[];
  live: LiveEvent | null;
  stationNames: Record<string, string>;
  stale?: boolean;
}

interface Row {
  a: AssetView;
  tCmd?: string;
  tSafe?: string;
  d2cUs?: number;
}

function rowsOf(assets: AssetView[], live: LiveEvent | null): Row[] {
  const rows: Row[] = assets.map((a) => {
    const c = live?.commands[a.id];
    const tCmd = c?.t_cmd;
    // measured on the target (asset line, then the event budget); never derived from line emission times
    const fromBudget = live?.budget?.decide_to_cmd_us?.[a.id];
    const d2cUs = c?.d2c_us ?? (typeof fromBudget === "number" ? fromBudget : undefined);
    return { a, tCmd, tSafe: c?.t_safe, d2cUs };
  });
  const kindRank = { train: 0, doors: 1, elevator: 2, escalator: 3 } as const;
  return rows.sort((x, y) => {
    if (x.tCmd && y.tCmd) return nsCmp(x.tCmd, y.tCmd);
    if (x.tCmd) return -1;
    if (y.tCmd) return 1;
    return kindRank[x.a.kind] - kindRank[y.a.kind] || x.a.id.localeCompare(y.a.id);
  });
}

export function AssetTable({ assets, live, stationNames, stale = false }: AssetTableProps) {
  const rows = rowsOf(assets, live);
  const anyCmd = rows.some((r) => r.tCmd);
  return (
    <div data-stale={stale || undefined}>
      {/* desktop: dense table */}
      <table className="hidden w-full border-collapse text-body md:table">
        <caption className="sr-only">Assets in command order</caption>
        <thead className="sticky top-0 z-[1] bg-panel">
          <tr className="text-left">
            {["Asset", "Station", "State", "Command", "Decision → command", "Safe at"].map((h, i) => (
              <th key={h} scope="col" className={`label-micro h-7 border-b border-hairline px-2 font-medium ${i >= 3 ? "text-right" : ""} ${i === 0 ? "pl-0" : ""}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ a, tCmd, tSafe, d2cUs }) => {
            const st = assetStatus(a.state);
            return (
              <tr key={a.id} data-testid={`row-${a.id}`} className="h-7 border-b border-divider">
                <td className="pl-0 pr-2">
                  <span className="font-mono text-ink">{a.id}</span>
                  <span className="ml-2 text-ink-3">{KIND_LABEL[a.kind]}</span>
                </td>
                <td className="truncate px-2 text-ink-2">{a.station ? stationNames[a.station] ?? a.station : "Line"}</td>
                <td className="px-2">
                  <span className={`inline-flex h-5 items-center gap-1.5 rounded-full px-2 ${STATUS_TINT[st]} ${st === "normal" ? "text-ink-2" : "text-ink"}`}>
                    <StatusIcon kind={st} size={12} />
                    {assetLabel(a.state)}
                  </span>
                </td>
                <td className="px-2 text-right font-mono text-ink-2">{tCmd && live ? fmtRel(relS(live, tCmd)) : "–"}</td>
                <td className={`px-2 text-right font-mono ${d2cUs !== undefined ? "text-ink" : "text-ink-2"}`}>{d2cUs !== undefined ? fmtUs(d2cUs) : "–"}</td>
                <td className="pl-2 text-right font-mono text-ink-2">{tSafe && live ? fmtRel(relS(live, tSafe)) : "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* phone: cards */}
      <ul className="flex flex-col divide-y divide-divider md:hidden">
        {rows.map(({ a, tCmd, tSafe, d2cUs }) => {
          const st = assetStatus(a.state);
          return (
            <li key={a.id} className="flex items-center gap-3 py-2">
              <StatusIcon kind={st} size={16} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-ink">{a.id}</span>
                  <span className="truncate text-ink-3">{KIND_LABEL[a.kind]} · {a.station ? stationNames[a.station] ?? a.station : "Line"}</span>
                </div>
                <div className="text-ink-2">{assetLabel(a.state)}</div>
              </div>
              <div className="text-right font-mono text-body">
                <div className="text-ink">{d2cUs !== undefined ? fmtUs(d2cUs) : "–"}</div>
                <div className="text-ink-3">{tSafe && live ? `safe ${fmtRel(relS(live, tSafe), 1)}` : tCmd && live ? `cmd ${fmtRel(relS(live, tCmd), 1)}` : "no command"}</div>
              </div>
            </li>
          );
        })}
      </ul>
      {!anyCmd && <p className="mt-2 text-body text-ink-3">No commands in this event. Commands are listed in the order QNX sent them.</p>}
    </div>
  );
}

/**
 * Line screen command log (M8): one summary row. The full per-asset table lives in Event review.
 */
export function CommandSummary({ assets, live, eventHref, stale = false }: { assets: AssetView[]; live: LiveEvent | null; eventHref?: string; stale?: boolean }) {
  const rows = rowsOf(assets, live);
  const sent = rows.filter((r) => r.tCmd);
  const safe = sent.filter((r) => r.tSafe);
  const d2c = sent.map((r) => r.d2cUs).filter((x): x is number => x !== undefined);
  const worst = d2c.length ? Math.max(...d2c) : undefined;
  const first = sent[0]?.tCmd;
  return (
    <div data-testid="command-summary" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-body">
      {sent.length === 0 ? (
        <span className="text-ink-2">{live ? (live.phase === "running" ? "No commands in this event yet." : "No commands in this event.") : "No event in this session."} Commands are listed in the order QNX sent them.</span>
      ) : (
        <>
          <span className="text-ink-2">
            <span className="font-mono text-ink">{sent.length}</span> of <span className="font-mono text-ink">{assets.length}</span> assets commanded
            {first && live && <> from <span className="font-mono text-ink">{fmtRel(relS(live, first))}</span></>}
          </span>
          <span className="text-ink-2">
            worst decision → command <span className="font-mono text-ink">{fmtUs(worst)}</span>
          </span>
          <span className="text-ink-2">
            <span className="font-mono text-ink">{safe.length}</span>/<span className="font-mono text-ink">{sent.length}</span> {stale ? "safe at last data" : "confirmed safe"}
          </span>
        </>
      )}
      {eventHref && (
        <Link href={eventHref} className="ml-auto whitespace-nowrap text-ink underline decoration-ink-3 underline-offset-2 hover:decoration-ink">
          Full command table in Events →
        </Link>
      )}
    </div>
  );
}
