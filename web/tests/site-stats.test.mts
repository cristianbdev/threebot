// threebot.dev's public stats: the shared chart module (web/public/welcome/img/stats-charts.js), the /stats/ page,
// the landing page's #pulse section, the bundled data.json and the deploy step that refreshes it. The module's
// data handling runs in a VM; nothing is fetched or drawn.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readPage } from './landing-page.mts';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = readPage;
const source = read('img/stats-charts.js');

type Series = { key: string; label: string; color: string };
type Row = { day: string; values: Record<string, number> };
type Parsed = { day: string; total: number; vals: number[]; pcts: number[] };
type Clean = { days: Array<{ day: string } & Record<string, Record<string, number>>>; platformMonths: Array<{ month: string; os: Record<string, number>; arch: Record<string, number> }>; latestDay: string | null; partialDay: string | null };
type Api = {
  LOGOS: Record<string, string>; LAB_SERIES: Series[]; OS_SERIES: Series[]; ARCH_SERIES: Series[];
  clean: (raw: unknown) => Clean;
  inRange: <T extends { day: string }>(rows: T[], range: number, latestDay: string | null) => T[];
  parse: (rows: Row[], series: Series[]) => Parsed[];
  drawMonth: (list: { innerHTML: string }, months: Clean['platformMonths'], dim: 'os' | 'arch') => void;
  ranking: (parsed: Parsed[], series: Series[], partialDay: string | null) => Array<Series & { total: number; share: number; shift: number | null }>;
};
const charts = (() => {
  const module = { exports: {} as Api };
  vm.runInNewContext(source, { module });
  return module.exports;
})();
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

test('the chart module uses the approved lab and platform palettes, with a logo for every series', () => {
  const colors = (series: Series[]) => Object.fromEntries(series.map((s) => [s.key, s.color]));
  assert.deepEqual(plain(colors(charts.LAB_SERIES)), {
    'Anthropic': '#df9477', 'OpenAI': '#f1f3f5', 'Google': '#56ca80', 'Z.ai (GLM)': '#ecd36e', 'DeepSeek': '#52cdd2', 'xAI / Other': '#9b94ee',
  });
  assert.deepEqual(plain(colors(charts.OS_SERIES)), { macOS: '#f1f3f5', Linux: '#56ca80', Windows: '#9b94ee' });
  assert.deepEqual(plain(colors(charts.ARCH_SERIES)), { x64: '#52cdd2', arm64: '#ecd36e' });
  for (const s of [...charts.LAB_SERIES, ...charts.OS_SERIES, ...charts.ARCH_SERIES]) {
    assert.match(charts.LOGOS[s.key], /^<svg viewBox="[^"]+"[^>]*aria-hidden="true">[\s\S]+<\/svg>$/, `${s.key} logo`);
  }
  // Linux is Tux: a body, a dark belly, two eyes and a gold beak and feet.
  assert.match(charts.LOGOS.Linux, /<circle cx="10\.3" cy="6\.4"[\s\S]*<circle cx="13\.7" cy="6\.4"[\s\S]*fill="#f5b942"/);
  assert.ok(charts.LOGOS.Anthropic.includes('M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48z'));
  assert.ok(charts.LOGOS.Google.includes('fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"'));
  // Same-origin data only: the module calls no other host.
  assert.deepEqual([...source.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0]).filter((u) => u !== 'http://www.w3.org/2000/svg'), []);
  assert.match(source, /\["\/stats\/data\.json", "\/welcome\/stats\/data\.json"\]/);
  assert.match(source, /credentials: "omit"/);
});

