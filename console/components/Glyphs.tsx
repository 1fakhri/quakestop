// QuakeStop's own glyph set (design-direction.md, "Visual identity v2"): drawn for this product on a 16 px grid,
// 1.75 px stroke (non-scaling, so it stays 1.75 px at every size), square caps, mitred corners. Rail and seismic
// metaphors where the product has them: the buffer stop (⊣) for "stop", a seismogram for "detecting", a platform
// track for "line". The names match the icon names the console used before, so call sites read the same.
import type { ComponentType, SVGProps } from "react";

export interface GlyphProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  size?: number;
  /** accepted for call-site compatibility; the stroke is fixed */
  weight?: string;
}
export type Icon = ComponentType<GlyphProps>;

function glyph(name: string, body: React.ReactNode, filled = false): Icon {
  function G({ size = 16, weight: _w, className = "", ...rest }: GlyphProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="square"
        strokeLinejoin="miter"
        data-glyph={name}
        className={`shrink-0 ${className}`}
        focusable="false"
        {...rest}
      >
        <g vectorEffect="non-scaling-stroke">{body}</g>
      </svg>
    );
  }
  G.displayName = `Glyph(${name})`;
  return G;
}

const P = (d: string) => <path d={d} vectorEffect="non-scaling-stroke" />;
const mirror = (n: React.ReactNode) => <g transform="translate(16 0) scale(-1 1)">{n}</g>;

