import assert from "node:assert/strict";
import { test } from "node:test";
import { T3TimeoutError } from "./t3rpc.mts";
import { awaitsApproval, botThreadOwner, createAutoApprover } from "./auto-approve.mts";
import { approvalCardRule as rawApprovalCardRule, approvalTarget, type ApprovalTextItem } from "../shared/approval-rules.mts";

const approvalCardRule = (card: any) => rawApprovalCardRule({ ...card, bot: card.bot ?? "alpha" });
const navRule = approvalCardRule({ requestKind: "command", prompt: "MCP Tool browser_navigate" })!;

// ---------- what a shell thread and a projection look like ----------

const thread = (id: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "p-alpha", status: "waiting", activityRunStatus: "waiting", archivedAt: null, lineage: { parentThreadId: null, rootThreadId: null }, ...extra });

/** An approval card as T3 projects it, with the command item Antigravity pairs with it when there is one. */
const approval = ({ requestId = "req-1", bot = "alpha", requestKind = "command", prompt = "MCP Tool browser_navigate", title = null as string | null, runId = "run-1", nativeId = undefined as string | undefined, command = undefined as string | undefined } = {}) => {
  const ref = nativeId ? { driver: "antigravity", nativeId, strength: "weak" } : undefined;
  const items: Record<string, unknown>[] = [];
  if (command !== undefined && nativeId) items.push({ id: `cmd-${nativeId}`, runId, ordinal: 1, type: "command_execution", title: "Ran command", input: command, nativeItemRef: { driver: "antigravity", nativeId, strength: "strong" } });
  items.push({ id: `card-${requestId}`, runId, ordinal: 2, bot, type: "approval_request", status: "waiting", requestId, requestKind, ...(prompt === null ? {} : { prompt }), ...(title === null ? {} : { title }), ...(ref ? { nativeItemRef: ref } : {}) });
  return { turnItems: items, runtimeRequests: [{ id: requestId, kind: requestKind, status: "pending", responseCapability: { type: "live" } }] };
};

type ScriptedBot = { slug: string; projectId: string; mainThreadId: string; adopted?: boolean };

function scripted({ autoReview = true, rules = { alwaysAsk: [] as string[], allowWithoutAsking: [] as string[] }, bots = [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }] as ScriptedBot[], maskText = (text: string) => text, onRpc = () => {} } = {}) {
  let shellListener: ((event: unknown) => void) | null = null;
  const projections = new Map<string, unknown>();
  const dispatched: Record<string, any>[] = [];
  const audit: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const reads: string[] = [];
  const never = () => new Promise<void>(() => {});
  let failProjection: (threadId: string) => boolean = () => false;
  const streams = { subscribeShell: (onItem: (event: unknown) => void) => { shellListener = onItem; return { done: never(), cancel() {} }; } };
  const client = {
    async call(tag: string, payload: Record<string, any>) {
      if (tag === "orchestration.getThreadProjection") {
        reads.push(payload.threadId);
        if (failProjection(payload.threadId)) throw new T3TimeoutError("T3 did not answer in 20000 ms");
        return structuredClone(projections.get(payload.threadId) ?? null);
      }
      if (tag === "orchestration.dispatchCommand") {
        if (payload.type !== "runtime-request.respond") throw new Error(`unexpected command ${payload.type}`);
        dispatched.push(payload);
        return { sequence: dispatched.length };
      }
      throw new Error(`unexpected ${tag}`);
    },
  };
  const approver = createAutoApprover({
    streams, rpc: async () => { onRpc(); return client; }, log: (line) => { logs.push(line); }, bots: async () => bots, maskText,
    settings: async () => ({ autoReview, rules }), audit: (entry) => { audit.push(entry as Record<string, unknown>); },
  });
  return {
    approver, projections, dispatched, audit, logs, reads,
    shell(event: unknown) { shellListener?.(event); },
    failProjectionsWhen(fn: (threadId: string) => boolean) { failProjection = fn; },
  };
}

async function harness(options: Parameters<typeof scripted>[0] = {}) {
  const t3 = scripted(options);
  void t3.approver.start();
  await new Promise((resolve) => setImmediate(resolve));
  return t3;
}

const waiting = (id: string, kind = "command", extra: Record<string, unknown> = {}) => thread(id, { pendingRuntimeRequest: { id: `req-${id}`, kind, blocking: true }, ...extra });

// ---------- the reported bug ----------

function saved(card: ApprovalTextItem) {
  return approvalCardRule(card)!;
}

const bash = { requestKind: "command", prompt: "npm publish", title: "bash", nativeItemRef: { driver: "opencode" } };

