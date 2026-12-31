import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { approvalSettings, awaitsApproval, botThreadOwner, createAutoApprover, liveAction, type Projection } from "./auto-approve.mts";
import { createBotPolicyStore } from "./bot-policy.mts";
import { T3TimeoutError } from "./t3rpc.mts";
import type { ApprovalRule } from "../shared/approval-rules.mts";

// ---------- a T3 to answer to: the shapes its Codex adapter stores ----------

const CODEX = (nativeId: string) => ({ driver: "codex", nativeId, strength: "strong" });
type Ask = { requestId?: string; command?: string; cwd?: string; reason?: string; card?: object; request?: object; call?: object | null };

/** One pending Codex command: the tool call, its approval card and the request behind it. */
function asking({ requestId = "req-1", command = "npm test", cwd = "/work/app", reason, card = {}, request = {}, call = {} }: Ask = {}): Projection {
  const base = { threadId: "main", runId: "run-1", parentItemId: null, title: null, startedAt: "2026-12-30T00:00:00Z", completedAt: null, updatedAt: "2026-12-30T00:00:00Z" };
  const turnItems: object[] = [
    ...(call ? [{ ...base, id: `call-${requestId}`, ordinal: 1, type: "command_execution", status: "running", input: command, nativeItemRef: CODEX(`item-${requestId}`), ...call }] : []),
    { ...base, id: `card-${requestId}`, ordinal: 2, type: "approval_request", status: "waiting", requestId, requestKind: "command", prompt: `${command}\ncwd ${cwd}`, ...(reason ? { reason } : {}), nativeItemRef: CODEX(`item-${requestId}`), ...card },
  ];
  return {
    turnItems: turnItems as Projection["turnItems"],
    runtimeRequests: [{ id: requestId, kind: "command", status: "pending", nativeRequestRef: CODEX(`item-${requestId}`), responseCapability: { type: "live" }, ...request }],
  };
}

const waiting = (id = "main", extra: Record<string, unknown> = {}) => ({ id, projectId: "p-alpha", archivedAt: null, pendingRuntimeRequest: { id: "req-1", kind: "command" }, ...extra });
const RULE: ApprovalRule = { id: "rule-1", instance: "alpha-1", projectId: "p-alpha", threadId: null, command: "npm test", cwd: "/work/app", reason: "", asked: [] };

/** The approver over real settings and policy files, with one Bot and one saved rule. */
async function gateway(t: TestContext, { rules = [RULE], maskText = (text: string) => text } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "auto-approve-"));
  const settingsPath = path.join(dir, "settings.json");
  const store = createBotPolicyStore({ file: path.join(dir, "bot-policies.json"), fsync: false });
  await store.set("alpha", {});
  await store.updateApprovalRules("alpha", () => rules);
  const world = {
    dir, settingsPath, store, instance: "alpha-1", projection: asking() as Projection | null,
    bots: [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }] as { slug: string; projectId: string; mainThreadId: string; adopted?: boolean }[],
    /** Runs while T3 is still answering the thread read, and while the connection opens. */
    duringRead: async () => {}, duringConnect: async () => {}, answer: async (): Promise<unknown> => ({ sequence: 1 }),
    reads: 0, sent: [] as Record<string, unknown>[], audit: [] as Record<string, any>[], logs: [] as string[],
    settings: (value: unknown) => writeFile(settingsPath, typeof value === "string" ? value : JSON.stringify(value)),
    shell: (_event: unknown) => {},
    async ask(thread = waiting()) { world.shell({ kind: "thread.updated", thread }); await approver.idle(thread.id); return world.sent.length; },
  };
  await world.settings({ autoReview: true, rules: { alwaysAsk: [], allowWithoutAsking: [] } });
  const client = {
    async call(tag: string, payload: Record<string, unknown>) {
      if (tag === "orchestration.dispatchCommand") { world.sent.push(payload); return world.answer(); }
      world.reads += 1;
      // T3 takes the snapshot first; whatever the person does while it travels comes after it.
      const snapshot = structuredClone(world.projection);
      await world.duringRead();
      return snapshot;
    },
  };
  const approver = createAutoApprover({
    streams: { subscribeShell: (onItem: (event: unknown) => void) => { world.shell = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } },
    rpc: async () => { await world.duringConnect(); return client; },
    bots: async () => world.bots, maskText, log: (line) => { world.logs.push(line); }, audit: (entry) => { world.audit.push(entry); },
    policy: (slug) => ({ ...approvalSettings(readFileSync(settingsPath, "utf8")), instance: world.instance, rules: store.readApprovalRules().get(slug) ?? [] }),
    updateRules: store.updateApprovalRules,
  });
  void approver.start();
  t.after(() => approver.stop());
  await new Promise((resolve) => setImmediate(resolve));
  return Object.assign(world, { approver });
}
// ---------- what a rule answers ----------

