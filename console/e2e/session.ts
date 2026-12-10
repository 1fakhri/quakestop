// DEV ONLY: the identities the e2e flows run under (security gate 1).
// - QS_DEV_TOKEN: the dev fake target's own token (L9). The bridge these flows spawn uses it as its QS_TOKEN, so
//   the real target token is never handed to the fake.
// - QS_DEV_SESSION: a session value the bridge accepts without the launch-secret exchange (M1's dev-only path).
//   Every browser context gets it as the qs_session cookie, so the flows see the console as an operator who opened
//   the launch link. run-quakestop.sh never sets either.
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContextOptions } from "@playwright/test";

process.env.QS_DEV_TOKEN ||= randomBytes(32).toString("hex");
process.env.QS_TOKEN = process.env.QS_DEV_TOKEN;
process.env.QS_DEV_SESSION ||= randomBytes(32).toString("hex");

export const DEV_SESSION = process.env.QS_DEV_SESSION;

/** chromium.launch(), with every new context carrying the dev session cookie (unless `noSession`). */
export async function launchBrowser(): Promise<Browser> {
  const browser = await chromium.launch();
  const plain = browser.newContext.bind(browser);
  browser.newContext = async (o?: BrowserContextOptions & { noSession?: boolean }) => {
    const { noSession, ...opts } = o ?? {};
    const c = await plain(opts);
    if (!noSession) {
      await c.addCookies(["127.0.0.1", "localhost"].map((domain) => ({ name: "qs_session", value: DEV_SESSION, domain, path: "/", httpOnly: true, sameSite: "Strict" as const })));
    }
    return c;
  };
  return browser;
}
