import { connection } from "next/server";
import { readConsoleConfig } from "@/lib/server-config";
import { readShippedProcs } from "@/lib/procs-server";
import { ConsoleProvider } from "@/components/ConsoleProvider";
import { Shell } from "@/components/Shell";

// Rendered per request (never prerendered): app/.env is read at request time. No key or token reaches the page.
export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  await connection();
  const cfg = readConsoleConfig();
  if (cfg.error) {
    return (
      <main className="mx-auto max-w-[680px] px-6 py-16">
        <p className="label-micro">Configuration</p>
        <h1 className="mt-2 text-title font-medium text-ink">The console cannot start</h1>
        <p className="mt-2 text-em text-ink-2">{cfg.error}. Run <code className="font-mono text-ink">./run-quakestop.sh</code>: it generates the token in <code className="font-mono text-ink">app/.env</code> when it is missing.</p>
      </main>
    );
  }
  return (
    <ConsoleProvider config={{ bridgePort: cfg.bridgePort, statusdAddr: cfg.statusdAddr, procs: readShippedProcs() }}>
      <Shell>{children}</Shell>
    </ConsoleProvider>
  );
}
