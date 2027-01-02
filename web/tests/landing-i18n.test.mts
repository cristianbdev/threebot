// threebot.dev's home page in the other languages (scripts/landing-i18n.mts and shared/i18n/landing/): every language is
// complete and keeps the English page's structure, links and release values, says which language it is in, and offers
// the others. The daily release must never touch a translation. site-count, site-stats and landing-site hold these
// pages to the rules every other page follows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { landingPath } from '../../server/exposure.mts';
import { LOCALE_LIST } from '../../shared/i18n/locales.mts';
import { LANDING_CATALOGS, LANDING_LOCALES, OG_LOCALES, landingMessages, landingProblems, landingSource, landingSources, landingUrl, recordTranslated, renderLandingPage, staleTranslations, writeLandingPages } from '../../scripts/landing-i18n.mts';
import { readPage } from './landing-page.mts';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const english = landingSource();
const messages = landingMessages(english);
const RELEASE_ROWS = /<!-- sync:recent-releases:start -->[\s\S]*?<!-- sync:recent-releases:end -->/;
const once = (html: string, text: string, where: string) => assert.equal(html.split(text).length - 1, 1, `${where}: one ${text}`);
const swap = (html: string, from: string | RegExp, to: string) => { const next = html.replace(from, to); assert.notEqual(next, html, `${from} is on the page`); return next; };

test('every language has every message, with the same placeholders, links and tags', () => {
  assert.ok(messages.size > 300, `${messages.size} messages`);
  assert.deepEqual(Object.keys(LANDING_CATALOGS).sort(), LANDING_LOCALES.map(({ code }) => code as string).sort());
  assert.deepEqual(LANDING_LOCALES.map(({ code }) => code as string), LOCALE_LIST.map(({ code }) => code as string).filter((code) => code !== 'en'));
  for (const { code } of LANDING_LOCALES) assert.deepEqual(landingProblems(code, LANDING_CATALOGS[code], messages), [], code);
});

test('a dictionary that misses a key, adds one, or drops a placeholder, link or tag fails, and no page is built from it', () => {
  const good = LANDING_CATALOGS.ja;
  const { 'hero.title': _missing, ...withoutTitle } = good;
  const broken: Array<[string, Record<string, string>, RegExp]> = [
    ['missing key', withoutTitle, /hero\.title/],
    ['extra key', { ...good, 'hero.nope': 'x' }, /hero\.nope/],
    ['empty value', { ...good, 'hero.title': '' }, /hero\.title/],
    ['dropped placeholder', { ...good, 'bot.ask': 'メッセージを送る' }, /bot\.ask/],
    ['renamed placeholder', { ...good, 'bot.ask': '{namae} に送る' }, /bot\.ask/],
    ['spaced placeholder', { ...good, 'bot.ask': '{ name } に送る' }, /bot\.ask.*placeholders/],
    ['plural the page cannot read', { ...good, 'stats.averages': '{count, plural, one {# 日} other {# 日}}' }, /stats\.averages.*placeholders/],
    ['dropped link', { ...good, 'footer.privacy': good['footer.privacy'].replace(/<\/?a>/g, '') }, /footer\.privacy.*<a>/],
    ['dropped bold', { ...good, 'pulse.optin': good['pulse.optin'].replace(/<\/?b>/g, '') }, /pulse\.optin.*<b>/],
    ['dropped line break', { ...good, 'how.title': good['how.title'].replace('<br/>', '') }, /how\.title.*<br\/>/],
    ['crossed tags', { ...good, 'footer.about': good['footer.about'].replace('</a>', '</x>').replace('</a2>', '</a>').replace('</x>', '</a2>') }, /footer\.about.*cross/],
    ['raw HTML', { ...good, 'hero.title': '<b class="x">Bot</b>' }, /hero\.title/],
    ['changed URL', { ...good, 'faq.phone.ld': good['faq.phone.ld'].replace('phone-access', 'phone') }, /faq\.phone\.ld.*URL/],
  ];
  for (const [what, catalog, problem] of broken) {
    assert.match(landingProblems('ja', catalog, messages).join('\n'), problem, what);
    assert.throws(() => renderLandingPage(english, 'ja', catalog), problem, what);
  }
});

