import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

// Real React, store and MCP pane; only HTTP is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://mcp-verify.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'MouseEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'mcp-verify-test-entry', resolveId: (id) => id.endsWith('virtual:mcp-verify-tests') ? '\0mcp-verify-tests' : undefined,
    load: (id) => id === '\0mcp-verify-tests' ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { McpServersPane } from ${JSON.stringify(`${src}components/McpServers.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: 'virtual:mcp-verify-tests', write: false },
});
const testDir = await mkdtemp(join(tmpdir(), 'bot-mcp-verify-'));
const testEntry = join(testDir, 'components.mjs');
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, McpServersPane, useApp } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true }); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const docs = { enabled: true, url: 'https://docs.test/mcp', headers: {} };

let root, host, list, verify, puts, verifies, deferred;
beforeEach(() => {
  list = { supported: true, servers: { docs: { ...docs } }, projects: {} };
  puts = []; verifies = []; deferred = null;
  verify = () => json({ supported: true, skipped: false, status: 'ok', transport: 'http', toolCount: 3, protocolVersion: '2025-06-18' });
  useApp.setState({ bots: {}, machines: [], threadData: {} });
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    if (String(url) === '/api/mcp' && method === 'GET') return json(list);
    if (String(url) === '/api/mcp/verify' && method === 'POST') {
      verifies.push(JSON.parse(String(init.body)));
      if (deferred) await deferred.promise;
      return verify();
    }
    if (String(url) === '/api/mcp/servers/docs' && method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      list = { ...list, servers: { docs: { ...body, headers: {} } } };
      return json({ servers: list.servers });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.querySelectorAll('[data-bot-modal]').forEach((element) => element.parentElement?.remove()); });

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const dialog = () => document.querySelector('[data-bot-modal]') as HTMLElement | null;
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label) ?? [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes(label));
async function click(target: Element | undefined | null) {
  assert.ok(target, 'the control exists');
  await act(async () => { target!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
async function openDocs() {
  await act(async () => root.render(h(McpServersPane)));
  await settle();
  const row = [...host.querySelectorAll('button')].find((candidate) => candidate.textContent?.includes('docs'));
  await click(row);
  assert.ok(dialog(), 'the editor opened');
  return dialog()!;
}
const urlInput = () => dialog()!.querySelector('input') as HTMLInputElement;

test('Test shows the staged handshake count without saving', async () => {
  await openDocs();
  await click(button('Test', dialog()!));
  assert.equal(verifies.length, 1);
  assert.deepEqual(verifies[0], { name: 'docs', input: { enabled: true, url: 'https://docs.test/mcp', headers: {} } });
  assert.match(dialog()!.querySelector('[role="status"]')?.textContent ?? '', /Found 3 tools/u);
  assert.deepEqual(puts, []);
});

test('saving verifies first, shows a busy status, then saves and refreshes', async () => {
  await openDocs();
  await type(urlInput(), 'https://new.test/mcp');
  deferred = Promise.withResolvers<void>();
  await act(async () => { button('Save', dialog()!)!.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  await settle();
  assert.match(dialog()!.querySelector('[role="status"]')?.textContent ?? '', /Verifying/u);
  assert.deepEqual(puts, [], 'nothing is saved while the check runs');
  deferred.resolve();
  await settle();
  assert.deepEqual(puts, [{ enabled: true, url: 'https://new.test/mcp', headers: {} }]);
  assert.ok(!dialog(), 'the editor closes after a successful save');
  assert.match(host.textContent ?? '', /https:\/\/new\.test\/mcp/u);
});

test('a failed check keeps the saved server and offers Save anyway', async () => {
  verify = () => json({ error: "Couldn't reach the server. Check the URL." }, 422);
  const editor = await openDocs();
  await type(urlInput(), 'https://offline.test/mcp');
  await click(button('Save', editor));
  assert.deepEqual(puts, [], 'the failed edit was not saved');
  assert.deepEqual(list.servers.docs, docs, 'the saved server is untouched');
  assert.match(editor.querySelector('[role="alert"]')?.textContent ?? '', /Couldn't reach the server/u);
  // The user may still choose to keep an offline or sign-in-pending server.
  await click(button('Save anyway', editor));
  assert.deepEqual(puts, [{ enabled: true, url: 'https://offline.test/mcp', headers: {} }]);
  assert.equal(verifies.length, 1, 'Save anyway skips the check it already failed');
});

test('an auth-required server saves without the Save anyway escape hatch', async () => {
  verify = () => json({ supported: true, skipped: false, status: 'auth-required', transport: 'http', toolCount: 0, authenticated: false, withheld: [], message: 'The server needs a sign-in before it can list its tools.' });
  const editor = await openDocs();
  await click(button('Save', editor));
  assert.deepEqual(puts, [{ enabled: true, url: 'https://docs.test/mcp', headers: {} }]);
  assert.equal(button('Save anyway'), undefined);
});

test('turning a server off skips the handshake but still saves', async () => {
  const editor = await openDocs();
  const toggle = editor.querySelector('[role="switch"]');
  assert.ok(toggle);
  await click(toggle);
  await click(button('Save', editor));
  assert.deepEqual(verifies, []);
  assert.deepEqual(puts, [{ enabled: false, url: 'https://docs.test/mcp', headers: {} }]);
});
