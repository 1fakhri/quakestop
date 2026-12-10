"use client";
// M1 (security gate 1): without a bridge session the console shows only this. The session comes from the one-time
// link run-quakestop.sh prints (http://127.0.0.1:4310/#k=<secret>); a reload of a tab that has one keeps working.
import { KeyIcon, WarningOctagonIcon } from "@phosphor-icons/react";
import { iconWeight } from "./Status";
import { CodeLine } from "./CodeLine";

export function SessionGate({ state, consolePort }: { state: "needs_link" | "link_used"; consolePort: number }) {
  return (
    <main id="main" className="mx-auto flex min-h-[100dvh] w-full max-w-[680px] flex-col justify-center px-6 py-16">
      <section data-testid="session-gate" data-state={state} aria-labelledby="gate-title" className={`rounded-panel border bg-panel p-6 ${state === "link_used" ? "border-serious/50" : "border-hairline"}`}>
        <p className="mb-4 flex items-center gap-2">
          <span aria-hidden className="grid h-7 w-7 place-items-center rounded-control border border-control-border font-mono text-micro font-semibold text-ink">QS</span>
          <span className="text-body font-medium text-ink">QuakeStop</span>
        </p>
        {state === "link_used" ? (
          <p className="label-micro flex items-center gap-1.5">
            <WarningOctagonIcon size={14} weight={iconWeight(14)} className="text-serious" aria-hidden />
            Link already used
          </p>
        ) : (
          <p className="label-micro flex items-center gap-1.5">
            <KeyIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
            Console session
          </p>
        )}
        <h1 id="gate-title" className="mt-2 text-title font-medium text-ink">
          {state === "link_used" ? "This link was already used" : "Open the link printed by run-quakestop.sh"}
        </h1>
        <p className="mt-2 max-w-[60ch] text-em text-ink-2">
          {state === "link_used"
            ? "Each run of run-quakestop.sh prints a one-time console link, and it works once. The tab that opened it keeps working through reloads; any other tab needs a new link."
            : "The console needs the one-time link from the terminal that started QuakeStop. It opens a session with the bridge on this machine; nothing else can send commands to the target."}
        </p>
        {/* the link's shape, not a field: it is printed in the terminal with its one-time secret where "…" is */}
        <p className="mt-5 text-body text-ink-2">The link looks like this, with its one-time secret in place of “…”:</p>
        <CodeLine code={`http://127.0.0.1:${consolePort}/#k=…`} copy={false} className="mt-1.5" />
        <p className="mt-4 text-body text-ink-2">
          No link at hand? Run this again from <code className="font-mono text-ink">app/</code>: it restarts the bridge and prints a new one.
        </p>
        <CodeLine code="./run-quakestop.sh" className="mt-1.5" />
      </section>
    </main>
  );
}