test('on deploy, a message that does not fit stays in English instead of holding up the site', () => {
  const { 'hero.title': _missing, ...ja } = LANDING_CATALOGS.ja;
  const catalogs = { ...LANDING_CATALOGS, ja: { ...ja, 'bot.ask': '{ name } に送る' } };
  const site = mkdtempSync(path.join(tmpdir(), 'threebot-landing-'));
  try {
    writeFileSync(path.join(site, 'index.html'), english);
    const { files, problems } = writeLandingPages(site, catalogs);
    assert.equal(files.length, LANDING_LOCALES.length);
    assert.match(problems.join('\n'), /\[ja\][^\n]*hero\.title/);
    assert.match(problems.join('\n'), /\[ja\][^\n]*bot\.ask/);
    assert.ok(problems.every((problem) => problem.startsWith('[ja]')));
    const fitted = { ...LANDING_CATALOGS.ja, 'hero.title': messages.get('hero.title')!.text, 'bot.ask': messages.get('bot.ask')!.text };
    assert.equal(readFileSync(path.join(site, 'ja/index.html'), 'utf8'), renderLandingPage(english, 'ja', fitted));
    for (const { code } of LANDING_LOCALES) if (code !== 'ja') assert.equal(readFileSync(path.join(site, code, 'index.html'), 'utf8'), readPage(`${code}/index.html`), code);
  } finally { rmSync(site, { recursive: true, force: true }); }
});

test('new English copy fails until every language has it', () => {
  const reworded = swap(english, '<h3 data-i18n="faq.where.q">', '<p data-i18n="faq.new">Something new</p><h3 data-i18n="faq.where.q">');
  for (const { code } of LANDING_LOCALES) assert.throws(() => renderLandingPage(reworded, code), /faq\.new/, code);
  assert.throws(() => landingMessages(swap(english, '<h3 data-i18n="faq.where.q">', '<h3 data-i18n="faq.what.q">')), /two English texts/);
});

