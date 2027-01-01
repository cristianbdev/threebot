// Keeps non-adopted Bot folders as clean Git repositories with at least one commit.
// T3 Code's native `ThreadHandoff` requires a Git repo with >=1 commit to move a thread (and its
// conversation + edits) to another machine; turning every Bot folder into a Git repo unlocks
// native T3 handoffs and gives Bot memory/persona clean history for free.
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { BOT_SECRETS_DIR } from "./bot-secret-file.mts";
import { hasGitMarker } from "./adopted-bots.mts";

const execFileAsync = promisify(execFile);

const GIT_IGNORE_ENTRIES = [
  `${BOT_SECRETS_DIR}/`,
  ".bot/tmp/",
  ".bot/*.tmp",
  "*.tmp",
  ".DS_Store",
];

async function git(dir: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: dir,
    timeout: timeoutMs,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Threebot",
      GIT_AUTHOR_EMAIL: "threebot@local",
      GIT_COMMITTER_NAME: "Threebot",
      GIT_COMMITTER_EMAIL: "threebot@local",
    },
  });
  return stdout.trim();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!existsSync(path.join(dir, ".git"))) return false;
  try {
    return (await git(dir, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

export async function hasCommits(dir: string): Promise<boolean> {
  try {
    await git(dir, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** Run before publishing botFile instructions, including on upgrade, before T3 can checkpoint a file. */
export async function ensureBotGitIgnore(dir: string) {
  const ignoreFile = path.join(dir, ".gitignore");
  const file = await open(ignoreFile, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    const named = await lstat(ignoreFile);
    if (!stat.isFile() || stat.nlink !== 1 || !named.isFile() || named.dev !== stat.dev || named.ino !== stat.ino) {
      throw new Error("Cannot safely update this Bot's .gitignore.");
    }
    const existing = await file.readFile("utf8");
    const lines = new Set(existing.split(/\r?\n/));
    const missing = GIT_IGNORE_ENTRIES.filter((entry) => !lines.has(entry));
    if (!missing.length) return;
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    await file.appendFile(prefix + missing.join("\n") + "\n");
  } finally {
    await file.close();
  }
}

// A nested ignore file or a later negation can undo a rule. Even a working rule
// cannot protect a file already in the index.
export async function botSecretsIgnored(dir: string): Promise<boolean> {
  try {
    // A sandbox may allow the Bot folder but deny the search for a parent repo.
    if (!await hasGitMarker(dir)) return true;
    await git(dir, ["check-ignore", "-q", "--", `${BOT_SECRETS_DIR}/`]);
    return !await git(dir, ["ls-files", "--", BOT_SECRETS_DIR]);
  } catch {
    return false;
  }
}

/** Whether Git has, or would add, a file in .bot/secrets/. An adopted project isn't snapshotted here, but T3 still copies it. */
export async function botSecretsExposed(dir: string): Promise<boolean> {
  try {
    if (!await hasGitMarker(dir)) return false;
    return Boolean(await git(dir, ["ls-files", "--cached", "--others", "--exclude-standard", "--", BOT_SECRETS_DIR]));
  } catch {
    return true;
  }
}

async function stageBotState(dir: string) {
  if (await botSecretsExposed(dir)) throw new Error("Git could include .bot/secrets in this snapshot.");
  await git(dir, ["add", "-A", "--", ".", `:(exclude,glob)**/${BOT_SECRETS_DIR}/**`]);
}

/**
 * Ensures `dir` is a Git repository with at least one commit so T3's `ThreadHandoff` can move
 * threads in it. Safe to call repeatedly; never touches adopted user repos.
 */
export async function ensureBotGitRepo(dir: string): Promise<{ initialized: boolean; committed: boolean }> {
  let initialized = false;
  if (!(await isGitRepo(dir))) {
    await git(dir, ["init", "-b", "main"]).catch(() => git(dir, ["init"]));
    initialized = true;
  }
  await ensureBotGitIgnore(dir).catch(() => {}); // A .gitignore we may not touch: staging still checks for secrets.
  if (!(await hasCommits(dir))) {
    await stageBotState(dir);
    const status = await git(dir, ["status", "--porcelain"]);
    if (status) {
      await git(dir, ["commit", "-m", "Initialize Bot workspace"]);
      return { initialized, committed: true };
    }
    await git(dir, ["commit", "--allow-empty", "-m", "Initialize Bot workspace"]);
    return { initialized, committed: true };
  }
  return { initialized, committed: false };
}

/**
 * Commits pending Bot workspace changes (metadata, memory, instructions, library) before a
 * cross-machine handoff so T3 Code's `ThreadHandoff` moves a clean state.
 */
export async function commitBotState(dir: string, message = "Sync Bot state"): Promise<boolean> {
  await ensureBotGitRepo(dir);
  await stageBotState(dir);
  const status = await git(dir, ["status", "--porcelain"]);
  if (!status) return false;
  await git(dir, ["commit", "-m", message]);
  return true;
}
