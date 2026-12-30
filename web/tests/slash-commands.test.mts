import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: any[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as any;

const window = domWindow(new Window({ url: "http://slash.test", width: 800, height: 600 }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "CompositionEvent",
  "KeyboardEvent",
  "MouseEvent",
  "ResizeObserver",
  "IntersectionObserver",
  "localStorage",
  "location",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (window as any)[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "slash-command-tests",
      enforce: "pre",
      resolveId: (id) => (id.endsWith("virtual:slash-command-tests") ? "\0slash-command-tests" : undefined),
      load: (id) =>
        id === "\0slash-command-tests"
          ? `
export { createElement, act } from 'react';
export { createRoot } from 'react-dom/client';
export * from ${JSON.stringify(src + "lib/slashCommands.ts")};
export { SlashCommandMenu } from ${JSON.stringify(src + "components/SlashCommandMenu.tsx")};
export { ChatComposer } from ${JSON.stringify(src + "components/ChatComposer.tsx")};
export { useApp } from ${JSON.stringify(src + "store.ts")};
export { t3, environmentT3 } from ${JSON.stringify(src + "lib/t3.ts")};
export { runtimeWork } from ${JSON.stringify(src + "lib/runtimeApi.ts")};
export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:slash-command-tests", write: false, rollupOptions: { output: { codeSplitting: false } } },
});

const dir = await mkdtemp(join(tmpdir(), "slash-command-tests-"));
const filename = join(dir, "entry.mjs");
await writeFile(filename, entryChunk(bundle).code);

const {
  createElement: h,
  act,
  createRoot,
  activeSlashQuery,
  applySlashCommand,
  isGoalSupportedDriver,
  previewSlashMenuOpen,
  resolveGoalSupport,
  resolveSlashMenu,
  SlashCommandMenu,
  ChatComposer,
  useApp,
  t3,
  environmentT3,
  runtimeWork,
  I18nProvider,
} = await import(pathToFileURL(filename).href);

let host: HTMLElement;
let root: any;
let serial = 0;

beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});
after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const baseCtx = {
  freshOn: true,
  sideChatsOn: true,
  embedded: false,
  hasAttachments: false,
  driver: "codex",
  goal: null,
  goalDriver: null,
};

test("activeSlashQuery detects start-of-draft commands, mid-word carets, trailing text, and ignores paths/prose", () => {
  assert.deepEqual(activeSlashQuery("/", 1), {
    start: 0,
    end: 1,
    query: "",
    explicitGoal: false,
    goalSubquery: null,
    hasTrailingText: false,
  });
  assert.deepEqual(activeSlashQuery("  /Go", 5), {
    start: 2,
    end: 5,
    query: "go",
    explicitGoal: false,
    goalSubquery: null,
    hasTrailingText: false,
  });
  // Mid-word caret (/go|al) extends end to the end of the word token.
  assert.deepEqual(activeSlashQuery("/goal", 3), {
    start: 0,
    end: 5,
    query: "goal",
    explicitGoal: true,
    goalSubquery: null,
    hasTrailingText: false,
  });
  assert.deepEqual(activeSlashQuery("/ hola", 1), {
    start: 0,
    end: 1,
    query: "",
    explicitGoal: false,
    goalSubquery: null,
    hasTrailingText: true,
  });
  assert.deepEqual(activeSlashQuery("/goal pa", 8), {
    start: 0,
    end: 8,
    query: "goal pa",
    explicitGoal: true,
    goalSubquery: "pa",
    hasTrailingText: false,
  });
  // Mid-word caret inside a non-subcommand word (/goal c|leanup) must NOT offer /goal clear.
  assert.equal(activeSlashQuery("/goal cleanup", 7), null);
  assert.equal(activeSlashQuery("/goal cleanup", 6), null);
  assert.deepEqual(activeSlashQuery("/goal clear", 7), {
    start: 0,
    end: 11,
    query: "goal clear",
    explicitGoal: true,
    goalSubquery: "clear",
    hasTrailingText: false,
  });
  // Paths and multi-line text must never trigger the slash menu.
  assert.equal(activeSlashQuery("/home/user", 10), null);
  assert.equal(activeSlashQuery("/home/user", 3), null);
  assert.equal(activeSlashQuery("/etc/hosts", 10), null);
  assert.equal(activeSlashQuery("hello\n/goal", 11), null);
  // Completed non-goal commands with trailing space and multi-word goal objectives close the menu.
  assert.equal(activeSlashQuery("/side check this", 16), null);
  assert.equal(activeSlashQuery("/btw check this", 15), null);
  assert.equal(activeSlashQuery("/clear ", 7), null);
  assert.equal(activeSlashQuery("/goal Audit the folder", 22), null);
});

test("resolveSlashMenu adapts to drivers, capabilities, /btw alias, trailing text, embedded mode, attachments, and goal subcommands", () => {
  assert.equal(isGoalSupportedDriver("codex"), true);
  assert.equal(isGoalSupportedDriver("claudeAgent"), true);
  assert.equal(isGoalSupportedDriver("pi"), false);
  assert.equal(isGoalSupportedDriver(null), false);

  assert.equal(resolveGoalSupport({ driver: "codex" }), "supported");
  assert.equal(resolveGoalSupport({ driver: "claudeAgent" }), "supported");
  assert.equal(resolveGoalSupport({ driver: "opencode", version: "2.2.5" }), "supported");
  assert.equal(resolveGoalSupport({ driver: "opencode", version: "2.3.1" }), "supported");
  assert.equal(resolveGoalSupport({ driver: "opencode", version: "2.2.4" }), "unsupported");
  assert.equal(resolveGoalSupport({ driver: "opencode", version: null }), "unknown");
  assert.equal(resolveGoalSupport({ driver: "antigravity", slashCommands: [{ name: "goal" }] }), "supported");
  assert.equal(resolveGoalSupport({ driver: "antigravity", slashCommands: [{ name: "compact" }] }), "unsupported");
  assert.equal(resolveGoalSupport({ driver: "antigravity", slashCommands: [] }), "unknown");
  assert.equal(resolveGoalSupport({ driver: "pi" }), "unsupported");
  assert.equal(resolveGoalSupport(null), "unknown");

  // OpenCode with unknown version hides /goal in "/" and shows availability-unknown on explicit "/goal".
  const unknownOpenCode = resolveSlashMenu(activeSlashQuery("/goal", 5), {
    ...baseCtx,
    driver: "opencode",
    goalSupport: resolveGoalSupport({ driver: "opencode", version: null }),
  });
  assert.deepEqual(unknownOpenCode.commands, []);
  assert.equal(unknownOpenCode.noticeKey, "chat.composer.slash.goalAvailabilityUnknown");

  // Old OpenCode (< 2.2.5) shows goalUnsupported on explicit "/goal".
  const oldOpenCode = resolveSlashMenu(activeSlashQuery("/goal", 5), {
    ...baseCtx,
    driver: "opencode",
    goalSupport: resolveGoalSupport({ driver: "opencode", version: "2.2.4" }),
  });
  assert.deepEqual(oldOpenCode.commands, []);
  assert.equal(oldOpenCode.noticeKey, "chat.composer.slash.goalUnsupported");

  const full = resolveSlashMenu(activeSlashQuery("/", 1), baseCtx);
  assert.deepEqual(full.commands.map((c: any) => c.id), ["clear", "side", "goal"]);
  assert.equal(full.disabledNoticeKey, null);
  assert.equal(full.noticeKey, null);

  // /btw matches /side.
  const btw = resolveSlashMenu(activeSlashQuery("/bt", 3), baseCtx);
  assert.deepEqual(btw.commands.map((c: any) => c.id), ["side"]);

  // Trailing text hides /clear (takes no arguments) while keeping /side and /goal.
  const withTrailing = resolveSlashMenu(activeSlashQuery("/ hola", 1), baseCtx);
  assert.deepEqual(withTrailing.commands.map((c: any) => c.id), ["side", "goal"]);

  // Pi hides /goal in general "/" list, but shows a contextual notice on explicit "/goal".
  const piGeneral = resolveSlashMenu(activeSlashQuery("/", 1), { ...baseCtx, driver: "pi" });
  assert.deepEqual(piGeneral.commands.map((c: any) => c.id), ["clear", "side"]);
  const piGoal = resolveSlashMenu(activeSlashQuery("/goal", 5), { ...baseCtx, driver: "pi" });
  assert.deepEqual(piGoal.commands, []);
  assert.equal(piGoal.noticeKey, "chat.composer.slash.goalUnsupported");

  // Unknown driver shows availability-unknown notice.
  const unknownGoal = resolveSlashMenu(activeSlashQuery("/goal", 5), { ...baseCtx, driver: null });
  assert.equal(unknownGoal.noticeKey, "chat.composer.slash.goalAvailabilityUnknown");
  const loadingGoal = resolveSlashMenu(activeSlashQuery("/goal", 5), { ...baseCtx, driver: null, goalSupport: "loading" });
  assert.deepEqual(loadingGoal, { commands: [], disabledNoticeKey: null, noticeKey: null }, "nothing is claimed before the machine answers");

  // Embedded mode omits /side.
  const embedded = resolveSlashMenu(activeSlashQuery("/", 1), { ...baseCtx, embedded: true });
  assert.deepEqual(embedded.commands.map((c: any) => c.id), ["clear", "goal"]);

  // Attachments disable commands and expose a single shared notice key.
  const withAtts = resolveSlashMenu(activeSlashQuery("/", 1), { ...baseCtx, hasAttachments: true });
  assert.equal(withAtts.disabledNoticeKey, "chat.composer.slash.noAttachments");
  for (const cmd of withAtts.commands) assert.equal(cmd.disabled, true);

  // Goal subcommands derive from goalControls (including OpenCode 2.2.5+ standalone).
  const activeGoal = { objective: "Keep tests green", status: "active", tokensUsed: null, tokenBudget: null, timeUsedSeconds: null };
  const sub = resolveSlashMenu(activeSlashQuery("/goal ", 6), { ...baseCtx, goal: activeGoal, goalDriver: "codex" });
  assert.deepEqual(sub.commands.map((c: any) => c.id), ["goal-pause", "goal-clear"]);
  const opencodeCtx = {
    ...baseCtx,
    driver: "opencode",
    goalSupport: resolveGoalSupport({ driver: "opencode", version: "2.2.5" }),
  };
  const ocActive = resolveSlashMenu(activeSlashQuery("/goal ", 6), { ...opencodeCtx, goal: activeGoal, goalDriver: "opencode" });
  assert.deepEqual(ocActive.commands.map((c: any) => c.id), ["goal-pause", "goal-clear"]);
  const ocPaused = resolveSlashMenu(activeSlashQuery("/goal ", 6), { ...opencodeCtx, goal: { ...activeGoal, status: "paused" }, goalDriver: "opencode" });
  assert.deepEqual(ocPaused.commands.map((c: any) => c.id), ["goal-resume", "goal-clear"]);
  const ocComplete = resolveSlashMenu(activeSlashQuery("/goal ", 6), { ...opencodeCtx, goal: { ...activeGoal, status: "complete" }, goalDriver: "opencode" });
  assert.deepEqual(ocComplete.commands.map((c: any) => c.id), ["goal-clear"]);

  // Without an active goal, "/goal " shows a brief objective hint.
  const hint = resolveSlashMenu(activeSlashQuery("/goal ", 6), baseCtx);
  assert.equal(hint.noticeKey, "chat.composer.slash.goalObjectiveHint");

  // Unknown harness commands (e.g. /compact) stay quiet instead of claiming no matches.
  const unknownCmd = resolveSlashMenu(activeSlashQuery("/compact", 8), baseCtx);
  assert.deepEqual(unknownCmd.commands, []);
  assert.equal(unknownCmd.noticeKey, null);
});

test("applySlashCommand replaces full token cleanly without doubling spaces", () => {
  const mid = activeSlashQuery("/goal", 3);
  const goalCmd = resolveSlashMenu(mid, baseCtx).commands[0];
  assert.deepEqual(applySlashCommand("/goal", mid, goalCmd), { text: "/goal ", caret: 6 });

  const trailing = activeSlashQuery("/ hola", 1);
  const sideCmd = resolveSlashMenu(trailing, baseCtx).commands[0];
  assert.deepEqual(applySlashCommand("/ hola", trailing, sideCmd), { text: "/side hola", caret: 6 });

  // A caret inside a longer word is the user's own text or T3's command: no menu, so Enter sends it as typed.
  for (const [text, caret] of [["/hola mundo", 1], ["/status", 2], ["/compact", 1], ["/srv", 2], ["/sidex", 5]] as const) {
    assert.equal(activeSlashQuery(text, caret), null, `${text} at ${caret}`);
  }
  assert.equal(activeSlashQuery("/side", 2)?.end, 5, "a caret inside a command still replaces the whole word");

  // previewSlashMenuOpen refuses to mutate drafts when no command/notice can open.
  const clearOnlyCtx = { ...baseCtx, sideChatsOn: false, driver: "pi", goalSupport: "unsupported" as const };
  assert.deepEqual(previewSlashMenuOpen("", clearOnlyCtx), { nextText: "/", caret: 1 });
  assert.equal(previewSlashMenuOpen("hello", clearOnlyCtx), null);
  assert.deepEqual(previewSlashMenuOpen("hello", baseCtx), { nextText: "/ hello", caret: 1 });
  assert.equal(previewSlashMenuOpen("hello", { ...baseCtx, hasAttachments: true }), null, "every command is off, so the draft stays as it is");
  assert.equal(previewSlashMenuOpen("", { ...baseCtx, hasAttachments: true }), null, "a lone slash would go out with the attachment");
  assert.equal(previewSlashMenuOpen("/home/user", baseCtx), null);
  assert.equal(previewSlashMenuOpen("/side hello", baseCtx), null);
  assert.equal(previewSlashMenuOpen("/goal audit", baseCtx), null);
  assert.deepEqual(previewSlashMenuOpen("/go", baseCtx), { nextText: "/go", caret: 3 });
});

test("SlashCommandMenu renders listbox options, shared disabled banner, and standalone status notice", async () => {
  const picked: string[] = [];
  const res = resolveSlashMenu(activeSlashQuery("/", 1), baseCtx);
  await act(async () => {
    root.render(
      h(SlashCommandMenu, {
        id: "slash-list",
        commands: res.commands,
        disabledNoticeKey: res.disabledNoticeKey,
        noticeKey: res.noticeKey,
        activeIndex: 1,
        onPick: (cmd: any) => picked.push(cmd.id),
      }),
    );
  });
  const listbox = host.querySelector('[role="listbox"]');
  assert.ok(listbox);
  const options = [...host.querySelectorAll('[role="option"]')];
  assert.equal(options.length, 3);
  assert.equal(options[1].getAttribute("id"), "slash-list-opt-1");
  assert.equal(options[1].getAttribute("aria-selected"), "true");

  // mousedown preserves textarea focus without picking; click activates (works for mouse and assistive tech).
  await act(async () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options[2].dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
  });
  assert.deepEqual(picked, []);
  await act(async () => {
    options[2].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(picked, ["goal"]);

  // Disabled state renders one shared status banner above options.
  const disabledRes = resolveSlashMenu(activeSlashQuery("/", 1), { ...baseCtx, hasAttachments: true });
  await act(async () => {
    root.render(
      h(SlashCommandMenu, {
        id: "slash-list",
        commands: disabledRes.commands,
        disabledNoticeKey: disabledRes.disabledNoticeKey,
        noticeKey: disabledRes.noticeKey,
        activeIndex: -1,
        onPick: (cmd: any) => picked.push(cmd.id),
      }),
    );
  });
  assert.equal(host.querySelectorAll('[role="status"]').length, 1);
  assert.equal(host.querySelector('[role="option"]')?.getAttribute("aria-disabled"), "true");

  // Notice-only state renders standalone role="status" outside any listbox.
  const piRes = resolveSlashMenu(activeSlashQuery("/goal", 5), { ...baseCtx, driver: "pi" });
  await act(async () => {
    root.render(
      h(
        I18nProvider,
        { initialLocale: "es", persist: false, syncDocument: false },
        h(SlashCommandMenu, {
          id: "slash-list",
          commands: piRes.commands,
          disabledNoticeKey: null,
          noticeKey: piRes.noticeKey,
          activeIndex: -1,
          onPick: () => {},
        }),
      ),
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  assert.equal(host.querySelector('[role="listbox"]'), null);
  assert.match(host.querySelector('[role="status"]')?.textContent ?? "", /Este harness no admite objetivos\./);
});

test("ChatComposer integrates slash menu keyboard, selectionchange dismissal, IME, Tab/Escape, and Commands action", async () => {
  const id = ++serial;
  const bot = { slug: `slash-bot-${id}`, name: "SlashBot", mainThreadId: `thread-slash-${id}`, color: "teal", shape: "sphere", projectId: null };
  const dispatches: any[] = [];
  t3.call = async (method: string, payload: any) => {
    dispatches.push({ method, payload });
    return {};
  };
  useApp.setState({
    bots: { [bot.slug]: bot },
    threads: {
      [bot.mainThreadId]: {
        id: bot.mainThreadId,
        status: "idle",
        lineage: { parentThreadId: null, relationshipToParent: null },
        modelSelection: { instanceId: "codex-1", model: "gpt-6" },
      },
    },
    providers: [{ instanceId: "codex-1", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [] }],
    runtimeFeatures: { sideChats: true, freshContext: true },
  });

  await act(async () => {
    root.render(
      h(ChatComposer, {
        bot,
        threadId: bot.mainThreadId,
        working: false,
        embedded: false,
        offline: false,
        inVoiceChat: false,
        onVoiceChat: () => {},
      }),
    );
  });

  const ta = () => host.querySelector("textarea") as HTMLTextAreaElement;
  const setVal = async (value: string, caret = value.length) => {
    const el = ta();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      el.focus();
      setter.call(el, value);
      el.setSelectionRange(caret, caret);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const key = async (k: string, opts: Record<string, any> = {}) => {
    const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts });
    await act(async () => { ta().dispatchEvent(ev); });
    return ev;
  };

  // 1. Typing "/" opens listbox with ARIA bindings; Tab is NOT hijacked; ArrowDown + Enter inserts "/side " without sending.
  await setVal("/");
  assert.ok(host.querySelector('[role="listbox"]'));
  assert.equal(ta().getAttribute("aria-expanded"), "true");
  const tabEv = await key("Tab");
  assert.equal(tabEv.defaultPrevented, false);
  await key("ArrowDown");
  await key("Enter");
  assert.equal(ta().value, "/side ");
  assert.equal(dispatches.length, 0);

  // 2. Typing "/cl" + Enter inserts "/clear" and stays closed even when onChange/select fires (ARGUS-01).
  await setVal("/cl");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("Enter");
  assert.equal(ta().value, "/clear");
  await act(async () => { ta().dispatchEvent(new Event("select", { bubbles: true })); });
  assert.equal(host.querySelector('[role="listbox"]'), null);

  // 2b. "+ -> Commands" on prose starting with a command word ("clear the cache") preserves it and hides /clear (ARGUS-09).
  await setVal("clear the cache");
  const actionsBtn = host.querySelector('button[aria-label="Composer actions"]') as HTMLButtonElement | null;
  assert.ok(actionsBtn);
  await act(async () => { actionsBtn.click(); });
  const cmdBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Commands");
  assert.ok(cmdBtn);
  await act(async () => { cmdBtn.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  assert.equal(ta().value, "/ clear the cache");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("Enter");
  assert.equal(ta().value, "/side clear the cache");

  // 2c. "+ -> Commands" is hidden when the draft cannot open a slash menu (e.g. a path like /home/user).
  await setVal("/home/user");
  await act(async () => { actionsBtn.click(); });
  assert.equal([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Commands"), undefined);
  await act(async () => { actionsBtn.click(); });

  // 3. Typing complete "/clear" + single Enter executes immediately (ARGUS-03).
  await setVal("");
  await setVal("/clear");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("Enter");
  assert.equal(ta().value, "");

  // 3b. Bare "/goal" + Enter sends immediately unless the user explicitly arrow-navigated the menu.
  dispatches.length = 0;
  await setVal("/goal");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("Enter");
  assert.equal(ta().value, "");
  assert.equal(
    dispatches.filter((d) => d.method === "orchestration.dispatchCommand" && d.payload?.type === "message.dispatch" && d.payload?.text === "/goal").length,
    1,
  );

  // 3c. Bare "/goal" + ArrowDown + Enter explicitly picks "/goal " instead of sending;
  // transitioning from "/goal" to "/goal " resets navigated so a second Enter sends "/goal" instead of picking a subcommand (ARGUS-10).
  dispatches.length = 0;
  await setVal("/goal");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("ArrowDown");
  await key("Enter");
  assert.equal(ta().value, "/goal ");
  assert.equal(dispatches.filter((d) => d.method === "orchestration.dispatchCommand" && d.payload?.type === "message.dispatch").length, 0);
  await key("Enter");
  assert.equal(ta().value, "");
  assert.equal(
    dispatches.filter((d) => d.method === "orchestration.dispatchCommand" && d.payload?.type === "message.dispatch" && d.payload?.text === "/goal").length,
    1,
  );

  // 3d. What was typed goes out on the first Enter: a whole command with the caret inside its text, and words that only start like one.
  for (const [text, caret] of [["/goal fix the bug", 5], ["/status", 2], ["/compact", 1]] as const) {
    dispatches.length = 0;
    await setVal(text, caret);
    await key("Enter");
    assert.equal(ta().value, "", text);
    assert.equal(dispatches.filter((d) => d.payload?.type === "message.dispatch" && d.payload?.text === text).length, 1, text);
  }
  await setVal("/side");
  await key("Enter");
  assert.notEqual(ta().value, "/side ", "/side opens the side chat on the first Enter");
  await setVal("");

  // 3e. With a goal set, "/goal " and "/goal Clear" go out as typed: Enter never turns them into another goal command.
  const work = runtimeWork(bot.mainThreadId);
  const leaveWork = work.subscribe(() => {});
  await act(async () => {
    work.update({
      ...work.getSnapshot(),
      instance: "codex-1",
      activeProviderThreadId: "provider",
      goals: [{ id: "provider", driver: "codex", instance: "codex-1", updatedAt: "", goal: { objective: "Keep tests green", status: "active" } }],
    });
  });
  for (const [text, sent] of [["/goal ", "/goal"], ["/goal Clear", "/goal Clear"]]) {
    dispatches.length = 0;
    await setVal(text);
    assert.ok(host.querySelector('[role="listbox"]'), `${text} offers the goal's controls`);
    await key("Enter");
    assert.equal(ta().value, "", text);
    assert.deepEqual(dispatches.filter((d) => d.payload?.type === "message.dispatch").map((d) => d.payload.text), [sent]);
  }
  await setVal("/goal ");
  await key("ArrowDown");
  await key("Enter");
  assert.equal(ta().value, "/goal clear", "an arrow key still chooses a row");
  leaveWork();

  // 3f. Letter case doesn't cost a second Enter, and Enter inside a word completes that word.
  await setVal("");
  await setVal("/CLEAR");
  await key("Enter");
  assert.equal(ta().value, "");
  await setVal("/go", 1);
  await key("Enter");
  assert.equal(ta().value, "/goal ");

  // 3g. In a draft with more lines, and while selecting, the arrow keys move the caret.
  await setVal("/goal\nmore", 5);
  assert.ok(host.querySelector('[role="listbox"]'));
  assert.equal((await key("ArrowDown")).defaultPrevented, false);
  await setVal("/goal");
  assert.equal((await key("ArrowUp", { shiftKey: true })).defaultPrevented, false);
  assert.equal((await key("ArrowUp", { ctrlKey: true })).defaultPrevented, false);
  await setVal("/goal fix the bug", 2);
  assert.equal((await key("ArrowDown")).defaultPrevented, false, "a whole command with text after it");
  await setVal("/goal");
  assert.equal((await key("ArrowDown")).defaultPrevented, true);
  await setVal("");

  // 4. Escape closes menu without clearing draft.
  await setVal("/go");
  assert.ok(host.querySelector('[role="listbox"]'));
  await key("Escape");
  assert.equal(host.querySelector('[role="listbox"]'), null);
  assert.equal(ta().value, "/go");

  // 5. IME composition filters live and picking replaces the full composed token cleanly (ARGUS-02).
  await setVal("/");
  const el = ta();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    setter.call(el, "/go");
    el.setSelectionRange(3, 3);
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "go" }));
  });
  const opts = [...host.querySelectorAll('[role="option"]')];
  assert.equal(opts.length, 1);
  assert.match(opts[0].textContent ?? "", /\/goal/);
  await act(async () => {
    opts[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  assert.equal(ta().value, "/goal ");
});

test("a linked machine's providers are read only while a command is typed, and nothing is claimed before they arrive", async () => {
  const id = ++serial;
  const threadId = `environment:linked-${id}:thread`;
  const bot = { slug: `slash-linked-${id}`, name: "Linked", mainThreadId: threadId, color: "teal", shape: "sphere", projectId: null };
  const client = environmentT3(`linked-${id}`);
  let answer: (value: unknown) => void = () => {};
  let reads = 0;
  let cancelled = 0;
  client.call = async (method: string) => {
    if (method !== "server.getConfig") return {};
    reads++;
    return new Promise((resolve) => { answer = resolve; });
  };
  client.stream = () => ({ done: new Promise(() => {}), cancel: () => { cancelled++; } });
  useApp.setState({
    bots: { [bot.slug]: bot },
    threads: { [threadId]: { id: threadId, status: "idle", lineage: { parentThreadId: null, relationshipToParent: null }, modelSelection: { instanceId: "remote-codex", model: "gpt-6" } } },
    runtimeFeatures: { sideChats: true, freshContext: true },
  });
  await act(async () => {
    root.render(h(ChatComposer, { bot, threadId, working: false, embedded: false, offline: false, inVoiceChat: false, onVoiceChat: () => {} }));
  });
  const setVal = async (value: string) => {
    const el = host.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => {
      el.focus();
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.setSelectionRange(value.length, value.length);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  await setVal("hello");
  assert.equal(reads, 0, "plain text opens no connection");
  await setVal("/goal");
  assert.equal(reads, 1);
  assert.doesNotMatch(host.textContent ?? "", /unavailable/i);
  await act(async () => {
    answer({ providers: [{ instanceId: "remote-codex", driver: "codex", enabled: true, status: "ready", models: [] }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.match(host.querySelector('[role="listbox"]')?.textContent ?? "", /\/goal/);
  await setVal("");
  assert.equal(cancelled, 1, "leaving the command closes the connection");
});
