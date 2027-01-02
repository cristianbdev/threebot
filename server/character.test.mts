import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { contrast, parseHex, SIDEBARS, toHex } from "../shared/avatar-color.mts";
import { decorateT3Avatar } from "./avatar-t3.mts";
import { Character } from "./character.mts";

const { document } = parseHTML("<!doctype html><html><body></body></html>");

function makeCharacter(shape: string, state: string, options: { reduceMotion?: boolean } = {}) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const character = new Character(svg, { shape, state, inkFlat: "#1CC3B0", eyeColor: "#000000", sizePx: 36, random: () => 0.5, ...options });
  return { svg, character };
}

function visibleFrontRibbons(svg: SVGSVGElement) {
  const layers = [...svg.children].filter((el) => el.tagName.toLowerCase() === "g" && el.getAttribute("aria-hidden") === "true");
  const front = layers.at(-1)!;
  return [...front.querySelectorAll("path")].filter((p) => Number(p.getAttribute("opacity")) > 0);
}

test("only a sleeping Bot shows floating Zzz, and waking clears them at once", () => {
  assert.equal(visibleFrontRibbons(makeCharacter("ball", "sleeping", { reduceMotion: true }).svg).length, 3, "also without motion");
  assert.equal(visibleFrontRibbons(makeCharacter("ball", "drowsy", { reduceMotion: true }).svg).length, 0);
  const live = makeCharacter("cloud", "sleeping");
  live.character.step(0.05);
  assert.ok(visibleFrontRibbons(live.svg).length > 0);
  live.character.setState("idle");
  live.character.step(0.05);
  assert.equal(visibleFrontRibbons(live.svg).length, 0);
});

function composite(fg: string, bg: string, alpha: number) {
  const [fr, fgC, fb] = parseHex(fg), [br, bgC, bb] = parseHex(bg);
  return toHex([br + (fr - br) * alpha, bgC + (fgC - bgC) * alpha, bb + (fb - bb) * alpha]);
}

function resolveLightDark(cssValue: string): { light: string; dark: string } {
  const match = cssValue.match(/^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/i);
  if (match) return { light: match[1], dark: match[2] };
  assert.match(cssValue, /^#[0-9a-f]{6}$/i, `expected hex or light-dark pair, got ${cssValue}`);
  return { light: cssValue, dark: cssValue };
}

test("SVG sleep Zzz strokes keep >= 3:1 composited contrast on both light and dark sidebars, including yellow and t3", () => {
  const cases: Array<{ label: string; fill: string; t3?: boolean }> = [
    { label: "yellow", fill: "#FF9800" },
    { label: "amber", fill: "#FFAF38" },
    { label: "teal", fill: "#1CC3B0" },
    { label: "white", fill: "#f2f2f0" },
    { label: "black", fill: "#000000" },
    { label: "t3", fill: "#A97EFE", t3: true },
  ];
  for (const entry of cases) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const character = new Character(svg, { shape: "ball", state: "sleeping", inkFlat: entry.fill, eyeColor: "#000000", sizePx: 36, random: () => 0.5 });
    if (entry.t3) {
      const skin = decorateT3Avatar(svg, character.parts());
      skin.setState("sleeping");
      skin.setSize(36);
      skin.holdFrame();
    }
    character.holdFrame();
    const ribbons = visibleFrontRibbons(svg);
    assert.equal(ribbons.length, 3, `${entry.label}: renders 3 Z strokes`);
    for (const r of ribbons) {
      assert.match(r.getAttribute("stroke")!, /^var\(--sleep-z,/, `${entry.label}: Z stroke uses --sleep-z, not --fg`);
    }
    const sleepZ = svg.style.getPropertyValue("--sleep-z").trim();
    const { light, dark } = resolveLightDark(sleepZ);
    const minOpacity = Math.min(...ribbons.map((r) => Number(r.getAttribute("opacity"))));
    const lightRatio = contrast(composite(light, SIDEBARS.light, minOpacity), SIDEBARS.light);
    const darkRatio = contrast(composite(dark, SIDEBARS.dark, minOpacity), SIDEBARS.dark);
    assert.ok(lightRatio >= 3, `${entry.label}: light sidebar contrast ${lightRatio.toFixed(2)} >= 3 (color=${light}, opacity=${minOpacity})`);
    assert.ok(darkRatio >= 3, `${entry.label}: dark sidebar contrast ${darkRatio.toFixed(2)} >= 3 (color=${dark}, opacity=${minOpacity})`);

    // Leaving sleeping for another ribbon state restores --fg stroke.
    character.frozen = false;
    character.setState("humming");
    character.step(0.05);
    for (const r of visibleFrontRibbons(svg)) {
      assert.match(r.getAttribute("stroke")!, /^var\(--fg,/, `${entry.label}: non-sleep ribbons restore --fg stroke`);
    }
  }
});
