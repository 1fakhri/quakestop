import { connection } from "next/server";
import { readConsoleConfig } from "@/lib/server-config";
import { readShippedProcs } from "@/lib/procs-server";
import { ConsoleProvider } from "@/components/ConsoleProvider";
import { Shell } from "@/components/Shell";

// Rendered per request (never prerendered): the console key is derived from app/.env at request time,
// so it is never baked into a build artifact.
export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  await connection();
  const cfg = readConsoleConfig();
  if (cfg.error) {
    return (
      <main className="mx-auto max-w-[680px] px-6 py-16">
        <p className="label-micro">Configuration</p>
        <h1 className="mt-2 text-title font-medium text-ink">The console cannot start</h1>
        <p className="mt-2 text-em text-ink-2">{cfg.error}. Copy <code className="font-mono text-ink">.env.example</code> to <code className="font-mono text-ink">.env</code> and set a 32+ character token, then reload.</p>
      </main>
    );
  }
  return (
    <ConsoleProvider config={{ bridgePort: cfg.bridgePort, consoleKey: cfg.consoleKey, statusdAddr: cfg.statusdAddr, procs: readShippedProcs() }}>
      <Shell>{children}</Shell>
    </ConsoleProvider>
  );
}
