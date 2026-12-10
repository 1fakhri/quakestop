"use client";
// M1 (security gate 1): without a bridge session the console shows only this. The session comes from the one-time
// link run-quakestop.sh prints (http://127.0.0.1:4310/#k=<secret>); a reload of a tab that has one keeps working.
import { KeyIcon } from "@phosphor-icons/react";
import { iconWeight } from "./Status";

export function SessionGate({ state, consolePort }: { state: "needs_link" | "link_used"; consolePort: number }) {
  return (
    <main id="main" className="mx-auto flex min-h-[100dvh] w-full max-w-[680px] flex-col justify-center px-6 py-16">
      <section data-testid="session-gate" data-state={state} aria-labelledby="gate-title" className="rounded-panel border border-hairline bg-panel p-6">
        <p className="label-micro flex items-center gap-1.5">
          <KeyIcon size={14} weight={iconWeight(14)} className="text-ink-2" aria-hidden />
          Console session
        </p>
        <h1 id="gate-title" className="mt-2 text-title font-medium text-ink">
          {state === "link_used" ? "This link was already used" : "Open the link printed by run-quakestop.sh"}
        </h1>
        <p className="mt-2 max-w-[60ch] text-em text-ink-2">
          {state === "link_used"
            ? "Each run of run-quakestop.sh prints a one-time console link, and it works once. The tab that opened it keeps working through reloads; any other tab needs a new link."
            : "The console needs the one-time link from the terminal that started QuakeStop. It opens a session with the bridge on this machine; nothing else can send commands to the target."}
        </p>
        <div className="mt-5 rounded-control border border-control-border bg-page px-3 py-2 font-mono text-body text-ink">
          http://127.0.0.1:{consolePort}/#k=<span className="text-ink-2">…</span>
        </div>
        <p className="mt-3 text-body text-ink-2">
          No link at hand? Run <code className="font-mono text-ink">./run-quakestop.sh</code> again from <code className="font-mono text-ink">app/</code>: it restarts the bridge and prints a new one.
        </p>
      </section>
    </main>
  );
}
