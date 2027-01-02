import assert from "node:assert/strict";
import { test } from "node:test";
import { isIdleCompaction, type IdleCompactionMode } from "../shared/idle-compaction.mts";
import { COMPACT_AFTER_IDLE_MS, COMPACT_FROM_TOKENS, createIdleCompaction, idleCompactionAllowed, idleCompactionDue, type IdleProjection } from "./idle-compaction.mts";
import { createSettingsStore } from "./routes/settings.mts";
import { createThreadPreviews } from "./thread-meta.mts";

const MINUTE = 60_000;
const ENDED = Date.parse("2027-01-02T10:00:00.000Z");
const at = (minutes: number) => ENDED + minutes * MINUTE;
const iso = (minutes: number) => new Date(at(minutes)).toISOString();

/** A long conversation whose last turn ended at ENDED. */
function chat(driver = "antigravity", change: (chat: any) => void = () => {}): IdleProjection {
  const model = { instanceId: driver, model: "some-model" };
  const projection = {
    thread: { activeProviderThreadId: "session", modelSelection: model },
    runs: [{ id: "run-1", ordinal: 1, status: "completed", startedAt: iso(-5), completedAt: iso(0), userMessageId: "message-1", providerThreadId: "session", modelSelection: model }],
    messages: [{ id: "message-1", text: "Plan the trip" }],
    providerThreads: [{ id: "session", driver, providerInstanceId: driver, contextUsage: { usedTokens: 250_000 }, pendingBackgroundTasks: [] }],
    providerTurns: driver === "claudeAgent" ? [{ providerThreadId: "session", tokenUsage: { usedTokens: 250_000, promptCacheExpiresAt: iso(60), updatedAt: iso(0) } }] : [],
    runtimeRequests: [], turnItems: [],
  };
  change(projection);
  return projection;
}

test("a long idle conversation is due while its cache still holds", () => {
  const gemini = idleCompactionDue(chat(), at(1))!;
  assert.equal(gemini.from, ENDED + COMPACT_AFTER_IDLE_MS);
  assert.deepEqual([gemini.runId, gemini.driver], ["run-1", "antigravity"]);
  assert.equal(idleCompactionDue(chat("codex"), at(1)), null, "Codex's cache outlasts an idle hour");
  // Claude Code says when its cache ends, so it gets the whole hour.
  const claude = idleCompactionDue(chat("claudeAgent"), at(1))!;
  assert.deepEqual([claude.from, claude.until], [at(57), at(60)]);
});

test("a conversation that is short, busy, waiting, put away or already compacted is left alone", () => {
  const cases: Record<string, (chat: any) => void> = {
    short: (c) => { c.providerThreads[0].contextUsage.usedTokens = COMPACT_FROM_TOKENS - 1; },
    "of unknown length": (c) => { c.providerThreads[0].contextUsage = null; },
    "working again": (c) => { c.runs.push({ ...c.runs[0], id: "run-2", ordinal: 2, status: "running", completedAt: null }); },
    "left by a failed turn": (c) => { c.runs[0].status = "failed"; },
    "waiting for an answer": (c) => { c.runtimeRequests.push({ status: "pending" }); },
    "waiting for its own background work": (c) => { c.providerThreads[0].pendingBackgroundTasks.push({ taskId: "t" }); },
    "still running a command": (c) => { c.turnItems.push({ runId: "run-1", type: "command_execution", status: "running" }); },
    "just compacted": (c) => { c.messages[0].text = "/compact"; },
    "switched to another model": (c) => { c.thread.modelSelection = { instanceId: "antigravity", model: "another" }; },
    "switched to another provider": (c) => { c.thread.modelSelection = { instanceId: "codex", model: "some-model" }; },
    "about to get a side chat back": (c) => { c.contextTransfers = [{ type: "merge_back", status: "pending" }]; },
    "in a routine's fresh session": (c) => { c.providerThreads[0].firstRunOrdinal = 1; c.runs[0].freshContext = true; c.messages[0].scheduledTaskId = "task"; },
    archived: (c) => { c.thread.archivedAt = iso(1); },
    settled: (c) => { c.thread.settledAt = iso(1); },
    snoozed: (c) => { c.thread.snoozedUntil = iso(600); },
    "on another provider": (c) => { c.providerThreads[0].driver = "opencode"; },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal(idleCompactionDue(chat("antigravity", change), at(1)), null, name);
  assert.equal(idleCompactionDue(chat("claudeAgent", (c) => { c.providerTurns[0].tokenUsage.promptCacheExpiresAt = null; }), at(1)), null, "Claude without a known cache end");
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.providerThreads[0].firstRunOrdinal = 1; c.runs[0].freshContext = true; }), at(1)), "a chat a person started fresh is still the chat");
  // A thread it delegated reports in a message of its own, and a queued message that was taken back never ran.
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.turnItems.push({ runId: "run-1", type: "subagent", origin: "app_owned", status: "running" }); }), at(1)));
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.runs.push({ id: "run-2", ordinal: 2, status: "cancelled", startedAt: null }); }), at(1)));
});