async function replay(card: ApprovalTextItem, allow: string, alwaysAsk: string[] = [], duringRead?: (rules: { allowWithoutAsking: string[]; alwaysAsk: string[] }) => void) {
  const rules = { allowWithoutAsking: [allow], alwaysAsk };
  const t3 = await harness({ rules });
  const projection = approval();
  Object.assign(projection.turnItems[0]!, card);
  t3.projections.set("main", projection);
  t3.failProjectionsWhen(() => { duringRead?.(rules); return false; });
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  t3.approver.stop();
  return t3.dispatched.length;
}

test("details that change the action prevent a match", async () => {
  for (const details of [{ reason: "Runs outside the sandbox" }, { appName: "other server" }]) {
    assert.equal(await replay({ ...bash, ...details }, saved(bash)), 0);
  }
});

test("old global, shortened and flattened lines stay guidance", async () => {
  for (const prompt of ["MCP Tool browser_navigate", "x".repeat(160), "rm -rf build /tmp/x"]) {
    assert.equal(await replay({ prompt }, `command: ${prompt}`), 0);
  }
});

test("revocation or Always Ask during projection wins", async () => {
  assert.equal(await replay(bash, saved(bash)), 1);
  assert.equal(await replay(bash, saved(bash), [], rules => { rules.allowWithoutAsking = []; }), 0);
  assert.equal(await replay(bash, saved(bash), [], rules => { rules.alwaysAsk = [saved(bash)]; }), 0);
});

test("typed Always Ask matches the OpenCode command without the bash title", async () => {
  assert.equal(await replay(bash, saved(bash), ["command: npm publish"]), 0);
});

test("neither whitespace nor prompt/title boundaries can alias another action", async () => {
  const card = { ...bash, prompt: 'rm "old backup"' };
  assert.equal(await replay(card, saved(card)), 1);
  for (const space of ["  ", "\u00a0"]) {
    assert.equal(await replay({ ...card, prompt: `rm "old${space}backup"` }, saved(card)), 0);
  }
  assert.equal(await replay({ prompt: "npm publish bash" }, saved(bash)), 0);
});

test("a fork of an adopted Bot is not owned by it", () => {
  assert.equal(botThreadOwner([{ slug: "repo", mainThreadId: "main", adopted: true }],
    thread("fork", { lineage: { parentThreadId: "main", rootThreadId: "main" } })), null);
});

test("unmatched requests keep re-reading, while settled requests do not", async () => {
  const rules = { alwaysAsk: [] as string[], allowWithoutAsking: [saved(bash)] };
  const t3 = await harness({ rules });
  t3.projections.set("main", approval());
  for (let i = 0; i < 500; i++) {
    t3.shell({ kind: "thread.updated", thread: waiting("main") });
    await t3.approver.idle("main");
  }
  assert.equal(t3.reads.length, 500);
  rules.allowWithoutAsking.push(saved({ requestKind: "command", prompt: "MCP Tool browser_navigate" }));
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);
  t3.approver.stop();
});

test("an 'always' rule saved for a tool answers the next call to that same tool", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.deepEqual(t3.dispatched.map((c) => ({ type: c.type, threadId: c.threadId, requestId: c.requestId, decision: c.decision })),
    [{ type: "runtime-request.respond", threadId: "main", requestId: "req-1", decision: "accept" }]);
  assert.equal(t3.audit.length, 1);
  assert.equal(t3.audit[0]!.action, "approval.auto");
  assert.equal(t3.audit[0]!.botSlug, "alpha");
  assert.equal(t3.audit[0]!.target, navRule);
  t3.approver.stop();
});

test("a rule saved in an earlier session answers a request that was already waiting when the gateway started", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("routine-thread", approval({ requestId: "req-early" }));
  // The snapshot is the first thing a (re)started gateway sees: the card was asked before it was there.
  t3.shell({ kind: "snapshot", snapshot: { threads: [thread("routine-thread", { pendingRuntimeRequest: { id: "req-early", kind: "command" } })] } });
  await t3.approver.idle("routine-thread");
  assert.equal(t3.dispatched.length, 1);
  assert.equal(t3.dispatched[0]!.requestId, "req-early");
  t3.approver.stop();
});

test("a different tool, a different kind or an unformatted rule still asks", async () => {
  const cases: [string, string[]][] = [
    ["command: MCP Tool browser_click", ["command: MCP Tool browser_navigate"]],
    ["file-change: Edit .env", ["command: Edit .env"]],
    ["MCP Tool browser_navigate", ["MCP Tool browser_navigate"]],
    ["command: MCP Tool browser_navigate", [approvalCardRule({ requestKind: "command", prompt: "browse" })!]],
  ];
  for (const [prompt, rules] of cases) {
    const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: rules } });
    t3.projections.set("main", approval({ prompt, requestKind: prompt.startsWith("file-change") ? "file-change" : "command" }));
    t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
    await t3.approver.idle("main");
    assert.equal(t3.dispatched.length, 0, `${prompt} with ${JSON.stringify(rules)} must still ask`);
    assert.equal(t3.audit.length, 0);
    t3.approver.stop();
  }
});

