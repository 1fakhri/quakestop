import "server-only";
// Server-only: reads app/.env, derives the console key from QS_TOKEN. The token never leaves the server
// and is never logged; the derived key goes to the browser for the bridge WS subprotocol and X-QS-Key.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { consoleKeyFromToken, parseEnv } from "@/bridge/token";

export interface ServerConsoleConfig {
  bridgePort: number;
  consoleKey: string;
  statusdAddr: string;
  error?: string;
}

export function readConsoleConfig(): ServerConsoleConfig {
  const envPath = join(process.cwd(), "..", ".env");
  const file = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const get = (k: string, d: string) => process.env[k] ?? file[k] ?? d;
  const token = process.env.QS_TOKEN ?? file.QS_TOKEN;
  const bridgePort = Number(get("QS_BRIDGE_PORT", "4311"));
  const statusdAddr = get("QS_STATUSD_ADDR", "127.0.0.1:5544");
  if (!token) return { bridgePort, statusdAddr, consoleKey: "", error: "QS_TOKEN is missing in app/.env" };
  return { bridgePort, statusdAddr, consoleKey: consoleKeyFromToken(token) };
}
