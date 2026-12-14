"use client";
// Per-event table of a validation run, filterable by corpus class (text tabs). Each finished row opens Event review.
// v2: rows are neutral; only a miss or a false stop is marked (the amber diamond and a word), a result that could not be
// scored carries the fault glyph and its reason. The event's title is the visible name; its corpus ID is in the row's
// title attribute (taste test 5, ruling 4). Numbers are Barlow tabular. Phones (a container under 720 px) get rows as
// stacked items instead of a sideways-scrolling table.
import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CaretRightIcon, WarningOctagonIcon } from "@/components/Glyphs";
import { CLASSES, CLASS_LABEL, filterRows, type Outcome, type Row } from "@/lib/validation";
import { fmtUs } from "@/lib/format";
import { titleOf } from "@/lib/titles";
import { Segmented } from "./ui";
import { iconWeight } from "./Status";
import { TitleText } from "./TitleText";

/**
 * The caution marker (taste test 4, ruling 6): a small solid amber diamond beside its word. Drawn here until it moves
 * into Glyphs.tsx (10 × 10, the 16 px grid's diamond scaled to the row's x-height).
 */
export function CautionDiamond({ className = "", label = "Caution" }: { className?: string; label?: string }) {
  return (
    <svg role="img" aria-label={label} width={10} height={10} viewBox="0 0 10 10" className={`inline-block shrink-0 text-[#fbb315] ${className}`} focusable="false">
      <path d="M5 0 L10 5 L5 10 L0 5 Z" fill="currentColor" />
    </svg>
  );
}

const OUTCOME: Record<Outcome, { label: (r: Row) => string; mark?: "caution" | "fault"; cls: string }> = {
  correct: { label: (r) => (r.expected === "stop" ? "Stop" : "No stop"), cls: "text-ink" },
  false_stop: { label: () => "False stop", mark: "caution", cls: "font-semibold text-ink" },
  miss: { label: () => "Missed", mark: "caution", cls: "font-semibold text-ink" },
  // not scored: the reason is part of the label (B5), never a bare "Error"
  timeout: { label: (r) => `Not scored · ${r.result?.detail ?? "timeout"}`, mark: "fault", cls: "text-ink" },
  error: { label: (r) => `Not scored · ${r.result?.detail ?? "no reason recorded"}`, mark: "fault", cls: "text-ink" },
  running: { label: () => "Replaying…", cls: "text-ink" },
  queued: { label: () => "Queued", cls: "text-ink-2" },
};

const flagged = (r: Row) => r.outcome === "miss" || r.outcome === "false_stop";

export function OutcomePill({ row }: { row: Row }) {
  const o = OUTCOME[row.outcome];
  return (
    <span data-outcome={row.outcome} className={`inline-flex items-center gap-1.5 whitespace-nowrap ${o.cls}`}>
      {o.mark === "caution" && <CautionDiamond />}
      {o.mark === "fault" && <WarningOctagonIcon size={14} weight={iconWeight(14)} className="shrink-0 text-serious" aria-label="Fault" role="img" />}
      {o.label(row)}
    </span>
  );
}

