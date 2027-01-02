import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chatOnScreen, isThreadWorking, notificationStateSuffix, notificationStateWords, threadDot, threadNeedsRead, threadNewsAt, type NotificationDot, type NotificationDotState } from "../src/lib/notificationDots.ts";
import { appBadgeCount, syncAppBadge, type AppBadgeNavigator } from "../src/lib/notification.ts";
import { DOT_BACKGROUNDS, DOT_TOKENS, type DotTokens } from "../src/lib/themes.ts";

const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
type ThreadPatch = Record<string, unknown>;
const thread = (patch: ThreadPatch = {}) => ({
  id: "thread-1",
  projectId: "project",
  title: "Thread",
  status: "completed",
  activityRunStatus: "completed",
  pendingRuntimeRequest: null,
  latestRunCompletedAt: at(11),
  latestVisibleMessage: { id: "message", role: "assistant", text: "Done", updatedAt: at(11) },
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
  archivedAt: null,
  lastVisitedAt: at(10),
  updatedAt: at(11),
  ...patch,
} as any);
const bot = (patch: ThreadPatch = {}) => ({
  slug: "alpha", name: "Alpha", shape: "blob", color: "blue", section: null, pinned: false, hidden: false,
  primary: false, notifications: true, projectId: "project", mainThreadId: "thread-1", createdAt: at(9),
  ...patch,
} as any);
const request = { id: "request-1", kind: "approval", blocking: true };
const states = (dots: (NotificationDot | null)[]) => dots.map((dot) => dot?.state ?? null);

test("one dot wins in the order needs-you, failed, unread", () => {
  assert.equal(threadDot(thread({ pendingRuntimeRequest: request, status: "failed" }))?.state, "needs_you");
  assert.equal(threadDot(thread({ status: "failed" }))?.state, "failed");
  assert.equal(threadDot(thread())?.state, "unread");
  assert.deepEqual(states([threadDot(thread({ pendingRuntimeRequest: request, status: "failed", lastVisitedAt: null }))]), ["needs_you"]);
});

test("coral dims once seen but stays after the failure is opened", () => {
  const unseen = threadDot(thread({ status: "failed" }));
  assert.deepEqual(unseen, { state: "failed", seen: false });
  const seen = threadDot(thread({ status: "failed", lastVisitedAt: at(12) }));
  assert.deepEqual(seen, { state: "failed", seen: true });
  assert.deepEqual(threadDot(thread({ status: "failed", lastVisitedAt: at(12) }), { viewed: true }), { state: "failed", seen: true });
  assert.equal(threadNeedsRead(thread({ status: "failed", lastVisitedAt: at(12) })), false, "a seen failure needs no further read receipt");
});

test("ink clears only when its newest reply is visited", () => {
  assert.deepEqual(threadDot(thread()), { state: "unread", seen: false });
  assert.equal(threadDot(thread(), { viewed: true }), null);
  assert.equal(threadDot(thread({ lastVisitedAt: at(11) })), null, "an equal visit clears it");
  assert.equal(threadDot(thread({ latestRunCompletedAt: null, latestVisibleMessage: { id: "m", role: "assistant", text: "Hi", updatedAt: at(11) } })), null, "an explicit null completion means no unread run");
  assert.equal(threadNeedsRead(thread()), true);
  assert.equal(threadNeedsRead(thread({ archivedAt: at(12) })), false);
});

test("working status coexists with the semantic dot", () => {
  const working = thread({ status: "running", activityRunStatus: "running" });
  assert.equal(isThreadWorking(working), true);
  assert.deepEqual(threadDot(working), { state: "unread", seen: false }, "the previous reply is still ink while a new run works");
  assert.deepEqual(threadDot(thread({ status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: request })), { state: "needs_you", seen: false });
  const suffix = notificationStateSuffix({ state: "unread", seen: false }, true);
  assert.equal(suffix, ", unread, working");
  assert.equal(notificationStateWords(null, true), "working");
  assert.equal(notificationStateSuffix(null, false), "");
});

test("read receipts are strict about visibility and what covers the chat", () => {
  const surface = { selected: "alpha", selectedThreadId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false, page: null };
  assert.equal(chatOnScreen(surface, bot(), "thread-1", { visible: true, narrow: false }), true);
  assert.equal(chatOnScreen(surface, bot(), "thread-1", { visible: false, narrow: false }), false, "a hidden tab reads nothing");
  assert.equal(chatOnScreen({ ...surface, dialog: "settings" }, bot(), "thread-1", { visible: true, narrow: false }), false, "a modal obscures the chat");
  assert.equal(chatOnScreen({ ...surface, detailsOpen: true }, bot(), "thread-1", { visible: true, narrow: true }), false, "a narrow Details drawer obscures it");
  assert.equal(chatOnScreen({ ...surface, detailsOpen: true }, bot(), "thread-1", { visible: true, narrow: false }), true, "the desktop Details panel leaves the chat on screen");
  assert.equal(chatOnScreen({ ...surface, selectedThreadId: "child" }, bot(), "thread-1", { visible: true, narrow: false }), false, "another thread is the visible one");
  assert.equal(chatOnScreen({ ...surface, page: "work" }, bot(), "thread-1", { visible: true, narrow: false }), false);
  assert.equal(chatOnScreen(surface, bot(), "environment:env-nas:thread-1", { visible: true, narrow: false }), true, "a Bot on another machine is keyed by environment");
  assert.equal(chatOnScreen({ ...surface, selectedThreadId: "environment:env-nas:child" }, bot(), "environment:env-nas:child", { visible: true, narrow: false }), true);
});

