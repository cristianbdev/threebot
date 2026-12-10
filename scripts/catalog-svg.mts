// The catalog repo's SVG allowlist (swk-tools/threebot-catalog scripts/build-index.mjs, assertSafeSvgContent),
// kept here so threebot.dev publishes a fetched connector icon only if the catalog itself would accept it.
// Run as `node scripts/catalog-svg.mts <file.svg>`: exits 1, naming the problem, when the file isn't safe.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MAX_SVG_BYTES = 8 * 1024;
const ALLOWED_SVG_ELEMENTS = new Set([
  "svg", "title", "desc", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon",
  "defs", "lineargradient", "radialgradient", "stop", "clippath", "mask", "use",
]);
const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Throws when the SVG could run script, load anything external, or use an element outside the allowlist. */
export function assertSafeSvgContent(svgContent: unknown, context = "SVG"): void {
  if (typeof svgContent !== "string" || svgContent.trim().length === 0) throw new Error(`${context}: SVG must be a non-empty string`);
  const byteLength = Buffer.byteLength(svgContent, "utf8");
  if (byteLength > MAX_SVG_BYTES) throw new Error(`${context}: SVG exceeds ${MAX_SVG_BYTES} byte limit (${byteLength} bytes)`);
  if (svgContent.includes("\0")) throw new Error(`${context}: SVG must not contain null bytes`);
  const trimmed = svgContent.trim();
  if (!/^<svg\b/i.test(trimmed) || !/<\/svg>$/i.test(trimmed)) throw new Error(`${context}: SVG must start with <svg> and end with </svg>`);
  if (!/\bviewBox\s*=\s*["'][^"']+["']/i.test(trimmed)) throw new Error(`${context}: SVG must declare a viewBox attribute`);
  if (/<!(?:DOCTYPE|ENTITY)\b|<!\[CDATA\[|<\?/i.test(trimmed)) throw new Error(`${context}: processing instructions, CDATA, DOCTYPE, and ENTITY declarations are forbidden in SVG`);
  if (/&#(?:x[0-9a-f]+|\d+);/i.test(trimmed)) throw new Error(`${context}: numeric XML character references are forbidden in SVG`);
  const withoutComments = trimmed.replace(/<!--[\s\S]*?-->/g, "");
  for (const match of withoutComments.matchAll(/<\s*\/?\s*([A-Za-z][A-Za-z0-9:_-]*)\b/g)) {
    if (!ALLOWED_SVG_ELEMENTS.has(match[1].toLowerCase())) throw new Error(`${context}: unsupported or unsafe SVG element <${match[1]}> is forbidden`);
  }
  if (/(?:^|[\s<])on[a-z]+\s*=/i.test(withoutComments)) throw new Error(`${context}: inline on* event handler attributes are forbidden in SVG`);
  if (/(?:^|[\s<])style\s*=/i.test(withoutComments)) throw new Error(`${context}: inline style attributes are forbidden in SVG (use presentation attributes)`);
  if (withoutComments.includes("\\") || withoutComments.includes("/*")) throw new Error(`${context}: CSS escapes and CSS comments are forbidden in SVG`);
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(withoutComments)) throw new Error(`${context}: javascript:, vbscript:, and data: URIs are forbidden in SVG`);
  for (const match of withoutComments.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!LOCAL_FRAGMENT_RE.test(target)) throw new Error(`${context}: external or non-fragment href "${target}" is forbidden in SVG`);
  }
  for (const match of withoutComments.matchAll(/\burl\s*\(\s*(?:["'])?([^"')]+?)(?:["'])?\s*\)/gi)) {
    const target = match[1].trim();
    if (!LOCAL_FRAGMENT_RE.test(target)) throw new Error(`${context}: external or non-fragment url(${target}) is forbidden in SVG`);
  }
  const withoutStdXmlns = withoutComments.replace(/\bxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/gi, "");
  if (/https?:\/\//i.test(withoutStdXmlns)) throw new Error(`${context}: external http(s):// references are forbidden inside SVG`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  try {
    assertSafeSvgContent(readFileSync(file, "utf8"), file);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
