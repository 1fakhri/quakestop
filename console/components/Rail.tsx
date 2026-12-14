"use client";
// Screen navigation (v2, design-direction.md: one top bar, no left rail). From lg up: the six screens as text tabs,
// the current one in ink with a 2 px ink underline; keyboard 1-6 (Shell). Below lg: a screen switcher ("Line ▾")
// that opens the same six links (ruling 8 after taste test 4). One name per screen everywhere (M2).
import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import { NAV } from "@/lib/nav";
import { CaretDownIcon } from "./Glyphs";
import { Kbd } from "./ui";

export function ScreenNav() {
  const path = usePathname();
  const items = NAV.filter((n) => n.ready);
  const current = items.find((n) => path?.startsWith(n.href));
  const [open, setOpen] = useState(false);
  return (
    <>
      <nav aria-label="Screens" className="hidden h-full items-stretch gap-6 lg:flex">
        {items.map((n) => {
          const active = path?.startsWith(n.href);
          return (
            <Link
              key={n.key}
              href={n.href}
              aria-current={active ? "page" : undefined}
              aria-keyshortcuts={n.shortcut}
              title={`${n.label} (key ${n.shortcut})`}
              className={`relative flex items-center whitespace-nowrap text-[15px] font-medium transition-colors duration-150 ${
                active ? "text-ink" : "text-ink-2 hover:text-ink"
              }`}
            >
              {n.label}
              {active && <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 bg-ink" />}
            </Link>
          );
        })}
      </nav>

      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            data-testid="screen-switcher"
            aria-label={`Screen: ${current?.label ?? "choose"}`}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-control border border-control-border px-3 text-body font-semibold text-ink lg:hidden"
          >
            {current?.label ?? "Screens"}
            <CaretDownIcon size={14} aria-hidden />
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content align="start" sideOffset={8} className="z-50 w-[240px] rounded-control bg-raised py-1.5">
            <nav aria-label="Screens">
              {items.map((n) => {
                const active = path?.startsWith(n.href);
                return (
                  <Link
                    key={n.key}
                    href={n.href}
                    onClick={() => setOpen(false)}
                    aria-current={active ? "page" : undefined}
                    className={`flex h-11 items-center gap-3 px-4 text-em ${active ? "font-semibold text-ink" : "text-ink-2 hover:bg-white/5 hover:text-ink"}`}
                  >
                    <span className="flex-1">{n.label}</span>
                    <Kbd>{n.shortcut}</Kbd>
                  </Link>
                );
              })}
            </nav>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}

/** Kept for imports that still name it; the navigation now lives in the top bar (ScreenNav). */
export function Rail() {
  return null;
}
