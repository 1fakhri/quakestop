// DEV ONLY: when scripts/stage-review.ts runs a screenshot flow (QS_REVIEW_OUT set), every `shot` in that flow comes
// here instead: the viewport is captured (never full-page), plus one `-full` capture when the page scrolls, and the
// accessibility pass (e2e/a11y.ts) runs in that same state. Outside a review run this does nothing and the flow's own
// shot() behaves as before.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { audit } from "./a11y.ts";

const OUT = process.env.QS_REVIEW_OUT;
const FLOW = process.env.QS_REVIEW_FLOW ?? "flow";

/** Returns true when it handled the shot (review run). `noAudit`: a state too brief to hold for the audit. */
export async function reviewShot(p: Page, name: string, opts: { noAudit?: string } = {}): Promise<boolean> {
  if (!OUT) return false;
  const dir = join(OUT, FLOW);
  mkdirSync(dir, { recursive: true });
  await p.screenshot({ path: join(dir, `${name}.png`) });
  const scrolls = await p.evaluate(() => document.documentElement.scrollHeight > window.innerHeight + 2);
  if (scrolls) await p.screenshot({ path: join(dir, `${name}-full.png`), fullPage: true });
  const meta: Record<string, unknown> = { name, flow: FLOW, full: scrolls, viewport: p.viewportSize(), at: new Date().toISOString() };
  if (opts.noAudit) meta.noAudit = opts.noAudit;
  else meta.audit = await audit(p);
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(meta, null, 1));
  console.error(`  [review] ${FLOW}/${name}${scrolls ? " (+full)" : ""}`);
  return true;
}
