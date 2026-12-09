import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNodeSync, isAllowedSyncPath } from "./node-sync.mts";
import { syncBotSkills } from "./bot-skills-sync.mts";

async function makeNode(prefix: string) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const appDir = path.join(root, ".botapp");
  await mkdir(appDir, { recursive: true });
  const vaultFile = path.join(root, "vault.enc");
  const vaultKeyFile = path.join(root, ".vault-key");
  const sessionSecretFile = path.join(appDir, "session-secret");
  return { root, appDir, vaultFile, vaultKeyFile, sessionSecretFile };
}

test("isAllowedSyncPath allows portable Bot/state files and blocks secrets and traversal", () => {
  assert.equal(isAllowedSyncPath("vault.enc"), true);
  assert.equal(isAllowedSyncPath(".botapp/settings.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/bot.json"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/last-context.md"), true);
  assert.equal(isAllowedSyncPath("scout/memory/MEMORY.md"), true);
  assert.equal(isAllowedSyncPath("scout/library/notes.md"), true);
  assert.equal(isAllowedSyncPath(".vault-key"), false);
  assert.equal(isAllowedSyncPath(".botapp/session-secret"), false);
  assert.equal(isAllowedSyncPath(".botapp/machines/environments.json"), false);
  assert.equal(isAllowedSyncPath("../etc/passwd"), false);
  assert.equal(isAllowedSyncPath("scout/.git/HEAD"), false);
});

test("joinPeer bootstraps vault key and bidirectional sync resolves bot.json conflicts by placementEpoch", async () => {
  const nas = await makeNode("node-nas-");
  const m5 = await makeNode("node-m5-");
  try {
    // Seed NAS with vault key, encrypted vault, session secret, and a Bot at epoch 1.
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot"), { recursive: true });
    await mkdir(path.join(nas.root, "ops", "memory"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));
    await writeFile(path.join(nas.root, "ops", "memory", "MEMORY.md"), "# NAS memory\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });

    // In-memory HTTP bridge from M5 -> NAS.
    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") {
        try { return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body)))); }
        catch (e: any) { return Response.json({ error: e.message }, { status: e.status ?? 400 }); }
      }
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://nas.ts.net", code, self: { id: "env-m5", label: "Air M5", url: "https://m5.ts.net" } });

    // M5 received the vault key, vault ciphertext, session secret, and Ops bot!
    assert.equal((await readFile(m5.vaultKeyFile)).toString(), "0123456789abcdef0123456789abcdef");
    assert.equal(await readFile(m5.sessionSecretFile, "utf8"), "shared-session-secret");
    assert.match(await readFile(path.join(m5.root, "ops", "memory", "MEMORY.md"), "utf8"), /NAS memory/);

    // Simulate failover on M5 while NAS was offline: M5 bumps placementEpoch to 2.
    await writeFile(path.join(m5.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-m5", placementEpoch: 2 }));
    // Even if NAS's file has a newer mtime at epoch 1, M5's epoch 2 wins on sync!
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops", activeEnvironmentId: "env-nas", placementEpoch: 1 }));

    const res = await m5Sync.syncAll();
    assert.equal(res[0].pushed >= 1, true);
    const nasBotAfter = JSON.parse(await readFile(path.join(nas.root, "ops", ".bot", "bot.json"), "utf8"));
    assert.equal(nasBotAfter.activeEnvironmentId, "env-m5");
    assert.equal(nasBotAfter.placementEpoch, 2);
  } finally {
    await rm(nas.root, { recursive: true });
    await rm(m5.root, { recursive: true });
  }
});

test("canonical skills are replicated, and the manifest beside them never is", async () => {
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/SKILL.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/references/notes.md"), true);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.manifest.json"), false, "each machine builds its own manifest");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/.MANIFEST.json"), false, "and a folded name is the same file");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.tmp"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/notes.TMP"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/.hidden"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills"), false, "a folder is not a file to sync");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/stray.md"), false, "a file beside the skill folders is not one");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/BAD/SKILL.md"), false, "a folder name Windows could fold is not a skill");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/CON/SKILL.md"), false, "nor one Windows reserves");
  assert.equal(isAllowedSyncPath("scout/.bot/skills/../escape.md"), false);
  assert.equal(isAllowedSyncPath("scout/.bot/skills/demo/node_modules/x.js"), false);
});

