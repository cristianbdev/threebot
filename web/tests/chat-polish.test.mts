import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};
const window = domWindow(new Window({ url: "http://chat-polish.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "localStorage",
  "location",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "chat-polish-test-entry",
      resolveId: (id) => (id.endsWith("virtual:chat-polish") ? "\0chat-polish" : undefined),
      load: (id) =>
        id === "\0chat-polish"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export { Chat } from ${JSON.stringify(`${src}components/Chat.tsx`)};
            export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
            export { SettingsDialog } from ${JSON.stringify(`${src}components/SettingsDialog.tsx`)};
            export { PlanMessage } from ${JSON.stringify(`${src}components/PlanMessage.tsx`)};
            export { buildEntries } from ${JSON.stringify(`${src}lib/transcript.ts`)};
            export {
              activeFooterTodoPlan,
              decodePlan,
              decodeWorkProjection,
              isPlanComplete,
              isPlanStepDone,
              latestPlanSnapshot,
              reduceWorkEvent,
              runtimeWork,
            } from ${JSON.stringify(`${src}lib/runtimeApi.ts`)};
            export { useApp } from ${JSON.stringify(`${src}store.ts`)};
            export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:chat-polish",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "threebot-chat-polish-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  Chat,
  Details,
  SettingsDialog,
  PlanMessage,
  buildEntries,
  activeFooterTodoPlan,
  decodePlan,
  decodeWorkProjection,
  isPlanComplete,
  isPlanStepDone,
  reduceWorkEvent,
  useApp,
  t3,
} = await import(pathToFileURL(file).href);

after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let streams: Array<{ tag: string; payload: any; callback: (v: unknown) => void }>;
let prDetailByNumber: Record<number, Record<string, unknown>>;
let prChecksByNumber: Record<number, { checks: Array<{ name: string; status: string }> }>;
let serverSettings: Record<string, unknown>;
let originalFetch: typeof fetch;
let originalCall: any;
let originalStream: any;
let originalReconnect: any;

const STAMP = "2026-12-10T10:00:00.000Z";
const STAMP2 = "2026-12-10T10:05:00.000Z";

function makeBot(slug = "maintainer", name = "Threebot Maintainer", threadId = "thread-main") {
  return {
    slug,
    name,
    label: "Maintains threebot",
    shape: "blob",
    color: "teal",
    workspaceRoot: "/repo/threebot",
    projectId: "proj-1",
    mainThreadId: threadId,
    section: null,
    pinned: false,
    hidden: false,
    primary: slug === "maintainer",
    notifications: true,
    createdAt: STAMP,
  };
}

function makeShell(id: string, status = "completed") {
  return {
    id,
    projectId: "proj-1",
    title: "Main thread",
    status,
    activeRunId: status === "running" ? "run-active" : null,
    latestRunId: status === "running" ? "run-active" : "run-1",
    modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
    runtimeMode: "auto",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: STAMP,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    archivedAt: null,
    lastVisitedAt: STAMP,
    createdAt: STAMP,
    updatedAt: STAMP,
  };
}

beforeEach(() => {
  streams = [];
  prDetailByNumber = {};
  prChecksByNumber = {};
  serverSettings = {
    userName: "Roka",
    theme: "dark",
    palette: "amoled",
    accent: "bot",
    timezone: "",
    autoReview: true,
    chatPermissions: true,
    rules: { alwaysAsk: [], allowWithoutAsking: [] },
    sections: [],
    defaultModel: null,
    beta: { projects: false },
    showToolActivity: false,
  };
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u === "/api/settings") {
      if (init?.method === "PUT" && typeof init.body === "string") {
        serverSettings = { ...serverSettings, ...JSON.parse(init.body) };
      }
      return Response.json(serverSettings);
    }
    if (u.startsWith("/api/usage/bots")) return Response.json({ rows: [] });
    if (u.startsWith("/api/dev-servers")) return Response.json({ servers: [] });
    if (u.startsWith("/api/watchdog")) return Response.json({});
    if (u.startsWith("/api/thread-meta")) return Response.json({ reactions: {}, voiceCalls: [] });
    if (u.startsWith("/api/routine-alerts")) return Response.json({ alerts: {} });
    if (u.startsWith("/api/audit")) return Response.json({ entries: [] });
    if (u.includes("/memory/pending")) return Response.json({ proposals: [] });
    return Response.json({});
  }) as typeof fetch;

  originalCall = t3.call;
  originalStream = t3.stream;
  originalReconnect = t3.onReconnect;
  t3.call = async (tag: string, payload: any) => {
    if (tag === "pullRequests.detail") return prDetailByNumber[payload.number] ?? { state: "open", title: `PR #${payload.number}` };
    if (tag === "pullRequests.checks") return prChecksByNumber[payload.number] ?? { checks: [] };
    if (tag === "orchestration.getThreadProjection") {
      return { thread: { id: payload.threadId, projectId: "proj-1", pullRequests: [] }, runs: [], messages: [], plans: [], turnItems: [], checkpoints: [], providerThreads: [], subagents: [] };
    }
    return {};
  };
  t3.stream = (tag: string, payload: any, callback: (v: unknown) => void) => {
    streams.push({ tag, payload, callback });
    return { cancel() {}, done: new Promise(() => {}), live: () => true };
  };
  t3.onReconnect = () => () => {};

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
});

