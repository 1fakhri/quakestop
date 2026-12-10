"use client";
// W3: warning time against the site station's epicentral distance, one dot per stop-labelled event the run stopped.
// dataviz method: one axis pair, thin marks (8 px dots with a 2 px surface ring), recessive hairline grid, the blind
// zone (warning <= 0) shaded with a hatch and labelled in place, site mode by shape (filled / hollow) and in the
// legend, never colour alone; hover and keyboard focus show the same tooltip; a table view carries every value.
// Keyboard (UI gate 2, §3): one tab stop into the chart (a roving tabindex), arrow keys move between dots in distance
// order, Enter opens the dot's Event review. Each dot's target is an HTML link over the SVG with the standard 2 px
// focus ring, so the ring is a circle around the dot; the chart is a group named by its panel title.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { corpusTitle } from "@/lib/derive";
import { Segmented } from "./ui";
import { MIN_WARN_POINTS, fmtWarn, niceTicks, warningHeadline, warningPoints, type WarnPoint } from "@/lib/warning";
import type { CorpusEvent, ValidationRunView } from "@/lib/types";

const PAD = { l: 44, r: 16, t: 14, b: 40 };
const INK = "#ededee";
const PANEL = "#15171a";
const GRID = "rgba(255,255,255,0.08)";
const AXIS = "#8e919a";

export function WarningByDistance({ run, corpus, titleId }: { run: ValidationRunView | undefined; corpus: CorpusEvent[]; titleId?: string }) {
  const points = useMemo(() => warningPoints(run, corpus), [run, corpus]);
  const head = useMemo(() => warningHeadline(points), [points]);
  const [view, setView] = useState<"chart" | "table">("chart");

  if (!head) {
    return (
      <div data-testid="warn-empty">
        <p className="text-em text-ink">Too few scored stops to chart yet.</p>
        <p className="mt-1 text-body text-ink-2">
          This run has <span className="font-mono">{points.length}</span> stop-labelled {points.length === 1 ? "event" : "events"} it stopped with a warning time; the chart needs at
          least <span className="font-mono">{MIN_WARN_POINTS}</span>. Warning time is strong shaking at the site minus the stop decision, so it exists only for stops on events
          that reached strong shaking.
        </p>
      </div>
    );
  }

  return (
    <div>
      <p data-testid="warn-headline" className="text-em font-medium text-ink">{head.text}.</p>
      {head.sub && <p data-testid="warn-sub" className="mt-0.5 text-body text-ink">{head.sub}.</p>}
      <p className="mt-1 text-body text-ink-2">
        Distance is from the epicentre to the site’s station, where strong shaking is measured. Shaded: the blind zone, where the stop came after strong shaking had begun.
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Legend />
        <Segmented label="View" size="md" value={view} onChange={setView} options={[{ value: "chart", label: "Chart" }, { value: "table", label: "Table" }]} />
      </div>
      {view === "chart" ? <Chart points={points} corpus={corpus} titleId={titleId} /> : <Table points={points} corpus={corpus} />}
    </div>
  );
}

function Legend() {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-body text-ink-2" aria-label="Legend">
      <li className="flex items-center gap-1.5">
        <svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="4" fill={INK} /></svg>
        fixed site (a city point)
      </li>
      <li className="flex items-center gap-1.5">
        <svg width="12" height="12" aria-hidden><circle cx="6" cy="6" r="3.25" fill={PANEL} stroke={INK} strokeWidth="1.5" /></svg>
        site at the epicentre
      </li>
    </ul>
  );
}

function name(p: WarnPoint, corpus: CorpusEvent[]): string {
  return corpusTitle(p.event_id, corpus)?.title ?? p.event_id;
}

const LABEL_W = 182;
const LABEL_H = 20;

/** Top-left corner for the zone label: the first corner of the zone where it clears every dot (8 px), or null. */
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

