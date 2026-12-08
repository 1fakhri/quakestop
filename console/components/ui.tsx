// Hand-rolled primitives on the tokens (no default component-library look).
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

export function Panel({ title, meta, children, className = "", bodyClassName = "", as: Tag = "section", ...rest }: {
  title?: ReactNode; meta?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string; as?: "section" | "div"; "aria-label"?: string;
}) {
  return (
    <Tag className={`flex min-w-0 flex-col rounded-panel border border-hairline bg-panel ${className}`} {...rest}>
      {(title || meta) && (
        <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-divider px-4 py-2">
          {title && <h2 className="text-body font-medium text-ink">{title}</h2>}
          {meta && <div className="flex min-w-0 items-center gap-3 text-body text-ink-3 sm:ml-auto">{meta}</div>}
        </div>
      )}
      <div className={`min-h-0 flex-1 p-4 ${bodyClassName}`}>{children}</div>
    </Tag>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost"; size?: "sm" | "md" };

/** Primary = off-white on dark (no hue in chrome). */
export const Button = forwardRef<HTMLButtonElement, BtnProps>(function Button({ variant = "secondary", size = "md", className = "", ...rest }, ref) {
  const v =
    variant === "primary"
      ? "bg-ink text-page hover:bg-white disabled:bg-ink-off disabled:text-page"
      : variant === "secondary"
        ? "border border-hairline bg-raised text-ink hover:border-white/15 hover:bg-[#22262b] disabled:text-ink-off"
        : "text-ink-2 hover:bg-white/5 hover:text-ink disabled:text-ink-off";
  const s = size === "sm" ? "h-7 px-2.5 text-body" : "h-8 px-3 text-body";
  return (
    <button
      ref={ref}
      type="button"
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control font-medium transition-[background-color,border-color,transform] duration-150 active:translate-y-[1px] disabled:cursor-not-allowed disabled:active:translate-y-0 ${v} ${s} ${className}`}
      {...rest}
    />
  );
});

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-grid h-[18px] min-w-[18px] place-items-center rounded-[4px] border border-hairline px-1 font-mono text-micro text-ink-3">{children}</kbd>;
}

/** Static skeleton block (no shimmer: no idle animation). */
export function Skel({ className = "" }: { className?: string }) {
  return <div aria-hidden className={`rounded-control bg-white/[0.04] ${className}`} />;
}