const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

test("1. ToolCallGroup is hidden by default in Bot chat, shown when Show tool activity in chat is toggled on, and Bot-to-Bot pills stay visible", async () => {
  const bot = makeBot("alpha", "Alpha", "thread-tools-1");
  const peer = makeBot("maintainer", "threebot maintainer", "thread-peer-1");
  const shell = makeShell(bot.mainThreadId);
  const items = {
    u1: { id: "u1", threadId: bot.mainThreadId, runId: "r1", ordinal: 1, status: "completed", title: null, type: "user_message", messageId: "m1", text: "Check the repo", startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [] },
    cmd1: { id: "cmd1", threadId: bot.mainThreadId, runId: "r1", ordinal: 2, status: "completed", title: null, type: "command_execution", input: "git status", output: "clean", startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null },
    read1: { id: "read1", threadId: bot.mainThreadId, runId: "r1", ordinal: 3, status: "completed", title: null, type: "dynamic_tool", toolName: "read_file", input: { path: "/repo/threebot/README.md" }, startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null },
    peerMsg: { id: "peerMsg", threadId: bot.mainThreadId, runId: "r1", ordinal: 4, status: "completed", title: null, type: "user_message", messageId: "m-peer", text: "Status update", senderThreadId: peer.mainThreadId, createdBy: "agent", startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [] },
    a1: { id: "a1", threadId: bot.mainThreadId, runId: "r1", ordinal: 5, status: "completed", title: null, type: "assistant_message", text: "All clean.", startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [] },
  };

  useApp.setState({
    bots: { alpha: bot, maintainer: peer },
    historicalBots: {},
    threads: { [bot.mainThreadId]: shell, [peer.mainThreadId]: makeShell(peer.mainThreadId) },
    threadData: { [bot.mainThreadId]: { loaded: true, items, subagents: {}, runs: {}, requests: {} } },
    tasks: [],
    settings: serverSettings as any,
    settingsPane: "appearance",
    offline: false,
    providers: [],
  });

  // Default: ToolCallGroup is hidden, Bot-to-Bot pill stays visible.
  await act(async () => root.render(h(Chat, { bot, threadId: bot.mainThreadId })));
  assert.equal(host.querySelectorAll(".tool-call-group").length, 0, "ToolCallGroup must be hidden by default");
  assert.match(host.textContent ?? "", /1 message with threebot maintainer/, "Bot-to-Bot pill stays visible");
  assert.match(host.textContent ?? "", /All clean\./);

  // Toggle "Show tool activity in chat" ON via Settings → Appearance.
  await act(async () => root.render(h("div", null, h(Chat, { bot, threadId: bot.mainThreadId }), h(SettingsDialog))));
  const toggle = document.querySelector<HTMLButtonElement>('[aria-label="Show tool activity in chat"]');
  assert.ok(toggle, "Settings → Appearance exposes Show tool activity in chat toggle");
  assert.equal(toggle.getAttribute("aria-checked"), "false", "toggle defaults to false");

  await act(async () => toggle.click());
  await settle();
  assert.equal(serverSettings.showToolActivity, true, "toggling persists showToolActivity: true via /api/settings");
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.equal(host.querySelectorAll(".tool-call-group").length, 1, "ToolCallGroup appears once toggled on");
  assert.match(host.textContent ?? "", /1 message with threebot maintainer/, "Bot-to-Bot pill still visible");

  // Toggle back OFF: ToolCallGroup hides again while Bot-to-Bot pill remains.
  await act(async () => toggle.click());
  await settle();
  assert.equal(serverSettings.showToolActivity, false);
  assert.equal(host.querySelectorAll(".tool-call-group").length, 0, "ToolCallGroup hides again when toggled off");
  assert.match(host.textContent ?? "", /1 message with threebot maintainer/);
});

