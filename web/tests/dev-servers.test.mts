import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk, holdTimers } from "./support.mts";

const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://localhost" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "DOMException"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' }, plugins: [{ name: "entry", resolveId: (id) => id.replaceAll("\\", "/").endsWith("virtual:dev-servers") ? "\0dev-servers" : undefined, load: (id) => id === "\0dev-servers" ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export * from ${JSON.stringify(`${src}components/DevServers.tsx`)};` : undefined }], ssr: { noExternal: true }, build: { ssr: "virtual:dev-servers", write: false } });
const dir = await mkdtemp(join(tmpdir(), "dev-servers-test-"));
const file = join(dir, "entry.mjs"); await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, DevServerPill, DevServersRow, DevServersSheet } = await import(pathToFileURL(file).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const bot = { slug: "lab" };
const server = { id: "a", bot: "lab", project: "Lab", machine: "This machine", port: 3000, status: "running", urls: [{ kind: "localhost", url: "http://127.0.0.1:3000" }], logs: null };
const other = { ...server, id: "b", port: 4000, urls: [{ kind: "localhost", url: "http://127.0.0.1:4000" }] };
let payload = { status: "available", servers: [server] };
let calls = 0, copied = "", root, host;
globalThis.fetch = (async () => { calls += 1; return new Response(JSON.stringify(payload), { status: 200 }); }) as typeof fetch;
beforeEach(() => {
  calls = 0; payload = { status: "available", servers: [server] };
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); document.body.replaceChildren(); });
const render = async (element: unknown) => { await act(async () => { root.render(element); await new Promise((resolve) => setTimeout(resolve, 50)); }); };
const click = async (element: HTMLElement) => { await act(async () => { element.click(); await new Promise((resolve) => setTimeout(resolve, 10)); }); };

test("the pill and the row open an accessible status dialog and Escape restores focus", async () => {
  await render(h("div", {}, h(DevServerPill, { bot }), h(DevServersRow, { bot })));
  assert.equal(calls, 1, "both surfaces share one poll instead of fetching twice");
  assert.match(host.textContent, /1 running/);
  const pill = host.querySelector('[aria-label=":3000, open dev servers status"]');
  assert.ok(pill);
  // WCAG 2.5.3: the accessible name starts with what is printed on the pill.
  assert.equal(pill.textContent, ":3000");
  assert.ok(pill.getAttribute("aria-label")!.startsWith(pill.textContent!));
  assert.ok(!host.querySelector('[aria-label="Development server on port 3000, open status"]'));
  pill.focus(); await click(pill);
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assert.match(document.body.textContent, /Port 3000 · running/);
  const logs = dialog.querySelector('[role="region"][aria-label="Logs for port 3000"]');
  assert.ok(logs, "the scrollable logs are a labelled region, not a generic div");
  assert.equal(logs.getAttribute("tabindex"), "0");
  assert.match(logs.className, /focus-visible:outline-2/, "the focused logs show an outline");
  assert.match(logs.className, /focus-visible:outline-offset-2/);
  const open = dialog.querySelector('[aria-label="Open http://127.0.0.1:3000 in new tab"]');
  assert.ok(open, "the external tab is named, not just 'Open'");
  assert.equal(open.getAttribute("target"), "_blank");
  assert.equal(open.textContent, "Open");
  assert.ok(dialog.querySelector('[aria-label="Copy localhost http://127.0.0.1:3000"]'));
  await act(async () => window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" })));
  assert.ok(!document.querySelector('[role="dialog"]')); assert.equal(document.activeElement, pill);
  const row = [...host.querySelectorAll("button")].find((button) => button.textContent.includes("Dev servers")); assert.ok(row);
  await click(row!); assert.ok(document.querySelector('[role="dialog"]'));
});

test("two servers keep the visible count at the start of the pill name", async () => {
  payload = { status: "available", servers: [server, other] };
  await render(h(DevServerPill, { bot }));
  const pill = host.querySelector("button");
  assert.ok(pill);
  assert.equal(pill.textContent, "2 servers");
  assert.equal(pill.getAttribute("aria-label"), "2 servers, open dev servers status");
});

test("a hidden tab pauses discovery and a visible one refreshes at once", async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  await render(h(DevServerPill, { bot }));
  assert.equal(calls, 0, "no request while the page is hidden");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.equal(calls, 1, "becoming visible refreshes without waiting for the interval");
  assert.equal(host.querySelector("button")?.textContent, ":3000");
});

test("stopped servers never count as running, never get a pill, a row, or an Open link", async () => {
  const stopped = { status: "available", servers: [{ ...server, status: "stopped" }, { ...other, status: "stopped" }] };
  payload = stopped;
  await render(h("div", {}, h(DevServerPill, { bot }), h(DevServersRow, { bot })));
  assert.ok(!host.querySelector("button"), "nothing is offered while nothing runs");
  assert.ok(!host.textContent.includes("Dev servers"));
  await render(h(DevServersSheet, { state: stopped, onClose() {} }));
  assert.match(document.body.textContent, /Port 3000 · stopped/);
  assert.match(document.body.textContent, /Not running/);
  assert.ok(!document.querySelector('[aria-label^="Open "]'), "a stopped server keeps no live link");
});

test("a copied address confirmation clears itself", async (t) => {
  const timers = holdTimers(t);
  Object.defineProperty(globalThis.window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied = text; } } });
  await render(h(DevServersSheet, { state: { status: "available", servers: [server] }, onClose() {} }));
  const copy = document.querySelector<HTMLButtonElement>('[aria-label="Copy localhost http://127.0.0.1:3000"]');
  assert.ok(copy); await click(copy);
  assert.equal(copied, "http://127.0.0.1:3000");
  const status = document.querySelector('[role="status"]');
  assert.equal(status?.textContent, "Address copied.");
  await act(async () => timers.fire());
  assert.equal(document.querySelector('[role="status"]')?.textContent, "", "the note does not linger");
});

test("copy works on a plain-HTTP LAN address, where the async clipboard is unavailable", async () => {
  Object.defineProperty(globalThis.window, "isSecureContext", { configurable: true, value: false });
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: undefined });
  let commanded = "";
  const original = document.execCommand;
  document.execCommand = ((command: string) => { commanded = `${command}:${(document.activeElement as HTMLTextAreaElement | null)?.value ?? ""}`; return true; }) as typeof document.execCommand;
  try {
    await render(h(DevServersSheet, { state: { status: "available", servers: [server] }, onClose() {} }));
    await click(document.querySelector('[aria-label="Copy localhost http://127.0.0.1:3000"]'));
    assert.equal(commanded, "copy:http://127.0.0.1:3000");
    assert.equal(document.querySelector('[role="status"]')?.textContent, "Address copied.");
  } finally { document.execCommand = original; }
});
