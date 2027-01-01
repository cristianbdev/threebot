import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandoffService } from "./handoff.mts";
import type { Bot } from "./main-bot.mts";

const sampleBot: Bot = {
  slug: "scout", workspaceRoot: "/tmp/bots/scout", name: "Scout", label: "Researcher",
  shape: "circle", color: "#5b8def", section: null, pinned: false, hidden: false,
  primary: false, creator: false, notifications: true,
  projectId: "proj-nas", mainThreadId: "thread-nas", createdAt: "2026-12-01T00:00:00Z",
  adopted: false, environmentId: "local", dataDir: "/tmp/bots/scout",
};

test("a Bot moves only when its Git holds no secret files, whether or not it could be committed", async () => {
  const start = async (bot: Partial<Bot>, { exposed = false, commitFails = false, from = "env-nas" } = {}) => {
    const calls: string[] = [];
    await createHandoffService({
      pool: { adapter: () => ({ threadHandoffStart: async () => { calls.push("start"); return { state: "moving" }; } }) as any },
      getBot: async () => ({ ...sampleBot, ...bot }),
      saveBot: async () => assert.fail("placement must not change"),
      localEnvironmentId: async () => "env-nas",
      commitLocalBot: async () => { calls.push("commit"); if (commitFails) throw new Error("sensitive path"); return true; },
      secretsExposed: async (dir) => { assert.equal(dir, sampleBot.workspaceRoot); return exposed; },
    }).start({ sourceEnvironmentId: from, threadId: "side-thread", targetEnvironmentId: "env-m5", botSlug: "scout" })
      .catch((error: Error & { status?: number }) => { assert.equal(error.status, 409); assert.match(error.message, /\.bot\/secrets/); assert.ok(!error.message.includes("sensitive")); calls.push("refused"); });
    return calls;
  };
  assert.deepEqual(await start({}), ["commit", "start"]);
  assert.deepEqual(await start({}, { exposed: true }), ["commit", "refused"]);
  assert.deepEqual(await start({}, { exposed: true, commitFails: true }), ["commit", "refused"]);
  // A nested repo with edits or a signing key that isn't there: T3 decides, as before.
  assert.deepEqual(await start({}, { commitFails: true }), ["commit", "start"]);
  // An adopted project's history is the owner's: checked, never committed.
  assert.deepEqual(await start({ adopted: true }), ["start"]);
  assert.deepEqual(await start({ adopted: true }, { exposed: true }), ["refused"]);
  // Its files are on that other machine, not here.
  assert.deepEqual(await start({ adopted: true }, { exposed: true, from: "env-elsewhere" }), ["start"]);
});

test("handoff commits local Bot workspace, invokes T3 threadHandoff.start, and records new placement", async () => {
  const calls: Array<{ env: string | null | undefined; op: string; arg: unknown }> = [];
  let committed = false;
  let savedPatch: Record<string, unknown> | null = null;

  const service = createHandoffService({
    pool: {
      adapter: (env) => ({
        threadHandoffOptions: async (threadId: string) => {
          calls.push({ env, op: "options", arg: threadId });
          return { options: [{ environmentId: "env-m5", label: "Air M5", reachable: true }] };
        },
        threadHandoffStart: async (input: unknown) => {
          calls.push({ env, op: "start", arg: input });
          return { state: "moved", targetEnvironmentId: "env-m5", targetProjectId: "proj-m5", targetThreadId: "thread-m5" };
        },
        threadHandoffCancel: async (input: unknown) => { calls.push({ env, op: "cancel", arg: input }); return {}; },
        threadHandoffAdopt: async (threadId: string) => { calls.push({ env, op: "adopt", arg: threadId }); return {}; },
      }) as any,
    },
    getBot: async (slug) => (slug === "scout" ? sampleBot : null),
    saveBot: async (_slug, patch) => { savedPatch = patch; return { ...sampleBot, ...patch }; },
    localEnvironmentId: async () => "env-nas",
    commitLocalBot: async () => { committed = true; return true; },
    now: () => "2026-12-06T22:00:00.000Z",
  });

  const opts = await service.options({ environmentId: "env-nas", threadId: "thread-nas" });
  assert.equal(opts.supported, true);
  assert.equal(opts.options.length, 1);

  const moved = await service.start({
    sourceEnvironmentId: "env-nas",
    threadId: "thread-nas",
    targetEnvironmentId: "env-m5",
    botSlug: "scout",
  });
  assert.equal(committed, true);
  assert.equal(moved.handoff.targetThreadId, "thread-m5");
  assert.equal((savedPatch as any)?.activeEnvironmentId, "env-m5");
  assert.equal((savedPatch as any)?.mainThreadId, "thread-m5");
  assert.equal((savedPatch as any)?.placementEpoch, 1);
  assert.equal((savedPatch as any)?.placements["env-nas"].role, "moved_away");
  assert.equal((savedPatch as any)?.placements["env-m5"].role, "active");

  await service.adopt({ environmentId: "env-m5", threadId: "thread-m5" });
  assert.equal(calls.at(-1)?.op, "adopt");
});
