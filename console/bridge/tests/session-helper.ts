// Test-only: a dev session cookie the bridge accepts without the launch-secret exchange (BridgeOptions.devSession).
import { randomBytes } from "node:crypto";

export const DEV_SESSION = randomBytes(32).toString("hex");
export const COOKIE = `qs_session=${DEV_SESSION}`;
/** fetch with the test session cookie */
export const sfetch = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { cookie: COOKIE, ...((init.headers as Record<string, string>) ?? {}) } });
