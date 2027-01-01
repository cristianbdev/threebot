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

test("a failed local snapshot stops handoff before T3 can copy pending secrets", async () => {
  const service = createHandoffService({
    pool: { adapter: () => assert.fail("handoff must not start") },
    getBot: async () => sampleBot,
    saveBot: async () => assert.fail("placement must not change"),
    localEnvironmentId: async () => "local",
    commitLocalBot: async () => { throw new Error("sensitive path"); },
  });
  await assert.rejects(service.start({ threadId: "thread-nas", targetEnvironmentId: "env-m5", botSlug: "scout" }), /snapshot/i);
});

test("an adopted project moves only when its Git holds no secret files, and is never committed", async () => {
  const start = (exposed: boolean, sourceEnvironmentId: string, started: string[]) => createHandoffService({
    pool: { adapter: () => ({ threadHandoffStart: async () => { started.push(sourceEnvironmentId); return { state: "moving" }; } }) as any },
    getBot: async () => ({ ...sampleBot, adopted: true }),
    saveBot: async () => assert.fail("placement must not change"),
    localEnvironmentId: async () => "env-nas",
    commitLocalBot: async () => assert.fail("the project's own history is the owner's"),
    secretsExposed: async (dir) => { assert.equal(dir, sampleBot.workspaceRoot); return exposed; },
  }).start({ sourceEnvironmentId, threadId: "side-thread", targetEnvironmentId: "env-m5", botSlug: "scout" });
  const started: string[] = [];
  await assert.rejects(start(true, "env-nas", started), (error: Error & { status?: number }) => error.status === 409 && /\.bot\/secrets/.test(error.message));
  assert.deepEqual(started, []);
  await start(false, "env-nas", started);
  await start(true, "env-elsewhere", started); // Its files are on that machine, not here.
  assert.deepEqual(started, ["env-nas", "env-elsewhere"]);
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
