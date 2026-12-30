import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { strToU8, zipSync } from 'fflate';
import { buildOnce, domWindow, entryChunk } from './support.mts';

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://threebot.test' }));
for (const key of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Event', 'File', 'getComputedStyle', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'Element', 'Node']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, plugins: [{
  name: 'archive-test',
  resolveId: id => id.endsWith('virtual:archive-test') ? '\0archive-test' : undefined,
  load: id => id === '\0archive-test' ? `export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client'; export { BotImportPreview, BotExportDialog } from ${JSON.stringify(join(src, 'components/BotArchive.tsx'))}; export { NewBotDialog } from ${JSON.stringify(join(src, 'components/NewBotDialog.tsx'))}; export { I18nProvider } from ${JSON.stringify(join(src, 'i18n/index.tsx'))}; export { catalog as zhCN } from ${JSON.stringify(fileURLToPath(new URL('../../shared/i18n/locales/zh-CN.mts', import.meta.url)))};` : undefined,
}], ssr: { noExternal: true }, build: { ssr: 'virtual:archive-test', write: false } });
const directory = await mkdtemp(join(tmpdir(), 'bot-archive-dom-'));
const bundleFile = join(directory, 'bundle.mjs');
await writeFile(bundleFile, entryChunk(bundle).code);
const { createElement: h, act, createRoot, BotImportPreview, BotExportDialog, NewBotDialog, I18nProvider, zhCN } = await import(pathToFileURL(bundleFile).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('button'));
const button = (name: string) => { const found = buttons().find(b => b.textContent?.trim() === name); assert.ok(found, name); return found; };
const report = { included: ['AGENTS.md'], excluded: ['.env'], redacted: ['AGENTS.md'], warnings: ['Review before using'] };

test('import keeps a selected file after invalid ZIP and previews a retry before import', async () => {
  let calls = 0, imports = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/import/preview')) return ++calls === 1 ? Response.json({ error: 'Invalid ZIP' }, { status: 400 }) : Response.json({ name: 'Alpha 2', label: '', shape: 'sphere', color: 'teal', instructions: 'Be kind', memory: 'Tea', skills: ['.agents/skills/demo'], report });
    if (String(url).includes('/import?')) return ++imports === 1 ? Response.json({ error: 'Import incomplete' }, { status: 500 }) : Response.json({ bot: { slug: 'alpha-2' }, report });
    if (String(url).includes('/bot-identities')) return Response.json({ bots: [] });
    return Response.json({ bots: [{ slug: 'alpha-2', name: 'Alpha 2' }] });
  };
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(h(BotImportPreview, { onClose: () => {}, onComplete: () => {} })));
    assert.ok(button('Choose ZIP'));
    const input = document.querySelector<HTMLInputElement>('input[type=file]'); assert.ok(input);
    assert.equal(input.getAttribute('accept'), '.zip');
    const chosen = new window.File(['zip'], 'alpha.zip', { type: 'application/zip' });
    const pick = async () => { Object.defineProperty(input, 'files', { configurable: true, value: [chosen] }); await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true }))); };
    await pick();
    assert.match(document.querySelector('[role=alert]')?.textContent ?? '', /Invalid ZIP/);
    assert.match(document.body.textContent ?? '', /alpha.zip/);
    await pick();
    assert.match(document.body.textContent ?? '', /Skills \(1\)/);
    assert.match(document.body.textContent ?? '', /\.env/);
    assert.equal((document.querySelector('input:not([type=file])') as HTMLInputElement).value, 'Alpha 2');
    await act(async () => button('Import Bot').click());
    assert.match(document.querySelector('[role=alert]')?.textContent ?? '', /Import incomplete/);
    assert.match(document.body.textContent ?? '', /alpha.zip/);
    await act(async () => button('Import Bot').click());
    assert.match(document.body.textContent ?? '', /Bot imported/);
    assert.match(document.body.textContent ?? '', /Review before using/);
    assert.ok(button('Done'));
  } finally { await act(async () => root.unmount()); }
});

test('export reviews the exact archive before downloading it', async () => {
  const bytes = zipSync({ 'threebot-export.json': strToU8(JSON.stringify({ report })) });
  let objectMade = false;
  globalThis.fetch = async () => new Response(bytes, { headers: { 'content-type': 'application/zip' } });
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { objectMade = true; return 'blob:fixture'; };
  URL.revokeObjectURL = () => {};
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(h(BotExportDialog, { bot: { name: 'Alpha', slug: 'alpha' }, onClose: () => {} })));
    assert.ok(button('Download ZIP').disabled);
    assert.match(document.body.textContent ?? '', /scan can miss secrets/);
    await act(async () => button('Review export').click());
    assert.match(document.body.textContent ?? '', /AGENTS.md/);
    assert.match(document.body.textContent ?? '', /\.env/);
    assert.equal(button('Download ZIP').disabled, false);
    await act(async () => button('Download ZIP').click());
    assert.equal(objectMade, true);
  } finally { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; await act(async () => root.unmount()); }
});

test('full ZIP import is visible on the creation screen without opening More options', async () => {
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(h(NewBotDialog)));
    assert.ok(button('Import Bot…'));
    assert.equal(document.querySelectorAll('#new-bot-more-panel').length, 0);
    await act(async () => button('Import Bot…').click());
    assert.ok(button('Choose ZIP'));
  } finally { await act(async () => root.unmount()); }
});

test('archive dialogs render in zh-CN', async () => {
  const bytes = zipSync({ 'threebot-export.json': strToU8(JSON.stringify({ report })) });
  globalThis.fetch = async () => new Response(bytes, { headers: { 'content-type': 'application/zip' } });
  const root = createRoot(document.body);
  try {
    await act(async () => {
      root.render(h(I18nProvider, { initialLocale: 'zh-CN', persist: false, syncDocument: false, loaders: { 'zh-CN': async () => zhCN } }, h(BotExportDialog, { bot: { name: 'Alpha', slug: 'alpha' }, onClose: () => {} })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(document.body.textContent ?? '', /导出 Alpha/);
    assert.match(document.body.textContent ?? '', /请检查将包含与排除的内容/);
    assert.ok(button('检查导出内容'));
    assert.ok(button('下载 ZIP'));
    await act(async () => button('检查导出内容').click());
    assert.match(document.body.textContent ?? '', /已包含/);
    assert.match(document.body.textContent ?? '', /已排除/);
    assert.match(document.body.textContent ?? '', /已脱敏/);
  } finally { await act(async () => root.unmount()); }
  const importRoot = createRoot(document.body);
  try {
    await act(async () => {
      importRoot.render(h(I18nProvider, { initialLocale: 'zh-CN', persist: false, syncDocument: false, loaders: { 'zh-CN': async () => zhCN } }, h(BotImportPreview, { onClose: () => {}, onComplete: () => {} })));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.match(document.body.textContent ?? '', /从 ZIP 导入 Bot/);
    assert.ok(button('选择 ZIP'));
    assert.equal(document.querySelector('input[type=file]')?.getAttribute('aria-label'), '选择 Bot ZIP 文件');
    assert.match(document.body.textContent ?? '', /未选择文件/);
  } finally { await act(async () => importRoot.unmount()); }
});