test("2. Plan checklist always uses latest snapshot, auto-hides when all steps are done/skipped, and clears on a new user turn", async () => {
  // 2a. decodeWorkProjection picks the LATEST todo_list turn item (not stale earlier 3/5 snapshot).
  const proj = decodeWorkProjection({
    thread: { id: "t-plan", projectId: "proj-1", pullRequests: [] },
    runs: [{ id: "r1", status: "running", ordinal: 1, userMessageId: "m1" }],
    messages: [{ id: "m1", role: "user", text: "Ship it" }],
    plans: [{ id: "p1", kind: "todo_list", status: "active", detailInTurnItem: true, runId: "r1", steps: [] }],
    turnItems: [
      {
        id: "ti-1",
        type: "todo_list",
        planId: "p1",
        runId: "r1",
        ordinal: 2,
        status: "active",
        steps: [
          { id: "1", text: "Step 1", status: "done" },
          { id: "2", text: "Step 2", status: "pending" },
        ],
      },
      {
        id: "ti-2",
        type: "todo_list",
        planId: "p1",
        runId: "r1",
        ordinal: 5,
        status: "active",
        steps: [
          { id: "1", text: "Step 1", status: "done" },
          { id: "2", text: "Step 2", status: "done" },
        ],
      },
    ],
    checkpoints: [],
    providerThreads: [],
    subagents: [],
  });
  assert.equal(isPlanStepDone("done"), true);
  assert.equal(isPlanStepDone("completed"), true);
  assert.equal(isPlanComplete(proj.plans[0]), true, "latest snapshot with all steps done is complete");
  assert.equal(activeFooterTodoPlan(proj), null, "completed checklist auto-hides from footer");

  // 2b. Skipped + done steps with no pending/in_progress also auto-hide in PlanMessage.
  const allDonePlan = decodePlan({
    id: "p-done",
    kind: "todo_list",
    status: "active",
    steps: [
      { id: "1", text: "One", status: "done" },
      { id: "2", text: "Two", status: "completed" },
      { id: "3", text: "Three", status: "skipped" },
    ],
  });
  await act(async () => root.render(h(PlanMessage, { plan: allDonePlan })));
  assert.equal(host.textContent, "", "PlanMessage auto-hides once every step is done/completed/skipped");

  // 2c. Live stream: incomplete plan shows in Chat footer, updates to latest, auto-hides when done,
  // and clears immediately when a new user message starts a new turn without a fresh plan.
  const bot = makeBot("planner", "Planner", "thread-plan-live");
  useApp.setState({
    bots: { planner: bot },
    historicalBots: {},
    threads: { [bot.mainThreadId]: makeShell(bot.mainThreadId) },
    threadData: { [bot.mainThreadId]: { loaded: true, items: {}, subagents: {}, runs: {}, requests: {} } },
    tasks: [],
    settings: serverSettings as any,
    offline: false,
    providers: [],
  });

  await act(async () => root.render(h(Chat, { bot, threadId: bot.mainThreadId })));
  const stream = streams.find((s) => s.payload?.threadId === bot.mainThreadId);
  assert.ok(stream, "thread stream opened");

  // Turn 1 emits a 1/2 plan.
  await act(async () => {
    stream.callback({
      kind: "snapshot",
      projection: {
        thread: { id: bot.mainThreadId, projectId: "proj-1", pullRequests: [] },
        runs: [{ id: "r1", status: "completed", ordinal: 1, userMessageId: "m1" }],
        messages: [{ id: "m1", role: "user", text: "First task" }],
        plans: [
          {
            id: "plan-1",
            kind: "todo_list",
            status: "active",
            runId: "r1",
            steps: [
              { id: "1", text: "Audit files", status: "done" },
              { id: "2", text: "Apply patch", status: "in_progress" },
            ],
          },
        ],
        turnItems: [],
        checkpoints: [],
        providerThreads: [],
        subagents: [],
      },
    });
  });
  assert.match(host.textContent ?? "", /Audit files/);
  assert.match(host.textContent ?? "", /Apply patch/);

  // New user message starts Turn 2 without a fresh plan update -> stale checklist clears!
  await act(async () => {
    stream.callback({
      kind: "event",
      event: {
        type: "message.updated",
        payload: { id: "m2", role: "user", text: "Unrelated question", attachments: [] },
      },
    });
  });
  assert.doesNotMatch(host.textContent ?? "", /Apply patch/, "stale checklist clears on new user message");

  // Turn 2 emits a fresh plan -> shows up; then marks all steps done -> auto-hides!
  await act(async () => {
    stream.callback({
      kind: "event",
      event: {
        type: "run.created",
        payload: { id: "r2", status: "running", ordinal: 2, userMessageId: "m2" },
      },
    });
    stream.callback({
      kind: "event",
      event: {
        type: "plan.updated",
        payload: {
          id: "plan-2",
          kind: "todo_list",
          status: "active",
          runId: "r2",
          steps: [
            { id: "1", text: "Fresh step", status: "in_progress" },
          ],
        },
      },
    });
  });
  assert.match(host.textContent ?? "", /Fresh step/, "fresh plan in new turn appears");

  await act(async () => {
    stream.callback({
      kind: "event",
      event: {
        type: "plan.updated",
        payload: {
          id: "plan-2",
          kind: "todo_list",
          status: "active",
          runId: "r2",
          steps: [
            { id: "1", text: "Fresh step", status: "done" },
          ],
        },
      },
    });
  });
  assert.doesNotMatch(host.textContent ?? "", /Fresh step/, "checklist auto-hides once all steps are done");

  // 2d. Transcript deduplicates multiple todo_list items for the same plan, drops earlier-turn todo_list
  // after a later user message, and keeps a continued checklist that reuses the same planId in the new turn.
  const entries = buildEntries(
    [
      { id: "u1", threadId: "t", runId: "r1", ordinal: 1, status: "completed", title: null, type: "user_message", messageId: "m1", text: "Turn 1", startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null, attachments: [] },
      { id: "t1", threadId: "t", runId: "r1", ordinal: 2, status: "active", title: null, type: "todo_list", planId: "p-stale", steps: [{ id: "1", text: "Old 1/2", status: "pending" }], startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null },
      { id: "t-reuse-old", threadId: "t", runId: "r1", ordinal: 3, status: "active", title: null, type: "todo_list", planId: "p-shared", steps: [{ id: "1", text: "Shared old", status: "pending" }], startedAt: STAMP, completedAt: STAMP, updatedAt: STAMP, parentItemId: null },
      { id: "u2", threadId: "t", runId: "r2", ordinal: 4, status: "completed", title: null, type: "user_message", messageId: "m2", text: "Turn 2", startedAt: STAMP2, completedAt: STAMP2, updatedAt: STAMP2, parentItemId: null, attachments: [] },
      { id: "t-reuse-mid", threadId: "t", runId: "r2", ordinal: 5, status: "active", title: null, type: "todo_list", planId: "p-shared", steps: [{ id: "1", text: "Shared mid", status: "in_progress" }], startedAt: STAMP2, completedAt: STAMP2, updatedAt: STAMP2, parentItemId: null },
      { id: "t-reuse-new", threadId: "t", runId: "r2", ordinal: 6, status: "active", title: null, type: "todo_list", planId: "p-shared", steps: [{ id: "1", text: "Shared latest", status: "in_progress" }], startedAt: STAMP2, completedAt: STAMP2, updatedAt: STAMP2, parentItemId: null },
    ],
    { bot, botsByThread: new Map(), tasks: [], requests: {} },
  );
  const planEntries = entries.filter((e: { kind: string }) => e.kind === "plan");
  assert.equal(planEntries.length, 1, "stale plan drops while continued same-planId checklist stays visible at latest position");
  assert.equal(planEntries[0].item.steps[0].text, "Shared latest");

  // Sanity check reduceWorkEvent turn bump does not break snapshot identity on unrelated updates.
  const base = decodeWorkProjection({
    thread: { id: "t-id", projectId: "proj-1", pullRequests: [] },
    runs: [{ id: "r1", status: "completed", ordinal: 1, userMessageId: "m1" }],
    messages: [{ id: "m1", role: "user", text: "Hi" }],
    plans: [],
    turnItems: [],
    checkpoints: [],
    providerThreads: [],
    subagents: [],
  });
  assert.equal(reduceWorkEvent(base, { type: "turn-item.updated", payload: { type: "assistant_message", text: "hi" } }), base);
});

