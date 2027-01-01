import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { appendFile, chmod, copyFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_BOT_SECRET_BYTES, readBotSecretFile } from "./bot-secret-file.mts";
import { createGatewaySecretMasker, secretForms } from "./secret-mask.mts";
import { createVault, decrypt, encrypt } from "./vault.mts";
import { createBotTools, type BotRef, type McpAuth, type ToolResult } from "./vault-mcp.mts";

const posix = process.platform !== "win32";
const SECRET = "gen-4f9K2x-Backup!Pass";
const PEM = `-----BEGIN OPENSSH PRIVATE KEY-----\n${"b3BlbnNzaC1rZXktdjE4AAAABG5vbmUAAAAEbm9uZQ".repeat(2)}\nAAAAB3NzaC1yc2EAAAADAQABAAABgQC7\n-----END OPENSSH PRIVATE KEY-----\n`;

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "threebot-secret-")));
  const bots = new Map<string, BotRef>();
  for (const slug of ["scout", "other"]) {
    await mkdir(path.join(dir, slug, ".bot", "secrets"), { recursive: true });
    bots.set(`thread-${slug}`, { slug, workspaceRoot: path.join(dir, slug), openTasksInstanceId: `${slug}-1` });
  }
  const paths = { file: path.join(dir, "data", "vault.enc"), keyFile: path.join(dir, "data", ".vault-key") };
  const vault = createVault(paths);
  const logs: string[] = [];
  const typed: string[] = [];
  const t3Secrets = path.join(dir, "t3-secrets");
  await mkdir(t3Secrets);
  const tools = createBotTools({
    vault, findBotByThread: async (id) => bots.get(id) ?? null, log: (line) => logs.push(line),
    listTabs: async () => [{ tabId: "1", url: "https://pbs.example.com/login" }], typeIntoTab: async ({ text }) => typed.push(text),
    secretsDir: t3Secrets, tokenDir: path.join(dir, "tokens"),
  });
  t.after(async () => { tools.stop(); await tools.ready; await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const folder = (slug = "scout") => path.join(dir, slug, ".bot", "secrets");
  const write = async (content: string | Uint8Array = SECRET, name = "key", slug = "scout") => {
    const file = path.join(folder(slug), name);
    await writeFile(file, content, { mode: 0o600 });
    return file;
  };
  const call = async (name: string, args: Record<string, unknown>, slug = "scout", auth: McpAuth = { botSlug: slug, legacy: false }) => {
    const result = await tools.callTool(name, { threadId: `thread-${slug}`, ...args }, auth) as ToolResult;
    const text = result.content[0]!.text;
    return { error: result.isError ? text : null, text, out: result.isError ? null : JSON.parse(text) };
  };
  const save = (args: Record<string, unknown>, slug?: string, auth?: McpAuth) => call("vault_save_login", { website: "https://pbs.example.com", title: "PBS admin", ...args }, slug, auth);
  const value = async (id: string) => (await createVault(paths).get(id, { reveal: true }))?.password;
  const secretFile = async (content: string) => { const file = path.join(t3Secrets, "card"); await writeFile(file, content, { mode: 0o600 }); return file; };
  return { dir, paths, vault, logs, typed, folder, write, call, save, value, secretFile };
}
const exists = (file: string) => stat(file).then(() => true, () => false);

test("a generated secret goes from the Bot's file into the Vault, and nowhere else", async (t) => {
  const s = await setup(t);
  const file = await s.write(`${SECRET}\n`);
  const saved = await s.save({ botFile: file, username: "root@pam", hints: "Web console" });
  assert.equal(saved.error, null);
  assert.deepEqual([saved.out.saved, saved.out.updated, saved.out.apiToken, saved.out.fileDeleted], [true, false, false, true]);
  assert.equal(saved.out.finalNewlineRemoved, "\n");
  assert.equal(await s.value(saved.out.loginId), SECRET, "a fresh gateway reads it, without the shell's newline");
  assert.equal(await exists(file), false);
  // A relative path starts at the Bot's folder, not at the gateway's.
  await s.write(PEM, "ssh");
  const key = await s.save({ botFile: ".bot/secrets/ssh", title: "SSH key" });
  assert.equal(await s.value(key.out.loginId), PEM, "a key file keeps every byte, its last newline included");

  const list = await s.call("vault_list", {});
  assert.match((await s.call("vault_secret_file", { loginId: saved.out.loginId })).error!, /never read/);
  assert.match((await s.call("vault_fill_password", { loginId: key.out.loginId })).error!, /key file/);
  assert.equal((await s.call("vault_fill_password", { loginId: saved.out.loginId })).error, null);
  assert.deepEqual(s.typed, [SECRET]);
  for (const text of [saved.text, key.text, list.text, JSON.stringify(await s.vault.list()), ...s.logs]) {
    assert.ok(!text.includes(SECRET) && !text.includes("b3BlbnNz"));
    assert.ok(!text.includes("savedBy"));
  }
});

test("a stale botFile instruction cannot save a file Git can see", async (t) => {
  const s = await setup(t);
  const cwd = path.join(s.dir, "scout");
  execFileSync("git", ["init", "-q"], { cwd });
  const botFile = await s.write();
  await writeFile(path.join(cwd, ".gitignore"), ".bot/secrets/\n!.bot/secrets/\n");
  assert.match((await s.save({ botFile })).error!, /Git could include/);
  assert.equal(await readFile(botFile, "utf8"), SECRET);
  assert.deepEqual(await s.vault.list(), []);
  await writeFile(path.join(cwd, ".gitignore"), ".bot/secrets/\n");
  assert.equal((await s.save({ botFile })).error, null);
});

test("only a private regular file directly in the Bot's own secrets folder is read, and a refused one stays", async (t) => {
  const s = await setup(t);
  const refused = async (botFile: unknown, why: RegExp) => {
    const { error } = await s.save({ botFile });
    assert.match(error ?? "saved", why);
    assert.ok(!error!.includes(SECRET));
  };
  const outside = path.join(s.dir, "outside");
  await writeFile(outside, SECRET, { mode: 0o600 });
  const own = path.join(s.dir, "scout", ".env");
  await writeFile(own, SECRET, { mode: 0o600 });
  const nested = path.join(s.folder(), "sub");
  await mkdir(nested);
  await writeFile(path.join(nested, "key"), SECRET, { mode: 0o600 });
  const others = await s.write(SECRET, "key", "other");
  for (const file of [outside, own, path.join(nested, "key"), others, "../other/.bot/secrets/key", s.paths.keyFile, "/dev/zero", s.folder()]) await refused(file, /botFile must be|can't be read/);
  await refused(path.join(s.folder(), "gone"), /can't be read/);
  await refused(SECRET, /can't be read|botFile must be/); // The value where the path belongs isn't repeated.
  await refused({ path: own }, /must be a path/);

  await refused(await s.write(Buffer.from([1, 2, 0, 255, 9, 8, 7, 6, 5]), "bin"), /base64/);
  await refused(await s.write(Buffer.from([0xff, 0xfe, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47]), "latin"), /base64/);
  await refused(await s.write(`\uFEFF${SECRET}`, "bom"), /UTF-8/);
  await refused(await s.write("a".repeat(MAX_BOT_SECRET_BYTES + 1), "big"), /too large: at most 8 KB/);
  await refused(await s.write("\n", "empty"), /empty or too short/);
  await refused(await s.write("1234567", "short"), /at least 8/);
  await link(others, path.join(s.folder(), "hard"));
  await refused(path.join(s.folder(), "hard"), /hard link/);
  if (posix) {
    await symlink(own, path.join(s.folder(), "soft"));
    await refused(path.join(s.folder(), "soft"), /no links/);
    execFileSync("mkfifo", ["-m", "600", path.join(s.folder(), "fifo")]);
    await refused(path.join(s.folder(), "fifo"), /regular file/);
    const open = await s.write(SECRET, "open");
    await chmod(open, 0o640);
    await refused(open, /chmod 600/);
    // The whole folder pointing elsewhere is a link too.
    await rename(s.folder(), `${s.folder()}-real`);
    await symlink(s.folder("other"), s.folder());
    await refused(path.join(s.folder(), "key"), /no links/);
  }
  assert.equal((await s.vault.list()).length, 0);
  for (const file of [outside, own, others]) assert.equal(await readFile(file, "utf8"), SECRET);
});

test("a file swapped between the check and the read is refused", { skip: !posix }, async (t) => {
  const s = await setup(t);
  const root = path.join(s.dir, "scout");
  const victim = await s.write("the-other-bots-secret", "key", "other");
  const file = await s.write();
  await assert.rejects(readBotSecretFile(root, file, async () => { await rm(file); await symlink(victim, file); }), /can't be read/);
  await rm(file);
  await s.write();
  // The folder is swapped for a link instead: the open lands on the other Bot's file, the second look says so.
  await assert.rejects(readBotSecretFile(root, file, async () => { await rename(s.folder(), `${s.folder()}-x`); await symlink(s.folder("other"), s.folder()); }), /no links|changed/);
  await rm(s.folder());
  await rename(`${s.folder()}-x`, s.folder());
  await assert.rejects(readBotSecretFile(root, file, async () => { await rm(file); execFileSync("mkfifo", ["-m", "600", file]); }), /regular file/);
  await rm(file);
  // Something newer in its place after the read is never deleted.
  const read = await readBotSecretFile(root, await s.write());
  await appendFile(file, "-newer");
  assert.equal(await read.remove(), false);
  assert.equal(await readFile(file, "utf8"), `${SECRET}-newer`);
  // The same size, and a clock too coarse to show the change.
  const again = await readBotSecretFile(root, await s.write());
  await writeFile(file, SECRET.toUpperCase());
  assert.equal(await again.remove(), false);
  assert.equal(await readFile(file, "utf8"), SECRET.toUpperCase());
  assert.deepEqual((await readdir(s.folder())), ["key"]);
});

test("the file stays until the secret is on disk and readable, and a retry finishes the job", { skip: !posix || process.getuid!() === 0 }, async (t) => {
  const s = await setup(t);
  const data = path.dirname(s.paths.file);
  const first = await s.save({ botFile: await s.write(), title: "First" });
  const file = await s.write("a-second-secret");
  await chmod(data, 0o500);
  const failed = await s.save({ botFile: file });
  await chmod(data, 0o700);
  assert.match(failed.error!, /don't count on it being saved.*still there/);
  assert.ok(!failed.error!.includes("a-second-secret"));
  assert.equal(await readFile(file, "utf8"), "a-second-secret");

  // The key is gone from disk (memory still has it), so a restart couldn't open the vault: nothing changes, not even on a rotation.
  await rename(s.paths.keyFile, `${s.paths.keyFile}.away`);
  assert.match((await s.save({ botFile: file })).error!, /still there/);
  assert.match((await s.save({ botFile: file, title: "First", replaceLoginId: first.out.loginId })).error!, /still there/);
  assert.equal(await exists(file), true);
  assert.equal((await s.vault.get(first.out.loginId, { reveal: true }))!.password, SECRET);
  await rename(`${s.paths.keyFile}.away`, s.paths.keyFile);

  const retried = await s.save({ botFile: file });
  assert.equal(retried.error, null);
  assert.equal(await s.value(retried.out.loginId), "a-second-secret");
  assert.equal(await exists(file), false);
  assert.equal((await s.vault.list()).length, 2, "the retry doesn't add a copy");
  assert.equal(await s.value(first.out.loginId), SECRET);
});

test("a Bot replaces only an entry it generated itself, by naming it", async (t) => {
  const s = await setup(t);
  const owner = await s.vault.create({ type: "login", website: "pbs.example.com", username: "Root@pam", title: "Mine", password: "owner-password" });
  const refused = async (args: Record<string, unknown>, why: RegExp, slug = "scout", auth?: McpAuth) => {
    const file = await s.write("attempted-value", "try", slug);
    assert.match((await s.save({ botFile: file, ...args }, slug, auth)).error ?? "saved", why);
    assert.equal(await readFile(file, "utf8"), "attempted-value");
  };
  await refused({ username: "root@pam" }, /isn't yours to replace/);
  await refused({ username: "root@pam", replaceLoginId: owner.id }, /only replace an entry you saved/);

  const mine = await s.save({ botFile: await s.write(), username: "backup@pbs", apiToken: true });
  await refused({ username: "backup@pbs" }, new RegExp(`pass replaceLoginId "${mine.out.loginId}"`));
  await refused({ username: "other-user", replaceLoginId: mine.out.loginId }, /another site or username/);
  await refused({ website: "https://evil.example", username: "backup@pbs", replaceLoginId: mine.out.loginId }, /another site/);
  await refused({ username: "backup@pbs", replaceLoginId: mine.out.loginId }, /only replace an entry you saved/, "other");
  await refused({ username: "backup@pbs", title: "Theirs" }, /may be the only copy.*new entry/, "other"); // Never "ask the user to remove it".
  // Another Bot's token or the shared one can't pass for this Bot.
  await refused({}, /belongs to another Bot/, "scout", { botSlug: "other", legacy: false });
  await refused({}, /own tool access/, "scout", { botSlug: null, legacy: true });
  assert.equal(await s.value(owner.id), "owner-password");
  assert.equal(await s.value(mine.out.loginId), SECRET);

  const rotated = await s.save({ botFile: await s.write("rotated-value"), username: "backup@pbs", replaceLoginId: mine.out.loginId });
  assert.deepEqual([rotated.out.updated, rotated.out.loginId, rotated.out.apiToken], [true, mine.out.loginId, true]);
  assert.equal(await s.value(mine.out.loginId), "rotated-value");

  // Once the owner edits it, it is the owner's.
  await s.vault.update(mine.out.loginId, { password: "owner-changed-it" });
  await refused({ username: "backup@pbs", replaceLoginId: mine.out.loginId }, /nobody changed since/);
  assert.equal(await s.value(mine.out.loginId), "owner-changed-it");
});

test("the secret part of a key file can't be saved as the username or in the website, which every Bot sees", async (t) => {
  const s = await setup(t);
  const part = "hunter2-Zx81qq/+";
  const files: Record<string, string> = {
    env: `DB_USER=sam\nDB_PASSWORD=${part}\n`, json: JSON.stringify({ user: "sam", db: { password: { value: part } } }),
    url: `postgres://sam:${part.replace("/", "_")}@db.example.com/app`, netrc: `machine db.example.com login sam password ${part}`,
  };
  for (const [name, content] of Object.entries(files)) {
    const secret = name === "url" ? part.replace("/", "_") : part;
    for (const where of [{ username: secret }, { website: `https://db.example.com/${encodeURIComponent(secret)}` }, { website: `https://db.example.com/?k=${secret}` }]) {
      const file = await s.write(content, name);
      const { error } = await s.save({ botFile: file, title: name, ...where });
      assert.match(error ?? "saved", /contain the secret/, `${name} ${JSON.stringify(where)}`);
      assert.ok(!error!.includes(secret));
      assert.equal(await exists(file), true);
    }
  }
  for (const [content, website] of [["WEBHOOK_URL=https://hooks.example.com/T01/x9y8z7w6v5u4t3s2r1\n", "https://hooks.example.com/T01/x9y8z7w6v5u4t3s2r1"], [JSON.stringify({ url: "https://blob.example.com/c?sig=x9y8z7w6v5u4t3s2r1" }), "https://blob.example.com/c?sig=x9y8z7w6v5u4t3s2r1"]]) {
    assert.match((await s.save({ botFile: await s.write(content!), title: "Hook", website })).error ?? "saved", /contain the secret/);
  }
  assert.deepEqual(await s.vault.list(), []);
  // What a key file says about its account is fine there.
  const google = { client_email: "bot@sample-project-1234.example.com", token_uri: "https://oauth2.example.com/token", private_key: "abcDEF1234567890" };
  assert.equal((await s.save({ botFile: await s.write(JSON.stringify(google)), title: "Google", website: google.token_uri, username: google.client_email })).error, null);
  assert.equal((await s.save({ botFile: await s.write(JSON.stringify({ auth: { user: "scout-bot", password: "Zk39fjKQ02jfkQ9slP" } })), title: "Registry", username: "scout-bot" })).error, null);
  assert.equal((await s.save({ botFile: await s.write("AUTH_USER=admin@example.com\nAUTH_PASSWORD=Zk39fjKQ02jfkQ9slP\n"), title: "Mail", username: "admin@example.com" })).error, null);
  assert.equal((await s.save({ botFile: await s.write("aws_access_key_id=AKIA1234567890ABCDEF\naws_secret_access_key=Zk39fjKQ02jfkQ9slP\n"), title: "AWS", username: "AKIA1234567890ABCDEF" })).error, null);
});

test("neither a card nor an import replaces a generated key, and two keys for one site both stay", async (t) => {
  const s = await setup(t);
  const key = await s.save({ botFile: await s.write(PEM), title: "Backup key" });
  const second = await s.save({ botFile: await s.write(), title: "Second key" });
  assert.notEqual(second.out.loginId, key.out.loginId);
  const card = await s.call("vault_save_login", { website: "pbs.example.com", title: "Backup key", secretFile: await s.secretFile("typed-by-the-user") });
  assert.equal(card.out.updated, false);
  await s.vault.importItems([{ type: "login", website: "pbs.example.com", title: "Backup key", password: "imported-one" }]);
  assert.equal(await s.value(key.out.loginId), PEM);
  assert.equal(await s.value(second.out.loginId), SECRET);
  assert.match((await s.save({ botFile: await s.write("new-secret-value"), title: "New", hints: "it is new-secret-value" })).error!, /contain the secret/);
  assert.match((await s.save({ botFile: await s.write(PEM, "pem"), title: "New", hints: PEM.trim() })).error!, /contain the secret/);
  assert.match((await s.save({ botFile: ".bot/secrets/key", title: "" })).error!, /Give a title/);
});

test("a generated key outlives edits, saves and imports; only a new password typed in the app ends that", async (t) => {
  const s = await setup(t);
  const key = await s.save({ botFile: await s.write(PEM), title: "Backup key" });
  const id = key.out.loginId;
  // The edit form sends every field but the password.
  await s.vault.update(id, { title: "Backup key", website: "https://pbs.example.com", username: "", hints: "Offsite too", botCanRead: false });
  // The same value with other hints updates the entry, and it stays guarded.
  await s.vault.importItems([{ type: "login", website: "pbs.example.com", title: "Backup key", password: PEM, hints: "From a CSV" }]);
  const card = await s.call("vault_save_login", { website: "pbs.example.com", title: "Backup key", secretFile: await s.secretFile("an-api-token-1") }, "other");
  assert.notEqual(card.out.loginId, id);
  await s.vault.importItems([{ type: "login", website: "pbs.example.com", title: "Backup key", password: "imported-one" }], { replacePasswords: true });
  assert.equal(await s.value(id), PEM);
  assert.match((await s.save({ botFile: await s.write(), title: "Backup key", replaceLoginId: id })).error!, /nobody changed since/);

  await s.vault.remove(card.out.loginId);
  await s.vault.update(id, { password: "typed-in-the-app" });
  const update = await s.call("vault_save_login", { website: "pbs.example.com", title: "Backup key", secretFile: await s.secretFile("from-a-card") });
  assert.equal(update.error, null);
  assert.ok(!(await s.value(id))!.includes("BEGIN"));
});

test("a sync that replaces vault.enc keeps generated secrets, unless the other machine deleted them", async (t) => {
  const s = await setup(t);
  const peerFile = path.join(s.dir, "peer.enc");
  await s.vault.create({ type: "login", website: "shared.example.com", password: "shared-password" });
  await copyFile(s.paths.file, peerFile);
  const peer = createVault({ file: peerFile, keyFile: s.paths.keyFile });
  const from = (source: string, target: string) => async () => { await copyFile(source, target); return true; };
  const titles = async (vault: typeof peer) => (await vault.list()).map((x) => x.title).sort();

  const key = await s.save({ botFile: await s.write(), title: "Backup key" });
  await peer.create({ type: "login", website: "b.example.com", title: "Made on B", password: "b-password" });
  assert.deepEqual(await s.vault.applySynced(from(peerFile, s.paths.file)), { applied: true, restored: true });
  assert.deepEqual(await titles(createVault(s.paths)), ["Backup key", "Made on B", "shared.example.com"]);
  assert.equal(await exists(`${s.paths.file}.before-sync`), false);

  // B takes it, then an older copy of it arrives after a rotation here: the newer value stays.
  assert.deepEqual(await peer.applySynced(from(s.paths.file, peerFile)), { applied: true, restored: false });
  await s.save({ botFile: await s.write("rotated-value"), title: "Backup key", replaceLoginId: key.out.loginId });
  await peer.create({ type: "contact", name: "Sam" });
  await s.vault.applySynced(from(peerFile, s.paths.file));
  assert.equal(await s.value(key.out.loginId), "rotated-value");

  // A crash right after the other file landed: the next start still has it, and the next write makes it permanent.
  await copyFile(s.paths.file, `${s.paths.file}.before-sync`);
  await copyFile(peerFile, s.paths.file);
  const restarted = createVault(s.paths);
  assert.equal((await restarted.get(key.out.loginId, { reveal: true }))!.password, "rotated-value");
  await restarted.create({ type: "contact", name: "Ada" });
  assert.equal(await exists(`${s.paths.file}.before-sync`), false);
  assert.equal(await s.value(key.out.loginId), "rotated-value");

  await peer.applySynced(from(s.paths.file, peerFile));
  await peer.remove(key.out.loginId);
  assert.deepEqual(await restarted.applySynced(from(peerFile, s.paths.file)), { applied: true, restored: false });
  assert.equal(await restarted.get(key.out.loginId), null, "deleted there on purpose");
  assert.deepEqual(await restarted.applySynced(async () => false), { applied: false, restored: false });
});

test("a key survives an interrupted sync, edits on another machine and a clock that is ahead", async (t) => {
  const s = await setup(t);
  const peerFile = path.join(s.dir, "peer.enc");
  const peer = createVault({ file: peerFile, keyFile: s.paths.keyFile });
  const from = (source: string, target: string) => async () => { await copyFile(source, target); return true; };
  const passwords = async (vault: typeof peer) => (await Promise.all((await vault.list()).map((x) => vault.get(x.id, { reveal: true })))).map((x) => x!.password).sort();
  const rotate = async (value: string) => assert.equal((await s.save({ botFile: await s.write(value), title: "Key", replaceLoginId: id })).error, null);
  const id = (await s.save({ botFile: await s.write("version-1-key"), title: "Key" })).out.loginId;
  await copyFile(s.paths.file, peerFile);

  // Rotated here while only the hints changed there: the new value and the new hints.
  await rotate("version-2-key");
  await peer.update(id, { hints: "Edited there" });
  await s.vault.applySynced(from(peerFile, s.paths.file));
  assert.deepEqual(await passwords(s.vault), ["version-2-key"]);
  assert.equal((await s.vault.get(id))!.hints, "Edited there");
  assert.match((await s.save({ botFile: await s.write("version-x-key"), title: "Key", replaceLoginId: id })).error!, /nobody changed since/);

  // Changed on both machines: both values stay, and passing the files around settles.
  const other = await s.save({ botFile: await s.write("second-v1-key"), title: "Second" });
  await copyFile(s.paths.file, peerFile);
  await peer.reload();
  await s.save({ botFile: await s.write("second-v2-key"), title: "Second", replaceLoginId: other.out.loginId });
  await peer.update(other.out.loginId, { password: "typed-there" });
  const [a, b] = [path.join(s.dir, "a.enc"), path.join(s.dir, "b.enc")];
  await copyFile(s.paths.file, a); await copyFile(peerFile, b);
  await s.vault.applySynced(from(b, s.paths.file));
  await peer.applySynced(from(a, peerFile));
  assert.deepEqual(await passwords(s.vault), ["second-v2-key", "typed-there", "version-2-key"]);
  await peer.applySynced(from(s.paths.file, peerFile));
  assert.equal((await s.vault.applySynced(from(peerFile, s.paths.file))).restored, false, "no more changes to send");
  assert.deepEqual(await passwords(peer), await passwords(s.vault));

  // A file dated ahead of this clock: the completed one is newer still, or it would lose again and again.
  await copyFile(s.paths.file, peerFile);
  await peer.reload();
  await s.save({ botFile: await s.write("third-key-1"), title: "Third" });
  await peer.create({ type: "contact", name: "Sam" });
  const ahead = Date.now() + 60_000;
  const dated = async () => { await copyFile(peerFile, s.paths.file); await utimes(s.paths.file, ahead / 1000, ahead / 1000); return true; };
  assert.equal((await s.vault.applySynced(dated)).restored, true);
  assert.ok((await stat(s.paths.file)).mtimeMs > ahead);
  // One dated earlier: completed, it must not look newer than a login saved there while it was on its way.
  await copyFile(peerFile, path.join(s.dir, "early.enc"));
  await s.save({ botFile: await s.write("fourth-key-1"), title: "Fourth" });
  const early = Date.now() - 60_000;
  assert.equal((await s.vault.applySynced(async () => { await copyFile(path.join(s.dir, "early.enc"), s.paths.file); await utimes(s.paths.file, early / 1000, early / 1000); return true; })).restored, true);
  const dateNow = (await stat(s.paths.file)).mtimeMs;
  assert.ok(dateNow > early && dateNow < early + 100, `${dateNow - early}`);

  // A crash after another file landed, then a second sync, one refused and one that breaks: the key is still there.
  const stale = path.join(s.dir, "stale.enc");
  await copyFile(peerFile, stale);
  for (const second of [from(stale, s.paths.file), async () => false, async () => { throw new Error("disk"); }]) {
    await copyFile(s.paths.file, `${s.paths.file}.before-sync`);
    await copyFile(stale, s.paths.file);
    await createVault(s.paths).applySynced(second).catch(() => {});
    assert.ok((await passwords(createVault(s.paths))).includes("third-key-1"));
    assert.equal(await exists(`${s.paths.file}.before-sync`), false);
  }
});

test("a sync that arrives while the vault can't be opened keeps its generated secrets for later", async (t) => {
  const s = await setup(t);
  const peerFile = path.join(s.dir, "peer.enc");
  await s.vault.create({ type: "contact", name: "Sam" });
  await copyFile(s.paths.file, peerFile);
  const id = (await s.save({ botFile: await s.write(), title: "Key" })).out.loginId;
  const arrive = async () => { await copyFile(peerFile, s.paths.file); return true; };
  const away = `${s.paths.keyFile}.away`;
  await rename(s.paths.keyFile, away);
  const locked = createVault(s.paths);
  await locked.applySynced(arrive);
  await locked.applySynced(arrive); // The first copy isn't overwritten by the file that lacks the key.
  await rename(away, s.paths.keyFile);
  assert.equal(await s.value(id), SECRET);

  // The copy kept from before the sync can't be read for a moment: it isn't deleted either.
  const vault = createVault(s.paths);
  await vault.create({ type: "contact", name: "Ada" });
  const original = fs.readFile;
  const mock = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]).endsWith(".before-sync")) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    return original.apply(fs, args);
  });
  await vault.applySynced(arrive);
  mock.mock.restore();
  assert.equal(await s.value(id), SECRET);
});

test("owner edits and deletions win over a later offline Bot rotation in either sync direction", async (t) => {
  const s = await setup(t);
  const make = async (title: string) => (await s.save({ botFile: await s.write(), title, apiToken: true })).out.loginId;
  const edited = await make("Edited"), deleted = await make("Deleted"), unchanged = await make("Same value");
  const peerFile = path.join(s.dir, "owner.enc");
  await copyFile(s.paths.file, peerFile);
  const peer = createVault({ file: peerFile, keyFile: s.paths.keyFile });
  await peer.update(edited, { hints: "private", botCanRead: false, website: "https://owner.example.com" });
  await peer.update(unchanged, { botCanRead: false });
  await peer.remove(deleted);
  for (const [id, value] of [[edited, "replacement-1"], [deleted, "replacement-2"]]) {
    assert.equal((await s.save({ botFile: await s.write(value), replaceLoginId: id, apiToken: true })).error, null);
  }
  const before = path.join(s.dir, "before.enc");
  await copyFile(s.paths.file, before);
  const send = (file: string, to: typeof peer) => to.applySynced(async () => { await copyFile(file, to.file); return true; });
  await send(peerFile, s.vault);
  await send(before, peer);
  for (const vault of [s.vault, peer]) {
    const key = (await vault.get(edited, { reveal: true }))!;
    assert.equal(key.password, "replacement-1");
    assert.equal(key.botCanRead, false);
    assert.equal(key.website, "https://owner.example.com");
    assert.equal(key.hints, "private");
    assert.equal(key.savedBy, undefined);
    assert.equal((await vault.get(unchanged))!.botCanRead, false);
    assert.equal(await vault.get(deleted), null);
    const recovered = (await vault.list()).find((x) => x.id !== edited && x.id !== unchanged)!;
    assert.equal((await vault.get(recovered.id, { reveal: true }))!.password, "replacement-2");
    assert.equal(recovered.botCanRead, false);
    assert.equal(recovered.website, undefined);
    assert.equal((await vault.get(recovered.id, { reveal: true }))!.savedBy, undefined);
  }
  await send(before, peer);
  await send(peerFile, s.vault);
  assert.equal((await send(s.paths.file, peer)).restored, false);
  assert.equal((await peer.list()).length, 3);
  assert.equal(await peer.get(deleted), null);
});

test("offline rotations cannot replace an owner's password or restore Bot access on another branch", async (t) => {
  const s = await setup(t);
  const create = async (title: string) => (await s.save({ botFile: await s.write(), title, apiToken: true })).out.loginId;
  const typed = await create("Login"), revoked = await create("Token");
  const machine = async (name: string) => {
    const file = path.join(s.dir, name);
    await copyFile(s.paths.file, file);
    return createVault({ file, keyFile: s.paths.keyFile });
  };
  const owner = await machine("owner"), third = await machine("third");
  const send = (file: string, to: typeof owner) => to.applySynced(async () => { await copyFile(file, to.file); return true; });
  await owner.update(typed, { password: "typed-by-owner", botCanRead: false });
  await owner.update(revoked, { botCanRead: false });
  for (const [id, value] of [[typed, "offline-password-1"], [revoked, "offline-token-2"]]) {
    assert.equal((await s.save({ botFile: await s.write(value), replaceLoginId: id })).error, null);
  }
  const rotated = await machine("rotated");
  await send(owner.file, s.vault);
  await send(rotated.file, owner);
  await third.saveGenerated({ website: "https://pbs.example.com", password: "third-token-3" }, { savedBy: "scout/scout-1", replaceId: revoked });
  await send(third.file, s.vault);
  await send(owner.file, third);
  for (const vault of [s.vault, third]) {
    const entries = await Promise.all((await vault.list()).map((x) => vault.get(x.id, { reveal: true })));
    assert.equal(entries.find((x) => x!.id === typed)!.password, "typed-by-owner");
    assert.deepEqual(entries.map((x) => x!.password).sort(), ["offline-password-1", "offline-token-2", "third-token-3", "typed-by-owner"]);
    for (const entry of entries) {
      assert.equal(entry!.botCanRead, false);
      assert.equal(entry!.savedBy, undefined);
      if (entry!.id !== typed && entry!.id !== revoked) assert.equal(entry!.website, undefined);
    }
  }
});

test("a later unrelated sync can't turn Bot access back on, whoever edited or rotated before", async (t) => {
  for (const scenario of ["same value", "rotated before the edit", "new password typed"] as const) {
    const s = await setup(t);
    const id = (await s.save({ botFile: await s.write(), apiToken: true })).out.loginId;
    const file = path.join(s.dir, "peer.enc");
    await copyFile(s.paths.file, file);
    const peer = createVault({ file, keyFile: s.paths.keyFile });
    const send = (from: string, to: typeof peer) => to.applySynced(async () => { await copyFile(from, to.file); return true; });
    if (scenario === "rotated before the edit") await s.save({ botFile: await s.write("rotated-key-1"), replaceLoginId: id, apiToken: true });
    // Edited once by the owner on both machines, so neither copy is the Bot's any more.
    await peer.update(id, { hints: "older note", botCanRead: true });
    await s.vault.update(id, { hints: "note", ...(scenario === "new password typed" ? { password: "typed-password" } : {}) });
    const stale = path.join(s.dir, "stale.enc");
    await copyFile(s.paths.file, stale);
    await s.vault.update(id, { botCanRead: false });
    const password = await s.value(id);
    // The peer never saw the revocation; its file, or an old copy of ours, arrives because of some other change.
    await peer.create({ type: "contact", name: "Sam" });
    for (const from of [file, stale]) {
      await send(from, s.vault);
      assert.equal((await s.vault.get(id))!.botCanRead, false, `${scenario}: still off here`);
      assert.equal(await s.value(id), password, `${scenario}: the value stays`);
    }
    await send(s.paths.file, peer);
    assert.equal((await peer.get(id))!.botCanRead, false, `${scenario}: off on the other machine too`);
    assert.equal((await send(file, s.vault)).restored, false, `${scenario}: both agree, so the sync ends`);
    // The owner can still turn it on again, and that travels like any other edit.
    await peer.update(id, { botCanRead: true });
    await send(file, s.vault);
    assert.equal((await s.vault.get(id))!.botCanRead, true, `${scenario}: on again`);
  }
});

test("removing a spare copy or editing something else elsewhere never undoes the owner's turn-off", async (t) => {
  const s = await setup(t);
  const id = (await s.save({ botFile: await s.write(), username: "root@pam", apiToken: true })).out.loginId;
  const file = path.join(s.dir, "peer.enc");
  await copyFile(s.paths.file, file);
  const peer = createVault({ file, keyFile: s.paths.keyFile });
  const send = (from: string, to: typeof peer) => to.applySynced(async () => { await copyFile(from, to.file); return true; });
  const agree = async () => { await send(file, s.vault); await send(s.paths.file, peer); assert.equal((await send(file, s.vault)).restored, false); };
  // The Bot rotates here while the owner types a password there; only the peer hears about both.
  await peer.update(id, { password: "typed-on-peer" });
  await s.save({ botFile: await s.write("rotated-key-2"), username: "root@pam", replaceLoginId: id, apiToken: true });
  await send(s.paths.file, peer);
  const copy = (await peer.list()).find((x) => x.id !== id)!;
  assert.ok(!("spare" in copy) && !("accessAt" in copy), "the app and Bots don't see the sync's own marks");
  await s.vault.update(id, { botCanRead: false });
  await peer.remove(copy.id);
  await agree();
  for (const vault of [s.vault, peer]) {
    const entries = await Promise.all((await vault.list()).map((x) => vault.get(x.id, { reveal: true })));
    assert.deepEqual(entries.map((x) => [x!.id, x!.password, x!.botCanRead, x!.username]), [[id, "typed-on-peer", false, "root@pam"]]);
  }
  // Turned off on one machine; on the other, which hasn't heard, a later edit of the hints.
  const token = (await s.save({ botFile: await s.write("token-value-1"), title: "Token", apiToken: true })).out.loginId;
  await send(s.paths.file, peer);
  await s.vault.update(token, { botCanRead: false });
  await new Promise((resolve) => setTimeout(resolve, 3));
  await peer.update(token, { hints: "later note" });
  await agree();
  for (const vault of [s.vault, peer]) {
    const entry = await vault.get(token);
    assert.deepEqual([entry!.botCanRead, entry!.hints], [false, "later note"]);
  }
});

test("a password typed on a machine with an older Threebot isn't the Bot's to replace", async (t) => {
  const s = await setup(t);
  const id = (await s.save({ botFile: await s.write(), apiToken: true })).out.loginId;
  const file = path.join(s.dir, "old.enc");
  await copyFile(s.paths.file, file);
  // The older version changes only the fields it knows: savedBy and the value's id stay.
  const key = await readFile(s.paths.keyFile);
  const payload = decrypt(key, JSON.parse(await readFile(file, "utf8"))) as { items: Record<string, unknown>[] };
  Object.assign(payload.items[0]!, { password: "typed-by-owner", updatedAt: new Date(Date.now() + 5).toISOString() });
  await writeFile(file, JSON.stringify(encrypt(key, payload)));
  await s.vault.applySynced(async () => { await copyFile(file, s.paths.file); return true; });
  assert.equal(await s.value(id), "typed-by-owner");
  assert.match((await s.save({ botFile: await s.write("bots-new-value"), replaceLoginId: id })).error ?? "saved", /only replace an entry you saved/);
  assert.ok((await Promise.all((await s.vault.list()).map((x) => s.value(x.id)))).includes(SECRET), "the Bot's own value is kept beside it");
});

test("a half-written safety copy is set aside once, and later syncs go on", async (t) => {
  const s = await setup(t);
  await s.save({ botFile: await s.write() });
  const before = `${s.paths.file}.before-sync`;
  await writeFile(before, (await readFile(s.paths.file, "utf8")).slice(0, 60));
  const vault = createVault(s.paths);
  for (let i = 0; i < 3; i++) assert.deepEqual(await vault.applySynced(async () => false), { applied: false, restored: false });
  assert.equal((await readdir(path.dirname(s.paths.file))).filter((name) => name.includes(".before-sync")).length, 1);
});

test("replaying a rotation after deleting its conflict copy keeps the typed password", async (t) => {
  const s = await setup(t);
  const id = (await s.save({ botFile: await s.write(), apiToken: true })).out.loginId;
  const file = path.join(s.dir, "peer.enc");
  await copyFile(s.paths.file, file);
  const peer = createVault({ file, keyFile: s.paths.keyFile });
  await peer.update(id, { password: "typed-password", botCanRead: false });
  await s.save({ botFile: await s.write("rotated-key-1"), replaceLoginId: id });
  const send = () => peer.applySynced(async () => { await copyFile(s.paths.file, file); return true; });
  await send();
  await peer.remove((await peer.list()).find((x) => x.id !== id)!.id);
  await send();
  assert.equal((await peer.get(id, { reveal: true }))?.password, "typed-password");
  assert.equal((await peer.list()).length, 1);
});

test("concurrent sibling rotations keep one usable login and respect a later revocation", async (t) => {
  const s = await setup(t);
  const id = (await s.save({ botFile: await s.write(), apiToken: true })).out.loginId;
  const file = path.join(s.dir, "peer.enc");
  await copyFile(s.paths.file, file);
  const peer = createVault({ file, keyFile: s.paths.keyFile });
  const send = (file: string, to: typeof peer) => to.applySynced(async () => { await copyFile(file, to.file); return true; });
  const snapshots = new Map<string, string>();
  for (const [vault, password] of [[s.vault, "first-rotation"], [peer, "second-rotation"]] as const) {
    await vault.saveGenerated({ website: "https://pbs.example.com", password }, { savedBy: "scout/scout-1", replaceId: id });
    const snapshot = path.join(s.dir, password);
    await copyFile(vault.file, snapshot);
    snapshots.set(password, snapshot);
  }
  await send(snapshots.get("second-rotation")!, s.vault);
  await send(snapshots.get("first-rotation")!, peer);
  await send(s.paths.file, peer);
  await send(file, s.vault);
  const login = await peer.get(id, { reveal: true });
  assert.equal(login?.website, "https://pbs.example.com");
  const extra = (await peer.list()).find((x) => x.id !== id)!;
  assert.equal(extra.botCanRead, false);
  assert.equal(extra.website, undefined);
  const other = (await peer.get(extra.id, { reveal: true }))!.password!;
  assert.deepEqual([login?.password, other].sort(), ["first-rotation", "second-rotation"]);
  const owner = createVault({ file: snapshots.get(other)!, keyFile: s.paths.keyFile });
  await owner.update(id, { botCanRead: false });
  await send(file, owner);
  await send(owner.file, peer);
  assert.equal((await peer.get(id, { reveal: true }))?.password, other);
  assert.equal((await peer.list()).length, 2);
  assert.ok((await peer.list()).every((x) => x.botCanRead === false));
  assert.equal((await send(file, owner)).restored, false);
});

test("a generated secret the owner removed stays removed on every machine", async (t) => {
  const s = await setup(t);
  const id = (await s.save({ botFile: await s.write(), title: "Key" })).out.loginId;
  const machine = async (name: string) => { const file = path.join(s.dir, `${name}.enc`); await copyFile(s.paths.file, file); return { file, vault: createVault({ file, keyFile: s.paths.keyFile }) }; };
  const [b, c] = [await machine("b"), await machine("c")];
  const send = (from: string, to: { file: string; vault: typeof s.vault }) => to.vault.applySynced(async () => { await copyFile(from, to.file); return true; });
  const a = { file: s.paths.file, vault: s.vault };
  // Given a new password first, then removed; B made a newer change without having seen it.
  await a.vault.update(id, { password: "typed-by-the-owner" });
  await a.vault.remove(id);
  await b.vault.create({ type: "contact", name: "Sam" });
  await send(b.file, a);
  assert.equal(await a.vault.get(id), null);
  await send(a.file, c);
  await send(c.file, b);
  for (const { vault } of [b, c]) assert.deepEqual((await vault.list()).map((x) => x.type), ["contact"]);
});

test("a read of the vault file that began before a reload can't bring back an old list", async (t) => {
  const s = await setup(t);
  await s.vault.create({ type: "login", website: "a.example.com", password: "first-password" });
  await s.vault.reload();
  const original = fs.readFile;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    const data = await original.apply(fs, args);
    if (first && args[0] === s.paths.file) { first = false; await held; }
    return data;
  });
  const slow = s.vault.list();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await s.vault.reload();
  const key = await s.save({ botFile: await s.write() });
  release();
  assert.equal((await slow).length, 2);
  await s.vault.create({ type: "contact", name: "Later" });
  assert.equal(await s.value(key.out.loginId), SECRET);
});