test('the chart module reads only known keys, real days and non-negative numbers from data.json', () => {
  const data = charts.clean({
    generatedAt: '2026-12-14T08:00:00Z',
    days: [
      { day: '2026-12-14', tokens: { Anthropic: 10, OpenAI: 5, Mystery: 99 }, output: { Anthropic: -4 }, turns: { Google: 'lots' }, installs: 7 },
      { day: '<img src=x onerror=alert(1)>', tokens: { Anthropic: 1 } },
      { day: '2026-12-13', tokens: { DeepSeek: 3 } },
    ],
    platformDays: [{ day: '2026-12-20', os: { macOS: 62.5, Linux: 37.5 }, arch: { x64: 100 } }], // the old daily format, ignored
    platformMonths: [{ month: '2027-01', os: { macOS: 50, Linux: 50, BeOS: 10 }, arch: { x64: 100 } }, { month: '2026-12', os: {}, arch: {} }, { month: '2026-13' }, { month: ['2026-11'] }],
  });
  assert.deepEqual(plain(data.days.map((d) => d.day)), ['2026-12-13', '2026-12-14']);
  assert.deepEqual(plain(data.days[1].tokens), { 'Anthropic': 10, 'OpenAI': 5, 'Google': 0, 'Z.ai (GLM)': 0, 'DeepSeek': 0, 'xAI / Other': 0 });
  assert.equal(data.days[1].output.Anthropic, 0);
  assert.equal(data.days[1].turns.Google, 0);
  assert.ok(!('installs' in data.days[1]) && !('Mystery' in data.days[1].tokens));
  assert.deepEqual(plain(data.platformMonths.map((m) => m.month)), ['2026-12', '2027-01']);
  assert.deepEqual(plain(data.platformMonths[1].os), { macOS: 50, Linux: 50, Windows: 0 });
  assert.equal(data.latestDay, '2026-12-14', 'platform rows never move the newest day');
  assert.equal(data.partialDay, '2026-12-14', 'made the same UTC day: the newest day is still being counted');
  assert.equal(charts.clean({ ...data, generatedAt: '2026-12-15T00:10:00Z', days: [{ day: '2026-12-14', tokens: { Anthropic: 1 } }] }).partialDay, null);
  // Only real calendar days as strings: 2026-99-99 or an array that stringifies to a day is dropped, not thrown on.
  const odd = charts.clean({ days: [{ day: '2026-99-99', tokens: { Anthropic: 1 } }, { day: ['2026-12-01'], tokens: { Anthropic: 1 } }, { day: '2026-02-30', tokens: { Anthropic: 1 } }] });
  assert.deepEqual(plain(odd), { days: [], platformMonths: [], latestDay: null, partialDay: null });
  assert.deepEqual(plain(charts.parse([{ day: '2026-12-01', values: { Anthropic: 1e308, OpenAI: 1e308 } }], charts.LAB_SERIES)), [], 'an overflowing total is left out');
  assert.deepEqual(plain(charts.clean(null)), { days: [], platformMonths: [], latestDay: null, partialDay: null });
  assert.deepEqual(plain(charts.clean('nope')), { days: [], platformMonths: [], latestDay: null, partialDay: null });
});

test('the platform bars show the latest month in whole percent, or a note when there is none', () => {
  const list = { innerHTML: '' };
  const month = (name: string, macOS: number, Linux: number) => ({ month: name, os: { macOS, Linux, Windows: 0 }, arch: { x64: 70, arm64: 30 } });
  charts.drawMonth(list, [month('2026-11', 90, 10), month('2026-12', 40, 60)], 'os');
  assert.deepEqual([...list.innerHTML.matchAll(/<\/span>([^<]+)<\/span>.*?<b>([^<]+)<\/b>/g)].map((m) => `${m[1]} ${m[2]}`), ['Linux 60%', 'macOS 40%', 'Windows 0%']);
  charts.drawMonth(list, [], 'os');
  assert.match(list.innerHTML, /No public numbers/);
});

