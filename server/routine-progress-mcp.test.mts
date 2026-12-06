import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRoutineProgressTools, ROUTINE_PROGRESS_TOOLS } from "./routine-progress-mcp.mts";
import { createBotTools } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

async function directory(t: import("node:test").TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "routine-progress-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("the bot MCP server lists the progress tools beside the Vault's", async (t) => {
  const botDir = await directory(t);
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => (threadId === "main" ? { slug: "alpha", workspaceRoot: botDir } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: { tools: ROUTINE_PROGRESS_TOOLS, call: createRoutineProgressTools(), instructions: "Progress too." },
  });
  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = (list!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.deepEqual(names.filter((name) => name.startsWith("routine_progress_")).sort(), ["routine_progress_read", "routine_progress_save"]);
  assert.ok(names.includes("vault_list"));
  const init = await tools.handleRpc({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
  assert.match((init!.result as { instructions: string }).instructions, /Progress too/u);

  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await tools.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
    return response!.result as ToolResult;
  };
  assert.equal(JSON.parse(textOf(await call("routine_progress_read", { routineId: "task-1", threadId: "main" }))).progress, null);
  const saved = JSON.parse(textOf(await call("routine_progress_save", { routineId: "task-1", threadId: "main", content: "Handled up to #40." })));
  assert.equal(saved.progress, "Handled up to #40.");
  assert.equal(saved.bytes, Buffer.byteLength("Handled up to #40."));
  assert.equal(JSON.parse(textOf(await call("routine_progress_read", { routineId: "task-1", threadId: "main" }))).progress, "Handled up to #40.");
  assert.equal(JSON.parse(textOf(await call("routine_progress_save", { routineId: "task-1", threadId: "main", content: "" }))).progress, null);
});

test("progress tools refuse another Bot's thread, an unknown routine and a secret", async (t) => {
  const botDir = await directory(t);
  const call = createRoutineProgressTools();
  const context = { botFor: async (threadId: unknown) => {
    if (threadId !== "main") throw new Error("That threadId isn't a Bot's main conversation.");
    return { slug: "alpha", workspaceRoot: botDir };
  } };
  const refused = await call("routine_progress_read", { routineId: "task-1", threadId: "elsewhere" }, context);
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /main conversation/u);

  const badId = await call("routine_progress_save", { routineId: "../../etc/passwd", threadId: "main", content: "x" }, context);
  assert.equal(badId.isError, true);
  assert.match(textOf(badId), /routineId/u);

  const secret = await call("routine_progress_save", { routineId: "task-1", threadId: "main", content: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, context);
  assert.equal(secret.isError, true);
  assert.match(textOf(secret), /Vault/u);

  const noFolder = await call("routine_progress_read", { routineId: "task-1", threadId: "main" }, { botFor: async () => ({ slug: "alpha" }) });
  assert.equal(noFolder.isError, true);
  assert.match(textOf(noFolder), /no folder/u);

  const noThread = await call("routine_progress_read", { routineId: "task-1" }, {});
  assert.equal(noThread.isError, true);
  assert.match(textOf(noThread), /threadId/u);

  const unknown = await call("routine_progress_other", { routineId: "task-1", threadId: "main" }, context);
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /Unknown tool/u);
});
