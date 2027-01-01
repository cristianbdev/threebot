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
    [/"softwareVersion": "[^"]*"/g, '"softwareVersion": "9.8.7"'],
    [/<small class="ver">v[0-9.]*<\/small>/g, '<small class="ver">v9.8.7</small>'],
    [/<span data-star-count>[^<]*<\/span>/g, '<span data-star-count>9.9K</span>'],
  ].reduce((html, [from, to]) => swap(html, from as RegExp, to as string), english);
  for (const { code } of LANDING_LOCALES) {
    const html = renderLandingPage(deployed, code);
    for (const value of ['/welcome/img/film.mp4?v=5', '<b data-release-name>Threebot 9.8.7</b>', 'releases/download/v9.8.7/Threebot-Setup-9.8.7.exe', '"softwareVersion": "9.8.7"', '<small class="ver">v9.8.7</small>', '<span data-star-count>9.9K</span>']) {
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
  const offers = [...readPage('index.html').matchAll(/data-lang="([^"]+)"[^>]* data-offer="[^"]+" data-close="[^"]+"/g)].map((m) => m[1]);
  assert.deepEqual(offers, LANDING_LOCALES.map(({ code }) => code as string), 'the suggestion is written in every language');
});

test('the language suggestion appears only on threebot.dev/, in the reader’s language, and never moves or remembers anyone', () => {
  const page = readPage('index.html');
  const block = /  const langMenu = document\.querySelector\("\[data-lang-menu\]"\);[\s\S]*?(?=\n  \/\* -+ The film)/.exec(page)?.[0] ?? '';
  assert.ok(block.includes('navigator.languages'));
  const links = [...page.matchAll(/<a href="([^"]+)"[^>]* data-lang="([^"]+)"[^>]* data-offer="([^"]+)" data-close="([^"]+)">([^<]+)<\/a>/g)]
    .map(([, href, lang, offer, close, name]) => ({ href, lang, textContent: name, dataset: { lang, offer, close } }));
  const offered = (url: string, languages: string[], { referrer = '', I18N = undefined as unknown } = {}) => {
    const made: Array<Record<string, any>> = [], shown: Array<Record<string, any>> = [];
    const element = (tag: string) => { const el: Record<string, any> = { tag, children: [], setAttribute(name: string, value: string) { el[name] = value; }, addEventListener(type: string, fn: () => void) { el[type] = fn; }, append(...kids: unknown[]) { el.children.push(...kids); }, remove() { shown.splice(shown.indexOf(el), 1); } }; made.push(el); return el; };
    const english = { href: 'https://threebot.dev/', lang: 'en', textContent: 'English', dataset: { lang: 'en' } };
    const anything = { before(el: Record<string, any>) { shown.push(el); }, addEventListener() {}, querySelector: () => anything, contains: () => false };
    const document = { referrer, createElement: element, addEventListener() {}, querySelector: () => anything, querySelectorAll: () => [english, ...links] };
    const { hostname, pathname, protocol, origin, search, hash, href } = new URL(url);
    vm.runInNewContext(`(() => { ${block} })()`, { document, nav: anything, I18N, window: {}, navigator: { languages }, location: { hostname, pathname, protocol, origin, search, hash, href }, URL });
    return shown;
  };
  for (const { code } of LANDING_LOCALES) {
    const [bar, ...rest] = offered('https://threebot.dev/', [code, 'en']);
    assert.ok(bar && !rest.length, `${code} is offered once`);
    assert.equal(bar.lang, code);
    assert.equal(bar.children[0].href, landingUrl(code));
  }
  assert.equal(offered('https://threebot.dev/', ['pt-PT'])[0].children[0].href, landingUrl('pt-BR'));
  for (const tag of ['es-MX', 'es-419']) assert.equal(offered('https://threebot.dev/', [tag])[0].children[0].href, landingUrl('es'), tag);
  for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'zh-Hans-HK']) assert.equal(offered('https://threebot.dev/', [tag, 'zh', 'en'])[0]?.children[0].href, landingUrl('zh-CN'), tag);
  for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-TW', 'zh-hant-hk']) {
    assert.deepEqual(offered('https://threebot.dev/', [tag]), [], `${tag} reads Traditional Chinese`);
    assert.deepEqual(offered('https://threebot.dev/', [tag, 'zh', 'en-US', 'en']), [], `${tag}, with the plain zh browsers add`);
    assert.equal(offered('https://threebot.dev/', [tag, 'zh', 'ja'])[0].children[0].href, landingUrl('ja'), `${tag} can still be offered another language`);
  }
  const bars = offered('https://threebot.dev/', ['de-AT', 'de']);
  bars[0].children[1].click();
  assert.equal(bars.length, 0, 'it can be closed');
  assert.deepEqual(offered('https://threebot.dev/', ['en-GB', 'ja']), [], 'English comes first for this reader');
  assert.deepEqual(offered('https://threebot.dev/', ['it']), [], 'no Italian page');
  for (const url of ['https://threebot.dev/welcome/', 'http://127.0.0.1:3780/welcome/', 'https://bot.example.com/', 'http://localhost:3780/']) assert.deepEqual(offered(url, ['ja']), [], url);
  assert.doesNotMatch(block, /localStorage|sessionStorage|cookie|location\.(?:href\s*=|assign|replace)|location\s*=|fetch\(/);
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
