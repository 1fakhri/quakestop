"use client";
// Error boundary for a console screen. The shell (status strip, rail) stays mounted around it, so the
// target connection and its status keep working while the broken screen is replaced by this panel.
import { useEffect } from "react";
import { WarningOctagonIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui";
import { iconWeight } from "@/components/Status";

export default function ConsoleError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  const message = error instanceof Error && error.message ? error.message : "Unknown error";
  return (
    <section role="alert" className="mx-auto mt-8 flex max-w-[680px] flex-col gap-3 rounded-panel border border-critical/60 bg-panel p-6">
      <p className="flex items-center gap-2 text-body font-medium text-critical">
        <WarningOctagonIcon size={16} weight={iconWeight(16)} aria-hidden />
        Console error
      </p>
      <h1 className="text-title font-medium text-ink">This screen hit an error</h1>
      <p className="text-em text-ink-2">
        The connection to the target is unaffected: the status strip above stays live. Reload the screen; if it keeps failing, the
        message below says what broke.
      </p>
      <pre className="overflow-x-auto rounded-control border border-hairline bg-page px-3 py-2 font-mono text-body text-ink-2">{message}</pre>
      <div>
        <Button variant="primary" onClick={retry}>
          Try again
        </Button>
      </div>
    </section>
  );
}
