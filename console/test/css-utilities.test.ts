// Guard: the theme clears Tailwind's palette (`--color-*: initial`), so a colour utility whose token is not
// defined compiles to nothing, silently (that is how `bg-white/5` skeletons and hovers vanished).
// Compile globals.css the way `next build` does and check every colour utility used in the sources exists.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

const root = fileURLToPath(new URL("..", import.meta.url));
let css = "";

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== "__tests__" && n !== "node_modules") walk(p, out);
    } else if (/\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n)) out.push(p);
  }
  return out;
}

const COLOUR_PREFIX = /^(?:bg|text|border|ring|outline|fill|stroke|divide|decoration|accent|caret|from|via|to)-/;
const NOT_COLOUR = /^(?:text-(?:left|right|center|justify|micro|body|em|title|hero|banner|ellipsis|clip|wrap|nowrap|balance|pretty)|border-(?:dashed|dotted|solid|none|collapse|separate|[trblxyse]|[trblxyse]-0|0|2)|ring-(?:0|1|2|4|inset)|outline-(?:none|hidden|0|1|2|offset-.+)|bg-(?:clip-.+|cover|contain|center|no-repeat)|divide-[xy]|to-\d.*|from-\d.*|stroke-\d|decoration-\d|bg-gradient-to-[a-z]+|bg-linear-to-[a-z]+|ring-inset)$/;

/** Tailwind's selector escaping for a candidate class. */
const esc = (c: string) => "." + c.replace(/[^a-zA-Z0-9_-]/g, (ch) => "\\" + ch);

/** Colour utility candidates (with variants) found in string literals of the console sources. */
function candidates(): Map<string, string> {
  const found = new Map<string, string>();
  for (const f of [...walk(join(root, "components")), ...walk(join(root, "app"))]) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/["'`]([^"'`]*)["'`]/g)) {
      for (const tok of m[1].split(/\s+/)) {
        if (!tok || tok.includes("${")) continue;
        const base = tok.split(":").pop()!.replace(/^!|!$/g, "");
        if (!COLOUR_PREFIX.test(base) || NOT_COLOUR.test(base)) continue;
        if (!found.has(tok)) found.set(tok, relative(root, f));
      }
    }
  }
  return found;
}

beforeAll(async () => {
  const file = join(root, "app", "globals.css");
  const out = await postcss([tailwind({ base: root })]).process(readFileSync(file, "utf8"), { from: file });
  css = out.css;
}, 60_000);

describe("compiled CSS", () => {
  it("contains the skeleton fill and the hover / selected tints", () => {
    for (const c of ["bg-white/[0.04]", "hover:bg-white/5", "focus-visible:bg-white/5", "bg-white/5"]) {
      expect(css, c).toContain(esc(c));
    }
  });

  // UI gate 2, §3: the disabled ink (#5a5e67, 2.76:1 on a panel) is for inactive controls only (WCAG 1.4.3 exempts
  // them). On static content it is a contrast failure, so the token may appear only behind a disabled variant.
  it("uses text-ink-off only on disabled controls", () => {
    const leaks = [...candidates()]
      .filter(([c]) => c.replace(/!$/, "").split(":").pop()!.replace(/^!/, "") === "text-ink-off")
      .filter(([c]) => !/(^|:)(disabled|aria-disabled|group-disabled|peer-disabled):/.test(c) && !/^(disabled|aria-disabled):/.test(c))
      .map(([c, f]) => `${c}  (${f})`);
    expect(leaks).toEqual([]);
  });

  it("emits every colour utility used in components/ and app/", () => {
    const all = candidates();
    expect(all.size).toBeGreaterThan(30);
    const missing = [...all].filter(([c]) => !css.includes(esc(c))).map(([c, f]) => `${c}  (${f})`);
    expect(missing).toEqual([]);
  });
});
