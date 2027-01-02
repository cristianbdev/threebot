import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { convert, utils } from "@asamuzakjp/css-color";
import postcss, { type Rule } from "postcss";
import { compositeOver, contrastRatio, type Rgba } from "../src/lib/color.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = postcss.parse(read("../src/styles/tokens.css"));
const skin = postcss.parse(read("../src/styles/theme-grokbot.css"));

// Palette selectors all target the document element. Apply single selectors
// in source order, then the more specific .dark[data-palette] overrides.
const palettes = new Set(["default"]);
const rules: { palette?: string; dark: boolean; media: boolean; rule: Rule }[] = [];
tokens.walkRules((rule) => {
  for (const selector of rule.selectors) {
    const match = /^(\.dark)?\[data-palette="([^"]+)"\]$/.exec(selector);
    assert.ok(match || selector === ":root" || selector === ".dark", selector);
    const palette = match?.[2];
    if (palette) palettes.add(palette);
    rules.push({ palette, dark: selector.startsWith(".dark"), media: rule.parent.type === "atrule", rule });
  }
});
rules.sort((a, b) => Number(a.dark && !!a.palette) - Number(b.dark && !!b.palette));

function colors(palette: string, dark: boolean, desktop: boolean, extra: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(extra));
  for (const entry of rules) {
    if (entry.palette && entry.palette !== palette) continue;
    if ((entry.dark && !dark) || (entry.media && !desktop)) continue;
    entry.rule.walkDecls((decl) => { values.set(decl.prop, decl.value); });
  }
  // Follow aliases and the variables inside color-mix().
  const resolve = (name: string, seen: string[] = []): string => {
    assert.ok(!seen.includes(name), `Circular reference to ${name}`);
    const value = values.get(name);
    assert.ok(value, `Missing ${name}`);
    return value.replace(/var\((--[\w-]+)\)/g, (_, ref) => resolve(ref, [...seen, name]));
  };
  return (name: string): Rgba => {
    const value = resolve(name);
    assert.ok(utils.isColor(value), `${name} is not a color: ${value}`);
    return convert.colorToRgb(value);
  };
}

const SURFACES = ["app", "chat", "sidebar", "details", "elevated", "card", "card-inner"];

// Every opaque background these roles land on. Translucent cards and bubbles are composited over each canvas
// that can hold them.
function backgrounds(color: (name: string) => Rgba) {
  const app = color("--bg-app");
  const found = new Map<string, Rgba>();
  for (const name of [...SURFACES.map((surface) => `--bg-${surface}`), "--bubble-bot"]) {
    const value = color(name);
    if (value[3] === 1) { found.set(name, value); continue; }
    for (const canvas of ["app", "chat", "details", "elevated"]) {
      found.set(`${name} over --bg-${canvas}`, compositeOver(value, compositeOver(color(`--bg-${canvas}`), app)));
    }
  }
  return found;
}

test("both base modes supply the core palette", () => {
  for (const selector of [":root", ".dark"]) {
    const names = new Set<string>();
    for (const { rule } of rules) {
      if (rule.selector === selector) rule.walkDecls((decl) => { names.add(decl.prop); });
    }
    for (const name of ["--bg-app", "--bg-sidebar", "--bg-chat", "--bg-card", "--bg-card-inner",
      "--bg-elevated", "--fg", "--pill", "--pill-fg"]) {
      assert.ok(names.has(name), `Missing ${name} in ${selector}`);
    }
  }
});

for (const palette of palettes) {
  for (const dark of [false, true]) {
    test(`${palette} ${dark ? "dark" : "light"} surfaces and AA contrast`, () => {
      // Midnight has a separate desktop media block.
      for (const desktop of [false, true]) {
        const color = colors(palette, dark, desktop);
        const app = color("--bg-app");
        for (const name of ["--bg-sidebar", "--bg-chat", "--bg-card-inner"]) color(name);
        for (const name of ["--bg-app", "--bg-elevated", "--fg", "--pill", "--pill-fg"]) {
          assert.equal(color(name)[3], 1, `${name} must be opaque`);
        }
        for (const bg of ["--bg-app", "--bg-card", "--bg-elevated", "--pill"]) {
          const fg = bg === "--pill" ? "--pill-fg" : "--fg";
          const ratio = contrastRatio(color(fg), compositeOver(color(bg), app));
          assert.ok(ratio >= 4.5, `${fg} on ${bg} (desktop=${desktop}): ${ratio}:1`);
        }
      }
    });
  }
}

// Tokens that focus rings are drawn with. --control-focus is mixed per component, so it's read from its rule.
const controlFocus = /--control-focus:\s*([^;]+);/.exec(read("../src/styles/layout.css"))?.[1];

for (const palette of palettes) {
  for (const dark of [false, true]) {
    test(`${palette} ${dark ? "dark" : "light"} error text, muted text and focus rings`, () => {
      assert.ok(controlFocus, "Missing --control-focus");
      for (const desktop of [false, true]) {
        const color = colors(palette, dark, desktop, { "--control-focus": controlFocus });
        for (const [where, bg] of backgrounds(color)) {
          for (const [name, minimum] of [
            ["--danger-text", 4.5], ["--fg-muted", 4.5],
            ["--accent", 3], ["--pill", 3], ["--fg", 3], ["--control-focus", 3],
            ...(palette === "grokbot" ? [["--sand-border-focus", 3]] as const : []),
          ] as const) {
            const ratio = contrastRatio(color(name), bg);
            assert.ok(ratio >= minimum, `${name} on ${where} (desktop=${desktop}): ${ratio.toFixed(2)}:1, needs ${minimum}:1`);
          }
          if (where.startsWith("--bubble-bot")) continue;
          // Rows and menu items put a translucent hover or selected tint over the other surfaces.
          for (const state of ["--bg-hover", "--bg-active"]) {
            const tinted = compositeOver(color(state), bg);
            const ratio = contrastRatio(color("--fg-muted"), tinted);
            assert.ok(ratio >= 4.5, `--fg-muted on ${state} over ${where} (desktop=${desktop}): ${ratio.toFixed(2)}:1`);
          }
        }
      }
    });
  }
}

test("Square corners can override every skin radius", () => {
  skin.walkDecls(/^border-radius$/i, (decl) => { assert.ok(!decl.important, decl.toString()); });
});

test("documented tokens have declarations", () => {
  const names = new Set<string>();
  for (const sheet of [tokens, skin]) sheet.walkDecls((decl) => { names.add(decl.prop); });
  for (const name of read("../../DESIGN.md").match(/--[a-zA-Z_][\w-]*/g) ?? []) {
    assert.ok(names.has(name), `Unknown design token ${name}`);
  }
});
