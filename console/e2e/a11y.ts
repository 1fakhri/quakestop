// DEV ONLY: the accessibility pass run on every captured review state (scripts/stage-review.ts).
//  - axe-core (all rules; WCAG A/AA and best-practice results are told apart by their tags)
//  - a computed-style contrast sweep, because axe skips text over layered / translucent backgrounds: for every
//    visible text element, placeholder, control boundary and focus indicator, the effective background is found by
//    walking the ancestors and compositing their background colours (alpha) and opacity over the page colour.
//    WCAG AA: 4.5:1 normal text, 3:1 large text (>= 24 px, or >= 18.66 px bold), 3:1 control boundaries and focus
//    indicators. Disabled controls are exempt (WCAG 1.4.3 / 1.4.11) and listed apart.
// Focus indicators are measured with :focus-visible forced through the DevTools protocol (CSS.forcePseudoState), so
// no element is focused and no focus handler runs: open popovers stay open and the flow is not disturbed.
// Limits (stated in A11Y.md): backgrounds drawn by siblings (absolutely positioned layers) or by gradients / images
// are not seen; canvas content (waveforms) is not text and is not measured.
import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";

export interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  wcag: boolean;
  nodes: { target: string; summary: string }[];
}
export interface SweepFailure {
  kind: "text" | "large-text" | "placeholder" | "boundary" | "focus";
  selector: string;
  text: string;
  ratio: number;
  need: number;
  fg: string;
  bg: string;
  note?: string;
}
export interface AuditResult {
  url: string;
  axe: AxeViolation[];
  sweep: { checked: number; failures: SweepFailure[]; exempt: SweepFailure[]; skipped: { selector: string; why: string }[] };
  error?: string;
}

export async function audit(p: Page): Promise<AuditResult> {
  const url = p.url();
  const out: AuditResult = { url, axe: [], sweep: { checked: 0, failures: [], exempt: [], skipped: [] } };
  try {
    const r = await new AxeBuilder({ page: p }).analyze();
    out.axe = r.violations.map((v) => ({
      id: v.id,
      impact: v.impact ?? null,
      help: v.help,
      wcag: v.tags.some((t) => /^wcag\d+a{1,2}$/.test(t)),
      nodes: v.nodes.map((n) => ({ target: n.target.join(" "), summary: (n.failureSummary ?? "").replace(/\s+/g, " ").slice(0, 300) })),
    }));
  } catch (e) {
    out.error = `axe: ${(e as Error).message}`;
  }
  try {
    out.sweep = await sweep(p);
  } catch (e) {
    out.error = `${out.error ? `${out.error}; ` : ""}sweep: ${(e as Error).message}`;
  }
  return out;
}

/** The in-page part: the contrast sweep without forced states, plus the list of focusable controls to force. */
async function sweep(p: Page): Promise<AuditResult["sweep"]> {
  // tsx/esbuild wraps named inner functions in __name(); give the page a no-op one so inPage() runs there unchanged
  await p.evaluate("globalThis.__name = globalThis.__name || ((f) => f)");
  const first = await p.evaluate(inPage, { mode: "sweep" as const });
  // focus indicators: force :focus-visible on each focusable control and read its ring
  const cdp = await p.context().newCDPSession(p);
  const focus: SweepFailure[] = [];
  const exempt: SweepFailure[] = [];
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "[data-a11y-f]" });
    for (const nodeId of nodeIds) {
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["focus", "focus-visible"] });
      const { attributes } = await cdp.send("DOM.getAttributes", { nodeId });
      const i = attributes[attributes.indexOf("data-a11y-f") + 1];
      const r = (await p.evaluate(inPage, { mode: "focus" as const, i })) as SweepFailure | null;
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      if (r) (r.note === "disabled" ? exempt : focus).push(r);
    }
  } finally {
    await p.evaluate(inPage, { mode: "cleanup" as const });
    await cdp.detach().catch(() => {});
  }
  const s = first as AuditResult["sweep"];
  return { checked: s.checked + focus.length, failures: [...s.failures, ...focus], exempt: [...s.exempt, ...exempt], skipped: s.skipped };
}

