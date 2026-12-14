// Hand-rolled primitives on the tokens (no default component-library look).
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

export function Panel({ title, titleId, meta, stamp, children, className = "", bodyClassName = "", as: Tag = "section", ...rest }: {
  title?: ReactNode; meta?: ReactNode;
  /** id on the panel title, for a chart or region inside it to name itself by (aria-labelledby) */
  titleId?: string;
  /** "Last known <time>": the panel shows a frozen snapshot (target lost); shown in the header, before meta */
  stamp?: ReactNode;
  children: ReactNode; className?: string; bodyClassName?: string; as?: "section" | "div"; "aria-label"?: string;
}) {
  return (
    // v2: no slab. A section on the page surface, opened by a full-width rule; its title is a 16 px heading with the
    // meta inline after it (no title-left / caption-right card header). design-direction.md, taste-test rulings 1-2.
    <Tag className={`flex min-w-0 flex-col border-t border-divider ${className}`} {...rest}>
      {(title || meta || stamp) && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 pt-3.5">
          {title && <h2 id={titleId} className="text-[19px] font-semibold leading-6 text-ink">{title}</h2>}
          {(meta || stamp) && (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-body text-ink-2">
              {stamp && <StaleStamp>{stamp}</StaleStamp>}
              {meta}
            </div>
          )}
        </div>
      )}
      <div className={`min-h-0 flex-1 pb-4 pt-3 ${bodyClassName}`}>{children}</div>
    </Tag>
  );
}

/** "Last known 19:17:27" chip on a frozen panel. */
export function StaleStamp({ children }: { children: ReactNode }) {
  return (
    <span data-testid="stale-stamp" className="stale-hatch inline-block whitespace-nowrap px-1.5 text-body text-ink-2">
      {children}
    </span>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost"; size?: "sm" | "md" };

/**
 * Primary: #2a2d32 fill, ink text, 1 px control border, weight 600 (peak brightness belongs to state colours).
 * Disabled (every variant): transparent fill, 1 px #3a3d42 border, #5a5e67 text; callers add a reason line.
 */
export const Button = forwardRef<HTMLButtonElement, BtnProps>(function Button({ variant = "secondary", size = "md", className = "", ...rest }, ref) {
  const v =
    variant === "primary"
      ? "border border-control-border bg-btn font-semibold text-ink hover:bg-btn-hover"
      : variant === "secondary"
        ? "border border-control-border bg-transparent font-semibold text-ink hover:bg-btn"
        : "border border-transparent font-medium text-ink-2 hover:bg-white/5 hover:text-ink";
  const off = "disabled:border-control-off disabled:bg-transparent disabled:text-ink-off disabled:hover:bg-transparent";
  const s = size === "sm" ? "h-8 px-3 text-body" : "h-9 px-3.5 text-[15px]";
  return (
    <button
      ref={ref}
      type="button"
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control transition-[background-color,border-color] duration-150 disabled:cursor-not-allowed ${v} ${variant === "ghost" ? "disabled:border-transparent disabled:bg-transparent disabled:text-ink-off" : off} ${s} ${className}`}
      {...rest}
    />
  );
});

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-grid h-[18px] min-w-[18px] place-items-center rounded-control border border-control-border px-1 text-micro text-ink-2">{children}</kbd>;
}

/** Static skeleton block (no shimmer: no idle animation). */
export function Skel({ className = "" }: { className?: string }) {
  return <div aria-hidden className={`rounded-control bg-white/[0.04] ${className}`} />;
}

/** Loading state wrapper: role=status + aria-busy, with a visually hidden h1 so the page always has one. */
export function Loading({ label, title, children, className = "" }: { label: string; title: string; children: ReactNode; className?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className={className}>
      <h1 className="sr-only">{title}</h1>
      {children}
    </div>
  );
}

/**
 * Segmented control (Event review's time window, Validation's Chart/Table, filters): v2 text tabs, the selected one
 * in ink, semibold, with a 2 px ink underline (taste test 3, ruling 3: no boxed segmented controls).
 */
export function Segmented<T extends string | boolean>({ label, options, value, onChange, size = "sm" }: {
  label: string;
  options: { value: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (v: T) => void;
  size?: "sm" | "md";
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex flex-wrap gap-x-4">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={value === o.value}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={`${size === "md" ? "h-8" : "h-7"} border-b-2 text-body transition-colors duration-150 disabled:cursor-not-allowed disabled:text-ink-off ${
            value === o.value ? "border-ink font-semibold text-ink" : "border-transparent text-ink-2 hover:text-ink"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
