import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real Details panel and its store: only the dev-server and routine-alert HTTP calls are faked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://dev-servers-details.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "dev-servers-details-tests",
    resolveId: (id) => id.replaceAll("\\", "/").endsWith("virtual:dev-servers-details") ? "\0dev-servers-details" : undefined,
    load: (id) => id === "\0dev-servers-details" ? `export { createElement, act } from "react"; export { createRoot } from "react-dom/client"; export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)}; export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:dev-servers-details", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "dev-servers-details-test-"));
const file = join(dir, "entry.mjs"); await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Details, useApp } = await import(pathToFileURL(file).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const bot = { slug: "lab", name: "Lab", projectId: "project", mainThreadId: "thread", workspaceRoot: "/tmp/lab", model: { instanceId: "provider", model: "example", options: [] } };
const server = { id: "a", bot: "lab", project: "Lab", machine: "This machine", port: 3000, status: "running", urls: [{ kind: "localhost", url: "http://127.0.0.1:3000" }], logs: null };
let payload = { status: "available", servers: [server] }, root, host;
beforeEach(() => {
  payload = { status: "available", servers: [server] };
  globalThis.fetch = (async (url: string) => String(url).startsWith("/api/dev-servers") ? new Response(JSON.stringify(payload), { status: 200 }) : new Response("{}", { status: 404 })) as typeof fetch;
  useApp.setState({ bots: { lab: bot }, threads: {}, tasks: [], detailsTab: "details", settings: { ...useApp.getState().settings, timezone: "Europe/Madrid" } });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = async () => { await act(async () => { root.render(h(Details, { bot, threadId: null })); await new Promise((resolve) => setTimeout(resolve, 60)); }); };

test("Details shows the dev servers section while one runs", async () => {
  await render();
  assert.match(host.textContent, /Dev servers/, "the section is there when it has something to say");
  assert.match(host.textContent, /1 running/);
  assert.match(host.textContent, /Notifications/);
});

test("Details hides the dev servers section when the only server stopped", async () => {
  payload = { status: "available", servers: [{ ...server, status: "stopped" }] };
  await render();
  assert.ok(!host.textContent.includes("Dev servers"), "a stopped server does not keep a permanent Details section");
  assert.match(host.textContent, /Notifications/);
});

test("Details hides the dev servers section where discovery is unavailable", async () => {
  payload = { status: "unavailable", servers: [] };
  await render();
  assert.ok(!host.textContent.includes("Dev servers"));
  assert.match(host.textContent, /Notifications/);
});