test("the app icon badge counts only amber needs-you dots", () => {
  const dots = [
    { state: "needs_you" }, { state: "failed" }, { state: "unread" }, { state: "needs_you" }, null, undefined,
  ];
  assert.equal(appBadgeCount(dots), 2);
  assert.equal(appBadgeCount([]), 0);
  const calls: unknown[] = [];
  const target = {
    setAppBadge: async (value?: number) => { calls.push(["set", value]); },
    clearAppBadge: async () => { calls.push(["clear"]); },
  } as unknown as AppBadgeNavigator;
  syncAppBadge(3, target);
  syncAppBadge(0, target);
  assert.deepEqual(calls, [["set", 3], ["clear"]]);
});

test("dot tokens stay in step with threebot.css and meet contrast on every row background", async () => {
  const css = await readFile(new URL("../src/threebot.css", import.meta.url), "utf8");
  const declarations = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `${selector} has a token block`);
    const end = css.indexOf("}", start);
    assert.notEqual(end, -1);
    const body = css.slice(start, end);
    const values: Record<string, string> = {};
    for (const match of body.matchAll(/--dot-([a-z-]+):\s*(#[0-9a-f]{6});/gi)) values[match[1]] = match[2].toLowerCase();
    return values;
  };
  const cssName: Record<keyof DotTokens, string> = {
    needsYou: "needs-you", needsYouText: "needs-you-text", failed: "failed", failedSeen: "failed-seen",
    failedText: "failed-text", unread: "unread", unreadText: "unread-text",
  };
  const blocks = {
    light: declarations(":root"),
    dark: declarations(".dark"),
    graphite: declarations('.dark[data-palette="graphite"]'),
  } as const;
  for (const mode of ["light", "dark", "graphite"] as const) {
    for (const [key, value] of Object.entries(DOT_TOKENS[mode]) as [keyof DotTokens, string][]) {
      assert.equal(blocks[mode][cssName[key]], value.toLowerCase(), `${mode} ${String(key)} matches JS`);
    }
  }

  const luminance = (hex: string) => {
    const channels = hex.replace("#", "").match(/../g)!.map((part) => parseInt(part, 16) / 255);
    const [r, g, b] = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (high + 0.05) / (low + 0.05);
  };
  const graphics: (keyof DotTokens)[] = ["needsYou", "failed", "failedSeen", "unread"];
  const text: (keyof DotTokens)[] = ["needsYouText", "failedText", "unreadText"];
  for (const mode of ["light", "dark", "graphite"] as const) {
    for (const background of DOT_BACKGROUNDS[mode]) {
      for (const key of graphics) assert.ok(contrast(DOT_TOKENS[mode][key], background) >= 3, `${mode} ${String(key)} on ${background} is a visible graphic`);
      for (const key of text) assert.ok(contrast(DOT_TOKENS[mode][key], background) >= 4.5, `${mode} ${String(key)} on ${background} is readable text`);
    }
  }
});

test("all three states are represented in the selector labels", () => {
  const seen: NotificationDotState[] = ["needs_you", "failed", "unread"];
  assert.deepEqual(seen.map((state) => notificationStateSuffix({ state, seen: false }, false)), [", needs your reply", ", failed", ", unread"]);
});

test("a receipt retries on a new reply or failure, not on a visit", () => {
  assert.equal(threadNewsAt(thread()), at(11));
  assert.equal(threadNewsAt(thread({ lastVisitedAt: at(5) })), at(11), "marking unread moves only the visit, so the open chat is not re-read at once");
  assert.equal(threadNewsAt(thread({ latestRunCompletedAt: undefined, latestVisibleMessage: { id: "m", role: "assistant", text: "Hi", updatedAt: at(12) } })), at(12), "an older server's reply counts");
  assert.equal(threadNewsAt(thread({ latestRunCompletedAt: null, latestRunStartedAt: at(13), status: "failed" })), at(13), "a failure without a completion counts");
  assert.equal(threadNewsAt(undefined), null);
});

test("a routine's quiet pass leaves no ink, but a failure or a card still shows", () => {
  assert.equal(threadDot(thread(), { quiet: true }), null);
  assert.equal(threadDot(thread({ status: "failed" }), { quiet: true })?.state, "failed");
  assert.equal(threadDot(thread({ pendingRuntimeRequest: request }), { quiet: true })?.state, "needs_you");
});