test("a saved rule answers the same request once, with T3's own Allow once", async (t) => {
  const t3 = await gateway(t);
  assert.equal(await t3.ask(), 1);
  const { commandId, ...command } = t3.sent[0]!;
  assert.ok(commandId);
  assert.deepEqual(command, { type: "runtime-request.respond", threadId: "main", requestId: "req-1", decision: "accept" });
  assert.deepEqual(t3.audit.map(({ botSlug, action, target, status, details }) => ({ botSlug, action, target, status, rule: details.ruleId })),
    [{ botSlug: "alpha", action: "approval.auto", target: "npm test", status: "ok", rule: "rule-1" }]);
  await t3.ask(); await t3.ask();
  assert.equal(t3.sent.length, 1, "one approval answers one request");
});

test("a request already waiting when the gateway starts is answered", async (t) => {
  const t3 = await gateway(t);
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("routine")] } });
  await t3.approver.idle("routine");
  assert.equal(t3.sent.length, 1);
});

test("anything but the same command, folder and reason keeps asking", async (t) => {
  const t3 = await gateway(t);
  for (const other of [{ command: "npm test -- -u" }, { cwd: "/work/other" }, { reason: "command failed; retry without sandbox?" }]) {
    t3.projection = asking(other);
    assert.equal(await t3.ask(), 0, JSON.stringify(other));
  }
});

// ---------- 1. a rule revoked while T3 is answering ----------

test("a decision the person changes while T3 is being read is the one that counts", async (t) => {
  const changes: [string, (t3: Awaited<ReturnType<typeof gateway>>) => Promise<unknown> | void][] = [
    ["the rule is deleted", (t3) => t3.store.updateApprovalRules("alpha", () => [])],
    ["Always Ask names the command", (t3) => t3.settings({ rules: { alwaysAsk: ["npm test"] } })],
    ["Always Ask gains a sentence", (t3) => t3.settings({ rules: { alwaysAsk: ["Anything that takes a while"] } })],
    ["Approvals is set to Full access", (t3) => t3.settings({ autoReview: false })],
    ["settings.json becomes unreadable", (t3) => t3.settings("{")],
    ["the policy file is edited by hand", async (t3) => writeFile(t3.store.file, (await readFile(t3.store.file, "utf8")).replace("npm test", "npm test "))],
    ["the Bot is deleted and made again", (t3) => { t3.instance = "alpha-2"; }],
    ["the person answers the card", (t3) => { t3.shell({ kind: "thread.updated", thread: waiting("main", { pendingRuntimeRequest: null }) }); }],
    ["the chat is archived", (t3) => { t3.shell({ kind: "thread.updated", thread: waiting("main", { archivedAt: "2026-12-30T00:00:00Z" }) }); }],
    ["the gateway stops", (t3) => t3.approver.stop()],
  ];
  for (const when of ["duringRead", "duringConnect"] as const) {
    for (const [name, change] of changes) {
      const t3 = await gateway(t);
      t3[when] = async () => { await change(t3); };
      assert.equal(await t3.ask(), 0, `${name}, ${when}`);
    }
  }
});

test("nothing runs between the check and the answer", async (t) => {
  const t3 = await gateway(t);
  // Anything queued to run as soon as the approver lets go of the thread read must find the answer already sent.
  let sentWhenOthersRan = -1;
  t3.duringRead = async () => { setImmediate(() => { sentWhenOthersRan = t3.sent.length; }); };
  await t3.ask();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentWhenOthersRan, 1);
});

// ---------- 2. revoking ----------

test("each card rule can be deleted on its own, and saving Settings never touches them", async (t) => {
  const other = { ...RULE, id: "rule-2", command: "npm run lint" };
  const t3 = await gateway(t, { rules: [RULE, other] });
  await t3.store.updateApprovalRules("alpha", (rules) => rules.filter((rule) => rule.id !== "rule-1"));
  await t3.store.set("alpha", { accessLevel: "standard" });
  assert.deepEqual(t3.store.readApprovalRules().get("alpha"), [other]);
  assert.equal(await t3.ask(), 0, "the deleted one asks");
  t3.projection = asking({ command: "npm run lint" });
  assert.equal(await t3.ask(), 1, "the other still answers");
});

// ---------- 3 and 4. cards that don't show the whole action ----------