test('ranges are calendar days, shares are per day, and the sidebar shift leaves out the partial day', () => {
  const rows = ['2026-11-20', '2026-12-01', '2026-12-08', '2026-12-13', '2026-12-14'].map((day) => ({ day }));
  assert.deepEqual(plain(charts.inRange(rows, 14, '2026-12-14').map((r) => r.day)), ['2026-12-01', '2026-12-08', '2026-12-13', '2026-12-14']);
  assert.deepEqual(plain(charts.inRange(rows, 7, '2026-12-14').map((r) => r.day)), ['2026-12-08', '2026-12-13', '2026-12-14']);
  assert.equal(charts.inRange(rows, 0, '2026-12-14').length, 5, 'All time');
  const series = charts.OS_SERIES;
  const day = (d: string, macOS: number, Linux: number, Windows: number) => ({ day: d, values: { macOS, Linux, Windows } });
  const parsed = charts.parse([day('2026-12-08', 50, 50, 0), day('2026-12-09', 50, 50, 0), day('2026-12-10', 0, 0, 0), day('2026-12-11', 25, 75, 0), day('2026-12-12', 25, 75, 0), day('2026-12-13', 0, 0, 100)], series);
  assert.equal(parsed.length, 5, 'empty days are dropped');
  assert.deepEqual(plain(parsed[2].pcts), [25, 75, 0]);
  const ranks = charts.ranking(parsed, series, '2026-12-13');
  assert.deepEqual(plain(ranks.map((r) => r.key)), ['Linux', 'macOS', 'Windows']);
  const linux = ranks.find((r) => r.key === 'Linux')!;
  assert.equal(linux.share, 50);
  // 4 full days: 2-day windows at each end. Linux 50% -> 75%.
  assert.equal(linux.shift, 25);
  assert.equal(ranks.find((r) => r.key === 'Windows')!.shift, 0, 'the partial day is not in the shift');
  assert.equal(charts.ranking(parsed.slice(0, 1), series, null)[0].shift, null, 'one day has no shift');
});

