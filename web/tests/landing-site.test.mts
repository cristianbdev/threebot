// The static site at threebot.dev (web/public/welcome, assembled by .github/workflows/landing.yml): every page's
// canonical URL, structured data and local links, the sitemap and robots.txt, the calls to action, and the files
// the workflow publishes. Reads the files only; nothing is built or served.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { landingPath } from '../../server/exposure.mts';
import { assertSafeSvgContent } from '../../scripts/catalog-svg.mts';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(site + file, 'utf8');
// Like assert.match, but names the pattern instead of printing the whole page when it fails.
const has = (text: string, pattern: RegExp, where: string) => assert.ok(pattern.test(text), `${where}: expected ${pattern}`);
const lacks = (text: string, pattern: RegExp, where: string) => assert.ok(!pattern.test(text), `${where}: unexpected ${pattern}`);

// Each page, by the URL it is published at.
const PAGES: Record<string, string> = {
  'https://threebot.dev/': 'index.html',
  'https://threebot.dev/docs/': 'docs/index.html',
  'https://threebot.dev/roadmap/': 'roadmap/index.html',
  'https://threebot.dev/catalog/': 'catalog/index.html',
  'https://threebot.dev/vs/grok-bot/': 'vs/grok-bot/index.html',
  'https://threebot.dev/vs/openclaw/': 'vs/openclaw/index.html',
};
const RELEASES = 'https://github.com/swk-tools/threebot/releases/latest';
const SOURCE = 'https://github.com/swk-tools/threebot';

const jsonLd = (html: string) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const types = (html: string) => jsonLd(html).flatMap((doc) => (doc['@graph'] ?? [doc]).flatMap((node: { '@type': string | string[] }) => node['@type']));