const COMPACT = [{ name: "compact" }];
/** T3's answer about one account. */
const account = (driver: string, type: string | null | undefined, slashCommands: { name: string }[] = COMPACT, settings: Record<string, any> = { idleCompaction: "onReturn" }) =>
  idleCompactionAllowed({ settings, providers: [{ instanceId: "work", driver, auth: type === undefined ? null : { type }, slashCommands }] }, "work");

test("T3's \"Compact idle threads: Never\" turns it off, for all or for one provider account", () => {
  const set = (settings: Record<string, any>) => account("claudeAgent", "max", COMPACT, settings);
  assert.deepEqual([set({ idleCompaction: "onReturn", compactIdleThreads: false }), set({ compactIdleThreads: false }), set({ idleCompaction: "off" })], [true, true, false]);
  assert.equal(set({ idleCompaction: "onReturn", providerInstances: { work: { config: { idleCompaction: "off" } } } }), false);
  assert.equal(set({ idleCompaction: "off", providerInstances: { work: { config: { idleCompaction: "onReturn" } } } }), true);
  // No answer, or a T3 Code from before the setting: nothing is sent.
  assert.deepEqual([set({}), idleCompactionAllowed({}, "work")], [false, false]);
});

test("only an account with a plan, on a provider that can compact", () => {
  for (const type of ["max", "pro", "team"]) assert.equal(account("claudeAgent", type), true, type);
  for (const type of ["oauth-personal", "oauth-business"]) assert.equal(account("antigravity", type), true, type);
  // Paid per token, or T3 can't tell.
  for (const type of ["apiKey", "bedrock", "cloudProvider", null, undefined]) assert.equal(account("claudeAgent", type), false, `Claude ${type}`);
  for (const type of ["gemini-api-key", "agent-platform", "something-new", null, undefined]) assert.equal(account("antigravity", type), false, `Antigravity ${type}`);
  // T3 Code 0.1.6 and 0.1.9 offer no `/compact` on Antigravity: it would fail at every idle spell.
  assert.equal(account("antigravity", "oauth-personal", [{ name: "goal" }]), false);
});

function watcher(projections: Record<string, IdleProjection>, settings: Record<string, any> = { idleCompaction: "onReturn" }) {
  const world = { now: at(1), sent: [] as Record<string, any>[], reads: 0, fail: false, mode: "all" as IdleCompactionMode, whileReading: () => {} };
  const idle = createIdleCompaction({
    mode: async () => world.mode,
    mainThreadIds: async () => ["ada", "bert", null],
    threads: async () => Object.entries(projections).map(([id, { runs }]) => { const run = runs!.at(-1)!; return { id, status: run.status, latestRunId: run.id, latestRunCompletedAt: run.completedAt }; }),
    projection: async (id) => { world.reads++; if (world.fail) throw new Error("T3 timed out"); const read = structuredClone(projections[id]!); world.whileReading(); return read; },
    config: async () => ({ settings, providers: [{ driver: "antigravity", type: "oauth-personal" }, { driver: "claudeAgent", type: "max" }].map(({ driver, type }) => ({ instanceId: driver, driver, auth: { type }, slashCommands: COMPACT })) }),
    dispatch: async (command) => { world.sent.push(command); },
    now: () => world.now,
  });
  return { world, idle, async run(from: number, to: number) { for (let minute = from; minute <= to; minute++) { world.now = at(minute); await idle.scan(); } } };
}