export const ArrowRightIcon = glyph("arrow-right", P("M2 8 H13 M9 4 L13 8 L9 12"));
export const ArrowLeftIcon = glyph("arrow-left", P("M14 8 H3 M7 4 L3 8 L7 12"));
export const ArrowUpIcon = glyph("arrow-up", P("M8 14 V3 M4 7 L8 3 L12 7"));
export const ArrowDownIcon = glyph("arrow-down", P("M8 2 V13 M4 9 L8 13 L12 9"));
export const ArrowClockwiseIcon = glyph("redo", P("M12.6 9 A4.75 4.75 0 1 1 11 4.6 M11.5 1.5 V5 H8"));
export const ArrowCounterClockwiseIcon = glyph("reset", mirror(P("M12.6 9 A4.75 4.75 0 1 1 11 4.6 M11.5 1.5 V5 H8")));
export const ArrowSquareOutIcon = glyph("open", P("M9.5 2.5 H13.5 V6.5 M13.5 2.5 L7.5 8.5 M11.5 9.5 V13.5 H2.5 V4.5 H6.5"));
export const CaretDownIcon = glyph("caret-down", P("M4 6 L8 10 L12 6"));
export const CaretRightIcon = glyph("caret-right", P("M6 4 L10 8 L6 12"));
export const CheckIcon = glyph("check", P("M3 8.5 L6.5 12 L13 4.5"));
export const CircleIcon = glyph("idle", <circle cx="8" cy="8" r="5" vectorEffect="non-scaling-stroke" />);
/** in progress: a static three-quarter ring (no spinning: looping motion is reserved for nothing) */
export const CircleNotchIcon = glyph("in-progress", P("M8 3 A5 5 0 1 1 3 8"));
export const ClockCounterClockwiseIcon = glyph("history", P("M3.2 9.5 A5 5 0 1 0 4.4 4.6 M2.5 2 V5 H5.5 M8.5 5.5 V8.5 L10.5 10"));
export const ClockIcon = glyph("clock", <>{P("M8 5 V8.5 L10.5 10")}<circle cx="8" cy="8" r="5.75" vectorEffect="non-scaling-stroke" /></>);
export const CopyIcon = glyph("copy", P("M5.5 5.5 H13.5 V13.5 H5.5 Z M10.5 5.5 V2.5 H2.5 V10.5 H5.5"));
export const CpuIcon = glyph("process", P("M4 4 H12 V12 H4 Z M6.5 6.5 H9.5 V9.5 H6.5 Z M6 1.5 V4 M10 1.5 V4 M6 12 V14.5 M10 12 V14.5 M1.5 6 H4 M1.5 10 H4 M12 6 H14.5 M12 10 H14.5"));
/** platform doors: two leaves */
export const DoorIcon = glyph("doors", P("M1.5 2 H6 V14 M10 14 V2 H14.5"));
export const DownloadSimpleIcon = glyph("download", P("M8 2 V10 M4.5 6.5 L8 10 L11.5 6.5 M2.5 13.5 H13.5"));
/** lift: two guide rails with the car between them */
export const ElevatorIcon = glyph("lift", P("M2.5 1 V15 M13.5 1 V15 M5.5 5 H10.5 V11 H5.5 Z"));
/** escalator: the step line */
export const EscalatorUpIcon = glyph("escalator", P("M1.5 13.5 H5 L11 4.5 H14.5"));
export const FlaskIcon = glyph("drill", P("M6 2 V6.5 L2.5 13.5 H13.5 L10 6.5 V2 M4.5 2 H11.5"));
/** settings: two set-points on two rails */
export const GearSixIcon = glyph("settings", P("M2 4.5 H14 M2 11.5 H14 M5.5 2 V7 M10.5 9 V14"));
export const KeyIcon = glyph("key", <>{P("M8 8 L2 14 M4 12 L5.5 13.5")}<circle cx="10.5" cy="5.5" r="3.25" vectorEffect="non-scaling-stroke" /></>);
export const ListChecksIcon = glyph("validation", P("M1.5 4 L3.25 5.75 L6 3 M1.5 10.5 L3.25 12.25 L6 9.5 M8.5 4.5 H14.5 M8.5 11 H14.5"));
/** line: a track with two platforms */
export const PathIcon = glyph("line", P("M1.5 8 H14.5 M4.5 5 V11 M11.5 5 V11"));
export const PlayIcon = glyph("play", P("M5 3 V13 L13 8 Z"));
export const PlugsConnectedIcon = glyph("linked", P("M1.5 8 H14.5 M6 5 V11 M10 5 V11"));
export const PlugsIcon = glyph("unlinked", P("M1.5 8 H5 M11 8 H14.5 M5 5 V11 M11 5 V11"));
export const QuestionIcon = glyph("unknown", P("M5.75 5.75 A2.4 2.4 0 1 1 8 8.4 V10 M8 12.5 V12.6"));
/** confirmed safe: the product's stroke check, never boxed (a boxed check reads as a form control; UI review 5 #10) */
export const ShieldCheckIcon = glyph("safe", P("M2 8.75 L6 12.75 L14 3.5"));
export const ShieldIcon = glyph("held", P("M2 2 H14 V14 H2 Z"));
export const ShieldWarningIcon = glyph("degraded", P("M2 2 H14 V14 H2 Z M8 4.75 V9 M8 11.25 V11.35"));
/** stop: the rail buffer stop (⊣) */
export const StopIcon = glyph("stop", P("M1.5 8 H10 M12 3 V13"));
export const TimerIcon = glyph("timing", <>{P("M8 6 V9.5 M6 1.5 H10 M8 1.5 V3.5")}<circle cx="8" cy="9.5" r="5" vectorEffect="non-scaling-stroke" /></>);
/** caution: a solid sign triangle with a dark "!" (signage, not a line icon) */
export const WarningIcon = glyph("caution", <><path d="M8 1.25 L15 14.25 H1 Z" fill="currentColor" stroke="none" /><path d="M8 6 V9.75 M8 11.75 V11.85" stroke="var(--color-page)" strokeWidth={2} vectorEffect="non-scaling-stroke" /></>);
/** fault: a solid octagon with a dark "!" */
export const WarningOctagonIcon = glyph("fault", <><path d="M5.25 1 H10.75 L15 5.25 V10.75 L10.75 15 H5.25 L1 10.75 V5.25 Z" fill="currentColor" stroke="none" /><path d="M8 4.5 V8.75 M8 11.25 V11.35" stroke="var(--color-page)" strokeWidth={2} vectorEffect="non-scaling-stroke" /></>);
/** detecting: a seismogram with one P-wave spike */
export const WaveSineIcon = glyph("detecting", P("M1 8.5 H4 L5.5 4 L7.5 13 L9.5 6 L11 8.5 H15"));
export const XIcon = glyph("close", P("M3.5 3.5 L12.5 12.5 M12.5 3.5 L3.5 12.5"));

/** The QuakeStop mark: a seismogram trace that runs into a rail buffer stop (⊣). */
export function Mark({ className = "", title }: { className?: string; title?: string }) {
  return (
    <svg viewBox="0 0 30 22" width={30} height={22} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="square" strokeLinejoin="miter" className={className} role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <path d="M1 12 H8 L10 5 L12.5 18 L14.5 9 L16 12 H25 M26.5 5 V19" />
    </svg>
  );
}
