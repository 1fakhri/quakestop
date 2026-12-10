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
    <Tag className={`flex min-w-0 flex-col rounded-panel border border-hairline bg-panel ${className}`} {...rest}>
      {(title || meta || stamp) && (
        <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-divider px-4 py-2">
          {title && <h2 id={titleId} className="text-em font-medium text-ink">{title}</h2>}
          {(meta || stamp) && (
            <div className="flex min-w-0 items-center gap-3 text-body text-ink-3 sm:ml-auto">
              {stamp && <StaleStamp>{stamp}</StaleStamp>}
              {meta}
            </div>
          )}
        </div>
      )}
      <div className={`min-h-0 flex-1 p-4 ${bodyClassName}`}>{children}</div>
    </Tag>
  );
}

/** "Last known 19:17:27" chip on a frozen panel. */
export function StaleStamp({ children }: { children: ReactNode }) {
  return (
    <span data-testid="stale-stamp" className="stale-hatch inline-block h-5 whitespace-nowrap leading-[18px] rounded-full border border-control-off px-2 text-body text-ink-2">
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
        ? "border border-control-border bg-raised font-medium text-ink hover:bg-btn"
        : "border border-transparent font-medium text-ink-2 hover:bg-white/5 hover:text-ink";
  const off = "disabled:border-control-off disabled:bg-transparent disabled:text-ink-off disabled:hover:bg-transparent";
  const s = size === "sm" ? "h-7 px-2.5 text-body" : "h-8 px-3 text-body";
  return (
    <button
      ref={ref}
      type="button"
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control transition-[background-color,border-color,transform] duration-150 active:translate-y-[1px] disabled:cursor-not-allowed disabled:active:translate-y-0 ${v} ${variant === "ghost" ? "disabled:border-transparent disabled:bg-transparent disabled:text-ink-off" : off} ${s} ${className}`}
      {...rest}
    />
  );
});

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-grid h-[18px] min-w-[18px] place-items-center rounded-[4px] border border-control-border px-1 font-mono text-micro text-ink-2">{children}</kbd>;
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
 * Segmented control (Event review's time window, Validation's Chart/Table): the selected segment is a raised fill
 * with a 1 px ink-2 border (7.8:1 on the panel), so it is told apart without colour or a fill alone.
 */
export function Segmented<T extends string | boolean>({ label, options, value, onChange, size = "sm" }: {
  label: string;
  options: { value: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (v: T) => void;
  size?: "sm" | "md";
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-control border border-control-border p-0.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={value === o.value}
          disabled={o.disabled}
          onClick={() => onChange(o.value)}
          className={`${size === "md" ? "h-7 px-3" : "h-6 px-2.5"} rounded-[4px] border text-body transition-colors duration-150 disabled:cursor-not-allowed disabled:text-ink-off ${
            value === o.value ? "border-ink-2 bg-raised text-ink" : "border-transparent text-ink-2 hover:text-ink"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