test("a peer receives canonical skills and projects them itself", async () => {
  const nas = await makeNode("node-skills-nas-");
  const m5 = await makeNode("node-skills-m5-");
  try {
    await writeFile(nas.vaultKeyFile, Buffer.from("0123456789abcdef0123456789abcdef"));
    await writeFile(nas.vaultFile, JSON.stringify({ format: "bot-vault", version: 1, data: "cipher" }));
    await writeFile(nas.sessionSecretFile, "shared-session-secret");
    await mkdir(path.join(nas.root, "ops", ".bot", "skills", "demo"), { recursive: true });
    await writeFile(path.join(nas.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
    await writeFile(path.join(nas.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "---\nname: Demo\n---\n");

    const nasSync = createNodeSync({
      botsRoot: nas.root, appDir: nas.appDir, vaultFile: nas.vaultFile,
      vaultKeyFile: nas.vaultKeyFile, sessionSecretFile: nas.sessionSecretFile,
    });
    assert.equal((await nasSync.manifest()).some((entry) => entry.path === "ops/.bot/skills/demo/SKILL.md"), true, "the canonical file is offered");
    assert.equal((await nasSync.manifest()).some((entry) => entry.path.includes(".manifest.json")), false, "the manifest is not");

    const fetcher = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const auth = (init.headers as Record<string, string> | undefined)?.authorization;
      if (u.pathname === "/api/cluster/redeem" && init.method === "POST") return Response.json(await nasSync.redeemJoinCode(JSON.parse(String(init.body))));
      if (!(await nasSync.verifyBearer(auth))) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (u.pathname === "/api/cluster/manifest") return Response.json({ files: await nasSync.manifest() });
      if (u.pathname === "/api/cluster/file" && (!init.method || init.method === "GET")) {
        const file = await nasSync.readSyncFile(u.searchParams.get("path") ?? "");
        return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
      }
      if (u.pathname === "/api/cluster/file" && init.method === "PUT") {
        const body = JSON.parse(String(init.body));
        const applied = await nasSync.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch);
        return Response.json({ applied });
      }
      return new Response("not found", { status: 404 });
    };

    // The gateway's own hook: whatever arrives under `.bot/skills/` is projected on this machine, whose
    // manifest stays its own.
    const m5Sync = createNodeSync({
      botsRoot: m5.root, appDir: m5.appDir, vaultFile: m5.vaultFile,
      vaultKeyFile: m5.vaultKeyFile, sessionSecretFile: m5.sessionSecretFile,
      applyFile: async (rel, write) => {
        const applied = await write();
        if (applied && rel.includes("/.bot/skills/")) await syncBotSkills({ workspaceRoot: path.join(m5.root, rel.split("/")[0]) });
        return applied;
      },
      fetcher,
    });

    const { code } = await nasSync.createJoinCode();
    await m5Sync.joinPeer({ peerUrl: "https://nas.ts.net", code, self: { id: "env-m5", label: "Air M5", url: "https://m5.ts.net" } });

    assert.equal(await readFile(path.join(m5.root, "ops", ".bot", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(await readFile(path.join(m5.root, "ops", ".agents", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "projected here");
    assert.equal(await readFile(path.join(m5.root, "ops", ".claude", "skills", "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n");
    assert.equal(existsSync(path.join(m5.root, "ops", ".bot", "skills", ".manifest.json")), true, "this machine wrote its own manifest");
    assert.equal(existsSync(path.join(nas.root, "ops", ".agents")), false, "the sender projects nothing for the receiver");
  } finally {
    await rm(nas.root, { recursive: true, force: true, maxRetries: 5 });
    await rm(m5.root, { recursive: true, force: true, maxRetries: 5 });
  }
});

/** A directory link that works without extra privileges on Windows; false when this machine refuses it. */
const linkFolder = async (target: string, from: string) => {
  try { await symlink(target, from, process.platform === "win32" ? "junction" : "dir"); return true; }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
};

test("a link in .bot/skills, or on the way to it, is neither walked nor written through", async (t) => {
  const node = await makeNode("node-skills-link-");
  const outside = await mkdtemp(path.join(tmpdir(), "node-skills-outside-"));
  t.after(() => rm(node.root, { recursive: true, force: true, maxRetries: 5 }));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(path.join(node.root, "ops", ".bot"), { recursive: true });
  await writeFile(path.join(node.root, "ops", ".bot", "bot.json"), JSON.stringify({ name: "Ops" }));
  // A skill folder living outside the Bot, linked where the canonical folder goes.
  await mkdir(path.join(outside, "demo"), { recursive: true });
  await writeFile(path.join(outside, "demo", "SKILL.md"), "---\nname: Demo\n---\n");
  if (!(await linkFolder(path.join(outside, "demo"), path.join(node.root, "ops", ".bot", "skills")))) return t.skip("links need extra privileges here");
  const sync = createNodeSync({
    botsRoot: node.root, appDir: node.appDir, vaultFile: node.vaultFile,
    vaultKeyFile: node.vaultKeyFile, sessionSecretFile: node.sessionSecretFile,
  });

  // Nothing under a linked folder is offered to a peer.
  assert.equal((await sync.manifest()).some((entry) => entry.path.includes(".bot/skills")), false);
  // And a peer's bytes are not written through it.
  const refusal = (error: Error & { status?: number }) => error.status === 409;
  await assert.rejects(sync.applyIncomingFile("ops/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.equal(await readFile(path.join(outside, "demo", "SKILL.md"), "utf8"), "---\nname: Demo\n---\n", "the folder it points at is untouched");

  // The same refusal one level up: a `.bot` that is a link to a folder of theirs.
  const elsewhere = path.join(outside, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  await mkdir(path.join(node.root, "peer"), { recursive: true });
  if (!(await linkFolder(elsewhere, path.join(node.root, "peer", ".bot")))) return t.skip("links need extra privileges here");
  assert.equal((await sync.manifest()).some((entry) => entry.path.startsWith("peer/")), false);
  await assert.rejects(sync.applyIncomingFile("peer/.bot/skills/demo/SKILL.md", Buffer.from("---\nname: Other\n---\n"), Date.now() + 60_000), refusal);
  assert.deepEqual(await readdir(elsewhere), [], "no folder or file was created through the link");
});