test('/stats/ opens on the chart, with the platforms next and everything else folded below', () => {
  const html = read('stats/index.html');
  const header = html.slice(html.indexOf('<header class="hero">'), html.indexOf('</header>'));
  assert.equal((header.match(/<(h1|p|a|aside|section|button)\b/g) ?? []).join(' '), '<h1 <p <a', 'a title, one line and the raw data link, so the chart is on the first screen');
  const order = ['</header>', 'id="labs"', 'id="platforms"', 'id="faq"', 'id="install-box"'].map((mark) => html.indexOf(mark));
  assert.ok(order.every((at, i) => at > 0 && at > (order[i - 1] ?? 0)), order.join(' '));
  assert.match(html, /data-month="os"[\s\S]*?data-month="arch"/, 'both platform splits show at once');
  const active = [...html.matchAll(/<button type="button" class="active" data-(\w+)="(\w+)"/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(active, ['metric tokens', 'range 14', 'style area']);
  assert.match(html, /metric: "tokens", range: 14, style: "area"/, 'the script starts there too');
  assert.match(html, /<details id="payload">[\s\S]*?"cacheCreationTokens"/, 'the landing page links to the exact ping');
});

test("/stats/'s questions say the same in the page and in its structured data", () => {
  const html = read('stats/index.html');
  const graph = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => JSON.parse(m[1])['@graph']);
  const faq = graph.find((node: { '@type': string }) => node['@type'] === 'FAQPage');
  const text = (h: string) => h.replace(/<[^>]+>/g, '').replace(/&rarr;/g, '→').replace(/&rsquo;/g, '’').replace(/&amp;/g, '&');
  const visible = [...html.matchAll(/<summary><h3>([^<]+)<\/h3><\/summary><p>([\s\S]*?)<\/p>/g)].map((m) => [m[1], text(m[2])]);
  assert.ok(visible.length > 0);
  assert.deepEqual(faq.mainEntity.map((q: { name: string; acceptedAnswer: { text: string } }) => [q.name, q.acceptedAnswer.text]), visible);
  const dataset = graph.find((node: { '@type': string }) => node['@type'] === 'Dataset');
  assert.equal(dataset.distribution.contentUrl, 'https://threebot.dev/stats/data.json');
  for (const file of ['stats/index.html', 'img/stats-charts.js', 'img/stats-charts.css']) assert.ok(!read(file).includes('swk.tools'), `${file} never names swk.tools`);
});

test('the landing page shows the same chart as 06 · Open Telemetry, right before 07 · Roadmap', () => {
  const html = read('index.html');
  const pulse = html.slice(html.indexOf('<section class="sec" id="pulse">'), html.indexOf('<section class="sec" id="roadmap">'));
  assert.ok(pulse.length > 0 && html.indexOf('id="pulse"') < html.indexOf('id="roadmap"'), '#pulse comes right before #roadmap');
  assert.ok(html.indexOf('id="compare"') < html.indexOf('id="pulse"'));
  assert.match(pulse, /<span class="eyebrow">06 · Open Telemetry<\/span>/);
  assert.match(html, /<span class="eyebrow">07 · Roadmap<\/span>/);
  assert.doesNotMatch(html, /06 · Roadmap/);
  assert.match(pulse, /data-view="labs">AI Labs<\/button>[\s\S]*?data-view="os">OS<\/button>[\s\S]*?data-view="arch">Architecture<\/button>/);
  const ranges = [...pulse.matchAll(/<button type="button"( class="active")? data-range="(\d+)">([^<]+)<\/button>/g)];
  assert.deepEqual(ranges.map((m) => `${m[3]}${m[1] ? '*' : ''}`), ['30 days', '14 days*', '7 days']);
  assert.match(pulse, /class="active" data-style="area">Area<\/button>/);
  assert.match(pulse, /href="https:\/\/threebot\.dev\/stats\/">Explore full stats &rarr;<\/a>/);
  assert.match(pulse, /<b>Off by default\.<\/b>[\s\S]*?href="https:\/\/threebot\.dev\/stats\/#payload"/);
  assert.match(html, /const view = \{ kind: "labs", range: 14, style: "area" \}/);
  assert.match(html, /<a href="https:\/\/threebot\.dev\/stats\/">Stats<\/a>/, 'nav');
  assert.ok(!pulse.includes('swk.tools'));
});

test('the bundled data.json is a valid, empty schema-1 aggregate, and the deploy refreshes it every 4 hours', () => {
  const data = JSON.parse(read('stats/data.json'));
  assert.equal(data.schema, 1);
  assert.deepEqual(data.labs, ['Anthropic', 'OpenAI', 'Google', 'Z.ai (GLM)', 'DeepSeek', 'xAI / Other']);
  assert.ok(Array.isArray(data.days) && Array.isArray(data.platformMonths) && Array.isArray(data.platformDays));
  assert.doesNotMatch(read('stats/data.json'), /install_?id|"installs"/i);
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  assert.match(workflow, /schedule:\s*\n\s*- cron: "17 \*\/4 \* \* \*"/);
  assert.ok(workflow.includes('cp -R web/public/welcome/stats _site/stats'));
  assert.match(workflow, /curl -fsSL --retry 2 --max-time 15 "https:\/\/stats\.swk\.tools\/v1\/public" -o "\$live"/);
  assert.match(workflow, /d\.schema === 1 && Array\.isArray\(d\.days\) && d\.days\.length > 0/);
  assert.match(workflow, /cp "\$live" _site\/stats\/data\.json\r?\n\s*cp "\$live" _site\/welcome\/stats\/data\.json\r?\n\s*else\r?\n\s*echo "Live public stats unavailable or invalid; keeping the bundled snapshot\."/);
  assert.match(workflow, /softwareVersion[^\n]*_site\/stats\/index\.html _site\/welcome\/stats\/index\.html/);
  // The public site lists it for search engines and agents.
  assert.ok(read('sitemap.xml').includes('<loc>https://threebot.dev/stats/</loc>'));
  for (const file of ['llms.txt', 'llms-full.txt']) assert.ok(read(file).includes('https://threebot.dev/stats/data.json'), file);
});