test("3. Old linked PR pills do not stick above Making progress in Chat, while Details shows clickable linked PRs", async () => {
  const bot = makeBot("prbot", "PR Bot", "thread-prs-1");
  const shell = makeShell(bot.mainThreadId, "running");
  prDetailByNumber[178] = { title: "Polish chat UI", state: "open", isDraft: false };
  prChecksByNumber[178] = { checks: [{ name: "ci", status: "success" }] };
  prDetailByNumber[120] = { title: "Earlier merged fix", state: "merged", isDraft: false };
  prChecksByNumber[120] = { checks: [] };

  useApp.setState({
    bots: { prbot: bot },
    historicalBots: {},
    threads: { [bot.mainThreadId]: shell },
    threadData: {
      [bot.mainThreadId]: {
        loaded: true,
        items: {},
        subagents: {},
        runs: { "run-active": { id: "run-active", ordinal: 2, status: "running", requestedAt: STAMP2, startedAt: STAMP2, completedAt: null, modelSelection: shell.modelSelection } },
        requests: {},
      },
    },
    tasks: [],
    settings: serverSettings as any,
    detailsTab: "details",
    offline: false,
    providers: [],
  });

  await act(async () =>
    root.render(
      h(
        "div",
        null,
        h("div", { id: "chat-pane" }, h(Chat, { bot, threadId: bot.mainThreadId })),
        h("div", { id: "details-pane" }, h(Details, { bot, threadId: bot.mainThreadId })),
      ),
    ),
  );

  const stream = streams.find((s) => s.payload?.threadId === bot.mainThreadId);
  assert.ok(stream);
  await act(async () => {
    stream.callback({
      kind: "snapshot",
      projection: {
        thread: {
          id: bot.mainThreadId,
          projectId: "proj-1",
          pullRequests: [
            { host: "github.com", repository: "swk-tools/threebot", number: 120, url: "https://github.com/swk-tools/threebot/pull/120", source: "manual", snapshot: { state: "merged", title: "Earlier merged fix" }, watch: null },
            { host: "github.com", repository: "swk-tools/threebot", number: 178, url: "https://github.com/swk-tools/threebot/pull/178", source: "manual", snapshot: { state: "open", title: "Polish chat UI", checksState: "passing" }, watch: null },
          ],
        },
        runs: [{ id: "run-active", status: "running", ordinal: 2, userMessageId: "m2" }],
        messages: [{ id: "m1", role: "user", text: "Turn 1" }, { id: "m2", role: "user", text: "Unrelated Turn 2" }],
        plans: [],
        turnItems: [],
        checkpoints: [],
        providerThreads: [],
        subagents: [],
      },
    });
  });
  await settle();

  const chatPane = document.getElementById("chat-pane")!;
  const detailsPane = document.getElementById("details-pane")!;

  // Chat pane must NOT glue PR #178 pill above the live working indicator.
  assert.equal(chatPane.querySelector('a[href*="pull/178"]'), null, "old PR pill is not glued in Bot chat footer");
  assert.doesNotMatch(chatPane.textContent ?? "", /PR #178/);

  // Details pane shows linked PRs cleanly with one-click links, open PR first.
  const prLinks = [...detailsPane.querySelectorAll<HTMLAnchorElement>(".details-pull-requests a")];
  assert.equal(prLinks.length, 2, "Details lists linked PRs");
  assert.equal(prLinks[0].href, "https://github.com/swk-tools/threebot/pull/178");
  assert.equal(prLinks[0].dataset.prState, "open");
  assert.match(prLinks[0].textContent ?? "", /PR #178 · Open · Checks passing/);
  assert.match(prLinks[0].textContent ?? "", /Polish chat UI/);
  assert.equal(prLinks[1].href, "https://github.com/swk-tools/threebot/pull/120");
  assert.equal(prLinks[1].dataset.prState, "merged");
});
