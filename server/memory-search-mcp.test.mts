import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMemorySearchTools, MEMORY_SEARCH_TOOLS } from "./memory-search-mcp.mts";
import { createBotTools } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const textOf = (result: ToolResult) => result.content.map((part) => part.text).join("\n");

async function directory(t: import("node:test").TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "memory-search-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

/** A Bot folder with memory, a note and a journal, plus the shared file the tools read. */
async function fixture(t: import("node:test").TestContext) {
  const root = await directory(t);
  const botDir = path.join(root, "bots", "alpha");
  const sharedFile = path.join(root, "bots", ".botapp", "shared-memory.md");
  await mkdir(path.join(botDir, "memory", "notes"), { recursive: true });
  await mkdir(path.dirname(sharedFile), { recursive: true });
  await writeFile(path.join(botDir, "memory", "MEMORY.md"), "# Memory\n\n## Normas\n- [decision] Nunca abrir un PR sin autorización.\n");
  await writeFile(path.join(botDir, "memory", "notes", "gateway.md"), "# Gateway\n\nEl gateway sirve el MCP en /mcp/bot.\n");
  await writeFile(path.join(botDir, "memory", "log.md"), "# Log\n\n- 2026-05-01 Revisé el gateway.\n");
  await writeFile(sharedFile, "# Shared\n\n- Nombre: Alex Rivera\n");
  return { root, botDir, sharedFile };
}

test("the bot MCP server lists memory_search as a read-only tool beside the Vault's", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const tools = createBotTools({
    vault: {} as Parameters<typeof createBotTools>[0]["vault"],
    findBotByThread: async (threadId) => (threadId === "main" ? { slug: "alpha", workspaceRoot: botDir, dataDir: botDir, adopted: false } : null),
    listTabs: async () => [],
    typeIntoTab: async () => {},
    extra: { tools: MEMORY_SEARCH_TOOLS, call: createMemorySearchTools({ sharedFile }), instructions: "Memory search too." },
  });

  const list = await tools.handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const listed = (list!.result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }).tools;
  const search = listed.find((tool) => tool.name === "memory_search");
  assert.ok(search);
  assert.equal(search.annotations?.readOnlyHint, true);
  assert.ok(listed.some((tool) => tool.name === "vault_list"));

  const init = await tools.handleRpc({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
  const instructions = (init!.result as { instructions: string }).instructions;
  assert.match(instructions, /Memory search too\./u);

  const alphaAuth: { botSlug: string | null; legacy: boolean } = { botSlug: "alpha", legacy: false };
  const call = async (args: Record<string, unknown>, auth = alphaAuth) => {
    const response = await tools.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_search", arguments: args } }, auth);
    return response!.result as ToolResult;
  };

  // Legacy shared bearer is rejected so it cannot read another Bot's memory by threadId.
  const legacyDenied = await call({ query: "autorización", threadId: "main" }, { botSlug: null, legacy: true });
  assert.equal(legacyDenied.isError, true);
  assert.match(textOf(legacyDenied), /own MCP credentials/u);

  const memory = JSON.parse(textOf(await call({ query: "autorización", threadId: "main" })));
  assert.equal(memory.query, "autorización");
  assert.equal(memory.scope, "all");
  assert.equal(memory.results[0].path, "memory/MEMORY.md");
  assert.match(memory.results[0].snippet, /Nunca abrir un PR/u);

  const note = JSON.parse(textOf(await call({ query: "gateway", threadId: "main", scope: "notes", limit: 1 })));
  assert.equal(note.results.length, 1);
  assert.equal(note.results[0].path, "memory/notes/gateway.md");
  assert.equal(note.truncated, true);

  const shared = JSON.parse(textOf(await call({ query: "Alex", threadId: "main", scope: "shared" })));
  assert.equal(shared.results[0].path, ".botapp/shared-memory.md");

  // A Bot made from a project keeps its memory in `.bot/`, and the paths it reads say so.
  const adopted = createMemorySearchTools({ sharedFile });
  const adoptedResult = await adopted("memory_search", { query: "gateway", threadId: "main" }, {
    botFor: async () => ({ slug: "beta", workspaceRoot: "/projects/beta", dataDir: botDir, adopted: true }),
    auth: { botSlug: "beta", legacy: false },
  });
  assert.equal(JSON.parse(textOf(adoptedResult)).results[0].path, ".bot/memory/notes/gateway.md");
});

test("memory_search refuses another Bot's thread, a missing thread and bad arguments", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const call = createMemorySearchTools({ sharedFile });
  const context = {
    botFor: async (threadId: unknown) => {
      if (threadId !== "main") throw new Error("That threadId isn't a Bot's main conversation.");
      return { slug: "alpha", workspaceRoot: botDir, dataDir: botDir, adopted: false };
    },
    auth: { botSlug: "alpha", legacy: false },
  };

  const refused = await call("memory_search", { query: "gateway", threadId: "elsewhere" }, context);
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /main conversation/u);

  const noThread = await call("memory_search", { query: "gateway" }, context);
  assert.equal(noThread.isError, true);
  assert.match(textOf(noThread), /main conversation/u);

  const noContext = await call("memory_search", { query: "gateway", threadId: "main" }, {});
  assert.equal(noContext.isError, true);
  assert.match(textOf(noContext), /threadId/u);

  const empty = await call("memory_search", { query: "   ", threadId: "main" }, context);
  assert.equal(empty.isError, true);
  assert.match(textOf(empty), /query is required/u);

  const long = await call("memory_search", { query: "x".repeat(501), threadId: "main" }, context);
  assert.equal(long.isError, true);
  assert.match(textOf(long), /500 characters/u);

  const scope = await call("memory_search", { query: "gateway", threadId: "main", scope: "everything" }, context);
  assert.equal(scope.isError, true);
  assert.match(textOf(scope), /scope must be one of/u);

  const limit = await call("memory_search", { query: "gateway", threadId: "main", limit: 31 }, context);
  assert.equal(limit.isError, true);
  assert.match(textOf(limit), /limit must be a whole number/u);

  const noFolder = await call("memory_search", { query: "gateway", threadId: "main" }, { botFor: async () => ({ slug: "alpha" }), auth: { botSlug: "alpha", legacy: false } });
  assert.equal(noFolder.isError, true);
  assert.match(textOf(noFolder), /no folder/u);

  const unknown = await call("memory_other", { query: "gateway", threadId: "main" }, context);
  assert.equal(unknown.isError, true);
  assert.match(textOf(unknown), /Unknown tool/u);
});

test("a search reads the files it names, and the tool says how many", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const lines: string[] = [];
  const call = createMemorySearchTools({ sharedFile, log: (line) => lines.push(line) });
  const result = await call("memory_search", { query: "gateway", threadId: "main" }, { botFor: async () => ({ slug: "alpha", dataDir: botDir }), auth: { botSlug: "alpha", legacy: false } });
  const found = JSON.parse(textOf(result));
  assert.equal(found.searchedFiles, 4);
  assert.ok(found.totalMatches >= 2);
  assert.deepEqual(lines.length, 1);
  assert.match(lines[0], /memory: alpha searched 4 file\(s\) for "gateway"/u);
});