test("'always ask' for the same line wins over an allow rule", async () => {
  const t3 = await harness({ rules: { allowWithoutAsking: [navRule], alwaysAsk: ["command: MCP Tool browser_navigate"] } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("a rule holding a credential is never acted on", async () => {
  const command = 'curl -H "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwx" https://api.example.com';
  const allowed = `approval.v2 ${JSON.stringify({ kind: "command", prompt: command })}`;
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [allowed] } });
  t3.projections.set("main", approval({ prompt: command }));
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0, "a rule with a token in it asks instead");
  t3.approver.stop();
});

test("the command Antigravity hides behind the approval's title is the line a rule holds", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [approvalCardRule({ requestKind: "command", prompt: "git status --short", title: "Ran command", nativeItemRef: { driver: "antigravity" } })!] } });
  t3.projections.set("main", approval({ prompt: "Ran command", title: "Ran command", nativeId: "call-1", command: "git status --short" }));
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);
  t3.approver.stop();
});

test("an OpenCode tool approval matches its title, not a wildcard resource", async () => {
  const rule = approvalCardRule({ requestKind: "command", prompt: "*", title: "mcp__files__read" })!;
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [rule] } });
  t3.projections.set("main", approval({ prompt: "*", title: "mcp__files__read" }));
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);

  const wildcard = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: ["command: *"] } });
  wildcard.projections.set("main", approval({ prompt: "*", title: "mcp__files__read" }));
  wildcard.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await wildcard.approver.idle("main");
  assert.equal(wildcard.dispatched.length, 0, "a saved command: * never answers any tool");
  t3.approver.stop();
  wildcard.approver.stop();
});

test("a multiline command never matches a rule for its space-joined form", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: ["command: echo clean rm -rf build"] } });
  t3.projections.set("main", approval({ prompt: "echo clean\nrm -rf build" }));
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("the rule is masked in the audit target, audit details and log line", async () => {
  const t3 = await harness({
    rules: { alwaysAsk: [], allowWithoutAsking: [approvalCardRule({ requestKind: "command", prompt: "echo vault-known-value" })!] },
    maskText: (text) => text.replaceAll("vault-known-value", "[redacted]"),
  });
  t3.projections.set("main", approval({ prompt: "echo vault-known-value" }));
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);
  assert.equal(t3.audit[0]!.target, 'approval.v2 {"kind":"command","bot":"alpha","prompt":"echo [redacted]"}');
  assert.equal((t3.audit[0]!.details as Record<string, unknown>).rule, t3.audit[0]!.target);
  assert.match(t3.logs.join("\n"), /matched "approval\.v2 .*echo \[redacted\]/);
  assert.doesNotMatch(t3.logs.join("\n"), /vault-known-value/);
  t3.approver.stop();
});

// ---------- what stays with the person ----------

test("with no allow rule saved, a waiting thread is not even read", async () => {
  const t3 = await harness({ rules: { alwaysAsk: ["Ask before buying"], allowWithoutAsking: [] } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.deepEqual(t3.reads, []);
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("Full access leaves every card to T3, where the rules are inactive", async () => {
  const t3 = await harness({ autoReview: false, rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("the person's own thread is theirs, even in a Bot's project", async () => {
  const t3 = await harness({ bots: [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }], rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("user-thread", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [thread("user-thread", { projectId: "p-user", pendingRuntimeRequest: { id: "req-1", kind: "command" } })] } });
  await t3.approver.idle("user-thread");
  assert.deepEqual(t3.reads, []);
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("an adopted Bot's project is shared with the person, so only its own chat is its own", async () => {
  const t3 = await harness({
    bots: [{ slug: "repo", projectId: "p-repo", mainThreadId: "main", adopted: true }],
    rules: { alwaysAsk: [], allowWithoutAsking: [approvalCardRule({ bot: "repo", requestKind: "command", prompt: "MCP Tool browser_navigate" })!] },
  });
  t3.projections.set("human-thread", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [thread("human-thread", { projectId: "p-repo", pendingRuntimeRequest: { id: "req-1", kind: "command" } })] } });
  await t3.approver.idle("human-thread");
  assert.deepEqual(t3.reads, [], "a human thread in an adopted project is never read");
  assert.equal(t3.dispatched.length, 0);
  t3.projections.set("main", approval());
  t3.shell({ kind: "thread.updated", thread: waiting("main", "command", { projectId: "p-repo" }) });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1, "the adopted Bot's own chat is still answered");
  t3.approver.stop();
});

test("a question or a secret card is never answered, whatever the rules say", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: ["user_input: Which sample?", "secret: Sign in"] } });
  t3.projections.set("main", { turnItems: [], runtimeRequests: [{ id: "q1", kind: "user_input", status: "pending" }, { id: "s1", kind: "secret", status: "pending" }] });
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main", "user_input")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("a request the projection doesn't describe is left alone rather than guessed at", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", { turnItems: [], runtimeRequests: [{ id: "req-1", kind: "command", status: "pending" }] });
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

// ---------- one answer, and a T3 that isn't there ----------

test("the same request is answered once, however many updates arrive", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);
  t3.approver.stop();
});

test("a T3 that can't be read answers nothing, and the next update tries again", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", approval());
  t3.failProjectionsWhen(() => true);
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.failProjectionsWhen(() => false);
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 1);
  t3.approver.stop();
});

