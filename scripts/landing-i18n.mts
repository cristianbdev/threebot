#!/usr/bin/env node
// The threebot.dev home page in Threebot's other languages: /ja/, /es/, /pt-BR/, /fr/, /de/, /zh-CN/ and /ko/.
//
// The English copy lives in `web/public/welcome/index.html` only. Each translatable piece carries a key there:
// - text: `<h2 data-i18n="how.title">Same Bot, <span class="dim">same face.</span></h2>`;
// - attributes: `data-i18n-alt="key"`, `-aria-label`, `-title`, `-placeholder` and `-content` next to the real one;
// - scripts (the page's own, `img/stats-charts.js` and `web/src/landing/ball.ts`): `tr("key", "English")`, or
//   `trHtml("key", "English <code>x</code>")` when the string holds markup;
// - JSON-LD: keys are worked out here (`ld.*`, and `faq.*.ld` for each FAQ answer).
// One dictionary per language sits in `shared/i18n/landing/<locale>.mts`. A dictionary value is plain text. It names
// the English markup by tag, never by attribute: `<b>…</b>`, `<a>…</a>`, a second link `<a2>…</a2>`, and `<br/>`. The
// real tags, links included, always come from the English page, so a daily release never touches a translation.
//
// The pages exist only on threebot.dev: `.github/workflows/landing.yml` runs this last, on the assembled English page,
// so they carry the same release, star count, installer and film links. Releases don't ship them or the dictionaries.
//
// Usage:
//   node scripts/landing-i18n.mts _site     # write _site/<locale>/index.html from _site/index.html
//   node scripts/landing-i18n.mts --check   # exit non-zero if a dictionary doesn't fit the page
//   node scripts/landing-i18n.mts --translated <key>... [<locale>...]   # record that these match today's English
// The first two also warn, without failing, about translations made from an older English wording.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOCALE_LIST, type NonEnglishLocaleCode } from "../shared/i18n/locales.mts";
import { validateCatalog } from "../shared/i18n/validate.mts";
import { catalog as de } from "../shared/i18n/landing/de.mts";
import { catalog as es } from "../shared/i18n/landing/es.mts";
import { catalog as fr } from "../shared/i18n/landing/fr.mts";
import { catalog as ja } from "../shared/i18n/landing/ja.mts";
import { catalog as ko } from "../shared/i18n/landing/ko.mts";
import { catalog as ptBR } from "../shared/i18n/landing/pt-BR.mts";
import { catalog as zhCN } from "../shared/i18n/landing/zh-CN.mts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "https://threebot.dev";

export type LandingCatalog = Readonly<Record<string, string>>;
export const LANDING_CATALOGS: Readonly<Record<NonEnglishLocaleCode, LandingCatalog>> = { es, "pt-BR": ptBR, fr, de, ja, "zh-CN": zhCN, ko };
export const LANDING_LOCALES = LOCALE_LIST.filter((meta) => meta.code !== "en") as ReadonlyArray<(typeof LOCALE_LIST)[number] & { code: NonEnglishLocaleCode }>;
/** Open Graph wants a territory too. */
export const OG_LOCALES: Readonly<Record<string, string>> = { en: "en_US", es: "es_ES", "pt-BR": "pt_BR", fr: "fr_FR", de: "de_DE", ja: "ja_JP", "zh-CN": "zh_CN", ko: "ko_KR" };

export const landingUrl = (code: string) => (code === "en" ? `${ORIGIN}/` : `${ORIGIN}/${code}/`);

// ---- HTML, as far as this page needs it -------------------------------------------------------------------------

const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>|<(\/?)([a-zA-Z][\w:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const VOID = new Set(["area", "br", "hr", "img", "input", "link", "meta", "source", "track"]);
const ATTRIBUTE = / data-i18n-([a-z-]+)="([^"]+)"/g;
const MARKERS = / data-i18n(?:-[a-z-]+)?="[^"]*"/g;