/** a plain decimal point and no thousands separator, so "8335 km" never reads as a decimal comma next to "16.1 km" */
const fmtKm = (km: number | undefined) => (km === undefined ? "–" : km < 100 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`);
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

const GLITCH: Record<string, string> = { spike: "station spike", gap: "data gap", flatline: "flat-lined station" };
/** The visible name: the corpus title; a glitch (no catalogue event) is named by what was injected, with its ID. */
function EventTitle({ r }: { r: Row }) {
  const t = titleOf(r.meta)?.title;
  if (t) return <TitleText text={t} />;
  const g = r.class === "glitch" ? /^glitch-([a-z]+)-/.exec(r.id)?.[1] : undefined;
  if (g) return <>Glitch: {GLITCH[g] ?? g} <span className="text-ink-2">{r.id.replace(/^glitch-[a-z]+-/, "")}</span></>;
  return <span className="font-mono">{r.id}</span>;
}

/**
 * The per-event table's columns. It fits its container without scrolling sideways (final captures, defect 4). Below a
 * 1120 px container Class, Network and Expected fold into the event cell (column priority) and the long headers take
 * two fixed lines in the same words used everywhere else (UI review 3, M4); below 720 px the rows stack.
 */
const COLUMNS: { name: string; lines?: [string, string]; cls: string }[] = [
  { name: "Event", cls: "pl-2.5" },
  { name: "Class", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Network", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Magnitude (M)", lines: ["Magnitude", "(M)"], cls: "text-right" },
  { name: "Epicentre → site station (km)", lines: ["Epicentre →", "station (km)"], cls: "text-right" },
  { name: "Expected", cls: "hidden @min-[1120px]:table-cell" },
  { name: "Got", cls: "" },
  { name: "Warning", cls: "text-right" },
  { name: "Decision → command", lines: ["Decision →", "command"], cls: "text-right" },
  // UI review 3, M7: the rows that open their event review carry a chevron
  { name: "Opens event review", cls: "w-8 pr-2.5" },
];

export function ValidationTable({ rows, stale = false, title }: { rows: Row[]; stale?: boolean; /** the section heading, set on one line with the class filter */ title?: ReactNode }) {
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
      {/* the heading and the class filter on one line (UI review 5, #16: the rows start higher) */}
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 pt-2">
        {title}
        <Segmented
          label="Filter by class"
          size="md"
          value={cls}
          onChange={setCls}
          options={filters.map((f) => ({ value: f.id, label: `${f.label} ${counts[f.id] ?? 0}`, disabled: f.id !== "all" && !counts[f.id] }))}
        />
        <span className="text-[14px] leading-5 text-ink-2 @min-[1120px]:ml-auto">select a row to open its review</span>
      </div>

      <div className="mt-2 hidden @min-[720px]:block" role="region" aria-label="Validation results table">
        <table className="w-full border-collapse text-[16px] leading-[22px]">
          <caption className="sr-only">Validation results per event{cls !== "all" ? `, ${CLASS_LABEL[cls]} only` : ""}</caption>
          <thead>
            <tr className="text-left">
              {COLUMNS.map((c) => (
                <th key={c.name} scope="col" aria-label={c.lines || c.name === "Opens event review" ? c.name : undefined} className={`h-11 whitespace-nowrap px-2.5 pb-2 align-bottom text-[14px] font-medium leading-5 text-ink-2 @min-[1120px]:h-8 ${c.cls}`}>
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
              const flag = flagged(r);
              return (
                <tr
                  key={r.id}
                  data-testid={`vrow-${r.id}`}
                  title={r.id}
                  onClick={href ? () => router.push(href) : undefined}
                  data-flag={flag || undefined}
                  className={`border-t border-divider ${href ? "cursor-pointer hover:bg-white/[0.04] focus-within:bg-white/[0.04]" : ""} ${r.outcome === "queued" ? "text-ink-2" : ""}`}
                >
                  <td className="h-[48px] py-2 pl-2.5 pr-2.5">
                    {href ? (
                      <Link href={href} onClick={(e) => e.stopPropagation()} className="block text-ink hover:underline hover:decoration-ink-2 hover:underline-offset-2">
                        <EventTitle r={r} />
                      </Link>
                    ) : (
                      <span className={`block ${done(r) ? "text-ink-2" : ""}`} title={done(r) ? "No event was recorded for this replay" : undefined}>
                        <EventTitle r={r} />
                      </span>
                    )}
                    {/* below the wide layout: the Class, Network and Expected columns, folded in here */}
                    <span data-testid="event-fold" className="block text-[14px] leading-5 text-ink-2 @min-[1120px]:hidden">
                      {/* each segment whole, breaking only between them (M6) */}
                      <span className="whitespace-nowrap">{r.class ? CLASS_LABEL[r.class] ?? r.class : "–"}</span>
                      {r.meta?.networks ? <> <span className="whitespace-nowrap">· {r.meta.networks}</span></> : null}{" "}
                      <span className="whitespace-nowrap">· expected {r.expected === "stop" ? "stop" : "no stop"}</span>
                    </span>
                  </td>
                  <td className="hidden whitespace-nowrap px-2.5 text-ink @min-[1120px]:table-cell">{r.class ? CLASS_LABEL[r.class] ?? r.class : "–"}</td>
                  <td className="hidden px-2.5 text-ink @min-[1120px]:table-cell">{r.meta?.networks?.split(",").join(", ") ?? "–"}</td>
                  <td className="px-2.5 text-right text-ink">{fmtMag(r.meta?.mag)}</td>
                  <td className="whitespace-nowrap px-2.5 text-right text-ink">{fmtDist(r.meta).replace(/ km$/, "")}</td>
                  <td className="hidden whitespace-nowrap px-2.5 text-ink @min-[1120px]:table-cell">{r.expected === "stop" ? "Stop" : "No stop"}</td>
                  <td className="px-2.5">
                    <OutcomePill row={r} />
                  </td>
                  <td className={`whitespace-nowrap px-2.5 text-right ${fmtWarn(r) === "–" ? "text-ink-2" : "text-ink"}`}>{fmtWarn(r)}</td>
                  <td className={`whitespace-nowrap px-2.5 text-right ${r.result?.decide_to_cmd_us != null ? "text-ink" : "text-ink-2"}`}>{fmtUs(r.result?.decide_to_cmd_us)}</td>
                  <td className="pr-2.5 text-right">{href && <CaretRightIcon data-testid="row-chevron" size={14} weight={iconWeight(14)} className="inline text-ink-2" aria-hidden />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ul className="mt-2 flex flex-col border-b border-divider @min-[720px]:hidden">
        {shown.map((r) => {
          const href = r.result?.review_id ? `/events/${encodeURIComponent(r.result.review_id)}` : undefined;
          const body = (
            <>
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-medium leading-[22px] text-ink"><EventTitle r={r} /></p>
                <p data-testid="vcard-meta" className="mt-0.5 text-[14px] leading-5 text-ink-2">
                  {[r.class ? CLASS_LABEL[r.class] : undefined, r.meta?.site_station_km !== undefined ? `${fmtDist(r.meta)} from the epicentre to the site station` : undefined, `expected ${r.expected === "stop" ? "stop" : "no stop"}`, r.meta?.networks]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[15px] leading-[22px]">
                  <OutcomePill row={r} />
                  {/* labelled, as on every other screen (UI review 3, M5) */}
                  {r.result?.decide_to_cmd_us != null && (
                    <span className="text-ink-2">
                      decision → command <span className="text-ink">{fmtUs(r.result.decide_to_cmd_us)}</span>
                    </span>
                  )}
                  {fmtWarn(r) !== "–" && <span className="text-ink-2">warning <span className="text-ink">{fmtWarn(r)}</span></span>}
                </div>
              </div>
              {href && <CaretRightIcon size={14} weight={iconWeight(14)} className="shrink-0 text-ink-2" aria-hidden />}
            </>
          );
          return (
            <li key={r.id} data-testid={`vcard-${r.id}`} data-flag={flagged(r) || undefined} title={r.id} className="-mx-2.5 border-t border-divider px-2.5">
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
