"use client";
// Console shell (v2): one top bar (mark, screens, mode, state, target link), the page under it; keyboard shortcuts.
import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { NAV } from "@/lib/nav";
import { corpusTitle, eventClock, isDevFixture, modeOf, systemOf, targetInfo } from "@/lib/derive";
import { useConsole, useConsoleStore } from "./ConsoleProvider";
import { StatusStrip } from "./StatusStrip";
import { SessionGate } from "./SessionGate";

function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
}

export function Shell({ children }: { children: ReactNode }) {
  const s = useConsole();
  const { config } = useConsoleStore();
  const router = useRouter();
  const path = usePathname();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || typing(e)) return;
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return; // a popover owns the keyboard
      const nav = NAV.find((n) => n.ready && n.shortcut === e.key);
      if (nav) {
        e.preventDefault();
        router.push(nav.href);
        return;
      }
      if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        if (path?.startsWith("/line")) window.dispatchEvent(new Event("qs:open-replay"));
        else router.push("/line#replay");
      }
      // V opens Validation (a run is started from its primary action, never by a key alone).
      if (e.key === "v" || e.key === "V") {
        e.preventDefault();
        router.push("/validation");
      }
      // D opens the drill picker (a drill starts only when one is picked in it).
      if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        if (path?.startsWith("/processes")) window.dispatchEvent(new Event("qs:open-drill"));
        else router.push("/processes#drill");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, path]);

  if (s.session === "needs_link" || s.session === "link_used") {
    const port = typeof window !== "undefined" ? Number(window.location.port) || 4310 : 4310;
    return <SessionGate state={s.session} consolePort={port} />;
  }
  const sys = systemOf(s, config.procs);
  const ev = eventClock(s);
  // the replayed event's human title ("M7.1 Searles Valley"); never a machine ID in the top bar (without a title the bar
  // reads "Replay · t+N.NN s")
  const evName = ev ? corpusTitle(s.live?.corpus_id, s.corpus)?.short : undefined;
  return (
    <div className="flex min-h-[100dvh]">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="sticky top-0 z-10">
          <StatusStrip
            system={sys.kind}
            systemLabel={sys.label}
            systemHref={sys.href}
            consoleMode={modeOf(s)}
            mode={s.hello?.mode}
            target={targetInfo(s, config.statusdAddr)}
            eventClock={ev}
            eventName={evName}
            devFixture={isDevFixture(s) && s.conn?.status === "connected"}
          />
        </div>
        <main id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-4 pb-10 pt-6 md:px-6 md:pt-7">
          {children}
        </main>
      </div>
    </div>
  );
}
