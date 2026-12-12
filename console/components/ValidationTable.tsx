"use client";
// Dense per-event table of a validation run, filterable by corpus class. Each finished row opens Event review.
// Phones get cards. Outcome is never colour alone: icon + label on every row.
import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CaretRightIcon, CheckIcon, CircleNotchIcon, ClockIcon, WarningIcon, WarningOctagonIcon, type Icon } from "@phosphor-icons/react";
import { CLASSES, CLASS_LABEL, filterRows, type Outcome, type Row } from "@/lib/validation";
import { fmtUs } from "@/lib/format";
import { titleOf } from "@/lib/titles";
import { iconWeight } from "./Status";
import { TitleText } from "./TitleText";

const OUTCOME: Record<Outcome, { label: (r: Row) => string; icon: Icon; cls: string; iconCls: string }> = {
  correct: { label: (r) => (r.expected === "stop" ? "Stop" : "No stop"), icon: CheckIcon, cls: "text-ink", iconCls: "text-ink-2" },
  // a scored result is history: neutral outline, never the live-action red (M17)
  false_stop: { label: () => "Stop · false stop", icon: WarningIcon, cls: "border border-control-border text-ink", iconCls: "text-ink-2" },
  miss: { label: () => "No stop · miss", icon: WarningIcon, cls: "border border-control-border text-ink", iconCls: "text-ink-2" },
  // not scored: the reason is part of the label (B5), never a bare "Error"
  timeout: { label: (r) => `Not scored · ${r.result?.detail ?? "timeout"}`, icon: WarningOctagonIcon, cls: "bg-serious/16 text-ink", iconCls: "text-serious" },
  error: { label: (r) => `Not scored · ${r.result?.detail ?? "no reason recorded"}`, icon: WarningOctagonIcon, cls: "bg-serious/16 text-ink", iconCls: "text-serious" },
  running: { label: () => "Replaying…", icon: CircleNotchIcon, cls: "text-ink", iconCls: "text-ink-2" },
  queued: { label: () => "Queued", icon: ClockIcon, cls: "text-ink-2", iconCls: "text-ink-3" },
};

export function OutcomePill({ row }: { row: Row }) {
  const o = OUTCOME[row.outcome];
  const I = o.icon;
  return (
    <span data-outcome={row.outcome} className={`inline-flex min-h-5 items-center gap-1.5 whitespace-nowrap rounded-full px-2 ${o.cls}`}>
      <I size={12} weight={iconWeight(12)} className={`shrink-0 ${o.iconCls}`} aria-hidden />
      {o.label(row)}
    </span>
  );
}

const fmtKm = (km: number | undefined) => (km === undefined ? "–" : km < 100 ? `${km.toFixed(1)} km` : `${Math.round(km).toLocaleString("en-US")} km`);
/**
 * The one distance on this screen: epicentre -> the site's station (corpus `site_station_km`), where the warning time is
 * measured. It is the same field the warning-by-distance chart, its tooltip and its headline use (UI gate 2, N11), so a
 * row and its dot can never disagree. Epicentre -> site (`dist_km`) is not shown: for a fixed site it differs by the
 * site-to-station offset, and for an epicentral site it is 0 by construction.
 */
const fmtDist = (meta: Row["meta"]) => fmtKm(meta?.site_station_km);
/** the column header names the scale ("M"), so the cell is the number only */
const fmtMag = (m: number | undefined) => (m === undefined ? "–" : m.toFixed(1));
/** "4.1 s" of warning; a stop after the strong shaking reached the site reads "late 1.6 s" (UI review 3, m4) */
const fmtWarn = (r: Row) => {
  if (!(r.result && r.result.got === "stop" && typeof r.result.warning_s === "number")) return "–";
  const w = Number(r.result.warning_s.toFixed(1));
  return w < 0 ? `late ${Math.abs(w).toFixed(1)} s` : `${w.toFixed(1)} s`;
};
const done = (r: Row) => r.outcome !== "queued" && r.outcome !== "running";

/**
 * The per-event table's columns. It fits its container without scrolling sideways (final captures, defect 4: at 880 px
 * it kept min-w-[880px] in a 741 px panel). Below a 1120 px container (the nine columns need ~1080 px), Class and
 * Network fold into the event cell (column priority) and the long headers take two fixed lines in the same words used
 * everywhere else (UI review 3, M4: "Dist (km)" and "Dec → cmd" lost their meaning without the tooltip); below 720 px
 * the rows become cards.
 */
