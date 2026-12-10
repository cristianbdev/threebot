import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The first-run nudges inside a Bot's chat: three starter prompts in an empty conversation, and one quiet
// "use on your phone / run on a schedule" line after the very first reply.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://chat-nudges.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class { observe() {} disconnect() {} } as unknown as typeof ResizeObserver;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "chat-nudges-test",
    resolveId: (id) => (id.endsWith("virtual:chat-nudges") ? "\0chat-nudges" : undefined),
    load: (id) => id === "\0chat-nudges" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Chat } from ${JSON.stringify(`${src}components/Chat.tsx`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { HABIT_HINT_DISMISSED_KEY, VALUE_SIGNALS_KEY, onPhone } from ${JSON.stringify(`${src}lib/valueSignals.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:chat-nudges", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "threebot-chat-nudges-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Chat, chatDraft, HABIT_HINT_DISMISSED_KEY, VALUE_SIGNALS_KEY, onPhone, useApp, t3 } = await import(pathToFileURL(file).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const STAMP = "2026-12-10T10:00:00.000Z";
const THREAD = "thread-nudge";
const bot = { slug: "alpha", name: "Alpha", label: "Helps out", shape: "blob", color: "teal", workspaceRoot: "/repo", projectId: "proj-1", mainThreadId: THREAD, section: null, pinned: false, hidden: false, primary: true, notifications: true, createdAt: STAMP };
const shell = (status = "completed") => ({
  id: THREAD, projectId: "proj-1", title: "Main", status, activeRunId: status === "running" ? "run-active" : null, latestRunId: "run-1",
  modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" }, runtimeMode: "auto", pendingRuntimeRequest: null, latestVisibleMessage: null,
  latestUserMessageAt: STAMP, latestRunCompletedAt: status === "completed" ? STAMP : null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD }, archivedAt: null, lastVisitedAt: STAMP, createdAt: STAMP, updatedAt: STAMP,
});
const message = (id: string, ordinal: number, type: "user_message" | "assistant_message", text: string) => ({
  id, threadId: THREAD, runId: "r1", ordinal, status: "completed", title: null, type, messageId: `m-${id}`, text, startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [],
});
const firstTurn = { u1: message("u1", 1, "user_message", "Hi"), a1: message("a1", 2, "assistant_message", "Hello! Here's what I can do.") };
const secondTurn = { ...firstTurn, u2: message("u2", 3, "user_message", "Thanks"), a2: message("a2", 4, "assistant_message", "Anytime.") };

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let calls: Array<{ tag: string; payload: any }>;
let originalFetch: typeof fetch;
let originalCall: any;
let originalStream: any;
let originalReconnect: any;
let originalMatchMedia: typeof window.matchMedia;

beforeEach(() => {
  localStorage.clear();
  calls = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.startsWith("/api/thread-meta")) return Response.json({ reactions: {}, voiceCalls: [] });
    if (u.startsWith("/api/dev-servers")) return Response.json({ servers: [] });
    return Response.json({});
  }) as typeof fetch;
  originalCall = t3.call;
  originalStream = t3.stream;
  originalReconnect = t3.onReconnect;
  t3.call = async (tag: string, payload: any) => {
    calls.push({ tag, payload });
    if (tag === "orchestration.getThreadProjection") return { thread: { id: payload.threadId, projectId: "proj-1", pullRequests: [] }, runs: [], messages: [], plans: [], turnItems: [], checkpoints: [], providerThreads: [], subagents: [] };
    return {};
  };
  t3.stream = () => ({ cancel() {}, done: new Promise(() => {}), live: () => true });
  t3.onReconnect = () => () => {};
  originalMatchMedia = window.matchMedia;
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
  t3.call = originalCall;
  t3.stream = originalStream;
  t3.onReconnect = originalReconnect;
  window.matchMedia = originalMatchMedia;
  chatDraft(bot, THREAD).setText("");
});

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

async function show(items: Record<string, unknown>, { status = "completed", offline = false, stale = false, hasMoreHistory = false, runStatus = "completed" }: { status?: string; offline?: boolean; stale?: boolean; hasMoreHistory?: boolean; runStatus?: string } = {}) {
  useApp.setState({
    bots: { alpha: bot }, historicalBots: {}, threads: { [THREAD]: shell(status) },
    threadData: { [THREAD]: { loaded: true, stale, hasMoreHistory, items, subagents: {}, runs: status === "running" ? { r1: { id: "r1", status: "completed", ordinal: 1 }, "run-active": { id: "run-active", status: "running", ordinal: 2 } } : Object.keys(items).length ? { r1: { id: "r1", status: runStatus, ordinal: 1 } } : {}, requests: {} } },
    tasks: [], settings: { sections: [], beta: { projects: false } }, offline, providers: [], dialog: null,
  });
  await act(async () => root.render(h(Chat, { bot, threadId: THREAD })));
  await settle();
}

const chips = () => [...host.querySelectorAll<HTMLButtonElement>("[data-starter-prompt]")];
const hint = () => host.querySelector<HTMLElement>(".habit-hint");

test("an empty conversation offers three starter prompts; one click sends it", async () => {
  await show({});
  assert.deepEqual(chips().map((chip) => chip.textContent), [
    "What can you help me with?",
    "Set up a daily morning briefing routine",
    "Draw me a quick interactive chart of my week",
  ]);
  assert.equal(host.querySelector('[role="group"]')?.getAttribute("aria-label"), "Ideas to start with");
  await act(async () => chips()[2].click());
  await settle();
  const sent = calls.filter((call) => JSON.stringify(call.payload ?? null).includes("Draw me a quick interactive chart of my week"));
  assert.equal(sent.length, 1, "sent once, through the composer's draft");
  assert.equal(chatDraft(bot, THREAD).getSnapshot().text, "", "nothing left behind in the composer");
});

test("the starter prompts step aside for messages, a running turn, offline, a saved copy, or the user's own draft", async () => {
  await show(firstTurn);
  assert.equal(chips().length, 0, "the conversation has messages");
  await show({}, { status: "running" });
  assert.equal(chips().length, 0, "a turn is running");
  await show({}, { offline: true });
  assert.equal(chips().length, 0, "offline");
  await show({}, { stale: true });
  assert.equal(chips().length, 0, "a saved copy, not live");
  await show({});
  assert.equal(chips().length, 3);
  await act(async () => chatDraft(bot, THREAD).setText("my own question"));
  assert.equal(chips().length, 0, "the user started typing");
});

test("after the first reply, one quiet hint opens the phone QR and then never shows again", async () => {
  await show(firstTurn);
  assert.ok(hint(), "shown under the first finished turn");
  assert.match(hint()!.textContent ?? "", /Use on your phone/);
  assert.match(hint()!.textContent ?? "", /Run on a schedule/);
  await act(async () => hint()!.querySelector<HTMLButtonElement>("[data-habit-phone]")!.click());
  assert.equal(useApp.getState().dialog, "mobile", "the phone QR dialog");
  assert.equal(hint(), null);
  assert.equal(localStorage.getItem(HABIT_HINT_DISMISSED_KEY), "1");
  await act(async () => root.render(h("div")));
  await show(firstTurn);
  assert.equal(hint(), null, "never again");
});

test("Run on a schedule puts the routine request in the composer", async () => {
  await show(firstTurn);
  await act(async () => hint()!.querySelector<HTMLButtonElement>("[data-habit-schedule]")!.click());
  assert.equal(chatDraft(bot, THREAD).getSnapshot().text, "Run this every weekday at 8:00 AM");
  assert.equal(hint(), null);
  assert.equal(localStorage.getItem(HABIT_HINT_DISMISSED_KEY), "1");
});

test("× dismisses the hint for good", async () => {
  await show(firstTurn);
  await act(async () => hint()!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
  assert.equal(hint(), null);
  await act(async () => root.render(h("div")));
  await show(firstTurn);
  assert.equal(hint(), null);
});

test("the hint is only for the very first reply, and never on a phone", async () => {
  await show(secondTurn);
  assert.equal(hint(), null, "a later turn in the conversation");
  localStorage.setItem(VALUE_SIGNALS_KEY, JSON.stringify({ turns: 4, routine: false, last: {} }));
  await show(firstTurn);
  assert.equal(hint(), null, "a new Bot's first reply, long after the user's first");
  localStorage.clear();
  await show(firstTurn, { hasMoreHistory: true });
  assert.equal(hint(), null, "the latest page of a long conversation");
  for (const runStatus of ["failed", "interrupted", "cancelled"]) {
    await show(firstTurn, { runStatus });
    assert.equal(hint(), null, `the first turn ${runStatus} after some text`);
  }
  await show(firstTurn, { status: "running" });
  assert.equal(hint(), null, "while a turn runs");
  window.matchMedia = ((query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  assert.equal(onPhone(window), true);
  await show(firstTurn);
  assert.equal(hint(), null, "already on a phone");
});