test("an OpenCode card, which leaves out cd, export and assignments, always asks", async (t) => {
  // T3 shows `npm test` for `export PATH=/tmp/x:$PATH; npm test`.
  const ref = { nativeItemRef: { driver: "opencode", nativeId: "item-req-1" } };
  const t3 = await gateway(t);
  t3.projection = asking({ card: { ...ref, prompt: "npm test", title: "bash" }, call: { ...ref, input: "export PATH=/tmp/x:$PATH; npm test" }, request: { nativeRequestRef: ref.nativeItemRef } });
  assert.equal(await t3.ask(), 0);
  assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test", reason: "" }), false, "and can't be saved");
});

test("a Claude card, which names neither the tool nor the folder, always asks", async (t) => {
  // An MCP tool with a `command` input makes the same card as the shell.
  const ref = { nativeItemRef: { driver: "claudeAgent", nativeId: "item-req-1" } };
  for (const call of [{ ...ref, type: "dynamic_tool", toolName: "mcp__ops__run", input: { command: "npm test" } }, { ...ref }]) {
    const t3 = await gateway(t);
    t3.projection = asking({ card: { ...ref, prompt: "npm test" }, call, request: { nativeRequestRef: ref.nativeItemRef } });
    assert.equal(await t3.ask(), 0);
    assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test", reason: "" }), false);
  }
});

test("a card whose tool call is missing, different or doubtful always asks", () => {
  assert.deepEqual(liveAction(asking(), "req-1"), { command: "npm test", cwd: "/work/app", reason: "" });
  const two = asking();
  const cases: [string, Projection | null][] = [
    ["no thread", null],
    ["no tool call", asking({ call: null })],
    ["a tool call with another command", asking({ call: { input: "npm test\ncwd /work/app" } })],
    ["a tool call that isn't a shell command", asking({ call: { type: "dynamic_tool" } })],
    ["a tool call from another run", asking({ call: { runId: "run-0" } })],
    ["a tool call that already finished", asking({ call: { status: "completed" } })],
    ["two tool calls with one id", { ...two, turnItems: [...two.turnItems!, two.turnItems![0]!] }],
    ["two cards for one request", { ...two, turnItems: [...two.turnItems!, two.turnItems![1]!] }],
    ["two requests with one id", { ...two, runtimeRequests: [...two.runtimeRequests!, two.runtimeRequests![0]!] }],
    ["a step inside the command, or input to it", asking({ request: { nativeRequestRef: CODEX("callback-7") } })],
    ["a request T3 can't resume", asking({ request: { responseCapability: { type: "not_resumable" } } })],
    ["a request already answered", asking({ request: { status: "resolved" } })],
    ["a card already answered", asking({ card: { status: "completed" } })],
    ["another kind of request", asking({ request: { kind: "permission" } })],
    ["no card", { turnItems: [], runtimeRequests: asking().runtimeRequests }],
  ];
  for (const [name, projection] of cases) assert.equal(liveAction(projection, "req-1"), null, name);
});

// ---------- 5. a new Bot with a deleted Bot's name ----------

test("a new Bot with a deleted Bot's name inherits none of its rules, even if deleting them failed", async (t) => {
  const t3 = await gateway(t);
  t3.instance = "alpha-2";
  assert.equal(await t3.ask(), 0);
  await t3.store.remove("alpha");
  await t3.store.resolveForBot("alpha", { approvalRules: [{ ...RULE, instance: "alpha-2" }], alwaysRules: ["npm test"] });
  assert.deepEqual(t3.store.readApprovalRules().get("alpha"), [], "deleted with the Bot, and never taken from a Bot's own bot.json");
  assert.equal(await t3.ask(), 0);
});

// ---------- saving from a card ----------

test("'Always' saves the request T3 has, for the Bot whose thread it is, and answers it", async (t) => {
  const t3 = await gateway(t, { rules: [] });
  await t3.settings({ rules: { alwaysAsk: ["Purchases over $50"] } });
  assert.equal(await t3.ask(), 0);
  assert.equal(t3.reads, 0, "a Bot without rules isn't read");
  assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" }), true);
  await t3.approver.idle("main");
  const [saved] = t3.store.readApprovalRules().get("alpha")!;
  assert.deepEqual({ ...saved, id: "" }, { ...RULE, id: "", asked: ["Purchases over $50"] });
  assert.equal(t3.sent.length, 1);
});

test("saving again replaces a rule that Always Ask had paused", async (t) => {
  const t3 = await gateway(t);
  await t3.settings({ rules: { alwaysAsk: ["Purchases over $50"] } });
  assert.equal(await t3.ask(), 0);
  await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" });
  await t3.approver.idle("main");
  assert.equal(t3.store.readApprovalRules().get("alpha")!.length, 1);
  assert.equal(t3.sent.length, 1);
});