const decode = (html: string) => html.replace(/&(#\d+|[a-z]+);/gi, (whole, name: string) => {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: "\u00a0", rarr: "→", ndash: "–", mdash: "—", trade: "™", rsquo: "’", times: "×", rsaquo: "›", hellip: "…", middot: "·" };
  if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
  if (!(name in named)) throw new Error(`Unknown entity ${whole}: add it to scripts/landing-i18n.mts.`);
  return named[name]!;
});
const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u00a0/g, "&nbsp;");
const escapeAttribute = (text: string) => escapeText(text).replace(/"/g, "&quot;");

type Marked = { key: string; openEnd: number; closeStart: number };
/** Every `data-i18n` element, by the offsets of what it holds. */
function markedElements(html: string): Marked[] {
  const found: Marked[] = [];
  const stack: Array<{ tag: string; key?: string; openEnd: number }> = [];
  for (const match of html.matchAll(TOKEN)) {
    const [whole, , slash, tag, attributes = ""] = match;
    if (!tag) continue;
    if (!slash) {
      if (VOID.has(tag) || attributes.endsWith("/")) continue;
      const key = / data-i18n="([^"]+)"/.exec(attributes)?.[1];
      if (key && stack.some((open) => open.key)) throw new Error(`data-i18n="${key}" is inside another data-i18n element.`);
      stack.push({ tag, key, openEnd: match.index + whole.length });
      continue;
    }
    const open = stack.pop();
    if (open?.tag !== tag) throw new Error(`</${tag}> closes <${open?.tag}> near "${html.slice(match.index - 60, match.index)}".`);
    if (open.key) found.push({ key: open.key, openEnd: open.openEnd, closeStart: match.index });
  }
  return found;
}

