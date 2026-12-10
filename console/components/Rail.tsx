"use client";
// Left rail (64 px): icons, labels on hover/focus, keyboard 1-6. Below md it becomes a bottom tab bar.
import Link from "next/link";
import { usePathname } from "next/navigation";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ClockCounterClockwiseIcon, CpuIcon, GearSixIcon, ListChecksIcon, PathIcon, TimerIcon, type Icon } from "@phosphor-icons/react";
import { NAV } from "@/lib/nav";
import { Kbd } from "./ui";

const ICONS: Record<string, Icon> = {
  line: PathIcon,
  timing: TimerIcon,
  settings: GearSixIcon,
  validation: ListChecksIcon,
  events: ClockCounterClockwiseIcon,
  processes: CpuIcon,
};

export function Rail() {
  const path = usePathname();
  const items = NAV.filter((n) => n.ready);
  return (
    <>
      <nav aria-label="Screens" className="hidden w-16 shrink-0 flex-col items-center gap-1 border-r border-hairline bg-page py-3 md:flex">
        <Link href="/line" aria-label="QuakeStop" className="mb-3 grid h-9 w-9 place-items-center rounded-control border border-hairline font-mono text-micro font-semibold tracking-normal text-ink">
          QS
        </Link>
        <Tooltip.Provider delayDuration={150}>
          {items.map((n) => {
            const I = ICONS[n.key];
            const active = path?.startsWith(n.href);
            return (
              <Tooltip.Root key={n.key}>
                <Tooltip.Trigger asChild>
                  <Link
                    href={n.href}
                    aria-label={`${n.label} (${n.shortcut})`}
                    aria-current={active ? "page" : undefined}
                    className={`grid h-10 w-10 place-items-center rounded-control transition-colors duration-150 ${
                      active ? "bg-raised text-ink ring-1 ring-ink/70" : "text-ink-3 hover:bg-white/5 hover:text-ink"
                    }`}
                  >
                    <I size={22} weight="regular" aria-hidden />
                  </Link>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content side="right" sideOffset={10} className="z-50 flex items-center gap-2 rounded-control border border-hairline bg-raised px-2.5 py-1.5 text-body text-ink">
                    {n.label}
                    <Kbd>{n.shortcut}</Kbd>
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            );
          })}
        </Tooltip.Provider>
      </nav>

      <nav aria-label="Screens" className="fixed inset-x-0 bottom-0 z-20 flex h-14 border-t border-hairline bg-page/95 backdrop-blur md:hidden">
        {items.map((n) => {
          const I = ICONS[n.key];
          const active = path?.startsWith(n.href);
          return (
            <Link
              key={n.key}
              href={n.href}
              aria-current={active ? "page" : undefined}
              className={`flex flex-1 flex-col items-center justify-center gap-0.5 text-micro ${active ? "text-ink" : "text-ink-3"}`}
            >
              <I size={22} weight="regular" aria-hidden />
              <span className="max-w-full truncate px-0.5">{n.short ?? n.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
