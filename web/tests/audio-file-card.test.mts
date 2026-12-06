import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real file stack in React DOM. The audio element and the snapshot request are the external boundaries.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "https://audio-card.test/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "IntersectionObserver", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "audio-card-test", resolveId: (id) => id.endsWith("virtual:audio-card") ? "\0audio-card" : undefined,
    load: (id) => id === "\0audio-card" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { MessageFileStack } from ${JSON.stringify(src + "components/MessageFileStack.tsx")};
      export { WorkspaceFileContext } from ${JSON.stringify(src + "components/WorkspaceResource.tsx")};
      export { resetFileSnapshots } from ${JSON.stringify(src + "lib/fileSnapshots.ts")};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:audio-card", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "bot-audio-card-"));
const filename = join(directory, "audio.mjs"); await writeFile(filename, entryChunk(bundle).code);
const { createElement: h, act, createRoot, MessageFileStack, WorkspaceFileContext, resetFileSnapshots } = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const sha = "f".repeat(64);
const workspace = { workspaceRoot: "/workspace/bots/example", threadId: "main", openFile() {} };
const text = "[voice.mp3](library/voice.mp3)";
let root;
let host;
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const card = () => document.querySelector<HTMLElement>("[data-audio-card]");
const button = (label) => [...document.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === label);
const click = async (element) => { assert.ok(element, "control exists"); await act(async () => { element.click(); await flush(); }); };
const render = async (node) => act(async () => { root.render(node); await flush(); });
const audio = () => card()?.querySelector("audio");
const withDuration = async (seconds) => {
  const element = audio();
  Object.defineProperty(element, "duration", { configurable: true, value: seconds });
  await act(async () => { element.dispatchEvent(new window.Event("loadedmetadata")); await flush(); });
};
const snapshotFetch = (status = 200) => async (url, init) => {
  if (init?.method === "POST" && String(url).includes("/api/file-snapshots")) {
    if (status !== 200) return new Response(JSON.stringify({ error: "The saved snapshot is no longer available." }), { status });
    return new Response(JSON.stringify({ snapshot: { id: sha, name: "voice.mp3", size: 1946, mimeType: "audio/mpeg", sha256: sha, url: `/api/file-snapshots/${sha}/voice.mp3` } }), { status: 200 });
  }
  return new Response(new Blob([new Uint8Array([1])], { type: "audio/mpeg" }), { status: 200 });
};

beforeEach(() => {
  resetFileSnapshots();
  mock.method(globalThis, "fetch", snapshotFetch());
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("a shared sound has no nested buttons and exposes a labelled seek control in its own flex row", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  assert.ok(card());
  assert.equal(card().querySelectorAll("button button").length, 0, "buttons are siblings, never inside another button");
  assert.equal(card().querySelectorAll("input[type=range]").length, 1);
  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  assert.match(range.getAttribute("aria-label"), /^Seek voice\.mp3/);
  assert.equal(range.disabled, true, "seeking waits for the duration");
  assert.ok(card().className.includes("max-w-full"));
  assert.ok(card().className.includes("min-w-0"));
  assert.ok(card().querySelector("[data-audio-controls]").className.includes("flex-wrap"));
  assert.ok(range.parentElement.className.includes("min-w-[96px]"));
  assert.ok(range.parentElement.className.includes("flex-1"));
  const play = button("Loading voice.mp3");
  assert.ok(play);
  assert.equal(play.disabled, true);
  assert.ok(play.className.includes("size-11"), "44px touch target");
  const rate = button("Playback speed");
  assert.ok(rate.className.includes("h-11") && rate.className.includes("w-11"), "44px touch target");
  assert.equal(card().querySelector("[aria-live]"), null, "nothing announces the elapsed time every second");
});

test("a document card keeps its download action beside the main button, not inside it", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text: "[report.pdf](library/report.pdf)" })));
  const open = button("Open report.pdf");
  assert.ok(open);
  assert.equal(open.querySelectorAll("button").length, 0);
  await click(open);
});

test("a loaded sound plays only on request, seeks from the keyboard, and never live-announces time", async () => {
  let plays = 0;
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  await withDuration(125.6);
  assert.equal(plays, 0, "no autoplay");
  assert.match(card().textContent, /2:05/);
  assert.match(card().textContent, /1\.9kB/);
  const play = button("Play voice.mp3");
  assert.ok(play);
  assert.equal(play.disabled, false);
  const element = audio();
  Object.defineProperty(element, "play", { configurable: true, value: async () => { plays++; } });
  await click(play);
  assert.equal(plays, 1);
  assert.equal(card().querySelector("[aria-live]"), null);

  Object.defineProperty(element, "currentTime", { configurable: true, writable: true, value: 30 });
  await act(async () => { element.dispatchEvent(new window.Event("timeupdate")); await flush(); });
  assert.match(card().textContent, /0:30 \/ 2:05/);
  assert.equal(card().querySelector("[aria-live]"), null);

  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  setValue.call(range, "60");
  await act(async () => { range.dispatchEvent(new window.Event("input", { bubbles: true })); await flush(); });
  assert.equal(element.currentTime, 60);
  assert.match(card().textContent, /1:00 \/ 2:05/);
});

test("an unknown duration keeps playback usable without a seek bar, and a decode failure offers Retry", async () => {
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  await withDuration(Number.NaN);
  const range = card().querySelector<HTMLInputElement>("input[type=range]");
  assert.equal(range.disabled, true);
  assert.match(range.getAttribute("aria-label"), /duration unknown/);
  assert.match(card().textContent, /1\.9kB/);
  assert.equal(button("Play voice.mp3").disabled, false);

  await act(async () => { audio().dispatchEvent(new window.Event("error")); await flush(); });
  assert.match(card().querySelector('[role="alert"]').textContent, /Couldn't play audio/);
  const retry = [...card().querySelectorAll("button")].find((element) => element.textContent === "Retry");
  await click(retry);
  assert.ok(!card().querySelector('[role="alert"]'), "Retry leaves the error state");
  assert.ok(button("Loading voice.mp3"));
});

test("a missing snapshot is shown as unavailable instead of becoming playable from the changed file", async () => {
  mock.restoreAll();
  mock.method(globalThis, "fetch", snapshotFetch(410));
  await render(h(WorkspaceFileContext, { value: workspace }, h(MessageFileStack, { text })));
  assert.match(card().textContent, /Unavailable/);
  assert.match(card().textContent, /This sound is no longer available/);
  assert.equal(card().querySelector("audio"), null);
  assert.equal(card().querySelector("button"), null);
});