const COLUMNS: { name: string; lines?: [string, string]; cls: string }[] = [
  { name: "Event", cls: "pl-0" },
  { name: "Class", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Network", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Magnitude (M)", lines: ["Magnitude", "(M)"], cls: "text-right" },
  { name: "Epicentre → site station (km)", lines: ["Epicentre →", "station (km)"], cls: "text-right" },
  // folds with Class and Network below 1120 px: the Got pill already says whether the outcome matched it
  { name: "Expected", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Got", cls: "" },
  { name: "Warning", cls: "text-right" },
  { name: "Decision → command", lines: ["Decision →", "command"], cls: "text-right" },
  // UI review 3, M7: the rows that open their event review carry a chevron, as on Events and the 390 cards
  { name: "Opens event review", cls: "w-6 pr-0" },
];

export function ValidationTable({ rows, stale = false }: { rows: Row[]; stale?: boolean }) {
  const router = useRouter();
  const [cls, setCls] = useState<string>("all");
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length };
    for (const r of rows) if (r.class) c[r.class] = (c[r.class] ?? 0) + 1;
    return c;
  }, [rows]);
  const shown = filterRows(rows, cls);
  const filters = [{ id: "all", label: "All" }, ...CLASSES.map((c) => ({ id: c.id, label: c.label }))];

  return (
    <div data-stale={stale || undefined} className="@container">
      <div role="group" aria-label="Filter by class" className="flex flex-wrap gap-1.5">
        {filters.map((f) => {
          const on = cls === f.id;
          const n = counts[f.id] ?? 0;
          return (
            <button
              key={f.id}
              type="button"
              aria-pressed={on}
              onClick={() => setCls(f.id)}
              disabled={f.id !== "all" && n === 0}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-body transition-colors duration-150 disabled:cursor-not-allowed disabled:text-ink-off ${
                on ? "border-ink bg-raised text-ink" : "border-control-border text-ink-2 hover:text-ink"
              }`}
            >
              {f.label}
              <span className="font-mono text-ink-2">{n}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-3 hidden overflow-x-auto @min-[720px]:block" role="region" aria-label="Validation results table">
        <table className="w-full border-collapse text-body">
          <caption className="sr-only">Validation results per event{cls !== "all" ? `, ${CLASS_LABEL[cls]} only` : ""}</caption>
          <thead>
            <tr className="text-left">
              {COLUMNS.map((c) => (
                <th key={c.name} scope="col" aria-label={c.lines || c.name === "Opens event review" ? c.name : undefined} className={`label-micro h-10 whitespace-nowrap border-b border-hairline px-2 pb-1.5 align-bottom font-medium @min-[1120px]:h-7 ${c.cls}`}>
                  {c.lines ? (
                    <>
                      <span data-compact className="block @min-[1120px]:hidden">
                        <span className="block">{c.lines[0]}</span>
                        <span className="block">{c.lines[1]}</span>
                      </span>
                      <span className="hidden @min-[1120px]:inline">{c.name}</span>
                    </>
                  ) : c.name === "Opens event review" ? (
                    <span className="sr-only">{c.name}</span>
                  ) : (
                    c.name
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const href = r.result?.review_id ? `/events/${encodeURIComponent(r.result.review_id)}` : undefined;
              return (
                <tr
                  key={r.id}
                  data-testid={`vrow-${r.id}`}
                  onClick={href ? () => router.push(href) : undefined}
                  className={`h-8 border-b border-divider ${href ? "cursor-pointer hover:bg-white/[0.03] focus-within:bg-white/[0.03]" : ""} ${r.outcome === "queued" ? "text-ink-2" : ""}`}
                >
                  {/* N10: the event's title, its id as an 11 px mono second line (as in Events) */}
                  <td className="max-w-[300px] py-1 pl-0 pr-2">
                    {href ? (
                      <Link href={href} onClick={(e) => e.stopPropagation()} className="block text-ink hover:underline hover:decoration-ink-3 hover:underline-offset-2">
                        <TitleText text={titleOf(r.meta)?.title ?? r.id} />
                      </Link>
                    ) : (
                      <span className={`block ${done(r) ? "text-ink-2" : ""}`} title={done(r) ? "No event was recorded for this replay" : undefined}>
                        <TitleText text={titleOf(r.meta)?.title ?? r.id} />
                      </span>
                    )}
                    {titleOf(r.meta) && <span className="block truncate font-mono text-micro text-ink-3">{r.id}</span>}
                    {/* below the wide layout: the Class and Network columns, folded in here */}
                    <span data-testid="event-fold" className="block text-micro text-ink-3 @min-[1120px]:hidden">
                      {/* each segment whole, breaking only between them (M6) */}
                      <span className="whitespace-nowrap">{r.class ? CLASS_LABEL[r.class] ?? r.class : "–"}</span>
                      {r.meta?.networks ? <> <span className="whitespace-nowrap">· <span className="font-mono">{r.meta.networks}</span></span></> : null}{" "}
                      <span className="whitespace-nowrap">· expected {r.expected === "stop" ? "stop" : "no stop"}</span>
                    </span>
                  </td>
                  <td className="hidden whitespace-nowrap px-2 text-ink-2 @min-[1120px]:table-cell">{r.class ? CLASS_LABEL[r.class] ?? r.class : "–"}</td>
                  <td className="hidden px-2 font-mono text-ink-2 @min-[1120px]:table-cell">{r.meta?.networks ?? "–"}</td>
                  <td className="px-2 text-right font-mono text-ink-2">{fmtMag(r.meta?.mag)}</td>
                  <td className="whitespace-nowrap px-2 text-right font-mono text-ink-2">{fmtDist(r.meta).replace(/ km$/, "")}</td>
                  <td className="hidden whitespace-nowrap px-2 text-ink-2 @min-[1120px]:table-cell">{r.expected === "stop" ? "Stop" : "No stop"}</td>
                  <td className="px-2 py-1">
                    <OutcomePill row={r} />
                  </td>
                  <td className="whitespace-nowrap px-2 text-right font-mono text-ink-2">{fmtWarn(r)}</td>
                  <td className={`whitespace-nowrap px-2 text-right font-mono ${r.result?.decide_to_cmd_us != null ? "text-ink" : "text-ink-2"}`}>{fmtUs(r.result?.decide_to_cmd_us)}</td>
                  <td className="pr-0 text-right">{href && <CaretRightIcon data-testid="row-chevron" size={14} weight={iconWeight(14)} className="inline text-ink-3" aria-hidden />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ul className="mt-3 flex flex-col divide-y divide-divider border-t border-divider @min-[720px]:hidden">
        {shown.map((r) => {
          const href = r.result?.review_id ? `/events/${encodeURIComponent(r.result.review_id)}` : undefined;
          const body = (
            <>
              <div className="min-w-0 flex-1">
                <p className="text-body text-ink"><TitleText text={titleOf(r.meta)?.title ?? r.id} /></p>
                {titleOf(r.meta) && <p className="truncate font-mono text-micro text-ink-3">{r.id}</p>}
                <p data-testid="vcard-meta" className="mt-0.5 text-body text-ink-2">
                  {[r.class ? CLASS_LABEL[r.class] : undefined, r.meta?.site_station_km !== undefined ? `${fmtDist(r.meta)} from the epicentre to the site station` : undefined, `expected ${r.expected === "stop" ? "stop" : "no stop"}`, r.meta?.networks]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <OutcomePill row={r} />
                  {/* labelled, as on every other screen (UI review 3, M5) */}
                  {r.result?.decide_to_cmd_us != null && (
                    <span className="text-body text-ink-2">
                      decision → command <span className="font-mono text-ink">{fmtUs(r.result.decide_to_cmd_us)}</span>
                    </span>
                  )}
                  {fmtWarn(r) !== "–" && <span className="text-body text-ink-2">warning <span className="font-mono">{fmtWarn(r)}</span></span>}
                </div>
              </div>
              {href && <CaretRightIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-3" aria-hidden />}
            </>
          );
          return (
            <li key={r.id} data-testid={`vcard-${r.id}`}>
              {href ? (
                <Link href={href} className="flex items-center gap-3 py-3">
                  {body}
                </Link>
              ) : (
                <div className="flex items-center gap-3 py-3">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      {shown.length === 0 && <p className="mt-3 text-body text-ink-2">No events of this class in this run.</p>}
    </div>
  );
}
