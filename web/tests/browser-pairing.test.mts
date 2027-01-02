// Pairing the browser extension and sharing a tab, clicked through against a simulated gateway.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;
const EXT = "abcdefghijklmnopabcdefghijklmnop";
const PAIR_URL = `https://pairing.test/?pair-browser=1#ext=${EXT}&n=00112233445566778899aabbccddeeff&c=AB2C`;
const window = domWindow(new Window({ url: PAIR_URL, width: 1280, height: 860 }));
for (const key of ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "MutationObserver", "ResizeObserver", "IntersectionObserver", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.matchMedia = window.matchMedia.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: "browser-pairing-test",
    resolveId: (id) => (id.endsWith("virtual:browser-pairing") ? "\0browser-pairing" : undefined),
    load: (id) => id === "\0browser-pairing" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { BrowserPairDialog } from ${JSON.stringify(`${src}components/BrowserPairDialog.tsx`)};
      export { BrowserShareBar } from ${JSON.stringify(`${src}components/BrowserShareBar.tsx`)};
      export { useBrowserEmbed } from ${JSON.stringify(`${src}lib/browserEmbed.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  build: { ssr: "virtual:browser-pairing", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "browser-pairing-test-"));
const file = join(directory, "browser-pairing.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, BrowserPairDialog, BrowserShareBar, useBrowserEmbed, useApp } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const DEVICE_ID = "0123456789abcdef";
let requests: string[];
globalThis.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input), method = init.method ?? "GET";
  requests.push(`${method} ${url}`);
  const body = url === "/api/browser-devices" ? { deviceId: DEVICE_ID, credential: `tbd1.${DEVICE_ID}.${"x".repeat(43)}` }
    : url === "/api/browser-bridge/pairing-code" ? { code: "ABCDE-12345" } : { ok: true };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
};

let root: { render: (node: unknown) => void; unmount: () => void };
let host: HTMLElement;
beforeEach(() => {
  requests = [];
  window.happyDOM.setURL(PAIR_URL);
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete (window as unknown as { chrome?: unknown }).chrome;
});
const lab = (on: boolean) => useApp.setState({ settings: { beta: { myBrowser: on } } });
const show = (node: unknown) => act(async () => root.render(node));
const dialog = () => host.querySelector('[role="dialog"]');
const press = (label: string) => act(async () => {
  const button = [...host.querySelectorAll("button")].find((each) => each.textContent === label);
  assert.ok(button, `no "${label}" button in: ${host.textContent}`);
  button.click();
});
/** Allow is held back at first. */
const allow = async () => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
  await press("Allow");
};
const escape = () => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }) as never); });

test("with the Lab off a pairing link shows nothing, asks for nothing and is forgotten", async () => {
  lab(false);
  sessionStorage.setItem("tb-pair-browser-hash", "#ext=left-over");
  await show(h(BrowserPairDialog));
  assert.equal(host.textContent, "");
  assert.deepEqual(requests, []);
  assert.equal(sessionStorage.getItem("tb-pair-browser-hash"), null);
});

test("Cancel and Escape put the app back in view when the tab can't close itself", async () => {
  lab(true);
  await show(h(BrowserPairDialog));
  assert.ok(dialog());
  await press("Cancel");
  assert.equal(dialog(), null);
  assert.deepEqual(requests, [], "nothing was created, so nothing is removed");

  window.happyDOM.setURL(PAIR_URL);
  await act(async () => root.unmount());
  root = createRoot(host);
  await show(h(BrowserPairDialog));
  await escape();
  assert.equal(dialog(), null);
});

test("Cancel has the focus and Allow waits, so a key pressed for the page before approves nothing", async () => {
  lab(true);
  await show(h(BrowserPairDialog));
  const [allowButton, cancelButton] = ["Allow", "Cancel"].map((label) => [...host.querySelectorAll("button")].find((each) => each.textContent === label)!);
  assert.ok(document.activeElement === cancelButton);
  assert.ok(allowButton!.disabled);
  await press("Allow");
  assert.deepEqual(requests, []);
  await allow();
  assert.ok(requests.includes("POST /api/browser-devices"));
});

test("a link without the panel's code has nothing to compare, so it offers nothing", async () => {
  lab(true);
  for (const code of ["", "&c=", "&c=AB2", "&c=AB2C5", "&c=Ab2C", "&c=A0O1", "&c=call%20support"]) {
    window.happyDOM.setURL(PAIR_URL.replace("&c=AB2C", code));
    await show(h(BrowserPairDialog, { key: code || "none" }));
    assert.equal(host.textContent, "", code);
  }
});

test("an approval the extension takes ends with a way out", async () => {
  lab(true);
  (window as unknown as { chrome: unknown }).chrome = { runtime: { sendMessage: async () => ({ ok: true }) } };
  await show(h(BrowserPairDialog));
  await allow();
  assert.match(host.textContent!, /Paired\./);
  await press("Close");
  assert.equal(dialog(), null);
  assert.ok(!requests.some((each) => each.startsWith("DELETE")));
});

test("an extension that refuses the key leaves no browser behind", async () => {
  lab(true);
  (window as unknown as { chrome: unknown }).chrome = { runtime: { sendMessage: async () => ({ ok: false, error: "bad_nonce" }) } };
  await show(h(BrowserPairDialog));
  await allow();
  assert.ok(host.querySelector('[role="alert"]'));
  assert.ok(requests.includes(`DELETE /api/browser-devices/${DEVICE_ID}`));
});

test("a token that was pasted in the panel survives Escape and Done; only Cancel takes it back", async () => {
  lab(true);
  await show(h(BrowserPairDialog));
  await allow();
  assert.match(host.querySelector("textarea")!.value, /^tbpair1\./);
  await escape();
  assert.ok(dialog(), "Escape leaves the token on screen");
  await press("Done");
  assert.equal(dialog(), null);
  assert.ok(!requests.some((each) => each.startsWith("DELETE")), "the paired browser keeps its key");

  window.happyDOM.setURL(PAIR_URL);
  await act(async () => root.unmount());
  root = createRoot(host);
  await show(h(BrowserPairDialog));
  await allow();
  await press("Cancel");
  assert.ok(requests.includes(`DELETE /api/browser-devices/${DEVICE_ID}`));
});

test("a tab is offered only to a Bot that has a group to put it in", async () => {
  const bot = { slug: "juno", name: "Juno" };
  const activeTab = { tabId: 7, origin: "https://example.com", host: "example.com", titleUntrusted: "", shareable: true };
  useBrowserEmbed.setState({ embed: { deviceId: DEVICE_ID, label: "", extensionOrigin: `chrome-extension://${EXT}` }, activeTab, tasks: [] });
  await show(h(BrowserShareBar, { bot }));
  assert.equal(host.textContent, "");
  await act(async () => useBrowserEmbed.setState({ tasks: [{ taskId: "lease", bot: "someone-else", kind: "group", host: "a.example", state: "running" }] }));
  assert.equal(host.textContent, "", "another Bot's group doesn't count");
  await act(async () => useBrowserEmbed.setState({ tasks: [{ taskId: "lease", bot: "juno", kind: "group", host: "a.example", state: "running" }] }));
  assert.match(host.textContent!, /example\.com/);
});