test("each Bot's main conversation is compacted once per idle spell, and read only twice for it", async () => {
  const { world, run } = watcher({ ada: chat(), bert: chat("claudeAgent"), someone: chat() });
  await run(1, 24);
  assert.equal(world.sent.length, 0);
  await run(25, 56);
  assert.deepEqual(world.sent.map(({ threadId }) => threadId), ["ada"]);
  await run(57, 200);
  assert.deepEqual(world.sent.map(({ threadId }) => threadId), ["ada", "bert"]);
  assert.equal(world.reads, 4);
  const [ada, bert] = world.sent;
  for (const command of world.sent) {
    assert.equal(command.type, "message.dispatch");
    assert.equal(command.commandId, `server:idle-compact:${command.threadId}:run-1`);
    assert.ok(isIdleCompaction(command), "the app and push know it as nobody's message");
  }
  // T3 rechecks a marked one, and would drop it for any provider but Claude.
  assert.deepEqual([ada!.idleCompaction, bert!.idleCompaction], [undefined, "beforeCacheExpires"]);
});

test("a conversation too long to read right after its compaction still isn't announced", async () => {
  const { world, idle, run } = watcher({ ada: chat() });
  const shell = (runId: string, minute: number) => ({ id: "ada", status: "completed", latestRunId: runId, latestRunRequestedAt: iso(minute) });
  let newest = shell("run-1", -5), unreadable = false;
  const previews = createThreadPreviews({
    projection: async () => { if (unreadable) throw new Error("T3 timed out"); return { turnItems: [{ ordinal: 1, type: "assistant_message", text: "Booked for 8." }] }; },
    nameFor: async () => () => null,
    compactedRun: async () => idle.compactedRun(newest),
  });
  await previews({ ada: "before" });
  unreadable = true;
  await run(1, 25);
  assert.equal(world.sent.length, 1);
  newest = shell("run-2", 25);
  // Push and the app both keep quiet about the run named here.
  const { text, compactedRunId } = (await previews({ ada: "after" })).ada!;
  assert.deepEqual([text, compactedRunId], ["Booked for 8.", "run-2"]);
  newest = shell("run-3", 40);
  assert.equal((await previews({ ada: "later" })).ada, undefined, "the next turn is a turn like any other");
});

test("it stays quiet when switched off, started too late, or unable to read", async () => {
  const off = watcher({ ada: chat() }, { idleCompaction: "off" });
  await off.run(20, 70);
  const late = watcher({ ada: chat() });
  await late.run(40, 200);
  const unwanted = watcher({ ada: chat() });
  unwanted.world.mode = "off";
  await unwanted.run(20, 70);
  const broken = watcher({ ada: chat() });
  broken.world.fail = true;
  await broken.run(20, 70);
  assert.deepEqual([off, late, unwanted, broken].map(({ world }) => world.sent.length), [0, 0, 0, 0]);
  assert.equal(broken.world.reads, 1, "a conversation that can't be read isn't asked for every minute");
});

test("unless someone chooses otherwise, only Claude's chats are summed up", async () => {
  const { world, run } = watcher({ ada: chat(), bert: chat("claudeAgent") });
  const nowhere = `${import.meta.dirname}/no-such-folder`;
  const settings = createSettingsStore({ appDir: nowhere, projectsFile: `${nowhere}/projects.json`, defaultUpdateChannel: "stable", executorConfigured: false, secondaryProfile: false });
  world.mode = (await settings.settingsOrDefaults()).compactIdleChats;
  await run(20, 70);
  assert.deepEqual(world.sent.map(({ threadId }) => threadId), ["bert"]);
});

test("a message that arrives while the conversation is being read stops it, and a failed one isn't tried again", async () => {
  const ada = chat(), busy = watcher({ ada });
  const next = { ...ada.runs![0]!, id: "run-2", ordinal: 2, status: "running", completedAt: null };
  busy.world.whileReading = () => { if (busy.world.now >= at(25) && ada.runs!.length === 1) ada.runs!.push(next); };
  await busy.run(1, 70);
  assert.deepEqual([busy.world.sent.length, ada.runs!.length], [0, 2]);

  const bert = chat("claudeAgent"), failed = watcher({ bert });
  await failed.run(1, 57);
  assert.equal(failed.world.sent.length, 1);
  bert.messages!.push({ id: "compact", text: "/compact" });
  bert.runs!.push({ ...bert.runs![0]!, id: "run-2", ordinal: 2, status: "failed", userMessageId: "compact", completedAt: iso(58) });
  await failed.run(58, 200);
  assert.equal(failed.world.sent.length, 1);
});

test("only a compaction nobody typed counts as one", () => {
  // T3 files a client's message under "user", whatever the client says; the source is what tells them apart.
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", creationSource: "server" }), true);
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", creationSource: "web" }), false);
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", idleCompaction: "onReturn" }), true);
  assert.equal(isIdleCompaction({ text: "Continue", createdBy: "user", creationSource: "server" }), false);
});
