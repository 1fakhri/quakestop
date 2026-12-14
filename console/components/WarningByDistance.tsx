"use client";
// W3: warning time against the site station's epicentral distance, one dot per stop-labelled event the run stopped.
// dataviz method: one axis pair, thin marks (9 px dots with a 2 px page ring), recessive hairline grid, the blind
// zone (warning <= 0) shaded and keyed in the caption under the axis (no label on the data), the zone's observed edge
// a dashed line named above the plot, site mode by shape (filled / hollow) in the caption, never colour alone; hover and keyboard focus show the same tooltip; a table view carries every value.
// Keyboard (UI gate 2, §3): one tab stop into the chart (a roving tabindex), arrow keys move between dots in distance
// order, Enter opens the dot's Event review. Each dot's target is an HTML link over the SVG with the standard 2 px
// focus ring, so the ring is a circle around the dot; the chart is a group named by its panel title.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { corpusTitle } from "@/lib/derive";
import { Segmented } from "./ui";
import { MIN_WARN_POINTS, fmtWarn, niceTicks, warningHeadline, warningPoints, type WarnPoint } from "@/lib/warning";
import type { CorpusEvent, ValidationRunView } from "@/lib/types";

// v2 (taste tests 3-5): ticks 14 px Barlow ink-2, the blind zone a 9 % white fill, labels off the data (the key is a
// caption under the axis, the blind zone's edge is named in the band above the plot), the last x tick right-aligned.
const PAD = { l: 52, r: 4, t: 28, b: 30 };
const INK = "#eceef0";
const INK2 = "#c3c8cd";
const PAGE = "#0f1113";
const GRID = "rgba(255,255,255,0.07)";
const ZERO = "#7c838b";
const ZONE = "rgba(255,255,255,0.09)";

export function WarningByDistance({ run, corpus, titleId }: { run: ValidationRunView | undefined; corpus: CorpusEvent[]; titleId?: string }) {
  const points = useMemo(() => warningPoints(run, corpus), [run, corpus]);
  const head = useMemo(() => warningHeadline(points), [points]);
  const [view, setView] = useState<"chart" | "table">("chart");

  if (!head) {
    return (
      <div data-testid="warn-empty">
        <p className="text-em text-ink">Too few scored stops to chart yet.</p>
        <p className="mt-1 text-[15px] leading-[22px] text-ink-2">
          This run has {points.length} stop-labelled {points.length === 1 ? "event" : "events"} it stopped with a warning time; the chart needs at
          least {MIN_WARN_POINTS}. Warning time is strong shaking at the site minus the stop decision, so it exists only for stops on events
          that reached strong shaking.
        </p>
      </div>
    );
  }

  // UI review 5, #16 / ruling 12: the lead is about 300 px tall, so the chart and its statement sit side by side
  // (the plot left, the headline, its sub and the view switch in a 300 px column right); stacked under 900 px.
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-3 min-[900px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="min-w-0 min-[900px]:order-2">
        <Segmented label="View" size="md" value={view} onChange={setView} options={[{ value: "chart", label: "Chart" }, { value: "table", label: "Table" }]} />
        <p data-testid="warn-headline" className="mt-2 text-[17px] font-semibold leading-6 text-ink">{head.text}.</p>
        {head.sub && <p data-testid="warn-sub" className="mt-1 text-[14px] leading-5 text-ink-2">{head.sub}.</p>}
        <p className="mt-2 text-[14px] leading-5 text-ink-2">Distance: epicentre to the site’s station.</p>
      </div>
      <div className="min-w-0 min-[900px]:order-1">
        {view === "chart" ? <Chart points={points} corpus={corpus} titleId={titleId} edgeKm={head.edgeKm} /> : <Table points={points} corpus={corpus} />}
      </div>
    </div>
  );
}

/** The chart's key, under the axis: the shaded zone (never labelled on the data) and the two marks; 14 px. */
function Caption() {
  return (
    <p data-testid="warn-key" className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[14px] leading-5 text-ink-2">
      <span className="inline-flex items-center gap-1.5">
        {/* 12 × 12 with a 1 px ink-2 outline, so the 9 % fill reads at legend size (UI review 5, #27) */}
        <span aria-hidden className="inline-block h-3 w-3 shrink-0 border border-ink-2" style={{ background: ZONE }} />
        blind zone: the stop came after strong shaking began
      </span>
      <span className="inline-flex items-center gap-1.5">
        <svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="4.5" fill={INK} /></svg>
        fixed site
      </span>
      <span className="inline-flex items-center gap-1.5">
        <svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="4" fill={PAGE} stroke={INK} strokeWidth="1.5" /></svg>
        site at the epicentre
      </span>
    </p>
  );
}

function name(p: WarnPoint, corpus: CorpusEvent[]): string {
  return corpusTitle(p.event_id, corpus)?.title ?? p.event_id;
}

const LABEL_W = 182;
const LABEL_H = 20;

/** (v2: the zone is keyed in the caption, not labelled in the plot; kept for a label that must sit in the zone.)
 * Top-left corner for the zone label: the first corner of the zone where it clears every dot (8 px), or null. */