test("'Always' saves nothing while Always Ask names the command", async (t) => {
  const t3 = await gateway(t, { rules: [] });
  await t3.settings({ rules: { alwaysAsk: ["npm test"] } });
  await t3.ask();
  assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" }), false);
  await t3.settings({ rules: { alwaysAsk: [] } });
  assert.equal(await t3.ask(), 0);
});

test("a rule paused by a change made outside Settings stays paused when that change is undone", async (t) => {
  const t3 = await gateway(t);
  await t3.settings({ rules: { alwaysAsk: ["Anything that runs tests"] } });
  assert.equal(await t3.ask(), 0);
  await t3.settings({ rules: { alwaysAsk: [] } });
  assert.equal(await t3.ask(), 0);
  assert.equal(t3.store.readApprovalRules().get("alpha")![0]!.paused, true);
});

test("a pause isn't lost while the policy file is damaged, nor when Always Ask changes and changes back", async (t) => {
  const t3 = await gateway(t);
  const file = path.join(t3.dir, "bot-policies.json");
  await writeFile(file, "{");
  await t3.store.pauseApprovalRules([], ["Anything that runs tests"]);
  assert.equal(t3.store.readApprovalRules().get("alpha")![0]!.paused, true);
  assert.equal(await t3.ask(), 0);
  await writeFile(file, "{");
  const fresh = createBotPolicyStore({ file, fsync: false });
  await fresh.pauseApprovalRules(["Anything"]);
  assert.equal(await readFile(file, "utf8"), "{", "a file nobody could read is left as it is");
});

test("a thread that changes while T3 answers is read again before anything is approved", async (t) => {
  const t3 = await gateway(t);
  t3.duringRead = async () => {
    t3.duringRead = async () => {};
    t3.projection = asking({ reason: "command failed; retry without sandbox?" });
    t3.shell({ kind: "thread.updated", thread: waiting() });
  };
  assert.equal(await t3.ask(), 0);
  assert.equal(t3.reads, 2);
});

test("an Always Ask line added while a rule is being saved pauses it", async (t) => {
  const t3 = await gateway(t, { rules: [] });
  await t3.ask();
  t3.duringRead = async () => { t3.duringRead = async () => {}; await t3.settings({ rules: { alwaysAsk: ["Anything that runs tests"] } }); };
  assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" }), true);
  await t3.approver.idle("main");
  assert.equal(t3.sent.length, 0);
});

test("a card that changed, isn't this Bot's or holds a secret isn't saved", async (t) => {
  const t3 = await gateway(t, { rules: [], maskText: (text) => text.replace("hunter2", "•••") });
  await t3.ask();
  const save = (extra = {}) => t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "", ...extra });
  assert.equal(await save({ prompt: "npm run lint\ncwd /work/app" }), false, "the person was shown something else");
  assert.equal(await save({ reason: "Needs the network" }), false);
  assert.equal(await save({ requestId: "req-2" }), false);
  assert.equal(await save({ threadId: "linked-machine-thread" }), false, "a thread this T3 doesn't have");
  for (const command of ["GITHUB_TOKEN=abc123 gh pr list", "echo hunter2"]) {
    t3.projection = asking({ command });
    assert.equal(await save({ prompt: `${command}\ncwd /work/app` }), false, command);
  }
  assert.deepEqual(t3.store.readApprovalRules().get("alpha"), []);
});

// ---------- whose threads, and a T3 that isn't there ----------

test("a person's own thread is never read, adopted projects included", async (t) => {
  const t3 = await gateway(t);
  await t3.ask(waiting("person", { projectId: "p-person" }));
  t3.bots = [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main", adopted: true }];
  await t3.ask(waiting("person-in-adopted-project"));
  await t3.ask(waiting("fork", { projectId: "p-person", lineage: { parentThreadId: "main", rootThreadId: "main" } }));
  assert.equal(t3.reads, 0);
  assert.equal(await t3.ask(), 0, "a rule saved before the Bot was adopted isn't for its chat alone");
  assert.equal(await t3.approver.saveFromCard({ threadId: "main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" }), true);
  await t3.approver.idle("main");
  assert.equal(t3.sent.length, 1, "the adopted Bot's own chat is");
});

test("a Bot that rewrites its own ids takes no rule to another Bot's chat or a person's project", async (t) => {
  const t3 = await gateway(t);
  // Alpha claims Beta's chat and project, then a project of the person's.
  t3.bots = [{ slug: "alpha", projectId: "p-beta", mainThreadId: "beta-main" }, { slug: "beta", projectId: "p-beta", mainThreadId: "beta-main" }];
  assert.equal(await t3.ask(waiting("beta-main", { projectId: "p-beta" })), 0);
  assert.equal(await t3.approver.saveFromCard({ threadId: "beta-main", requestId: "req-1", prompt: "npm test\ncwd /work/app", reason: "" }), false, "two Bots claim it");
  t3.bots = [{ slug: "alpha", projectId: "p-person", mainThreadId: "person" }];
  assert.equal(await t3.ask(waiting("person", { projectId: "p-person" })), 0);
  // An adopted Bot that names another thread of the same project as its chat.
  await t3.store.updateApprovalRules("alpha", () => [{ ...RULE, threadId: "main" }]);
  t3.bots = [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "person", adopted: true }];
  assert.equal(await t3.ask(waiting("person")), 0);
});

