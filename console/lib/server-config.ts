import "server-only";
// Server-only: reads app/.env for the bridge port and statusd address, and checks QS_TOKEN with the bridge's own
// rules (L2: assertToken at start-up and per request). Nothing derived from the token goes to the browser (M1).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertToken, parseEnv } from "@/bridge/token";

export interface ServerConsoleConfig {
  bridgePort: number;
  statusdAddr: string;
  error?: string;
}

export function readConsoleConfig(): ServerConsoleConfig {
  const envPath = join(process.cwd(), "..", ".env");
  const file = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const get = (k: string, d: string) => process.env[k] ?? file[k] ?? d;
  const bridgePort = Number(get("QS_BRIDGE_PORT", "4311"));
  const statusdAddr = get("QS_STATUSD_ADDR", "127.0.0.1:5544");
  try {
    assertToken(process.env.QS_TOKEN ?? file.QS_TOKEN);
  } catch (e) {
    // assertToken never echoes the value
    return { bridgePort, statusdAddr, error: (e as Error).message };
  }
  return { bridgePort, statusdAddr };
}
