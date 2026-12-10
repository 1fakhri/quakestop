"use client";
// One command or address to type elsewhere, as a code block with a copy button (the first-run treatment, screenshot 05).
import { useState } from "react";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { iconWeight } from "./Status";

export function CodeLine({ code, copy = true, title, className = "" }: {
  code: string;
  /** false: the text is a pattern, not something to paste (no copy button) */
  copy?: boolean;
  /** extra detail on hover, e.g. the full path */
  title?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className={`flex max-w-full items-center gap-2 rounded-control border border-control-border bg-page py-1 pl-3 ${copy ? "pr-1" : "min-h-9 pr-3"} ${className}`}>
      <code className="min-w-0 flex-1 truncate font-mono text-body text-ink" title={title}>{code}</code>
      {copy && (
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
          aria-label={copied ? `Copied ${code}` : `Copy ${code}`}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-white/5 hover:text-ink"
        >
          {copied ? <CheckIcon size={14} weight={iconWeight(14)} aria-hidden /> : <CopyIcon size={14} weight={iconWeight(14)} aria-hidden />}
        </button>
      )}
    </div>
  );
}