test("masking knows a key file's parts, and a slow earlier refresh can't drop a newer secret", async (t) => {
  const s = await setup(t);
  let slow: (() => void) | null = null;
  const masker = createGatewaySecretMasker({
    env: null,
    vault: { list: async () => { const items = await s.vault.list(); if (slow === null) await new Promise<void>((resolve) => { slow = resolve; }); return items; }, get: s.vault.get },
  });
  const early = masker.refresh();
  while (!slow) await new Promise((resolve) => setImmediate(resolve));
  const data = "Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZg==";
  await s.save({ botFile: await s.write(JSON.stringify({ kdf: null, data, created: "2026-12-30" }, null, 2)), title: "PBS key" });
  await s.save({ botFile: await s.write(PEM), title: "SSH" });
  await s.save({ botFile: await s.write() });
  const late = masker.refresh();
  (slow as () => void)();
  await Promise.all([early, late]);
  assert.equal(masker.maskText(`the password is ${SECRET}.`), "the password is [REDACTED].");
  assert.ok(!masker.maskText(`"data": "${data}"`).includes(data));
  assert.ok(!masker.maskText("line AAAAB3NzaC1yc2EAAAADAQABAAABgQC7 of it").includes("AAAAB3"));
  await s.save({ botFile: await s.write("# made 2026\nPASSWORD=Zk39fjKQ02jfkQ9slP\nPIN: 'x'\n"), title: "env" });
  await s.save({ botFile: await s.write(`{"password":"Tr0ub4dor\\u00263-horse","note":"x"}`), title: "json" });
  const google = { type: "service_account", project_id: "sample-project-1234", private_key_id: "0a1b2c3d4e5f60718293", token_uri: "https://oauth2.googleapis.com/token", client_email: "bot@sample-project-1234.example.com", password: "correcthorsebattery" };
  await s.save({ botFile: await s.write(JSON.stringify(google)), title: "google" });
  await s.save({ botFile: await s.write("PASSPHRASE=correct-horse-staple\nURL=https://db.example.com/x1\nadmin:lettersonly\n482913574620183745\nabandon ability able about above\n"), title: "mixed" });
  await masker.refresh();
  const shapes: Record<string, string[]> = {
    "DATABASE_URL=postgres://app:plainletters@db.example.com/app\nWEBHOOK_URL=https://hooks.example.com/T01/x9y8z7w6v5u4t3s2r1\n": ["plainletters", "x9y8z7w6v5u4t3s2r1"],
    '{"recovery_codes":["a1b2c-3d4e5","f6g7h-8i9j0"],"password":{"value":"onlyletters"},"pin":84736251}': ["a1b2c-3d4e5", "f6g7h-8i9j0", "onlyletters", "84736251"],
    'PASSWORD="quotedletters" # rotated\n': ["quotedletters"],
    "codes:\n  - k1l2m-3n4o5\n  - p6q7r-8s9t0\n": ["k1l2m-3n4o5", "p6q7r-8s9t0"],
    "machine db.example.com login sam password netrcletters": ["netrcletters"],
    "db.example.com:5432:app:sam:pgpassletters": ["pgpassletters"],
    '"barestringletters"': ["barestringletters"],
    "PGPASSWORD=Zk39fjKQ02\nSSHPASS=onlyletters\nDBPASSWORD=otherletters\n": ["Zk39fjKQ02", "onlyletters", "otherletters"],
  };
  for (const [content, parts] of Object.entries(shapes)) for (const part of parts) assert.ok(secretForms(content).includes(part), `${part} in ${secretForms(content)}`);
  assert.deepEqual(secretForms("KEY_FILE=/etc/ssl/private\nAUTH_PROVIDER=cloudflare\nDEBUG_TOKEN=undefined\nTOKEN=Zk39fjKQ02jfkQ9slP\n").filter((form) => !form.includes("\n")), ["Zk39fjKQ02jfkQ9slP"]);
  // What people write in any sentence isn't masked because a saved file mentions it.
  assert.deepEqual(secretForms("OPENAI_MODEL=claude-sonnet-4-5\nAWS_REGION=ap-southeast-2\nAUTH_USER=admin@example.com\nBYPASS=everything\nDATA=x9y8z7w6-v5u4t3s2\n").filter((form) => !form.includes("\n")), ["x9y8z7w6-v5u4t3s2"]);
  assert.deepEqual(secretForms('{"author":"Threebot","codename":"Something"}').filter((form) => !form.startsWith("{")), []);
  for (const text of ["https://oauth2.googleapis.com/token", "sample-project-1234", "https://db.example.com/x1", "service_account"]) assert.equal(masker.maskText(text), text);
  for (const part of ["correcthorsebattery", "correct-horse-staple", "lettersonly", "482913574620183745", "abandon ability able about above", "Zk39fjKQ02jfkQ9slP", "Tr0ub4dor&3-horse", "Tr0ub4dor\\u00263-horse"]) assert.ok(!masker.maskText(`it is ${part} ok`).includes(part), part);
  assert.equal(masker.maskText('"created": "2026-12-30", "kdf": null'), '"created": "2026-12-30", "kdf": null');
});