test('rewording English names the key and every language still made from the old words, until each is recorded', () => {
  const codes = LANDING_LOCALES.map(({ code }) => code);
  const fresh = recordTranslated(messages, {}, [...messages.keys()], codes);
  assert.equal(staleTranslations(messages, fresh).size, 0);
  assert.ok(Object.values(fresh).every((source) => typeof source === 'string'), 'one hash while the languages agree');
  const reworded = new Map(messages).set('hero.title', { ...messages.get('hero.title')!, text: 'Other words' });
  assert.deepEqual([...staleTranslations(reworded, fresh)], [['hero.title', codes]]);
  const some = recordTranslated(reworded, fresh, ['hero.title'], ['es', 'ja']);
  assert.deepEqual([...staleTranslations(reworded, some)], [['hero.title', codes.filter((code) => code !== 'es' && code !== 'ja')]]);
  assert.deepEqual(recordTranslated(reworded, some, ['hero.title'], codes.filter((code) => code !== 'es' && code !== 'ja')), recordTranslated(reworded, fresh, ['hero.title'], codes));
  assert.deepEqual(staleTranslations(new Map(messages).set('faq.new', messages.get('hero.title')!), fresh).get('faq.new'), codes, 'a new key is named until it is recorded');
  assert.ok(Object.keys(landingSources()).length > 300, 'the record is in the repository');

  // The deploy's command warns and still succeeds.
  const site = mkdtempSync(path.join(tmpdir(), 'threebot-landing-'));
  try {
    writeFileSync(path.join(site, 'index.html'), swap(english, /(<[^>]* data-i18n="nav\.product"[^>]*>)[^<]+/, '$1Reworded'));
    const run = spawnSync(process.execPath, [`${repo}scripts/landing-i18n.mts`, site], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^::warning [^\\n]*"nav\\.product" in ${codes.join(', ')} `, 'm'));
  } finally { rmSync(site, { recursive: true, force: true }); }
  assert.match(readFileSync(`${repo}.github/workflows/check.yml`, 'utf8'), /run: node scripts\/landing-i18n\.mts --check/);
});

test('a release changes its rows and versions without touching a translation, and the rows stay English', () => {
  const rows = english.match(RELEASE_ROWS)?.[0] ?? '';
  assert.ok(rows.includes('<li'), 'the page lists releases');
  const row = '<li><b>v9.9.9</b> <a href="https://github.com/swk-tools/threebot/releases/tag/v9.9.9">Bots can &amp; will “fly” {now}</a></li>';
  const released = swap(english, RELEASE_ROWS, `<!-- sync:recent-releases:start -->\n${row}\n<!-- sync:recent-releases:end -->`);
  assert.deepEqual([...landingMessages(released)], [...messages], 'the rows are no message');
  for (const { code } of LANDING_LOCALES) {
    const html = renderLandingPage(released, code);
    const list = html.slice(0, html.indexOf(row)).lastIndexOf('<ul');
    assert.match(html.slice(list, html.indexOf(row)), /^<ul class="rm-mini-list" lang="en">(?![\s\S]*<\/ul>)/, `${code}: the rows are in a list marked as English`);
    assert.ok(readPage(`${code}/index.html`).includes(rows), `${code} shows today's releases as they are`);
  }
});

test('the values the deploy writes into the English page reach every language', () => {
  // What landing.yml's sed steps do, in the same shapes.
  const deployed = [
    [/https:\/\/nist\.al\/films\/media\/threebot-at-home\.mp4/g, '/welcome/img/film.mp4?v=5'],
    [/<b data-release-name>Threebot [^<]*<\/b>/, '<b data-release-name>Threebot 9.8.7</b>'],
    [/releases\/download\/v[0-9.]*\/Threebot-Setup-[0-9.]*\.exe/g, 'releases/download/v9.8.7/Threebot-Setup-9.8.7.exe'],
    [/releases\/(latest\/download|download\/(android-)?v[0-9.]+)\/(Threebot\.apk|SHA256SUMS-android)/g, 'releases/latest/download/$3'],
    [/"softwareVersion": "[^"]*"/g, '"softwareVersion": "9.8.7"'],
    [/<small class="ver">v[0-9.]*<\/small>/g, '<small class="ver">v9.8.7</small>'],
    [/<span data-star-count>[^<]*<\/span>/g, '<span data-star-count>9.9K</span>'],
  ].reduce((html, [from, to]) => swap(html, from as RegExp, to as string), english);
  for (const { code } of LANDING_LOCALES) {
    const html = renderLandingPage(deployed, code);
    for (const value of ['/welcome/img/film.mp4?v=5', '<b data-release-name>Threebot 9.8.7</b>', 'releases/download/v9.8.7/Threebot-Setup-9.8.7.exe', 'releases/latest/download/Threebot.apk', '"softwareVersion": "9.8.7"', '<small class="ver">v9.8.7</small>', '<span data-star-count>9.9K</span>']) {
      assert.equal(html.split(value).length, deployed.split(value).length, `${code} carries ${value}`);
    }
    assert.ok(!html.includes('threebot-at-home.mp4'), `${code}: the original film URL is gone`);
  }
});

test('each page says its language to browsers, search engines and link previews, and names all the others', () => {
  const alternates = [...LOCALE_LIST.map(({ code, bcp47 }) => `<link rel="alternate" hreflang="${bcp47}" href="${landingUrl(code)}" />`), '<link rel="alternate" hreflang="x-default" href="https://threebot.dev/" />'];
  const headOf = (html: string) => html.slice(0, html.indexOf('</head>'));
  const field = (html: string, pattern: RegExp) => pattern.exec(headOf(html))?.[1] ?? '';
  for (const { code, bcp47 } of LOCALE_LIST) {
    const html = readPage(code === 'en' ? 'index.html' : `${code}/index.html`), head = headOf(html), url = landingUrl(code);
    assert.match(html, new RegExp(`^<!doctype html>\\s*<html lang="${bcp47}">`, 'i'));
    once(head, `<link rel="canonical" href="${url}" />`, code);
    once(head, `<meta property="og:url" content="${url}" />`, code);
    once(head, `<meta property="og:locale" content="${OG_LOCALES[code]}" />`, code);
    const others = [...head.matchAll(/og:locale:alternate" content="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(others.sort(), LOCALE_LIST.filter((other) => other.code !== code).map((other) => OG_LOCALES[other.code]).sort(), code);
    assert.deepEqual(head.match(/<link rel="alternate" hreflang="[^>]*>/g), alternates, `${code} names every language and itself`);
    if (code === 'en') continue;
    const page = readPage('index.html');
    for (const pattern of [/<title>([^<]+)</, /name="description" content="([^"]+)"/, /property="og:title" content="([^"]+)"/, /property="og:description" content="([^"]+)"/, /name="twitter:title" content="([^"]+)"/, /name="twitter:description" content="([^"]+)"/]) {
      if (!field(page, pattern)) continue;
      assert.ok(field(html, pattern), `${code} ${pattern}`);
      assert.notEqual(field(html, pattern), field(page, pattern), `${code} ${pattern} is translated`);
    }
    assert.ok(!html.includes('data-i18n'), `${code} ships no markers`);
  }
  const sitemap = readPage('sitemap.xml');
  for (const { code } of LOCALE_LIST) once(sitemap, `<loc>${landingUrl(code)}</loc>`, 'sitemap.xml');
});

test('each page is the English page with other words: same elements, links, commands and structured data', () => {
  // Tags without the attributes that hold words, and without the ones that name the page's own language.
  const shape = (html: string) => [...html.slice(html.indexOf('<body')).split(/<script\b[\s\S]*?<\/script[^>]*>/i).join('').matchAll(/<\/?[a-zA-Z][^\s>]*(?:[^<>"']|"[^"]*"|'[^']*')*>/g)]
    .map(([tag]) => tag.replace(/ (?:alt|aria-label|title|placeholder)="[^"]*"/g, '').replace(' aria-current="page"', '')).sort();
  const graph = (html: string) => JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1])['@graph'];
  const page = readPage('index.html');
  for (const { code, bcp47 } of LANDING_LOCALES) {
    const html = readPage(`${code}/index.html`);
    assert.deepEqual(shape(html), shape(page), code);
    for (const command of ['curl -fsSL https://threebot.dev/install.sh | sh', 'irm https://threebot.dev/install.ps1 | iex']) assert.ok(html.includes(command), `${code}: ${command}`);
    assert.equal(graph(html).length, graph(page).length);
    graph(page).forEach((node: Record<string, any>, i: number) => {
      const local = graph(html)[i];
      assert.deepEqual(Object.keys(local).filter((name) => name !== 'inLanguage'), Object.keys(node).filter((name) => name !== 'inLanguage'));
      for (const name of ['@type', '@id', 'url', 'softwareVersion', 'license', 'offers', 'downloadUrl', 'operatingSystem']) assert.deepEqual(local[name], node[name], `${code} ${name}`);
      if (node['@type'] === 'FAQPage') {
        assert.equal(local.inLanguage, bcp47);
        local.mainEntity.forEach((question: { name: string; acceptedAnswer: { text: string } }, q: number) => {
          assert.notEqual(question.name, node.mainEntity[q].name, `${code} asks in its own language`);
          assert.notEqual(question.acceptedAnswer.text, node.mainEntity[q].acceptedAnswer.text, `${code} answers "${question.name}"`);
        });
      }
    });
  }
});

test('the header and the footer link every language by its own name, as plain links', () => {
  for (const { code } of LOCALE_LIST) {
    const html = readPage(code === 'en' ? 'index.html' : `${code}/index.html`);
    const menu = /<details class="lang" data-lang-menu>[\s\S]*?<\/details>/.exec(html)?.[0] ?? '', footer = /<nav class="langs"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    for (const [where, part] of [['header', menu], ['footer', footer]] as const) {
      const links = [...part.matchAll(/<a href="([^"]+)"( aria-current="page")? data-lang="([^"]+)" hreflang="([^"]+)" lang="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
      assert.deepEqual(links.map(([, href, , lang, hreflang, own, name]) => [href, lang, hreflang, own, name]), LOCALE_LIST.map((meta) => [landingUrl(meta.code), meta.code, meta.bcp47, meta.bcp47, meta.nativeName]), `${code} ${where}`);
      assert.deepEqual(links.filter(([, , current]) => current).map(([, , , lang]) => lang), [code], `${code} ${where} marks this page`);
    }
    // A native disclosure: it opens with the keyboard and without scripts.
    assert.match(menu, /<summary>[\s\S]*<span data-lang-code>[A-Z]{2}<\/span><\/summary>/);
  }
});

/**
 * One browser tab, with what the switch touches: the script in the page's <head>, count.js, and the page's language menu
 * and bar, run in that order on each load. `open` follows a switch to the page it ends on.
 */
function browserTab(languages: string[], { storageBlocked = false, userAgent = 'Mozilla/5.0 Chrome/150', stored = {} as Record<string, string>, framed = false } = {}) {
  const counter = readPage('img/count.js');
  const window: Record<string, any> = { name: '' };
  const views: Array<Record<string, string>> = [];
  const storage = { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value; } };
  const load = (href: string, referrer: string, type = 'navigate') => {
    const url = new URL(href), file = LANDING_LOCALES.find(({ code }) => url.pathname === `/${code}/`)?.code;
    const page = readPage(file ? `${file}/index.html` : 'index.html').replace(/\r\n/g, '\n');
    const head = /<script>(\n\/\/ threebot\.dev\/ opens in[\s\S]*?)<\/script>/.exec(page)![1];
    const body = /  const langMenu = document\.querySelector\("\[data-lang-menu\]"\);[\s\S]*?(?=\n  \/\* -+ The film)/.exec(page)![0];
    const strings = /window\.threebotI18n = (\{.*\});<\/script>/.exec(page)?.[1];
    const I18N = strings ? JSON.parse(strings) : undefined;
    const bars: any[] = [], clicks: Record<string, Array<(e: unknown) => void>> = {}, timers: Array<() => void> = [], added: any[] = [];
    const performance = { getEntriesByType: () => [{ type }] };
    let next = '';
    for (const key of Object.keys(window)) if (key !== 'name') delete window[key];
    const location = { href, origin: url.origin, protocol: url.protocol, hostname: url.hostname, pathname: url.pathname, search: url.search, hash: url.hash, replace: (to: string) => { next = to; } };
    const navigator = { languages, userAgent };
    const element = (tag: string) => { const el: Record<string, any> = { tag, children: [], dataset: {}, setAttribute(name: string, value: string) { el[name] = value; }, addEventListener(type: string, fn: () => void) { el[type] = fn; }, append(...kids: unknown[]) { el.children.push(...kids); }, remove() { bars.splice(bars.indexOf(el), 1); } }; return el; };
    const anything: any = { before(el: unknown) { bars.push(el); }, addEventListener() {}, querySelector: () => anything, contains: () => false };
    const alternates = [...page.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)" \/>/g)].map(([, hreflang, to]) => ({ hreflang, href: to })).filter(({ hreflang }) => hreflang !== 'x-default');
    const style: Record<string, string> = {};
    const document = { referrer, documentElement: { style }, head: { append: (el: unknown) => added.push(el) }, createElement: element, querySelector: () => anything, querySelectorAll: () => alternates, addEventListener: (type: string, fn: (e: unknown) => void) => { (clicks[type] ??= []).push(fn); } };
    Object.assign(window, { location, navigator, fetch: (_url: string, init: { body: string }) => { views.push(JSON.parse(init.body)); return Promise.resolve(); } });
    window.self = window;
    window.top = framed ? {} : window;
    const context: Record<string, any> = { window, self: window, top: window.top, document, performance, stop: () => { next = ''; }, location, navigator, nav: anything, URL, URLSearchParams, Element: class {}, setTimeout: (fn: () => void) => { timers.push(fn); },
      tr: (key: string, text: string) => I18N?.strings[key] ?? text };
    Object.defineProperty(context, 'localStorage', { get() { if (storageBlocked) throw new Error('SecurityError'); return storage; } });
    vm.runInNewContext(head, context);
    vm.runInNewContext(counter, context);
    vm.runInNewContext(`(() => { ${body} })()`, context);
    return { url: href, next, bar: bars[0], bars, style, timers, added, count: () => vm.runInNewContext(counter, context),
      /** A click on a language link, which matches only the selectors a real one would. */
      pick: (lang: string, event: Record<string, unknown> = {}) => {
        const button = event.button ?? 0;
        for (const fn of clicks[button ? 'auxclick' : 'click'] ?? []) fn({ button, ...event, target: { closest: (selector: string) => (selector === 'a[data-lang]' ? { dataset: { lang } } : null) } });
      } };
  };
  return {
    window, views, stored, load,
    open(href: string, referrer = '') {
      let page = load(href, referrer), hops = 0;
      while (page.next) { assert.ok(++hops < 2, 'one switch, never a loop'); page = load(page.next, `${new URL(page.url).origin}/`); }
      return { ...page, hops };
    },
  };
}
const HOME = 'https://threebot.dev/';

test('threebot.dev/ opens in the browser’s language, and the bar there leads back to English', () => {
  for (const { code } of LANDING_LOCALES) {
    const page = browserTab([code, 'en']).open(HOME);
    assert.equal(page.url, landingUrl(code), code);
    const [text, back, close] = page.bar.children;
    assert.equal(text.textContent, LANDING_CATALOGS[code]['lang.switched']);
    assert.match(back.textContent, /English/, code);
    assert.equal(back.href, HOME);
    assert.equal(close['aria-label'], LANDING_CATALOGS[code]['lang.close']);
    close.click();
    assert.equal(page.bars.length, 0, 'it can be closed');
  }
  const goes: Array<[string[], string]> = [
    [['en-GB', 'ja'], 'en'], [['it'], 'en'], [[], 'en'], [['tlh'], 'en'], [['it', 'de', 'en'], 'de'], [['de-AT', 'de'], 'de'],
    [['pt-PT'], 'pt-BR'], [['es-MX'], 'es'], [['es-419'], 'es'],
    ...['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'zh-Hans-HK'].map((tag): [string[], string] => [[tag, 'zh', 'en'], 'zh-CN']),
    // Traditional Chinese, alone and with the plain zh browsers add. Another language they read still counts.
    ...['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW', 'zh-hant-hk'].flatMap((tag): Array<[string[], string]> => [[[tag], 'en'], [[tag, 'zh', 'en-US', 'en'], 'en'], [[tag, 'zh', 'ja'], 'ja']]),
  ];
  for (const [languages, code] of goes) {
    const page = browserTab(languages).open(HOME);
    assert.equal(page.url, landingUrl(code), languages.join());
    assert.equal(Boolean(page.bar), code !== 'en', languages.join());
  }
});

test('only threebot.dev/ itself switches: no other page, host, internal visit or crawler', () => {
  const stays = (href: string, referrer = '', options = {}) => {
    const tab = browserTab(['de'], options), page = tab.open(href, referrer);
    assert.deepEqual([page.hops, page.bar, tab.window.name, tab.stored], [0, undefined, '', {}], `${href} from ${referrer || 'nowhere'}`);
  };
  for (const { code } of LANDING_LOCALES) { stays(landingUrl(code)); stays(HOME, landingUrl(code)); }
  for (const from of [HOME, `${HOME}docs/`]) stays(HOME, from);
  for (const href of [`${HOME}welcome/`, `${HOME}docs/`, 'http://127.0.0.1:3780/welcome/', 'http://127.0.0.1:3780/', 'https://bot.example.com/', 'https://bot.example.com/welcome/']) stays(href);
  stays('http://threebot.dev/');
  assert.equal(browserTab(['de'], { framed: true }).open(HOME).url, HOME, 'not inside a frame');
  for (const userAgent of ['facebookexternalhit/1.1', 'Mediapartners-Google', 'Mozilla/5.0 Chrome-Lighthouse', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'Mozilla/5.0 (compatible; Baiduspider/2.0)', 'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)']) stays(HOME, '', { userAgent });
});

test('a picked language sticks, and only a pick is stored', () => {
  const tab = browserTab(['de']);
  const switched = tab.open(HOME);
  assert.deepEqual(tab.stored, {}, 'the switch itself stores nothing');
  switched.pick('en');
  assert.deepEqual(tab.stored, { 'threebot.lang': 'en' }, 'just the code');
  assert.equal(tab.open(HOME, switched.url).url, HOME);
  assert.equal(tab.open(HOME).url, HOME, 'on later visits too');
  tab.open(HOME).pick('ja');
  const chosen = tab.open(HOME);
  assert.equal(chosen.url, landingUrl('ja'));
  assert.equal(chosen.bar, undefined, 'a remembered pick needs no explaining');
  assert.equal(browserTab(['de'], { stored: { 'threebot.lang': 'nope' } }).open(HOME).url, landingUrl('de'), 'an unknown value is ignored');
  assert.equal(browserTab(['en'], { stored: { 'threebot.lang': 'fr' } }).open(HOME).url, landingUrl('fr'));
});

test('Back reaches the English page, and the middle button picks a language too', () => {
  const tab = browserTab(['en']);
  tab.open(HOME, 'https://example.org/').pick('de');
  assert.equal(tab.load(HOME, 'https://example.org/', 'back_forward').next, '');
  assert.equal(tab.open(HOME).url, landingUrl('de'), 'a new visit still follows the pick');
  tab.open(HOME, HOME).pick('en', { button: 1 });
  assert.equal(tab.stored['threebot.lang'], 'en');
  tab.open(HOME).pick('ja', { button: 2 });
  assert.equal(tab.stored['threebot.lang'], 'en', 'a right click picks nothing');
});

test('a switch that is stopped or too slow is called off: English shows, counts once, and nothing is left behind', () => {
  const tab = browserTab(['de']), page = tab.load(HOME, 'https://www.google.com/search?q=secret');
  assert.equal(page.next, landingUrl('de'));
  assert.equal(page.style.visibility, 'hidden', 'English does not flash');
  assert.equal(tab.window.name, 'threebot.switch:{"from":"https://www.google.com","auto":true}', 'the site, never the address');
  assert.deepEqual(tab.views, []);
  page.timers.forEach((fn) => fn());
  assert.deepEqual([page.style.visibility, tab.window.name], ['', '']);
  assert.deepEqual(page.added.map(({ src }) => src), ['/welcome/img/count.js']);
  page.count();
  assert.deepEqual(tab.views, [{ event: 'view', page: 'home', source: 'google' }]);
});

test('with storage blocked it still switches once, and English still wins when picked', () => {
  for (const referrerKept of [true, false]) {
    const tab = browserTab(['de'], { storageBlocked: true }), page = tab.open(HOME);
    assert.equal(page.url, landingUrl('de'));
    page.pick('en');
    assert.equal(tab.open(HOME, referrerKept ? page.url : '').url, HOME);
    assert.equal(tab.window.name, '', 'nothing is left behind');
    tab.open(HOME).pick('en', { metaKey: true });
    assert.equal(tab.window.name, '', 'a pick opened in another tab leaves no note in this one');
  }
});

test('a switch keeps the query and hash, and counts as one home view from the original source', () => {
  const cases: Array<[string, string, string]> = [[HOME, '', 'direct'], [HOME, 'https://www.google.com/', 'google'], [HOME, 'https://example.org/a?b=c', 'other'], [`${HOME}?utm_source=x#install`, '', 'x'], [HOME, 'android-app://com.reddit.frontpage/', 'other']];
  for (const stored of [{}, { 'threebot.lang': 'de' }]) {
    for (const [href, referrer, source] of cases) {
      const tab = browserTab(['de'], { stored: { ...stored } }), page = tab.open(href, referrer);
      assert.equal(page.url, href.replace(HOME, landingUrl('de')));
      assert.deepEqual(tab.views, [{ event: 'view', page: 'home', source }], `${href} ${referrer}`);
      assert.equal(tab.window.name, '', 'what was handed over lasts for that page load');
      if (page.bar) assert.equal(page.bar.children[1].href, HOME + new URL(href).hash);
      tab.open(HOME, page.url);
      assert.deepEqual(tab.views[1], { event: 'view', page: 'home', source: 'internal' });
    }
  }
  const junk = browserTab(['de']);
  for (const name of ['null', '[', '"x"', '{"from":{}}']) { junk.window.name = `threebot.switch:${name}`; assert.equal(junk.open(landingUrl('de')).bar, undefined, name); }
  const head = english.slice(0, english.indexOf('</head>'));
  assert.ok(head.indexOf('location.replace(') > 0 && head.indexOf('location.replace(') < head.indexOf('<style'), 'before anything is drawn, without a Back trap');
  const privacy = readFileSync(`${repo}PRIVACY.md`, 'utf8');
  for (const words of ['`threebot.lang`', '`window.name`', 'never sent']) assert.ok(privacy.includes(words), words);
});

test('self-hosted copies at /welcome/ link the languages on threebot.dev, which is where they are', () => {
  for (const { code } of LANDING_LOCALES) {
    assert.ok(!landingPath(`/${code}/`), `the gateway does not serve /${code}/`);
    assert.ok(!new RegExp(`href="/${code}/`).test(english), `no relative link to /${code}/`);
  }
});

test('all the copy on the page can be translated: anything left unmarked is a name, a number or code', () => {
  const NAMES = new Set(('Threebot,T3 Code,Ship,Inbox,Ledger,Scout,Home,GitHub,GitLab,Linear,Slack,Notion,Stripe,Gmail,Claude,Codex,ChatGPT,Cursor,Grok,Grok Build,OpenCode,Pi,Hermes,Ollama,Antigravity,Gemini,Google Gemini,Meta Muse Code,Muse,'
    + 'macOS,Linux,Windows,macOS / Linux,macOS · Linux · Windows,PowerShell,Executor,Tailscale,Cloudflare,MIT,OpenAI,Anthropic,Google,Meta,llms.txt,llms-full.txt,'
    // The film's title, a repository in the T3 Code window, and the providers' own names for models and effort, as the app shows them.
    + 'Threebot — At Home,Code,Tally,TY,Low,Medium,High,Extra High,Max,Ultracode,Ultrathink,Fast Mode').split(','));
  // Written in on deploy or by the page generator, and the model names, which change often.
  const written = /^(?:EN|Threebot [\d.]+|(?:Claude )?(?:Opus|Sonnet|Haiku|Fable) [\d.]+(?: · Medium)?)$/;
  const left = new Set<string>();
  const open: boolean[] = [];
  const body = english.slice(english.indexOf('<body')).split(/<script\b[\s\S]*?<\/script[^>]*>|<svg\b[\s\S]*?<\/svg>|<!--[\s\S]*?-->/i).join('');
  for (const [, text, slash, tag, attributes = '', selfClosed] of body.matchAll(/([^<]*)<(\/?)([a-zA-Z][\w-]*)((?:[^<>"'/]|"[^"]*"|'[^']*'|\/(?!>))*)(\/?)>/g)) {
    const words = text.replace(/&[a-z]+;/g, ' ').trim();
    if (/[a-z]{2}/i.test(words) && !open.some(Boolean)) left.add(words);
    if (slash) { open.pop(); continue; }
    for (const [, name, value] of attributes.matchAll(/ (alt|aria-label|title|placeholder)="([^"]+)"/g)) if (!attributes.includes(` data-i18n-${name}=`)) left.add(value);
    if (!selfClosed && !/^(?:area|br|hr|img|input|link|meta|source|track)$/.test(tag)) open.push(/ data-i18n=| lang="/.test(attributes) || tag === 'code' || tag === 'pre');
  }
  assert.deepEqual([...left].filter((words) => !NAMES.has(words) && !written.test(words)), []);
});

test('without a language set, the shared charts keep their English words, numbers and dates', () => {
  const source = readPage('img/stats-charts.js');
  const load = (threebotI18n?: unknown) => { const module = { exports: {} as any }; vm.runInNewContext(source, { module, window: { threebotI18n }, Intl, Date, Math, Number, String }); return module.exports; };
  const plain = load();
  assert.equal(plain.fmtDay('2026-03-09'), 'Mar 9');
  assert.deepEqual([1234567, 12345678, 2.5e9, 4200].map((v) => plain.fmtVal(v, 'tokens')), ['1.2M', '12M', '2.50B', '4K']);
  assert.equal(plain.fmtVal(12345, 'turns'), '12,345');
  const german = load({ locale: 'de', strings: LANDING_CATALOGS.de });
  assert.equal(german.fmtDay('2026-03-09'), '9. März');
  assert.equal(german.fmtVal(12345, 'turns'), '12.345');
  assert.equal(load({ locale: 'ja', strings: LANDING_CATALOGS.ja }).fmtDay('2026-03-09'), '3月9日');
});

test('the deploy builds the languages last, from the finished English page, and redeploys when a translation changes', () => {
  const workflow = readFileSync(`${repo}.github/workflows/landing.yml`, 'utf8').replace(/\r\n/g, '\n');
  const build = workflow.indexOf('run: node scripts/landing-i18n.mts _site\n');
  assert.ok(build > 0);
  assert.ok(workflow.lastIndexOf('_site/index.html') < build, 'after every step that writes to the English page');
  assert.ok(build < workflow.indexOf('actions/upload-pages-artifact'), 'before the upload');
  const paths = /paths: \[(.*)\]/.exec(workflow)![1];
  for (const file of ['shared/i18n/landing/**', 'shared/i18n/locales.mts', 'scripts/landing-i18n.mts', 'web/public/welcome/**', 'web/src/landing/**']) assert.ok(paths.includes(`"${file}"`), file);
  // The command itself, against a site folder.
  const site = mkdtempSync(path.join(tmpdir(), 'threebot-landing-'));
  try {
    mkdirSync(path.join(site, 'welcome'));
    writeFileSync(path.join(site, 'index.html'), english);
    const run = spawnSync(process.execPath, [`${repo}scripts/landing-i18n.mts`, site], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    // Out-of-date translations only warn, here too: rewording the English page must not fail this test.
    assert.doesNotMatch(run.stdout, /::warning title=Left in English/);
    for (const { code } of LANDING_LOCALES) assert.equal(readFileSync(path.join(site, code, 'index.html'), 'utf8'), readPage(`${code}/index.html`), code);
    assert.equal(readFileSync(path.join(site, 'index.html'), 'utf8'), english, 'the English page is left alone');
  } finally { rmSync(site, { recursive: true, force: true }); }
});