export function placeLabel(dots: { x: number; y: number }[], zone: { left: number; right: number; top: number; bottom: number }): { x: number; y: number } | null {
  if (zone.bottom - zone.top < LABEL_H || zone.right - zone.left < LABEL_W) return null;
  const spots = [
    { x: zone.right - LABEL_W, y: zone.bottom - LABEL_H },
    { x: zone.left, y: zone.bottom - LABEL_H },
    { x: zone.right - LABEL_W, y: zone.top },
    { x: zone.left, y: zone.top },
  ];
  const clear = (sp: { x: number; y: number }) => dots.every((d) => d.x < sp.x - 8 || d.x > sp.x + LABEL_W + 8 || d.y < sp.y - 8 || d.y > sp.y + LABEL_H + 8);
  return spots.find(clear) ?? null;
}

function Chart({ points, corpus, titleId, edgeKm }: { points: WarnPoint[]; corpus: CorpusEvent[]; titleId?: string; edgeKm?: number }) {
  const host = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(260, Math.round(el.clientWidth))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [hover, setHover] = useState<number | null>(null);
  // roving tabindex: one stop into the chart; points are in distance order already
  const [active, setActive] = useState(0);
  const hits = useRef<(HTMLElement | null)[]>([]);
  const move = (i: number) => {
    const j = Math.max(0, Math.min(points.length - 1, i));
    setActive(j);
    hits.current[j]?.focus();
  };
  const onKey = (e: React.KeyboardEvent, i: number) => {
    const k = e.key;
    if (k === "ArrowRight" || k === "ArrowDown") move(i + 1);
    else if (k === "ArrowLeft" || k === "ArrowUp") move(i - 1);
    else if (k === "Home") move(0);
    else if (k === "End") move(points.length - 1);
    else return;
    e.preventDefault();
  };
  const narrow = W < 480;
  // ≈ 300 px lead (ruling 12): the plot 210 px on desktop; one x-domain at every width (UI review 5, #27), a phone
  // labels every other tick of it
  const H = narrow ? 240 : 182;
  const xs = niceTicks(0, Math.max(...points.map((p) => p.dist_km)) * 1.05, 6);
  const xLabelled = (i: number) => !narrow || xs.ticks.length <= 5 || i % 2 === 0 || i === xs.ticks.length - 1;
  const ys = niceTicks(Math.min(-1, ...points.map((p) => p.warning_s)), Math.max(1, ...points.map((p) => p.warning_s)), 5);
  const x = (km: number) => PAD.l + ((km - xs.lo) / (xs.hi - xs.lo)) * (W - PAD.l - PAD.r);
  const y = (s: number) => PAD.t + ((ys.hi - s) / (ys.hi - ys.lo)) * (H - PAD.t - PAD.b);
  const y0 = y(0);
  const h = hover !== null ? points[hover] : undefined;
  const edgeX = edgeKm !== undefined ? x(edgeKm) : undefined;
  // the edge's label sits in the band above the plot (never on a dot), on the side with room
  const edgeRight = edgeX !== undefined && edgeX < W - 90;
  const labelOf = (p: WarnPoint) =>
    `${name(p, corpus)}: ${p.dist_km.toFixed(1)} km from the epicentre to the site station, warning ${fmtWarn(p.warning_s, 2)}${p.site_mode === "epicentral" ? ", site at the epicentre" : ", fixed site"}${p.review_id ? "" : ", no event review recorded"}`;
  return (
    <>
    <div ref={host} className="relative" data-testid="warn-chart">
      <svg width={W} height={H} role="img" aria-label={`Warning time against distance, ${points.length} stops. Arrow keys move between them; the table view lists every value.`} className="block">
        {/* blind zone: warning <= 0 */}
        <rect x={PAD.l} y={y0} width={W - PAD.l - PAD.r} height={Math.max(0, H - PAD.b - y0)} fill={ZONE} />
        {ys.ticks.map((t) => (
          <g key={`y${t}`}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={t === 0 ? ZERO : GRID} strokeWidth="1" />
            <text x={PAD.l - 8} y={y(t)} dy="0.34em" textAnchor="end" fontSize="14" fill={INK2}>
              {t === 0 ? "0 s" : `${t > 0 ? "+" : "−"}${Math.abs(t)} s`}
            </text>
          </g>
        ))}
        {xs.ticks.map((t, i) => {
          const last = i === xs.ticks.length - 1;
          if (!xLabelled(i) || (narrow && !last && i === xs.ticks.length - 2 && xs.ticks.length % 2 === 0)) return null;
          return (
            <text key={`x${t}`} x={last ? W - PAD.r : x(t)} y={H - PAD.b + 20} textAnchor={last ? "end" : i === 0 ? "start" : "middle"} fontSize="14" fill={INK2}>
              {last ? `${t} km` : t}
            </text>
          );
        })}
        {edgeX !== undefined && (
          <g data-testid="edge-mark">
            <line x1={edgeX} x2={edgeX} y1={PAD.t - 14} y2={H - PAD.b} stroke={INK2} strokeWidth="1" strokeDasharray="3 3" />
            <text x={edgeRight ? edgeX + 6 : edgeX - 6} y={PAD.t - 6} textAnchor={edgeRight ? "start" : "end"} fontSize="14" fill={INK2}>
              {edgeKm!.toFixed(1)} km
            </text>
          </g>
        )}
        {points.map((p, i) => {
          const cx = x(p.dist_km), cy = y(p.warning_s);
          const epi = p.site_mode === "epicentral";
          return (
            <g key={p.event_id} data-testid="warn-dot" data-blind={p.warning_s <= 0 || undefined}>
              <circle cx={cx} cy={cy} r={epi ? 4 : 4.5} fill={epi ? PAGE : INK} stroke={epi ? INK : "none"} strokeWidth={epi ? 1.5 : 0} />
              {/* 2 px page-colour ring keeps overlapping dots apart */}
              <circle cx={cx} cy={cy} r={6.5} fill="none" stroke={PAGE} strokeWidth="2" pointerEvents="none" />
              {hover === i && <circle cx={cx} cy={cy} r={8.5} fill="none" stroke={INK} strokeWidth="1" pointerEvents="none" />}
            </g>
          );
        })}
      </svg>
      {/* the dots' targets: one tab stop, arrows between them, Enter opens Event review */}
      <div role="group" aria-labelledby={titleId} aria-label={titleId ? undefined : "Warning time by distance"} data-testid="warn-targets" className="absolute inset-0">
        {points.map((p, i) => {
          const cx = x(p.dist_km), cy = y(p.warning_s);
          const common = {
            ref: (el: HTMLElement | null) => {
              hits.current[i] = el;
            },
            "data-testid": "warn-hit",
            "aria-label": labelOf(p),
            tabIndex: i === active ? 0 : -1,
            onKeyDown: (e: React.KeyboardEvent) => onKey(e, i),
            onFocus: () => {
              setActive(i);
              setHover(i);
            },
            onBlur: () => setHover((v) => (v === i ? null : v)),
            onPointerEnter: () => setHover(i),
            onPointerLeave: () => setHover((v) => (v === i ? null : v)),
            className: "absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full",
            style: { left: cx, top: cy },
          };
          return p.review_id ? (
            <Link key={p.event_id} href={`/events/${encodeURIComponent(p.review_id)}`} {...common} />
          ) : (
            <span key={p.event_id} role="link" aria-disabled="true" {...common} />
          );
        })}
      </div>
      {h && (
        <div
          role="tooltip"
          data-testid="warn-tooltip"
          className="pointer-events-none absolute z-10 w-max max-w-[280px] rounded-control border border-control-border bg-raised px-3 py-2 text-body shadow-none"
          style={{
            left: Math.min(Math.max(0, x(h.dist_km) - 140), W - 280),
            top: y(h.warning_s) > H / 2 ? y(h.warning_s) - 96 : y(h.warning_s) + 16,
          }}
        >
          <p className="font-medium text-ink">{name(h, corpus)}</p>
          <p className="truncate font-mono text-ink-2">{h.event_id}</p>
          <p className="mt-1 text-ink-2">
            <span className="text-ink">{fmtWarn(h.warning_s, 2)}</span> warning · <span className="whitespace-nowrap text-ink">{h.dist_km.toFixed(1)} km</span> from the epicentre to the site station
            {h.station && <> <span className="font-semibold text-ink">{h.station}</span></>}
          </p>
          <p className="text-ink-2">{h.site_mode === "epicentral" ? "site at the epicentre" : "fixed site"}</p>
        </div>
      )}
    </div>
    <Caption />
    </>
  );
}