test("a changed card with the same request id is re-read and does not inherit the old approval", async () => {
  const old = approval({ requestId: "req-1", prompt: "npm test" });
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [saved({ requestKind: "command", prompt: "npm test" })] } });
  t3.projections.set("main", old);
  let reads = 0;
  t3.failProjectionsWhen(() => { reads++; if (reads === 2) t3.projections.set("main", approval({ requestId: "req-1", prompt: "rm -rf ~/work" })); return false; });
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(reads, 2);
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

test("a request without a card is left for the next read", async () => {
  const t3 = await harness({ rules: { alwaysAsk: [], allowWithoutAsking: [navRule] } });
  t3.projections.set("main", { turnItems: [], runtimeRequests: [{ id: "req-1", kind: "command", status: "pending" }] });
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  t3.projections.set("main", approval());
  t3.shell({ kind: "thread.updated", thread: waiting("main") });
  await t3.approver.idle("main");
  assert.equal(t3.reads.length, 3);
  assert.equal(t3.dispatched.length, 1);
  t3.approver.stop();
});

test("revoking the rule while rpc connects blocks the answer", async () => {
  const rules = { alwaysAsk: [] as string[], allowWithoutAsking: [navRule] };
  const t3 = await harness({ rules, onRpc: () => { rules.allowWithoutAsking = []; } });
  t3.projections.set("main", approval());
  t3.shell({ kind: "snapshot", snapshot: { threads: [waiting("main")] } });
  await t3.approver.idle("main");
  assert.equal(t3.dispatched.length, 0);
  t3.approver.stop();
});

// ---------- the two helpers ----------

test("awaitsApproval reads the wait T3 reports, not the thread's run status", () => {
  assert.equal(awaitsApproval(waiting("t")), true);
  assert.equal(awaitsApproval(thread("t", { pendingRuntimeRequests: [{ id: "r", kind: "mcp-elicitation", status: "pending" }] })), true);
  assert.equal(awaitsApproval(thread("t", { pendingRuntimeRequest: { id: "r", kind: "user_input" } })), false);
  // A T3 that names no kind is looked at; the projection decides whether it is an approval.
  assert.equal(awaitsApproval(thread("t", { pendingRuntimeRequest: { id: "r" } })), true);
  assert.equal(awaitsApproval(thread("t", { pendingRuntimeRequest: { id: "r", kind: "command", status: "resolved" } })), false);
  assert.equal(awaitsApproval(thread("t")), false);
  assert.equal(awaitsApproval(thread("t", { pendingRuntimeRequest: { id: "r", kind: "command" }, archivedAt: "2026-12-01T00:00:00Z" })), false);
});

test("botThreadOwner covers a Bot's chat, its project and what descends from the chat", () => {
  const bots = [{ slug: "alpha", projectId: "p-alpha", mainThreadId: "main" }];
  assert.equal(botThreadOwner(bots, thread("main"))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("delegated"))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("child", { projectId: "p-other", lineage: { rootThreadId: "main", parentThreadId: "main" } }))?.slug, "alpha");
  assert.equal(botThreadOwner(bots, thread("someone-else", { projectId: "p-user" })), null);
  const adopted = [{ slug: "repo", projectId: "p-repo", mainThreadId: "repo-main", adopted: true }];
  assert.equal(botThreadOwner(adopted, thread("repo-main", { projectId: "p-repo" }))?.slug, "repo");
  assert.equal(botThreadOwner(adopted, thread("human", { projectId: "p-repo" })), null);
});