test("a failed read answers nothing and the next change looks again; a failed answer is never retried", async (t) => {
  const t3 = await gateway(t);
  t3.duringRead = async () => { throw new T3TimeoutError("T3 did not answer in 20000 ms"); };
  assert.equal(await t3.ask(), 0);
  t3.duringRead = async () => {};
  t3.answer = async () => { throw new T3TimeoutError("T3 did not answer in 20000 ms"); };
  assert.equal(await t3.ask(), 1);
  assert.equal(await t3.ask(), 1, "it may have landed, so what T3 asks next under this id is the person's");
  assert.deepEqual(t3.audit.map((entry) => entry.status), ["error"]);
});

test("changes that arrive during a read share the next one", async (t) => {
  const t3 = await gateway(t);
  t3.projection = asking({ command: "npm run lint" });
  for (let i = 0; i < 500; i++) t3.shell({ kind: "thread.updated", thread: waiting() });
  await t3.approver.idle("main");
  assert.equal(t3.reads, 2);
});

test("a secret the gateway knows is masked in the log and the audit entry", async (t) => {
  const t3 = await gateway(t, { rules: [{ ...RULE, command: "echo hunter2" }], maskText: (text) => text.replaceAll("hunter2", "•••") });
  t3.projection = asking({ command: "echo hunter2" });
  assert.equal(await t3.ask(), 1);
  assert.doesNotMatch(JSON.stringify([t3.logs, t3.audit]), /hunter2/);
});

// ---------- the helpers ----------

test("settings that don't plainly say what to ask about are an error, not an empty list", () => {
  assert.deepEqual(approvalSettings("{}"), { autoReview: true, alwaysAsk: [] });
  for (const raw of ["", "null", "{", '{"autoReview":"yes"}', '{"rules":{"alwaysAsk":"npm test"}}', '{"rules":{"alwaysAsk":[1]}}', "[]", "5", '"npm test"', '{"rules":null}', '{"rules":["npm test"]}', '{"rules":"npm test"}', '{"rules":{"alwaysAsk":null}}']) assert.throws(() => approvalSettings(raw), raw);
});

test("awaitsApproval reads the wait T3 reports", () => {
  assert.equal(awaitsApproval(waiting()), true);
  assert.equal(awaitsApproval(waiting("t", { pendingRuntimeRequest: null, pendingRuntimeRequests: [{ id: "r", kind: "command", status: "pending" }] })), true);
  assert.equal(awaitsApproval(waiting("t", { pendingRuntimeRequest: { id: "r" } })), true, "a T3 that names no kind is worth a look");
  for (const kind of ["user_input", "file-change", "permission", "mcp-elicitation"]) assert.equal(awaitsApproval(waiting("t", { pendingRuntimeRequest: { id: "r", kind } })), false, kind);
  assert.equal(awaitsApproval(waiting("t", { pendingRuntimeRequest: { id: "r", kind: "command", status: "resolved" } })), false);
  assert.equal(awaitsApproval(waiting("t", { archivedAt: "2026-12-01T00:00:00Z" })), false);
});

test("botThreadOwner covers a Bot's chat, its project and what descends from the chat", () => {
  const bots = [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }];
  const thread = (id: string, projectId: string, root: string | null = null) => ({ id, projectId, lineage: { parentThreadId: root, rootThreadId: root } });
  assert.equal(botThreadOwner(bots, thread("main", "p-alpha"))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("delegated", "p-alpha"))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("child", "p-other", "main"))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("someone-else", "p-person")), null);
  assert.equal(botThreadOwner([...bots, { slug: "beta", projectId: "p-beta", mainThreadId: "main" }], thread("main", "p-alpha")), null, "two Bots claim it");
});
