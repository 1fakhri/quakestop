"use client";
// Left rail (72 px): icon + label, active item marked with a 2 px left bar, tooltip (with the key) to the right;
// keyboard 1-6. Below md it becomes a bottom tab bar with the same names.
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
      <nav aria-label="Screens" className="sticky top-0 hidden h-[100dvh] w-[72px] shrink-0 flex-col items-stretch gap-1 border-r border-hairline bg-page py-3 md:flex">
        <Link href="/line" className="mx-auto mb-3 grid h-9 w-9 place-items-center rounded-control border border-control-border font-mono text-micro font-semibold tracking-normal text-ink">
          <span aria-hidden>QS</span>
          <span className="sr-only">QS · QuakeStop, Line</span>
        </Link>
        <Tooltip.Provider delayDuration={300}>
          {items.map((n) => {
            const I = ICONS[n.key];
            const active = path?.startsWith(n.href);
            return (
              <Tooltip.Root key={n.key}>
                <Tooltip.Trigger asChild>
                  <Link
                    href={n.href}
                    aria-current={active ? "page" : undefined}
                    aria-keyshortcuts={n.shortcut}
                    className={`relative mx-1 flex flex-col items-center gap-0.5 rounded-control px-0 py-1.5 text-center transition-colors duration-150 ${
                      active ? "font-medium text-ink" : "text-ink-2 hover:bg-white/5 hover:text-ink"
                    }`}
                  >
                    {active && <span aria-hidden className="absolute -left-1 top-1.5 bottom-1.5 w-0.5 rounded-full bg-ink" />}
                    <I size={20} weight="regular" aria-hidden />
                    <span className="text-[12px] leading-[14px]">{n.label}</span>
                  </Link>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content side="right" sideOffset={8} className="z-50 flex items-center gap-2 rounded-control border border-control-border bg-raised px-2.5 py-1.5 text-body text-ink">
                    {n.label}
                    <Kbd>{n.shortcut}</Kbd>
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            );
          })}
        </Tooltip.Provider>
      </nav>

      <nav aria-label="Screens" className="fixed inset-x-0 bottom-0 z-20 flex h-14 border-t border-hairline bg-page md:hidden">
        {items.map((n) => {
          const I = ICONS[n.key];
          const active = path?.startsWith(n.href);
          return (
            <Link
              key={n.key}
              href={n.href}
              aria-current={active ? "page" : undefined}
              className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-0.5 text-center text-[12px] leading-[13px] ${active ? "text-ink" : "text-ink-2"}`}
            >
              {active && <span aria-hidden className="absolute inset-x-2 top-0 h-0.5 rounded-full bg-ink" />}
              <I size={20} weight="regular" aria-hidden />
              <span className="max-w-full">{n.label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
