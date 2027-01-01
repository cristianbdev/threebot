import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { botSecretsExposed, botSecretsIgnored, commitBotState, ensureBotGitIgnore, ensureBotGitRepo, hasCommits, isGitRepo } from "./bot-git.mts";

test("a sandbox that cannot inspect parent repos disables secret files without interrupting setup", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = execFileSync(process.execPath, [
    "--permission", `--allow-fs-read=${dir}`, `--allow-fs-read=${import.meta.dirname}`,
    `--allow-fs-read=${path.resolve(import.meta.dirname, "../shared")}`,
    "--input-type=module", "-e",
    `import { botSecretsIgnored } from ${JSON.stringify(new URL("./bot-git.mts", import.meta.url).href)};
     console.log(await botSecretsIgnored(process.argv[1]));`, dir,
  ], { encoding: "utf8" });
  assert.equal(result.trim(), "false");
});

test("pending Vault files stay out of initial commits, checkpoints and handoffs on new and existing Bots", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const file = ".bot/secrets/pending";
  await mkdir(path.join(dir, ".bot/secrets"), { recursive: true });
  await writeFile(path.join(dir, file), "pending test value");
  await ensureBotGitRepo(dir);
  assert.equal(git("ls-files", ".bot/secrets"), "");
  // Simulate a pre-upgrade Bot, with an owner's rule and no trailing newline.
  await writeFile(path.join(dir, ".gitignore"), "private/");
  await ensureBotGitRepo(dir);
  assert.equal(git("check-ignore", file), file);
  assert.match(await readFile(path.join(dir, ".gitignore"), "utf8"), /^private\/\n/);
  git("add", "-A");
  assert.equal(git("ls-files", ".bot/secrets"), "");
  await writeFile(path.join(dir, "memory.md"), "ordinary edit");
  await commitBotState(dir);
  assert.equal(git("ls-files", "memory.md"), "memory.md");
  assert.equal(git("log", "--all", "--oneline", "--", ".bot/secrets"), "");
  assert.equal(await readFile(path.join(dir, file), "utf8"), "pending test value");
  await writeFile(path.join(dir, ".bot/.gitignore"), "!secrets/\n");
  assert.equal(await botSecretsIgnored(dir), false);
  await assert.rejects(commitBotState(dir), /secrets/);
  await rm(path.join(dir, ".bot/.gitignore"));
  assert.equal(await botSecretsIgnored(dir), true);
  git("add", "-f", file);
  await assert.rejects(commitBotState(dir), /secrets/);
  assert.equal(git("log", "--all", "--oneline", "--", ".bot/secrets"), "");
});

test("upgrading a Bot never follows a linked ignore file", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const other = path.join(dir, "other");
  await writeFile(other, "untouched");
  await symlink(other, path.join(dir, ".gitignore"));
  await assert.rejects(ensureBotGitIgnore(dir));
  await mkdir(path.join(dir, ".bot/secrets"), { recursive: true });
  await writeFile(path.join(dir, ".bot/secrets/key"), "pending test value");
  await assert.rejects(ensureBotGitRepo(dir), /\.bot\/secrets/, "nothing ignores the secret, so nothing is committed");
  await rm(path.join(dir, ".bot/secrets/key"));
  await ensureBotGitRepo(dir); // With no secret at risk, the Bot can still be committed and moved.
  assert.equal(await hasCommits(dir), true);
  assert.equal(await readFile(other, "utf8"), "untouched");
});

test("ensureBotGitRepo initializes a Bot folder with a commit so T3 ThreadHandoff accepts it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-git-"));
  try {
    await mkdir(path.join(dir, ".bot"), { recursive: true });
    await writeFile(path.join(dir, ".bot", "bot.json"), JSON.stringify({ name: "Scout" }) + "\n");
    await writeFile(path.join(dir, "AGENTS.md"), "# Scout\n");

    const first = await ensureBotGitRepo(dir);
    assert.equal(first.initialized, true);
    assert.equal(first.committed, true);
    assert.equal(await isGitRepo(dir), true);
    assert.equal(await hasCommits(dir), true);

    // Calling again is a clean no-op.
    const second = await ensureBotGitRepo(dir);
    assert.equal(second.initialized, false);
    assert.equal(second.committed, false);

    // Editing memory and calling commitBotState commits only when dirty.
    assert.equal(await commitBotState(dir, "No-op"), false);
    await mkdir(path.join(dir, "memory"), { recursive: true });
    await writeFile(path.join(dir, "memory", "MEMORY.md"), "- Remembered fact\n");
    assert.equal(await commitBotState(dir, "Update memory"), true);
    assert.equal(await commitBotState(dir, "Clean now"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an adopted project's Git is checked for secret files without touching the project", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  assert.equal(await botSecretsExposed(dir), false, "no Git, nothing to copy");
  git("init", "-q");
  assert.equal(await botSecretsExposed(dir), false, "no rule, but no file either");
  await mkdir(path.join(dir, ".bot/secrets"), { recursive: true });
  await writeFile(path.join(dir, ".bot/secrets/key"), "pending test value");
  assert.equal(await botSecretsExposed(dir), true, "Git would add it");
  await writeFile(path.join(dir, ".git/info/exclude"), ".bot/\n");
  assert.equal(await botSecretsExposed(dir), false, "ignored");
  git("add", "-f", ".bot/secrets/key");
  assert.equal(await botSecretsExposed(dir), true, "tracked, whatever the rules say");
  assert.equal(git("status", "--porcelain"), "A  .bot/secrets/key");
});