// Runs in the page. One function (serialised by Playwright) with three modes.
function inPage(arg: { mode: "sweep" | "focus" | "cleanup"; i?: string }): unknown {
  type RGBA = [number, number, number, number];
  // any CSS colour (rgb, oklab / color-mix results, color(srgb ...)) resolved by the browser itself through a canvas
  const w = window as unknown as { __a11yCtx?: CanvasRenderingContext2D; __a11yCache?: Map<string, [number, number, number, number] | null> };
  const ctx = (w.__a11yCtx ??= (() => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    return cv.getContext("2d", { willReadFrequently: true })!;
  })());
  const cache = (w.__a11yCache ??= new Map());
  const parse = (c: string | null | undefined): RGBA | null => {
    if (!c) return null;
    const key = c.trim();
    if (cache.has(key)) return cache.get(key)!;
    let v: RGBA | null = null;
    if (key === "transparent" || key === "none") v = [0, 0, 0, 0];
    else {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#010203";
      ctx.fillStyle = key;
      if (ctx.fillStyle !== "#010203" || key === "#010203") {
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        v = [d[0], d[1], d[2], d[3] / 255];
      }
    }
    cache.set(key, v);
    return v;
  };
  /** the first non-transparent colour named in a box-shadow list */
  const shadowColor = (s: string): RGBA | null => {
    for (const m of s.match(/(?:rgba?|hsla?|oklab|oklch|lab|lch|color)\([^()]*(?:\([^()]*\)[^()]*)*\)|#[0-9a-f]{3,8}\b/gi) ?? []) {
      const c = parse(m);
      if (c && c[3] > 0) return c;
    }
    return null;
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3] + under[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((k) => (top[k] * top[3] + under[k] * under[3] * (1 - top[3])) / a).concat(a) as RGBA;
  };
  const mix = (a: RGBA, b: RGBA, t: number): RGBA => [0, 1, 2].map((k) => a[k] * t + b[k] * (1 - t)).concat(1) as RGBA;
  const lum = (c: RGBA) => {
    const f = (x: number) => {
      const s = x / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
  };
  const hex = (c: RGBA) => `#${[0, 1, 2].map((k) => Math.round(c[k]).toString(16).padStart(2, "0")).join("")}`;
  const PAGE: RGBA = parse(getComputedStyle(document.documentElement).backgroundColor) ?? [255, 255, 255, 1];
  const base: RGBA = PAGE[3] === 1 ? PAGE : over(PAGE, [255, 255, 255, 1]);

  const chainOf = (el: Element): Element[] => {
    const c: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) c.unshift(e);
    return c;
  };
  /** what is painted behind `el`'s content (its own background included), and whether a gradient/image is involved */
  const bgOf = (el: Element, includeSelf = true): { bg: RGBA; image: boolean; opacities: { k: number; o: number }[]; chain: Element[] } => {
    const chain = chainOf(el);
    const upto = includeSelf ? chain.length : chain.length - 1;
    let bg: RGBA = base;
    let image = false;
    const opacities: { k: number; o: number }[] = [];
    for (let k = 0; k < upto; k++) {
      const cs = getComputedStyle(chain[k]);
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) bg = over(c, bg);
      if (cs.backgroundImage && cs.backgroundImage !== "none") image = true;
      const o = parseFloat(cs.opacity);
      if (o < 1) opacities.push({ k, o });
    }
    return { bg, image, opacities, chain };
  };
  /** fg over bg, then each translucent ancestor group faded over what lies beneath it (innermost first) */
  const effective = (fg: RGBA, el: Element, includeSelf = true) => {
    const b = bgOf(el, includeSelf);
    let f = over(fg, b.bg);
    let g = b.bg;
    for (const { k, o } of [...b.opacities].reverse()) {
      let beneath: RGBA = base;
      for (let j = 0; j < k; j++) {
        const c = parse(getComputedStyle(b.chain[j]).backgroundColor);
        if (c && c[3] > 0) beneath = over(c, beneath);
      }
      f = mix(f, beneath, o);
      g = mix(g, beneath, o);
    }
    return { fg: f, bg: g, image: b.image };
  };
  const sel = (el: Element): string => {
    const parts: string[] = [];
    for (let e: Element | null = el, n = 0; e && e !== document.body && n < 4; e = e.parentElement, n++) {
      const tid = e.getAttribute("data-testid");
      if (tid) {
        parts.unshift(`[data-testid="${tid}"]`);
        break;
      }
      let s = e.tagName.toLowerCase();
      if (e.id && !/^radix-|^:r/.test(e.id)) s += `#${e.id}`;
      const cls = [...e.classList].filter((c) => /^(text-|bg-|border|label-micro|font-mono)/.test(c)).slice(0, 3);
      if (cls.length) s += `.${cls.map((c) => c.replace(/([:/[\].%])/g, "\\$1")).join(".")}`;
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
    }
    return true;
  };
  const disabled = (el: Element) => !!el.closest("[disabled], [aria-disabled='true'], fieldset[disabled]");
  const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1']), [role='button'], [role='checkbox'], [role='switch'], [role='tab'], [role='option']";

  if (arg.mode === "cleanup") {
    for (const e of document.querySelectorAll("[data-a11y-f]")) e.removeAttribute("data-a11y-f");
    return null;
  }

  if (arg.mode === "focus") {
    const el = document.querySelector(`[data-a11y-f="${arg.i}"]`);
    if (!el || disabled(el)) return null; // a disabled control takes no focus
    const cs = getComputedStyle(el);
    const outside = bgOf(el, false).bg;
    const label = (el.textContent ?? (el as HTMLInputElement).value ?? "").trim().replace(/\s+/g, " ").slice(0, 50) || el.getAttribute("aria-label") || "";
    let ring: RGBA | null = null;
    let how = "";
    if (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) {
      const c = parse(cs.outlineColor);
      if (c && c[3] > 0) {
        ring = over(c, outside);
        how = `outline ${cs.outlineWidth}`;
      }
    }
    if (!ring && cs.boxShadow && cs.boxShadow !== "none") {
      const c = shadowColor(cs.boxShadow);
      if (c && c[3] > 0) {
        ring = over(c, outside);
        how = "box-shadow";
      }
    }
    const note = disabled(el) ? "disabled" : undefined;
    if (!ring) {
      // no ring: is the focused state told apart by its background alone?
      const own = parse(cs.backgroundColor);
      const focusedBg = own && own[3] > 0 ? over(own, bgOf(el, false).bg) : outside;
      return { kind: "focus", selector: sel(el), text: label, ratio: ratio(focusedBg, outside), need: 3, fg: hex(focusedBg), bg: hex(outside), note: note ?? "no outline or ring when focused; background change only" };
    }
    const r = ratio(ring, outside);
    return r < 3 ? { kind: "focus", selector: sel(el), text: label, ratio: r, need: 3, fg: hex(ring), bg: hex(outside), note: note ?? how } : null;
  }

  // ---- sweep
  const failures: unknown[] = [];
  const exempt: unknown[] = [];
  const skipped: { selector: string; why: string }[] = [];
  let checked = 0;
  const push = (f: Record<string, unknown>, el: Element) => (disabled(el) ? exempt.push({ ...f, note: "disabled" }) : failures.push(f));

  // text: elements with their own non-blank text
  for (const el of document.body.querySelectorAll("*")) {
    if (el.closest("svg, script, style, noscript")) continue;
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim() !== "");
    if (!own || !visible(el)) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    if (!fg) continue;
    const e = effective(fg, el);
    const size = parseFloat(cs.fontSize);
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const large = size >= 24 || (size >= 18.66 && bold);
    const need = large ? 3 : 4.5;
    const r = ratio(e.fg, e.bg);
    checked++;
    if (e.image) skipped.push({ selector: sel(el), why: "gradient or image background" });
    if (r < need) {
      const text = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim().replace(/\s+/g, " ").slice(0, 60);
      push({ kind: large ? "large-text" : "text", selector: sel(el), text, ratio: r, need, fg: hex(e.fg), bg: hex(e.bg), note: `${size}px${bold ? " bold" : ""}` }, el);
    }
  }
  // placeholders of empty fields
  for (const el of document.querySelectorAll("input[placeholder], textarea[placeholder]")) {
    const inp = el as HTMLInputElement;
    if (inp.value !== "" || !visible(el)) continue;
    const fg = parse(getComputedStyle(el, "::placeholder").color);
    if (!fg) continue;
    const e = effective(fg, el);
    const r = ratio(e.fg, e.bg);
    checked++;
    if (r < 4.5) push({ kind: "placeholder", selector: sel(el), text: inp.placeholder, ratio: r, need: 4.5, fg: hex(e.fg), bg: hex(e.bg) }, el);
  }
  // control boundaries: a field always needs one; a button only when it is drawn as a shape (own fill or border)
  let n = 0;
  for (const el of document.querySelectorAll(FOCUSABLE)) {
    if (!visible(el)) continue;
    el.setAttribute("data-a11y-f", String(n++));
    const cs = getComputedStyle(el);
    const outside = bgOf(el, false).bg;
    const fill = parse(cs.backgroundColor);
    const bw = parseFloat(cs.borderTopWidth) || parseFloat(cs.borderBottomWidth);
    const border = bw > 0 && cs.borderStyle !== "none" ? parse(cs.borderTopColor ?? cs.borderBottomColor) : null;
    const isField = el.matches("input:not([type='checkbox']):not([type='radio']):not([type='range']), select, textarea");
    const hasFill = !!fill && fill[3] > 0;
    const hasBorder = !!border && border[3] > 0;
    if (!isField && !hasFill && !hasBorder) continue;
    const rf = hasFill ? ratio(over(fill!, outside), outside) : 0;
    const rb = hasBorder ? ratio(over(border!, hasFill ? over(fill!, outside) : outside), outside) : 0;
    const best = Math.max(rf, rb);
    checked++;
    if (best < 3) {
      const label = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 50) || el.getAttribute("aria-label") || (el as HTMLInputElement).name || "";
      const shown = rb >= rf && hasBorder ? over(border!, outside) : hasFill ? over(fill!, outside) : outside;
      push({ kind: "boundary", selector: sel(el), text: label, ratio: best, need: 3, fg: hex(shown), bg: hex(outside), note: hasBorder ? `border ${bw}px` : hasFill ? "fill only" : "no border or fill" }, el);
    }
  }
  return { checked, failures, exempt, skipped };
}