/** Markup as a dictionary sees it, and the real tags behind each name. */
function toTemplate(html: string): { text: string; tags: Map<string, string> } {
  const tags = new Map<string, string>();
  const names: string[] = [];
  const name = (tag: string) => {
    for (let n = 1; ; n++) { const id = n === 1 ? tag : `${tag}${n}`; if (!tags.has(`<${id}>`) && !tags.has(`<${id}/>`)) return id; }
  };
  let text = "", at = 0;
  // An icon is one piece, whatever is drawn in it.
  for (const match of html.matchAll(/<svg\b[\s\S]*?<\/svg>|<(\/?)([a-zA-Z][\w-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g)) {
    text += decode(html.slice(at, match.index));
    at = match.index + match[0].length;
    const [whole, slash, tag] = match;
    if (!tag || VOID.has(tag)) { const id = name(tag ?? "svg"); tags.set(`<${id}/>`, whole); text += `<${id}/>`; }
    else if (slash) { const id = names.pop(); tags.set(`</${id}>`, whole); text += `</${id}>`; }
    else { const id = name(tag); names.push(id); tags.set(`<${id}>`, whole); text += `<${id}>`; }
  }
  return { text: text + decode(html.slice(at)), tags };
}

/** An element's words: without the space around them and the icon or Bot face in front, which aren't the translator's. */
function wordsOf(html: string, { openEnd, closeStart }: Marked): { start: number; end: number } {
  const inner = html.slice(openEnd, closeStart);
  const lead = /^\s*(?:(?:<svg\b[\s\S]*?<\/svg>|<img\b[^>]*>|<i\b[^>]*><\/i>)\s*)*/.exec(inner)![0].length;
  return { start: openEnd + lead, end: openEnd + Math.max(lead, inner.trimEnd().length) };
}

const PLACEHOLDER = /\{\w+\}/g;
const TEMPLATE_TAG = /<\/?[a-z]+\d*\/?>/g;
/** A dictionary value with the English page's tags back in place. */
const fromTemplate = (text: string, tags: ReadonlyMap<string, string>) => {
  let html = "", at = 0;
  for (const match of text.matchAll(TEMPLATE_TAG)) { html += escapeText(text.slice(at, match.index)) + (tags.get(match[0]) ?? ""); at = match.index + match[0].length; }
  return html + escapeText(text.slice(at));
};

// ---- What there is to translate ---------------------------------------------------------------------------------

type Message = { text: string; tags: Map<string, string>; script: boolean };
const SCRIPT_STRING = /\btr(Html)?\("([\w.-]+)",\s*("(?:[^"\\\n]|\\.)*")/g;
const JSON_LD = /(<script type="application\/ld\+json">\n)([\s\S]*?)(\n<\/script>)/g;
type LdNode = Record<string, unknown>;
type LdQuestion = { name: string; acceptedAnswer: { text: string } };

/** Calls `text` with the key and English of every sentence in the page's JSON-LD, and puts back what it returns. */
function mapJsonLd(data: { "@graph": LdNode[] }, questionKey: (question: string) => string, text: (key: string, english: string) => string): void {
  for (const node of data["@graph"]) {
    if ([node["@type"]].flat().includes("SoftwareApplication")) {
      for (const field of ["alternateName", "applicationSubCategory", "softwareRequirements", "description"]) node[field] = text(`ld.app.${field}`, node[field] as string);
      node.featureList = (node.featureList as string[]).map((feature, i) => text(`ld.app.feature.${i + 1}`, feature));
    }
    if (node["@type"] === "FAQPage") {
      for (const question of node.mainEntity as LdQuestion[]) {
        const key = questionKey(question.name);
        question.acceptedAnswer.text = text(key.replace(/\.q$/, ".ld"), question.acceptedAnswer.text);
        question.name = text(key, question.name);
      }
    }
  }
}

const readSource = (file: string) => readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
/** The scripts outside the page that write text on it. */
const landingScripts = () => ["web/public/welcome/img/stats-charts.js", "web/src/landing/ball.ts"].map(readSource).join("\n");
export const landingSource = () => readSource("web/public/welcome/index.html");

/** Every message on the English page: key -> English. The release rows have no keys, so they are not here. */
export function landingMessages(html: string, scripts = landingScripts()): Map<string, Message> {
  const messages = new Map<string, Message>();
  const add = (key: string, message: Message) => {
    const known = messages.get(key);
    if (known && known.text !== message.text) throw new Error(`Key "${key}" has two English texts: "${known.text}" and "${message.text}".`);
    messages.set(key, { ...message, tags: known?.tags.size ? known.tags : message.tags, script: message.script || Boolean(known?.script) });
  };
  for (const element of markedElements(html)) {
    const { start, end } = wordsOf(html, element);
    add(element.key, { ...toTemplate(html.slice(start, end)), script: false });
  }
  for (const [, , , , attributes = ""] of html.matchAll(TOKEN)) {
    for (const [, attribute, key] of attributes.matchAll(ATTRIBUTE)) {
      const value = new RegExp(` ${attribute}="([^"]*)"`).exec(attributes)?.[1];
      if (!value) throw new Error(`data-i18n-${attribute}="${key}" has no ${attribute} beside it.`);
      add(key!, { text: decode(value), tags: new Map(), script: false });
    }
  }
  const code = `${html}\n${scripts}`;
  for (const [, isHtml, key, literal] of code.matchAll(SCRIPT_STRING)) {
    const english = JSON.parse(literal!) as string;
    add(key!, isHtml ? { ...toTemplate(english), script: true } : { text: english, tags: new Map(), script: true });
  }
  const calls = code.match(/\btr(?:Html)?\("/g)?.length ?? 0, read = code.match(SCRIPT_STRING)?.length ?? 0;
  if (calls !== read) throw new Error(`${calls - read} tr("key", "English") calls can't be read: use one double-quoted string for each.`);
  const questions = new Map([...messages].filter(([key]) => /^faq\..+\.q$/.test(key)).map(([key, { text }]) => [text, key]));
  const questionKey = (question: string) => {
    const key = questions.get(question);
    if (!key) throw new Error(`The FAQ data asks "${question}", but no question on the page does.`);
    return key;
  };
  for (const [, , json] of html.matchAll(JSON_LD)) {
    mapJsonLd(JSON.parse(json!), questionKey, (key, english) => { add(key, { text: english, tags: new Map(), script: false }); return english; });
  }
  return messages;
}

/** What is wrong with a dictionary: missing, extra or empty keys, and lost or added placeholders, links and tags. */
export function landingProblems(locale: NonEnglishLocaleCode, catalog: LandingCatalog, messages: ReadonlyMap<string, Message>): string[] {
  const reference = Object.fromEntries([...messages].map(([key, { text }]) => [key, text]));
  const problems = validateCatalog(locale, catalog, reference).issues.map((issue) => issue.message);
  const sorted = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).sort().join(" ");
  for (const [key, { text: english }] of messages) {
    const text = catalog[key];
    if (typeof text !== "string") continue;
    const say = (what: string) => problems.push(`[${locale}] Key "${key}" ${what}: "${text}"`);
    const [want, got] = [sorted(english, TEMPLATE_TAG), sorted(text, TEMPLATE_TAG)];
    if (want !== got) say(`needs the tags ${want || "(none)"}, has ${got || "(none)"}`);
    const open: string[] = [];
    for (const [tag] of text.matchAll(TEMPLATE_TAG)) {
      if (tag.endsWith("/>")) continue;
      if (!tag.startsWith("</")) open.push(tag);
      else if (open.pop() !== tag.replace("/", "")) { say("has tags that cross"); break; }
    }
    // The page's tr() swaps a plain {name} and nothing else: no spaces inside, none of the app's plurals.
    if (sorted(english, PLACEHOLDER) !== sorted(text, PLACEHOLDER) || text.split(PLACEHOLDER).some((words) => /[{}]/.test(words))) say("needs its placeholders written exactly as in English");
    if (text.split(TEMPLATE_TAG).some((words) => /[<>]/.test(words)) || /&(?:#\d+|[a-z]+);/i.test(text)) say("has raw HTML; write plain text with the English page's tag names");
    const url = /https?:\/\/[\x21-\x7e]+[\w/]/g;
    if (sorted(english, url) !== sorted(text, url)) say("changes a URL");
  }
  return problems;
}

// ---- Which English each translation was made from ---------------------------------------------------------------

/** Key -> a hash of the English its translations were made from: one for every language, or one each while they differ. */
export type LandingSources = Record<string, string | Partial<Record<NonEnglishLocaleCode, string>>>;
const SOURCES_FILE = path.join(ROOT, "shared/i18n/landing/sources.json");
export const landingSources = () => JSON.parse(readFileSync(SOURCES_FILE, "utf8")) as LandingSources;
const hashOf = (english: string) => createHash("sha256").update(english).digest("hex").slice(0, 12);
const sourceOf = (sources: LandingSources, key: string, locale: NonEnglishLocaleCode) => {
  const source = sources[key];
  return typeof source === "string" ? source : source?.[locale];
};

/** The translations that aren't recorded as made from today's English: key -> locales. */
export function staleTranslations(messages: ReadonlyMap<string, Message>, sources: LandingSources): Map<string, NonEnglishLocaleCode[]> {
  const stale = new Map<string, NonEnglishLocaleCode[]>();
  for (const [key, { text }] of messages) {
    const locales = LANDING_LOCALES.map(({ code }) => code).filter((code) => sourceOf(sources, key, code) !== hashOf(text));
    if (locales.length) stale.set(key, locales);
  }
  return stale;
}

/** The record once `keys` are translated from today's English in `locales`. Keys that left the page drop out. */
export function recordTranslated(messages: ReadonlyMap<string, Message>, sources: LandingSources, keys: readonly string[], locales: readonly NonEnglishLocaleCode[]): LandingSources {
  const next: LandingSources = {};
  for (const [key, { text }] of messages) {
    const each: Partial<Record<NonEnglishLocaleCode, string>> = {};
    for (const { code } of LANDING_LOCALES) {
      const source = keys.includes(key) && locales.includes(code) ? hashOf(text) : sourceOf(sources, key, code);
      if (source) each[code] = source;
    }
    const hashes = Object.values(each);
    if (hashes.length) next[key] = hashes.length === LANDING_LOCALES.length && new Set(hashes).size === 1 ? hashes[0]! : each;
  }
  return next;
}

/** GitHub shows these on the run. They never fail it: fixing English copy doesn't wait for seven languages. */
function warnStale(messages: ReadonlyMap<string, Message>): void {
  let sources: LandingSources;
  try { sources = landingSources(); } catch (error) { console.log(`::warning title=Translation record unreadable::${String(error).replace(/\s+/g, " ")}`); return; }
  for (const [key, locales] of staleTranslations(messages, sources)) {
    console.log(`::warning title=Translation may be out of date::"${key}" in ${locales.join(", ")} was not made from the current English. Update it in shared/i18n/landing/, then run: node scripts/landing-i18n.mts --translated ${key}`);
  }
}

// ---- The pages --------------------------------------------------------------------------------------------------

function replaceOnce(html: string, from: string, to: string): string {
  const parts = html.split(from);
  if (parts.length !== 2) throw new Error(`Expected one "${from}" in the landing page, found ${parts.length - 1}.`);
  return parts.join(to);
}
/** JSON that can sit in a script element. */
const scriptJson = (data: unknown, space?: number) => JSON.stringify(data, null, space).replace(/</g, "\\u003c");

/** One language's page, from the assembled English page. */
export function renderLandingPage(english: string, locale: NonEnglishLocaleCode, catalog: LandingCatalog = LANDING_CATALOGS[locale], scripts?: string): string {
  const source = english.replace(/\r\n/g, "\n");
  const messages = landingMessages(source, scripts);
  const problems = landingProblems(locale, catalog, messages);
  if (problems.length) throw new Error(problems.join("\n"));
  const meta = LANDING_LOCALES.find(({ code }) => code === locale)!;

  // Text, back to front so the offsets stay true. Each element keeps its own tags: the same words can sit in two places.
  let html = source;
  for (const element of markedElements(source).sort((a, b) => b.openEnd - a.openEnd)) {
    const { start, end } = wordsOf(source, element);
    html = html.slice(0, start) + fromTemplate(catalog[element.key]!, toTemplate(source.slice(start, end)).tags) + html.slice(end);
  }
  html = html.replace(TOKEN, (whole, block: string | undefined, _slash, _tag, attributes: string | undefined) => {
    if (block || !attributes?.includes(" data-i18n")) return whole;
    let tag = whole;
    for (const [, attribute, key] of attributes.matchAll(ATTRIBUTE)) tag = tag.replace(new RegExp(` ${attribute}="[^"]*"`), () => ` ${attribute}="${escapeAttribute(catalog[key!]!)}"`);
    return tag.replace(MARKERS, "");
  });
  html = html.replace(JSON_LD, (_whole, open: string, json: string, close: string) => {
    const data = JSON.parse(json) as { "@graph": LdNode[] };
    const keys = new Map([...messages].filter(([key]) => /^faq\..+\.q$/.test(key)).map(([key, { text }]) => [text, key]));
    mapJsonLd(data, (question) => keys.get(question)!, (key) => catalog[key]!);
    for (const node of data["@graph"]) if (node["@type"] === "FAQPage") node.inLanguage = meta.bcp47;
    return open + scriptJson(data, 2) + close;
  });

  const url = landingUrl(locale);
  html = replaceOnce(html, '<html lang="en">', `<html lang="${meta.bcp47}">`);
  html = replaceOnce(html, `<link rel="canonical" href="${ORIGIN}/" />`, `<link rel="canonical" href="${url}" />`);
  html = replaceOnce(html, `<meta property="og:url" content="${ORIGIN}/" />`, `<meta property="og:url" content="${url}" />`);
  html = replaceOnce(html, '<meta property="og:locale" content="en_US" />', `<meta property="og:locale" content="${OG_LOCALES[locale]}" />`);
  html = replaceOnce(html, `<meta property="og:locale:alternate" content="${OG_LOCALES[locale]}" />`, '<meta property="og:locale:alternate" content="en_US" />');
  // The picker marks this page instead of the English one, in the header and the footer.
  html = html.replaceAll(' aria-current="page" data-lang', " data-lang").replaceAll(`<a href="${url}" data-lang`, `<a href="${url}" aria-current="page" data-lang`);
  html = replaceOnce(html, "<span data-lang-code>EN</span>", `<span data-lang-code>${locale.slice(0, 2).toUpperCase()}</span>`);
  // The scripts' strings, set before any of them runs.
  const strings = Object.fromEntries([...messages].filter(([, { script }]) => script).map(([key, { tags }]) => [key, tags.size ? fromTemplate(catalog[key]!, tags) : catalog[key]!]));
  return replaceOnce(html, '<script>document.documentElement.classList.add("js");</script>', `<script>document.documentElement.classList.add("js"); window.threebotI18n = ${scriptJson({ locale: meta.bcp47, strings })};</script>`);
}

/**
 * Write every language's page into an assembled site, from its English home page. CI refuses a dictionary that doesn't fit
 * the page, but two changes that each passed can still clash on main. That must not hold up the installers and the rest of
 * the site, so here a message that doesn't fit stays in English and comes back in `problems`.
 */
export function writeLandingPages(siteDir: string, catalogs: Record<NonEnglishLocaleCode, LandingCatalog> = LANDING_CATALOGS): { files: string[]; problems: string[] } {
  const english = readFileSync(path.join(siteDir, "index.html"), "utf8");
  const messages = landingMessages(english.replace(/\r\n/g, "\n"));
  const problems: string[] = [];
  const files = LANDING_LOCALES.map(({ code }) => {
    const catalog: Record<string, string> = {};
    for (const [key, message] of messages) {
      const text = catalogs[code][key];
      const wrong = landingProblems(code, text === undefined ? {} : { [key]: text }, new Map([[key, message]]));
      problems.push(...wrong);
      catalog[key] = wrong.length ? message.text : text!;
    }
    const file = path.join(siteDir, code, "index.html");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, renderLandingPage(english, code, catalog));
    return file;
  });
  return { files, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [target, ...names] = process.argv.slice(2);
  if (!target) { console.error("Usage: node scripts/landing-i18n.mts <site folder> | --check | --translated <key>... [<locale>...]"); process.exit(2); }
  if (target === "--check") {
    const messages = landingMessages(landingSource());
    const problems = LANDING_LOCALES.flatMap(({ code }) => landingProblems(code, LANDING_CATALOGS[code], messages));
    if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
    console.log(`The landing page's ${messages.size} messages are complete in ${LANDING_LOCALES.length} languages.`);
    warnStale(messages);
  } else if (target === "--translated") {
    const messages = landingMessages(landingSource());
    const codes = LANDING_LOCALES.map(({ code }) => code);
    const locales = codes.filter((code) => names.includes(code)), keys = names.filter((name) => !(codes as string[]).includes(name));
    const unknown = keys.filter((key) => !messages.has(key));
    if (!keys.length || unknown.length) { console.error(unknown.length ? `Not a key or language on the page: ${unknown.join(", ")}` : "Name the keys you translated."); process.exit(2); }
    writeFileSync(SOURCES_FILE, `${JSON.stringify(recordTranslated(messages, landingSources(), keys, locales.length ? locales : codes), null, 2)}\n`);
    console.log(`Recorded ${keys.join(", ")} in ${(locales.length ? locales : codes).join(", ")}.`);
  } else {
    const { files, problems } = writeLandingPages(target);
    for (const file of files) console.log(`Wrote ${file}`);
    for (const problem of problems) console.log(`::warning title=Left in English::${problem.replace(/\s+/g, " ")}`);
    warnStale(landingMessages(readFileSync(path.join(target, "index.html"), "utf8").replace(/\r\n/g, "\n")));
  }
}