function Chart({ points, corpus, titleId }: { points: WarnPoint[]; corpus: CorpusEvent[]; titleId?: string }) {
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
  const H = W < 480 ? 240 : 280;
  const xs = niceTicks(0, Math.max(...points.map((p) => p.dist_km)) * 1.05, W < 480 ? 4 : 6);
  const ys = niceTicks(Math.min(-1, ...points.map((p) => p.warning_s)), Math.max(1, ...points.map((p) => p.warning_s)), 5);
  const x = (km: number) => PAD.l + ((km - xs.lo) / (xs.hi - xs.lo)) * (W - PAD.l - PAD.r);
  const y = (s: number) => PAD.t + ((ys.hi - s) / (ys.hi - ys.lo)) * (H - PAD.t - PAD.b);
  const y0 = y(0);
  const h = hover !== null ? points[hover] : undefined;
  const zoneLabel = placeLabel(
    points.map((p) => ({ x: x(p.dist_km), y: y(p.warning_s) })),
    { left: PAD.l + 4, right: W - PAD.r - 4, top: y0 + 4, bottom: H - PAD.b - 4 },
  );
  const labelOf = (p: WarnPoint) =>
    `${name(p, corpus)}: ${p.dist_km.toFixed(1)} km from the epicentre to the site station, warning ${fmtWarn(p.warning_s, 2)}${p.site_mode === "epicentral" ? ", site at the epicentre" : ", fixed site"}${p.review_id ? "" : ", no event review recorded"}`;
  return (
    <div ref={host} className="relative mt-3" data-testid="warn-chart">
      <svg width={W} height={H} role="img" aria-label={`Warning time against distance, ${points.length} stops. Arrow keys move between them; the table view lists every value.`} className="block">
        <defs>
          <pattern id="qs-blind-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="rgba(255,255,255,0.03)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.10)" strokeWidth="2" />
          </pattern>
        </defs>
        {/* blind zone: warning <= 0 */}
        <rect x={PAD.l} y={y0} width={W - PAD.l - PAD.r} height={H - PAD.b - y0} fill="url(#qs-blind-hatch)" />
        {ys.ticks.map((t) => (
          <g key={`y${t}`}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={t === 0 ? AXIS : GRID} strokeWidth="1" />
            <text x={PAD.l - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize="12" fill={AXIS} className="font-mono">
              {t === 0 ? "0" : `${t > 0 ? "+" : "−"}${Math.abs(t)}`}
            </text>
          </g>
        ))}
        {xs.ticks.map((t) => (
          <text key={`x${t}`} x={x(t)} y={H - PAD.b + 16} textAnchor="middle" fontSize="12" fill={AXIS} className="font-mono">
            {t}
          </text>
        ))}
        <text x={PAD.l} y={H - 4} fontSize="12" fill={AXIS}>Distance, epicentre to site station (km)</text>
        <text x={PAD.l + 6} y={PAD.t + 4} dy="0.7em" fontSize="12" fill={AXIS}>Warning (s)</text>
        {/* in-place label for the shaded zone, on a background chip, only where it covers no dot (the caption says it too) */}
        {zoneLabel && (
          <g transform={`translate(${zoneLabel.x}, ${zoneLabel.y})`} data-testid="zone-label">
            <rect x={0} y={0} width={LABEL_W} height={LABEL_H} rx="4" fill={PANEL} />
            <text x={LABEL_W - 6} y={14} textAnchor="end" fontSize="12" fill="#a9abb2">Blind zone · warning ≤ 0 s</text>
          </g>
        )}
        {points.map((p, i) => {
          const cx = x(p.dist_km), cy = y(p.warning_s);
          const epi = p.site_mode === "epicentral";
          return (
            <g key={p.event_id} data-testid="warn-dot" data-blind={p.warning_s <= 0 || undefined}>
              <circle cx={cx} cy={cy} r={epi ? 3.25 : 4} fill={epi ? PANEL : INK} stroke={epi ? INK : "none"} strokeWidth={epi ? 1.5 : 0} />
              {/* 2 px surface ring keeps overlapping dots apart */}
              <circle cx={cx} cy={cy} r={6} fill="none" stroke={PANEL} strokeWidth="2" pointerEvents="none" />
              {hover === i && <circle cx={cx} cy={cy} r={7.5} fill="none" stroke={INK} strokeWidth="1" pointerEvents="none" />}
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
          <p className="truncate font-mono text-[12px] leading-4 text-ink-3">{h.event_id}</p>
          <p className="mt-1 text-ink-2">
            <span className="font-mono text-ink">{fmtWarn(h.warning_s, 2)}</span> warning · <span className="whitespace-nowrap font-mono text-ink">{h.dist_km.toFixed(1)} km</span> from the epicentre to the site station
            {h.station && <> <span className="font-mono">{h.station}</span></>}
          </p>
          <p className="text-ink-2">{h.site_mode === "epicentral" ? "site at the epicentre" : "fixed site"}</p>
        </div>
      )}
    </div>
  );
}

function Table({ points, corpus }: { points: WarnPoint[]; corpus: CorpusEvent[] }) {
  return (
    // N17: no max height: every row shows, nothing to scroll into (and no keyboard trap)
    <div className="mt-3 overflow-x-auto">
      <table className="w-full border-collapse text-body" data-testid="warn-table">
        <caption className="sr-only">Warning time and distance per stop</caption>
        <thead>
          <tr className="text-left">
            {["Event", "Site station", "Epicentre → site station", "Warning", "Site"].map((hd, i) => (
              <th key={hd} scope="col" className={`label-micro h-7 border-b border-hairline px-2 font-medium ${i === 0 ? "pl-0" : ""} ${i === 2 || i === 3 ? "text-right" : ""}`}>{hd}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.event_id} className="h-8 border-b border-divider">
              <td className="py-1 pl-0 pr-2 text-ink">
                {name(p, corpus)}
                {corpusTitle(p.event_id, corpus) && <span className="block font-mono text-micro text-ink-3">{p.event_id}</span>}
              </td>
              <td className="px-2 font-mono text-ink-2">{p.station ?? "–"}</td>
              <td className="px-2 text-right font-mono text-ink-2">{p.dist_km.toFixed(1)} km</td>
              <td className="px-2 text-right font-mono text-ink">{fmtWarn(p.warning_s, 2)}</td>
              <td className="pl-2 text-ink-2">{p.site_mode === "epicentral" ? "at the epicentre" : "fixed"}{p.warning_s <= 0 ? " · blind zone" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
