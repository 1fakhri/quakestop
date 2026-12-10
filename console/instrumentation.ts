// L2: the console checks QS_TOKEN once at start-up with the bridge's own rules (bridge/token.ts assertToken), so a
// missing or weak token fails loudly in the server log instead of on the first request. The value is never echoed.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { readConsoleConfig } = await import("./lib/server-config");
  const cfg = readConsoleConfig();
  if (cfg.error) console.error(`[console] QS_TOKEN check failed: ${cfg.error}. Every page shows how to fix it.`);
}