// The workflow copies welcome/ to the site root and to /welcome/, so a site path maps back to a file in welcome/.
const fileFor = (url: string) => {
  let file = url.replace(/[?#].*$/, '').replace(/^\/welcome\//, '/').slice(1);
  if (file === '' || file.endsWith('/')) file += 'index.html';
  return file;
};
// Built by the workflow (npm run build:ball), not checked in.
const BUILT = new Set(['img/ball.js']);

for (const [url, file] of Object.entries(PAGES)) {
  test(`${url} names itself canonical, with valid structured data and working local links`, () => {
    const html = read(file);
    has(html, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}"\\s*/?>`), file);
    has(html, /<link rel="icon" href="\/welcome\/img\/favicon-32\.png"/, file);
    assert.ok(jsonLd(html).length > 0, 'has JSON-LD');
    // The workflow writes the latest release into this exact shape; anything else would silently go stale.
    const versions = html.match(/"softwareVersion": "[^"]*"/g) ?? [];
    assert.ok(versions.length > 0 && versions.every((v) => /"softwareVersion": "\d+\.\d+\.\d+"/.test(v)), `softwareVersion in ${file}`);
    for (const [, ref] of html.matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
      const target = fileFor(ref);
      if (!BUILT.has(target)) assert.ok(existsSync(site + target), `${file} links to ${ref}, but ${target} is missing`);
    }
    for (const [, id] of html.matchAll(/<use href="#([^"]+)"/g)) has(html, new RegExp(`id="${id}"`), `${file} uses #${id}`);
    lacks(html, /raw\.githubusercontent\.com|RokaSwK\/threebot/, `${file} points installs and links at threebot.dev and swk-tools`);
    lacks(html, /Star on GitHub/, file);
  });
}

test('the landing page also works where the gateway serves it at /welcome/: it links only to what the gateway serves', () => {
  // Every other page lives only on threebot.dev, so the landing page names it by its full URL.
  for (const [, ref] of read('index.html').matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
    assert.ok(landingPath(ref.replace(/[?#].*$/, '')), `index.html links to ${ref}, which the gateway does not serve; use https://threebot.dev${ref}`);
  }
});

test('the landing page describes the app and answers the common questions', () => {
  const html = read('index.html');
  const app = jsonLd(html).flatMap((doc) => doc['@graph'] ?? [doc]).find((node) => [node['@type']].flat().includes('SoftwareApplication'));
  assert.equal(app.codeRepository, SOURCE);
  assert.ok(app.featureList.length >= 8);
  assert.ok(types(html).includes('FAQPage'));
});

test('the comparison pages carry an app and an FAQ, and are linked from the landing page and docs', () => {
  for (const page of ['vs/grok-bot/index.html', 'vs/openclaw/index.html']) {
    const found = types(read(page));
    assert.ok(found.includes('SoftwareApplication') && found.includes('FAQPage'), `${page} has ${found}`);
  }
  for (const page of ['index.html', 'docs/index.html']) {
    has(read(page), /href="(https:\/\/threebot\.dev)?\/catalog\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/grok-bot\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/openclaw\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/roadmap\/"/, page);
  }
});

test('the landing page ships an interactive Model Picker with latest Claude, Codex, Gemini and Meta models', () => {
  const html = read('index.html');
  has(html, /data-mp-sheet/, 'interactive model picker sheet');
  has(html, /id="i-gemini"/, 'Gemini symbol');
  has(html, /id="i-meta"/, 'Meta symbol');
  for (const model of [
    'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Fable 5.2', 'Claude Haiku 5.5',
    'GPT-6.2 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna',
    'Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 4 Carbon', 'Gemini 4 Argon',
    'Muse Wonder', 'Muse Spark 1.3', 'Muse Ember 1.1',
  ]) has(html, new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `model ${model}`);
  lacks(html, /model-sheet\.webp/, 'static model-sheet image replaced');
  lacks(html, /Claude Opus 4\.|Claude Fable 5\.[01]\b|Claude Opus 5(?!\.5)\b|GPT-[45]\b|Gemini [23]\b/, 'no legacy models');
  has(html, /Google Gemini/, 'Google Gemini listed');
  has(html, /Meta Muse Code/, 'Meta Muse Code listed');
});

test('the roadmap page shows upcoming Soon™ work and dated shipped releases with live stars', () => {
  const html = read('roadmap/index.html');
  has(html, /data-filter="upcoming"/, 'upcoming filter');
  has(html, /data-filter="shipped"/, 'shipped filter');
  has(html, /Soon&trade;/, 'Soon™ badge');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.40/, 'v0.1.40 release link');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.0/, 'v0.1.0 release link');
  has(html, /<span data-star-count>\d+(?:\.\d+)?[KMBT]?<\/span>/, 'roadmap star badge');
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'roadmap live star fetch');
});

test('every call to action offers Download and the GitHub source', () => {
  for (const file of ['index.html', 'vs/grok-bot/index.html', 'vs/openclaw/index.html']) {
    const ctas = [...read(file).matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    assert.ok(ctas.length >= 2, `${file} has a hero and a closing call to action`);
    for (const cta of ctas) {
      has(cta, new RegExp(`href="${RELEASES}"[^>]*>[\\s\\S]*?Download`), file);
      has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View (?:source )?on GitHub`), file);
    }
  }
});

test('the landing page leads with Download and shows the GitHub star count in the nav and both GitHub CTAs', () => {
  const html = read('index.html');
  const counts = [...html.matchAll(/<span data-star-count>(\d+(?:\.\d+)?[KMBT]?)<\/span>/g)];
  assert.equal(counts.length, 3, 'nav, hero CTA, and closing CTA each carry a star count');
  has(html, new RegExp(`<nav[\\s\\S]*?href="${SOURCE}"[^>]*>[\\s\\S]*?GitHub[\\s\\S]*?data-star-count[\\s\\S]*?</nav>`), 'nav GitHub button');
  has(html, new RegExp(`<nav[\\s\\S]*?<a class="btn sm[^"]*" href="${RELEASES}"[^>]*>Download</a>[\\s\\S]*?</nav>`), 'nav Download button');
  const ctas = [...html.matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  assert.equal(ctas.length, 2, 'index.html has a hero and a closing CTA');
  for (const cta of ctas) {
    has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View on GitHub[\\s\\S]*?data-star-count`), 'index.html CTA');
  }
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'live star count fetch');
  // Download and the star count come straight after the lede, before the install box, so they sit above the fold.
  const hero = html.slice(html.indexOf('<header class="hero"'), html.indexOf('</header>'));
  const [heroCta, heroInstall] = [hero.indexOf('<div class="cta'), hero.indexOf('id="install"')];
  assert.ok(heroCta >= 0 && heroCta < heroInstall, 'the hero CTA comes before the install box');
});

test('the sitemap and robots.txt list every page', () => {
  const urls = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const docGuideUrls = readdirSync(site + 'docs', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${site}docs/${entry.name}/index.html`))
    .map((entry) => `https://threebot.dev/docs/${entry.name}/`);
  assert.deepEqual(
    urls.sort(),
    [...Object.keys(PAGES), ...docGuideUrls, 'https://threebot.dev/llms.txt', 'https://threebot.dev/llms-full.txt'].sort(),
  );
  const robots = read('robots.txt');
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/threebot\.dev\/sitemap\.xml$/m);
  assert.match(robots, /llms\.txt/);
  assert.match(robots, /llms-full\.txt/);
});

const catalog = () => JSON.parse(read('catalog/index.json'));

test('the catalog directory ships a valid bundled threebot-catalog-v1 index with a safe brand icon per connector', () => {
  const index = catalog();
  assert.equal(index.schemaVersion, 'threebot-catalog-v1');
  assert.equal(index.catalogRepo, 'swk-tools/threebot-catalog');
  assert.ok(index.connectors.length >= 18 && index.templates.length >= 14, 'all connectors and templates are bundled');
  assert.equal(index.counts.connectors, index.connectors.length);
  assert.equal(index.counts.templates, index.templates.length);
  for (const c of index.connectors) {
    assert.equal(c.schemaVersion, 'threebot-connector-v1', c.id);
    assert.ok(index.categories.connectors.includes(c.category), `${c.id} category`);
    assert.match(c.iconUrl, new RegExp(`^https://raw\\.githubusercontent\\.com/swk-tools/threebot-catalog/main/v1/icons/${c.id}\\.svg$`));
    const svg = read(`catalog/icons/${c.id}.svg`);
    has(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `icons/${c.id}.svg`);
    assert.doesNotThrow(() => assertSafeSvgContent(svg, `icons/${c.id}.svg`));
  }
  // The deploy publishes a fetched icon only if this allowlist accepts it; these slip past a simple blocklist.
  for (const bad of [
    '<svg viewBox="0 0 1 1" onload ="alert(1)"></svg>',
    "<svg viewBox='0 0 1 1'><use href='//evil.example/x.svg#a'/></svg>",
    '<svg viewBox="0 0 1 1"><image href="#a"/></svg>',
  ]) assert.throws(() => assertSafeSvgContent(bad), bad);
  for (const t of index.templates) {
    assert.equal(t.schemaVersion, 'threebot-template-v2', t.id);
    assert.ok(index.categories.templates.includes(t.category), `${t.id} category`);
    assert.equal(t.starterPrompts.length, 3, t.id);
    for (const id of t.recommendedConnectors) assert.ok(index.connectors.some((c) => c.id === id), `${t.id} recommends a catalog connector ${id}`);
  }
});

test('the catalog page browses connectors and templates and submits through GitHub with a schema and secret guard', () => {
  const html = read('catalog/index.html');
  // Data: relative ./index.json so it works at /catalog/ and /welcome/catalog/, and nothing from a CDN.
  has(html, /new URL\("index\.json", location\.href\)/, 'loads ./index.json');
  lacks(html, /<script[^>]+src=|<link[^>]+stylesheet[^>]+https?:/, 'no external runtime dependencies');
  has(html, /`icons\/\$\{c\.id\}\.svg`/, 'renders bundled brand icons');
  has(html, /referrerpolicy: "no-referrer"/, 'icons load without a referrer');
  // Browse: tabs with counts, search, category and trust filters, shareable URLs.
  has(html, /role="tab"[^>]*data-tab="connectors"[\s\S]*?MCP Connectors[\s\S]*?data-count="connectors">18</, 'connectors tab');
  has(html, /role="tab"[^>]*data-tab="templates"[\s\S]*?Bot Templates[\s\S]*?data-count="templates">14</, 'templates tab');
  has(html, /type="search"[^>]*data-search/, 'search input');
  has(html, /data-trust-value="official"[\s\S]*?Official Verified[\s\S]*?data-trust-value="community"[\s\S]*?Reviewed Community/, 'trust filter');
  has(html, /params\.get\("tab"\)[\s\S]*params\.get\("q"\)/, 'tab and q query parameters');
  has(html, /Copy config[\s\S]*Copy JSON[\s\S]*Download \.json/, 'copy and download actions');
  has(html, /T3 Code, Claude, Codex, Cursor, Antigravity, OpenCode & ACP/, 'harness compatibility');
  // Submit: both schemas, PR and issue links, URL length fallback, and the secret/PII guard.
  has(html, /href="#submit" data-open-submit[^>]*>[\s\S]*?Submit to Catalog/, 'Submit to Catalog button');
  has(html, /threebot-connector-v1[\s\S]*threebot-template-v2/, 'both schema versions');
  has(html, /\$\{REPO\}\/new\/main\?filename=/, 'PR link via github.com/.../new/main?filename=');
  has(html, /\$\{REPO\}\/issues\/new\?` \+ new URLSearchParams/, 'issue link');
  for (const field of ['template: "submit-connector.yml"', 'url_or_command:', 'docs_url:', 'icon_url:', 'template: "submit-template.yml"', 'summary: j.tagline']) {
    assert.ok(html.includes(field), `issue form prefill ${field}`);
  }
  has(html, /const REPO = "https:\/\/github\.com\/swk-tools\/threebot-catalog"/, 'catalog repo');
  has(html, /const PR_LIMIT = 6500/, 'long JSON goes through the clipboard');
  has(html, /prefilled\.length > PR_LIMIT/, 'the limit is measured on the encoded link, not the raw JSON');
  lacks(html, /window\.open\([^)]*noopener/, 'window.open keeps its return value, so a successful open does not also navigate this tab');
  for (const pattern of ['PRIVATE KEY', 'sk-', 'gh[pousr]_', 'github_pat_', 'xox', 'AKIA', 'AIza', 'Bearer', 'Email address', 'Phone number']) {
    assert.ok(html.includes(pattern), `secret guard covers ${pattern}`);
  }
  has(html, /const privateHost = /, 'blocks private and loopback hosts');
  has(html, /stdioCommands: \["npx", "uvx", "node", "python", "python3", "deno", "bunx", "docker"\]/, 'stdio command allowlist');
  has(html, /id="c-icon"[^>]*type="url"/, 'optional connector icon URL');
});

// Pages whose nav must surface Catalog, Roadmap and Docs on phones, with the CSS that styles their nav.
const NAV_PAGES: Record<string, string> = {
  'index.html': 'index.html', 'roadmap/index.html': 'roadmap/index.html', 'catalog/index.html': 'catalog/index.html',
  'vs/grok-bot/index.html': 'vs/vs.css', 'vs/openclaw/index.html': 'vs/vs.css',
  'docs/index.html': 'docs/index.html', 'docs/catalog-templates/index.html': 'docs/catalog-templates/index.html',
};
test('every page links Catalog, Roadmap and Docs in its nav and keeps them on phones (no hidden nav at 760px)', () => {
  for (const [page, cssFile] of Object.entries(NAV_PAGES)) {
    const nav = read(page).match(/<nav class="nav"[\s\S]*?<\/nav>/)?.[0] ?? '';
    const links = nav.match(/<div class="links">([\s\S]*?)<\/div>/)?.[1] ?? '';
    for (const [label, path] of [['Catalog', 'catalog'], ['Roadmap', 'roadmap'], ['Docs', 'docs']]) {
      has(links, new RegExp(`<a href="(https://threebot\\.dev)?/${path}/"(?![^>]*class="opt")[^>]*>${label}</a>`), `${page} nav ${label} (not optional)`);
    }
    const css = read(cssFile);
    const phone = css.slice(css.indexOf('@media (max-width: 760px)'));
    assert.ok(css.includes('@media (max-width: 760px)'), `${cssFile} has a phone layout`);
    lacks(phone.slice(0, phone.indexOf('\n}')), /\.nav \.links \{ display: none; \}|\.nav a:not\(\.brand\):not\(\.btn\) \{ display: none; \}/, `${cssFile} keeps nav links on phones`);
    has(phone, /\.nav \.links \{ order: 9; flex: 1 0 100%;[^}]*overflow-x: auto;/, `${cssFile} puts the links on their own scrollable row`);
  }
  // Footers name the catalog too.
  for (const page of ['index.html', 'roadmap/index.html', 'catalog/index.html', 'docs/index.html', 'vs/grok-bot/index.html', 'vs/openclaw/index.html']) {
    const footer = read(page).match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? '';
    has(footer, /href="(https:\/\/threebot\.dev)?\/catalog\/"/, `${page} footer links the catalog`);
  }
  has(read('index.html'), /class="catalog-link" href="https:\/\/threebot\.dev\/catalog\/"/, 'landing page body links the catalog');
  has(read('docs/catalog-templates/index.html'), /href="https:\/\/threebot\.dev\/catalog\/"/, 'the catalog guide links the directory');
});

test('llms.txt and llms-full.txt document the catalog directory and its source repo', () => {
  for (const file of ['llms.txt', 'llms-full.txt']) {
    has(read(file), /https:\/\/threebot\.dev\/catalog\//, file);
    has(read(file), /swk-tools\/threebot-catalog/, file);
  }
});

test('the deploy workflow publishes the pages, the llms files and both installers', () => {
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  for (const line of [
    'cp -R web/public/welcome/vs _site/vs',
    'cp -R web/public/welcome/docs _site/docs',
    'cp -R web/public/welcome/roadmap _site/roadmap',
    'cp -R web/public/welcome/catalog _site/catalog',
    'cp web/public/welcome/llms.txt _site/llms.txt',
    'cp web/public/welcome/llms-full.txt _site/llms-full.txt',
    'cp install.sh _site/install.sh',
    'cp install.ps1 _site/install.ps1',
    'cp web/src/landing/sw-reset.js _site/sw.js',
  ]) assert.ok(workflow.includes(line), line);
  assert.match(workflow, /_site\/vs\/\*\/index\.html/, 'the release version is written into the comparison pages too');
  assert.match(workflow, /_site\/roadmap\/index\.html/, 'the release version and stars are written into the roadmap page too');
  assert.match(workflow, /data-star-count/, 'the live star count is written into the landing page on deploy');
  assert.match(workflow, /sed -i "s\|\\"softwareVersion\\"[^\n]*_site\/catalog\/index\.html _site\/welcome\/catalog\/index\.html/, 'the release version is written into the catalog page');
  assert.match(workflow, /data-star-count>\$label[^\n]*_site\/catalog\/index\.html _site\/welcome\/catalog\/index\.html/, 'the star count is written into the catalog page');
  assert.ok(existsSync(repo + 'install.ps1') && existsSync(repo + 'install.sh'));
  // The live catalog: refreshed on catalog_updated dispatches and daily, validated before it replaces the snapshot.
  assert.match(workflow, /repository_dispatch:\s*\n\s*types: \[catalog_updated\]/, 'catalog_updated dispatch trigger');
  assert.match(workflow, /schedule:\s*\n\s*- cron: "[^"]+"/, 'daily cron trigger');
  assert.ok(workflow.includes('https://raw.githubusercontent.com/swk-tools/threebot-catalog/main/v1/index.json'), 'fetches the live catalog');
  assert.match(workflow, /j\.schemaVersion === "threebot-catalog-v1"[\s\S]*j\.connectors\.length > 0[\s\S]*j\.templates\.length > 0/, 'validates the live catalog before using it');
  assert.ok(workflow.includes('cp "$live" _site/catalog/index.json') && workflow.includes('cp "$live" _site/welcome/catalog/index.json'), 'writes both catalog copies');
  assert.match(workflow, /keeping the bundled snapshot/, 'falls back to the bundled snapshot');
  assert.ok(workflow.includes('v1/icons/$id.svg'), 'syncs connector icons');
  assert.ok(workflow.includes('node scripts/catalog-svg.mts "$icon"'), 'fetched icons pass the catalog SVG allowlist');
  assert.ok(workflow.indexOf('Write in the live catalog') < workflow.indexOf('upload-pages-artifact'), 'the catalog is written before upload');
  for (const file of ['llms.txt', 'llms-full.txt']) assert.match(read(file), /threebot\.dev\/install\.sh/);
});