function Table({ points, corpus }: { points: WarnPoint[]; corpus: CorpusEvent[] }) {
  return (
    // N17: no max height: every row shows, nothing to scroll into (and no keyboard trap)
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[16px] leading-[22px]" data-testid="warn-table">
        <caption className="sr-only">Warning time and distance per stop</caption>
        <thead>
          <tr className="text-left">
            {["Event", "Site station", "Epicentre → site station", "Warning", "Site"].map((hd, i) => (
              <th key={hd} scope="col" className={`whitespace-nowrap px-2.5 pb-2 text-[14px] font-medium text-ink-2 ${i === 0 ? "pl-0" : ""} ${i === 2 || i === 3 ? "text-right" : ""}`}>{hd}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.event_id} title={p.event_id} className="border-t border-divider">
              <td className="py-2.5 pl-0 pr-2.5 text-ink">
                {corpusTitle(p.event_id, corpus) ? name(p, corpus) : <span className="font-mono">{p.event_id}</span>}
              </td>
              <td className="px-2.5 text-ink">{p.station ?? "–"}</td>
              <td className="whitespace-nowrap px-2.5 text-right text-ink">{p.dist_km.toFixed(1)} km</td>
              <td className="whitespace-nowrap px-2.5 text-right text-ink">{fmtWarn(p.warning_s, 2)}</td>
              <td className="pl-2.5 text-ink-2">{p.site_mode === "epicentral" ? "at the epicentre" : "fixed"}{p.warning_s <= 0 ? " · blind zone" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
