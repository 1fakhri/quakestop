import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertToken, parseEnv } from "./token.ts";
import { startBridge } from "./server.ts";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const envPath = join(appDir, ".env");
const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
const get = (k: string, d?: string) => process.env[k] ?? fileEnv[k] ?? d;
// drill_duration_s from the shipped procs.conf (bounds how long a drill may go without its end line)
const procsPath = join(appDir, "target", "conf", "procs.conf");
const durM = existsSync(procsPath) ? /^drill_duration_s=(\d{1,3})\s*$/m.exec(readFileSync(procsPath, "utf8")) : null;
const drillDurationS = durM && Number(durM[1]) >= 30 && Number(durM[1]) <= 600 ? Number(durM[1]) : undefined;

try {
  const token = assertToken(get("QS_TOKEN"));
  const port = Number(get("QS_BRIDGE_PORT", "4311"));
  const bridge = await startBridge({
    statusdAddr: get("QS_STATUSD_ADDR", "127.0.0.1:5544")!,
    token,
    port,
    consolePort: Number(get("QS_CONSOLE_PORT", "4310")),
    // dev/e2e only: a separate store (default console/.data/bridge.sqlite)
    dbPath: process.env.QS_BRIDGE_DB || undefined,
    drillDurationS,
  });
  console.error(`[bridge] listening on http://127.0.0.1:${bridge.port} (ws /ws)`);
  const bye = () => bridge.close().finally(() => process.exit(0));
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
} catch (e) {
  console.error(`[bridge] refusing to start: ${(e as Error).message}`);
  process.exit(1);
}
