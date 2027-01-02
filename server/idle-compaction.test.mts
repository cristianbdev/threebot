import assert from "node:assert/strict";
import { test } from "node:test";
import { isIdleCompaction } from "../shared/idle-compaction.mts";
import { COMPACT_AFTER_IDLE_MS, COMPACT_FROM_TOKENS, createIdleCompaction, idleCompactionAllowed, idleCompactionDue, type IdleProjection } from "./idle-compaction.mts";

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
  assert.equal(idleCompactionDue(chat("codex"), at(1))!.from, ENDED + COMPACT_AFTER_IDLE_MS);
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
    "on a provider T3 can't compact": (c) => { c.providerThreads[0].driver = "opencode"; },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal(idleCompactionDue(chat("antigravity", change), at(1)), null, name);
  assert.equal(idleCompactionDue(chat("claudeAgent", (c) => { c.providerTurns[0].tokenUsage.promptCacheExpiresAt = null; }), at(1)), null, "Claude without a known cache end");
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.providerThreads[0].firstRunOrdinal = 1; c.runs[0].freshContext = true; }), at(1)), "a chat a person started fresh is still the chat");
  // A thread it delegated reports in a message of its own, and a queued message that was taken back never ran.
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.turnItems.push({ runId: "run-1", type: "subagent", origin: "app_owned", status: "running" }); }), at(1)));
  assert.ok(idleCompactionDue(chat("antigravity", (c) => { c.runs.push({ id: "run-2", ordinal: 2, status: "cancelled", startedAt: null }); }), at(1)));
});

test("T3's \"Compact idle threads: Never\" turns it off, for all or for one provider account", () => {
  assert.equal(idleCompactionAllowed({ idleCompaction: "onReturn", compactIdleThreads: false }, "codex"), true);
  assert.equal(idleCompactionAllowed({ compactIdleThreads: false }, "codex"), true);
  assert.equal(idleCompactionAllowed({ idleCompaction: "off" }, "codex"), false);
  const one = { idleCompaction: "onReturn", providerInstances: { work: { config: { idleCompaction: "off" } }, home: { config: { idleCompaction: "default" } } } };
  assert.deepEqual([idleCompactionAllowed(one, "work"), idleCompactionAllowed(one, "home")], [false, true]);
  assert.equal(idleCompactionAllowed({ idleCompaction: "off", providerInstances: { work: { config: { idleCompaction: "onReturn" } } } }, "work"), true);
  // No answer, or a T3 Code from before the setting: nothing is sent.
  assert.deepEqual([idleCompactionAllowed(null, "codex"), idleCompactionAllowed({}, "codex")], [false, false]);
});

function watcher(projections: Record<string, IdleProjection>, settings: Record<string, any> | null = { idleCompaction: "onReturn" }) {
  const world = { now: at(1), sent: [] as Record<string, any>[], reads: 0, fail: false };
  const idle = createIdleCompaction({
    mainThreadIds: async () => ["ada", "bert", null],
    threads: async () => Object.entries(projections).map(([id, { runs }]) => { const run = runs!.at(-1)!; return { id, status: run.status, latestRunId: run.id, latestRunCompletedAt: run.completedAt }; }),
    projection: async (id) => { world.reads++; if (world.fail) throw new Error("T3 timed out"); return projections[id]!; },
    settings: async () => settings,
    dispatch: async (command) => { world.sent.push(command); },
    now: () => world.now,
  });
  return { world, async run(from: number, to: number) { for (let minute = from; minute <= to; minute++) { world.now = at(minute); await idle.scan(); } } };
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

test("it stays quiet when switched off, started too late, or unable to read", async () => {
  const off = watcher({ ada: chat() }, { idleCompaction: "off" });
  await off.run(20, 70);
  const late = watcher({ ada: chat() });
  await late.run(40, 200);
  const broken = watcher({ ada: chat() });
  broken.world.fail = true;
  await broken.run(20, 70);
  assert.deepEqual([off, late, broken].map(({ world }) => world.sent.length), [0, 0, 0]);
  assert.equal(broken.world.reads, 1, "a conversation that can't be read isn't asked for every minute");
});

test("only a compaction nobody typed counts as one", () => {
  // T3 files a client's message under "user", whatever the client says; the source is what tells them apart.
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", creationSource: "server" }), true);
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", creationSource: "web" }), false);
  assert.equal(isIdleCompaction({ text: "/compact", createdBy: "user", idleCompaction: "onReturn" }), true);
  assert.equal(isIdleCompaction({ text: "Continue", createdBy: "user", creationSource: "server" }), false);
});
