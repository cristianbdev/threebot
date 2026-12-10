// The canonical skill folder, its projection into the harness folders, and the manifest that keeps both honest.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AdoptedBot, Git } from "./adopted-bots.mts";
import {
  adoptSkillToCanonical,
  cleanupAdoptedSkills,
  inspectBotSkillsSync,
  isSkillSlug,
  syncBotSkills,
  validateManifest,
  SYNC_MAX_FILE_BYTES,
  SYNC_MAX_FILES_PER_SKILL,
} from "./bot-skills-sync.mts";

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const read = (root: string, rel: string) => readFile(path.join(root, ...rel.split("/")), "utf8");
const exists = (root: string, rel: string) => existsSync(path.join(root, ...rel.split("/")));
const manifestOf = async (root: string) => JSON.parse(await read(root, ".bot/skills/.manifest.json"));

async function workspace(t: { after: (fn: () => unknown) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "bot-skills-sync-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

async function put(root: string, rel: string, text: string | Buffer) {
  const full = path.join(root, ...rel.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, text);
}

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\nBody.\n`;

/** A canonical skill: `SKILL.md` plus whatever files are given. */
async function canonical(root: string, slug: string, extra: Record<string, string> = {}, name = "Demo skill") {
  await put(root, `.bot/skills/${slug}/SKILL.md`, SKILL(name));
  for (const [rel, text] of Object.entries(extra)) await put(root, `.bot/skills/${slug}/${rel}`, text);
}

/** A directory link that works without extra privileges on Windows. */
const linkDir = async (target: string, from: string) => {
  try { await symlink(target, from, process.platform === "win32" ? "junction" : "dir"); return true; }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
};

/** git's answer for the files it tracks, without a repo: what `git ls-files` would print. */
const fakeGit = (tracked: string[]): Git => async (_cwd, args) => {
  assert.equal(args[0], "ls-files", `unexpected git call: ${args.join(" ")}`);
  const asked = args.slice(3).map((entry) => entry.replace(/^:\(literal\)/u, ""));
  return tracked.filter((file) => asked.some((p) => file === p || file.startsWith(`${p}/`))).join("\0");
};

const adoptedAt = (root: string, extra: Partial<AdoptedBot> = {}): AdoptedBot => ({
  slug: "project-bot",
  path: root,
  environmentId: "local",
  projectId: "p1",
  adoptedAt: "2026-01-01T00:00:00.000Z",
  git: { exclude: path.join(root, ".git", "info", "exclude"), prefix: "" },
  files: [{ path: "CLAUDE.local.md", mode: "created" }],
  createdDirs: [],
  codexTrust: false,
  ...extra,
});

test("a canonical skill is copied into both harness folders and hashed in the manifest", async (t) => {
  const root = await workspace(t);
  await canonical(root, "review", { "references/guide.md": "Read the guide.\n", "scripts/run.sh": "echo hi\n" });
  const result = await syncBotSkills({ workspaceRoot: root });

  assert.deepEqual(result.canonical.map(({ slug, title, description }) => ({ slug, title, description })), [{ slug: "review", title: "Demo skill", description: "Does Demo skill things." }]);
  assert.deepEqual(result.canonical[0].targets.map(({ root: folder, status }) => ({ folder, status })), [
    { folder: ".agents/skills", status: "synced" },
    { folder: ".claude/skills", status: "synced" },
  ]);
  assert.equal(result.summary.written, 6, "three files in each of two folders");
  for (const folder of [".agents/skills", ".claude/skills"]) {
    assert.equal(await read(root, `${folder}/review/references/guide.md`), "Read the guide.\n");
    assert.equal(await read(root, `${folder}/review/scripts/run.sh`), "echo hi\n");
  }
  const manifest = await manifestOf(root);
  assert.equal(manifest.version, 1);
  assert.deepEqual(Object.keys(manifest.projections).sort(), [
    ".agents/skills/review/SKILL.md",
    ".agents/skills/review/references/guide.md",
    ".agents/skills/review/scripts/run.sh",
    ".claude/skills/review/SKILL.md",
    ".claude/skills/review/references/guide.md",
    ".claude/skills/review/scripts/run.sh",
  ]);
  assert.deepEqual(manifest.projections[".agents/skills/review/references/guide.md"], {
    slug: "review",
    targetRoot: ".agents/skills",
    sha256: sha("Read the guide.\n"),
    createdByThreebot: true,
  });
  assert.deepEqual(manifest.createdDirs, [
    ".agents",
    ".agents/skills",
    ".agents/skills/review",
    ".agents/skills/review/references",
    ".agents/skills/review/scripts",
    ".claude",
    ".claude/skills",
    ".claude/skills/review",
    ".claude/skills/review/references",
    ".claude/skills/review/scripts",
  ]);

  // A second sync has nothing to do, and does not rewrite the manifest.
  const before = await stat(path.join(root, ".bot/skills/.manifest.json"));
  const again = await syncBotSkills({ workspaceRoot: root });
  assert.equal(again.summary.written, 0);
  assert.equal(again.summary.unchanged, 6);
  assert.equal((await stat(path.join(root, ".bot/skills/.manifest.json"))).mtimeMs, before.mtimeMs);
  assert.deepEqual(again.canonical[0].targets.map((target) => target.status), ["synced", "synced"]);

  // Updating the canonical skill marks unmodified copies as pending and replaces them on the next sync.
  const v2 = SKILL("Demo skill v2");
  await put(root, ".bot/skills/review/SKILL.md", v2);
  const beforeUpdate = await inspectBotSkillsSync({ workspaceRoot: root });
  assert.deepEqual(beforeUpdate.canonical[0].targets.map((target) => target.status), ["pending", "pending"]);
  assert.equal(beforeUpdate.managedPaths.length, 6, "outdated managed copies are still recognized as Threebot's");

  const updated = await syncBotSkills({ workspaceRoot: root });
  assert.equal(updated.summary.written, 2, "both copies of SKILL.md are updated");
  assert.equal(updated.summary.unchanged, 4, "unchanged sibling files are left untouched");
  assert.equal(await read(root, ".agents/skills/review/SKILL.md"), v2);
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), v2);
  assert.equal((await manifestOf(root)).projections[".agents/skills/review/SKILL.md"].sha256, sha(v2));
  assert.deepEqual(updated.canonical[0].targets.map((target) => target.status), ["synced", "synced"]);

  // Updating again when one copy was edited by hand updates only the unmodified copy.
  const v3 = SKILL("Demo skill v3");
  await put(root, ".bot/skills/review/SKILL.md", v3);
  await put(root, ".claude/skills/review/SKILL.md", "Hand edited.\n");
  const partial = await syncBotSkills({ workspaceRoot: root });
  assert.equal(await read(root, ".agents/skills/review/SKILL.md"), v3);
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), "Hand edited.\n");
  assert.deepEqual(partial.canonical[0].targets.map((target) => target.status), ["synced", "modified"]);
  assert.equal(partial.summary.written, 1);
  assert.equal(partial.summary.conflicts, 1);
});

test("a sync of a Bot with no canonical skills writes nothing at all", async (t) => {
  const root = await workspace(t);
  const result = await syncBotSkills({ workspaceRoot: root });
  assert.deepEqual(result.canonical, []);
  assert.equal(exists(root, ".bot"), false, "no .bot folder is invented");
  assert.equal(exists(root, ".agents"), false);
});

test("a copy Threebot never wrote is left alone and reported, and the rest still lands", async (t) => {
  const root = await workspace(t);
  await canonical(root, "review", { "references/guide.md": "Ours.\n" });
  await put(root, ".agents/skills/review/SKILL.md", "The user's own skill.\n");
  const result = await syncBotSkills({ workspaceRoot: root });

  assert.equal(await read(root, ".agents/skills/review/SKILL.md"), "The user's own skill.\n", "the user's file is untouched");
  assert.equal(await read(root, ".agents/skills/review/references/guide.md"), "Ours.\n", "the missing copy is written");
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), SKILL("Demo skill"));
  const [agents] = result.canonical[0].targets;
  assert.deepEqual({ status: agents.status, destination: agents.destination }, { status: "unmanaged", destination: ".agents/skills/review" });
  assert.equal((await manifestOf(root)).projections[".agents/skills/review/SKILL.md"], undefined, "their file is never claimed");

  // Still nothing of theirs is touched by a later sync.
  await syncBotSkills({ workspaceRoot: root });
  assert.equal(await read(root, ".agents/skills/review/SKILL.md"), "The user's own skill.\n");
});

test("a copy edited by hand is never overwritten nor deleted, and the others still are", async (t) => {
  const root = await workspace(t);
  await canonical(root, "review", { "references/guide.md": "Ours.\n" });
  await syncBotSkills({ workspaceRoot: root });
  await put(root, ".claude/skills/review/SKILL.md", "Edited by hand.\n");

  const result = await syncBotSkills({ workspaceRoot: root });
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), "Edited by hand.\n");
  const claude = result.canonical[0].targets[1];
  assert.deepEqual({ status: claude.status, destination: claude.destination }, { status: "modified", destination: ".claude/skills/review/SKILL.md" });

  // The canonical sibling is gone: only the copy Threebot still owns is removed.
  await rm(path.join(root, ".bot/skills/review/references"), { recursive: true, force: true });
  const after = await syncBotSkills({ workspaceRoot: root });
  assert.equal(exists(root, ".agents/skills/review/references/guide.md"), false, "an unedited copy is deleted");
  assert.equal(exists(root, ".claude/skills/review/references/guide.md"), false);
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), "Edited by hand.\n", "the edited copy stays");
  assert.equal(after.summary.deleted, 2);
  assert.equal((await manifestOf(root)).projections[".claude/skills/review/SKILL.md"] !== undefined, true, "it is still reported as a modified copy");
});

test("deleting a whole canonical skill removes exactly the copies Threebot wrote", async (t) => {
  const root = await workspace(t);
  await canonical(root, "alpha");
  await canonical(root, "beta");
  await syncBotSkills({ workspaceRoot: root });
  await put(root, ".claude/skills/beta/SKILL.md", "Edited.\n");
  await rm(path.join(root, ".bot/skills/alpha"), { recursive: true, force: true });

  const result = await syncBotSkills({ workspaceRoot: root });
  assert.equal(result.summary.deleted, 2, "both copies of alpha");
  assert.equal(exists(root, ".agents/skills/alpha"), false);
  assert.equal(exists(root, ".claude/skills/alpha"), false);
  assert.equal(exists(root, ".agents/skills/beta/SKILL.md"), true, "beta stays projected");
  assert.equal(await read(root, ".claude/skills/beta/SKILL.md"), "Edited.\n");
  const manifest = await manifestOf(root);
  assert.deepEqual(Object.keys(manifest.projections).sort(), [".agents/skills/beta/SKILL.md", ".claude/skills/beta/SKILL.md"]);

  // With nothing left to project, the folders Threebot made and emptied are removed, and only those.
  await rm(path.join(root, ".bot/skills/beta"), { recursive: true, force: true });
  await syncBotSkills({ workspaceRoot: root });
  assert.equal(exists(root, ".agents"), false);
  assert.equal(exists(root, ".claude/skills/beta/SKILL.md"), true, "the copy edited by hand keeps its folder");
  assert.equal(exists(root, ".claude/skills/alpha"), false);
});

test("a symlink anywhere in the way is refused and nothing is written through it", async (t) => {
  const root = await workspace(t);
  await canonical(root, "review");
  const outside = await mkdtemp(path.join(tmpdir(), "bot-skills-sync-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));

  // 1. The canonical folder itself is a link out of the Bot.
  if (!(await linkDir(outside, path.join(root, ".claude")))) return t.skip("links need extra privileges here");
  const result = await syncBotSkills({ workspaceRoot: root });
  const claude = result.canonical[0].targets[1];
  assert.equal(claude.status, "symlink");
  assert.equal(claude.destination, ".claude");
  assert.deepEqual(await readdir(outside), [], "nothing was written outside the Bot");
  assert.equal(await read(root, ".agents/skills/review/SKILL.md"), SKILL("Demo skill"), "the other folder is still projected");

  // 2. A link inside the folder a copy would replace.
  await rm(path.join(root, ".claude"));
  await mkdir(path.join(root, ".claude", "skills"), { recursive: true });
  if (!(await linkDir(outside, path.join(root, ".claude/skills/review")))) return t.skip("links need extra privileges here");
  const again = await syncBotSkills({ workspaceRoot: root });
  assert.equal(again.canonical[0].targets[1].status, "symlink");
  assert.deepEqual(await readdir(outside), []);

  // 3. A linked file of the canonical skill: the skill is not read at all.
  await rm(path.join(root, ".claude/skills/review"));
  await put(outside, "SKILL.md", SKILL("Outside"));
  await mkdir(path.join(root, ".bot/skills/linked"), { recursive: true });
  try { await symlink(path.join(outside, "SKILL.md"), path.join(root, ".bot/skills/linked/SKILL.md"), "file"); }
  catch { return t.skip("file links need extra privileges here"); }
  const linked = await syncBotSkills({ workspaceRoot: root });
  assert.equal(linked.incomplete, true);
  assert.deepEqual(linked.canonical.map((skill) => skill.slug), ["linked", "review"]);
  assert.deepEqual(linked.canonical[0].targets.map((target) => target.status), ["pending", "pending"]);
  assert.equal(exists(root, ".agents/skills/linked"), false, "a linked skill is never copied");

  // 4. A folder Threebot made, replaced by a link to one of the user's: never removed through it.
  await rm(path.join(root, ".bot/skills/linked"), { recursive: true, force: true });
  const shared = path.join(outside, "shared");
  await put(shared, "kept.md", "The user's.\n");
  await rm(path.join(root, ".agents/skills/review"), { recursive: true, force: true });
  if (!(await linkDir(shared, path.join(root, ".agents/skills/review")))) return t.skip("links need extra privileges here");
  await rm(path.join(root, ".bot/skills/review"), { recursive: true, force: true });
  const pruned = await syncBotSkills({ workspaceRoot: root });
  assert.equal(pruned.incomplete, false);
  assert.equal(await read(shared, "kept.md"), "The user's.\n", "nothing is removed through the link");
  assert.equal((await manifestOf(root)).createdDirs.includes(".agents/skills/review"), true, "the folder stays listed, as nothing was removed");
});

test("names a copy cannot reproduce are refused: Windows names, case folds and limits", async (t) => {
  const root = await workspace(t);
  await put(root, ".bot/skills/reserved/SKILL.md", SKILL("Reserved"));
  await put(root, ".bot/skills/reserved/CON.md", "reserved name\n");
  await put(root, ".bot/skills/trailing/SKILL.md", SKILL("Trailing"));
  await put(root, ".bot/skills/big/SKILL.md", SKILL("Big"));
  await put(root, ".bot/skills/big/notes.md", "x".repeat(SYNC_MAX_FILE_BYTES + 1));
  await put(root, ".bot/skills/many/SKILL.md", SKILL("Many"));
  for (let index = 0; index < SYNC_MAX_FILES_PER_SKILL; index++) await put(root, `.bot/skills/many/f${index}.md`, "x");
  const result = await syncBotSkills({ workspaceRoot: root });
  for (const slug of ["reserved", "big", "many"]) {
    assert.deepEqual(result.canonical.find((skill) => skill.slug === slug)?.targets.map((target) => target.status), ["pending", "pending"], slug);
    assert.equal(exists(root, `.agents/skills/${slug}`), false, slug);
  }
  assert.equal(exists(root, ".agents/skills/trailing/SKILL.md"), true, "a clean skill in the same folder still lands");

  // Two names one filesystem keeps apart and another folds into one cannot be projected faithfully.
  // On case-insensitive filesystems (Windows/macOS), writing `SKILL.MD` overwrites `SKILL.md` without throwing,
  // so only check the collision when the filesystem actually kept both entries apart.
  await put(root, ".bot/skills/folded/SKILL.md", SKILL("Folded"));
  try { await put(root, ".bot/skills/folded/SKILL.MD", SKILL("Folded again")); }
  catch { return; }
  if ((await readdir(path.join(root, ".bot/skills/folded"))).length === 2) {
    const folded = await syncBotSkills({ workspaceRoot: root });
    assert.deepEqual(folded.canonical.find((skill) => skill.slug === "folded")?.targets.map((target) => target.status), ["pending", "pending"]);
    assert.equal(exists(root, ".agents/skills/folded"), false);
  }
});

test("the manifest is validated, and an unusable one stops every write and every delete", async (t) => {
  for (const broken of [
    "not json",
    JSON.stringify({ version: 2, projections: {} }),
    JSON.stringify({ version: 1, projections: { "../escape/SKILL.md": { slug: "escape", targetRoot: ".agents/skills", sha256: "a".repeat(64), createdByThreebot: true } } }),
    JSON.stringify({ version: 1, projections: { ".agents/skills/a/SKILL.md": { slug: "a", targetRoot: ".claude/skills", sha256: "a".repeat(64), createdByThreebot: true } } }),
    JSON.stringify({ version: 1, projections: { ".agents/skills/a/SKILL.md": { slug: "a", targetRoot: ".agents/skills", sha256: "short", createdByThreebot: true } } }),
    JSON.stringify({ version: 1, projections: {}, createdDirs: ["memory"] }),
    // Only the folders Threebot projects into, and one skill's own folders inside them, may be on that list.
    JSON.stringify({ version: 1, projections: {}, createdDirs: [".bot"] }),
    JSON.stringify({ version: 1, projections: {}, createdDirs: [".bot/skills"] }),
    JSON.stringify({ version: 1, projections: {}, createdDirs: [".agents/other"] }),
    JSON.stringify({ version: 1, projections: {}, createdDirs: [".agents/skills/NOT-A-SLUG"] }),
    JSON.stringify({ version: 1, projections: {}, createdDirs: [".agents/skills/demo/node_modules"] }),
  ]) {
    assert.equal(validateManifest(JSON.parse(broken.startsWith("not") ? "null" : broken)), null, broken);
  }

  const root = await workspace(t);
  await canonical(root, "alpha");
  await syncBotSkills({ workspaceRoot: root });
  const kept = await read(root, ".agents/skills/alpha/SKILL.md");
  // Corrupt it, and delete the canonical skill: a sync that can't read the manifest must not guess.
  await put(root, ".bot/skills/.manifest.json", '{"version":1,"projections":{"..":{"');
  await canonical(root, "beta");
  await rm(path.join(root, ".bot/skills/alpha"), { recursive: true, force: true });
  const result = await syncBotSkills({ workspaceRoot: root });
  assert.equal(result.manifestError, true);
  assert.equal(await read(root, ".agents/skills/alpha/SKILL.md"), kept, "nothing was deleted");
  assert.equal(exists(root, ".agents/skills/beta"), false, "nothing was written");
  assert.deepEqual(result.canonical.map((skill) => skill.slug), ["beta"]);
  assert.equal(await read(root, ".bot/skills/.manifest.json"), '{"version":1,"projections":{"..":{"', "the unusable manifest is left for its owner to fix");
});

test("inspection reads only: the page never writes to the disk", async (t) => {
  const root = await workspace(t);
  await canonical(root, "review", { "references/guide.md": "Ours.\n" });
  await syncBotSkills({ workspaceRoot: root });
  const snapshot = async () => {
    const seen: string[] = [];
    const walk = async (dir: string, prefix: string) => {
      for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const info = await stat(path.join(dir, entry.name));
        seen.push(`${rel}:${info.isDirectory() ? "dir" : sha(await readFile(path.join(dir, entry.name)))}:${info.mtimeMs}`);
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel);
      }
    };
    await walk(root, "");
    return seen;
  };
  const before = await snapshot();
  const state = await inspectBotSkillsSync({ workspaceRoot: root });
  assert.deepEqual(await snapshot(), before, "not one byte or timestamp changed");
  assert.deepEqual(state.canonical[0].targets.map((target) => target.status), ["synced", "synced"]);
  assert.deepEqual(state.managedPaths.map((entry) => entry.path).sort(), [".agents/skills/review/SKILL.md", ".agents/skills/review/references/guide.md", ".claude/skills/review/SKILL.md", ".claude/skills/review/references/guide.md"]);
  assert.equal(state.managedPaths.every((entry) => entry.sha256 === sha(entry.path.includes("guide") ? "Ours.\n" : SKILL("Demo skill"))), true);

  // An edit somebody else made drops that copy from what an export can trust.
  await put(root, ".claude/skills/review/SKILL.md", "Edited.\n");
  const edited = await inspectBotSkillsSync({ workspaceRoot: root });
  assert.equal(edited.managedPaths.some((entry) => entry.path === ".claude/skills/review/SKILL.md"), false);
  assert.equal(edited.managedPaths.length, 3);
});

test("two syncs that start together run one after the other and leave one consistent set", async (t) => {
  const root = await workspace(t);
  await canonical(root, "alpha", { "notes.md": "one\n" });
  await canonical(root, "beta");
  const [first, second] = await Promise.all([syncBotSkills({ workspaceRoot: root }), syncBotSkills({ workspaceRoot: root })]);
  assert.equal(first.manifestError, false);
  assert.equal(second.manifestError, false);
  assert.equal(exists(root, ".agents/skills/alpha/notes.md"), true);
  const manifest = await manifestOf(root);
  assert.equal(Object.keys(manifest.projections).length, 6);
  // Both copies are the canonical bytes, whichever sync wrote them.
  assert.equal(await read(root, ".claude/skills/alpha/notes.md"), "one\n");
  assert.equal(manifest.projections[".claude/skills/alpha/notes.md"].sha256, sha("one\n"));
});

test("an adopted Bot's tracked files are never written, and its exclude block lists what Threebot owns", async (t) => {
  const root = await workspace(t);
  const entry = adoptedAt(root);
  await put(root, ".git/info/exclude", "# the user's own line\n*.log\n");
  await put(root, ".gitignore", "node_modules\n");
  await canonical(root, "review");
  const tracked = fakeGit([".agents/skills/review/SKILL.md"]);

  const result = await syncBotSkills({ workspaceRoot: root, adopted: entry, git: tracked });
  assert.equal(exists(root, ".agents/skills/review/SKILL.md"), false, "a tracked copy stays git's");
  assert.equal(await read(root, ".claude/skills/review/SKILL.md"), SKILL("Demo skill"));
  assert.equal(result.canonical[0].targets[0].status, "git-tracked");
  assert.equal(result.canonical[0].targets[1].status, "synced");

  const exclude = await read(root, ".git/info/exclude");
  assert.match(exclude, /\*\.log/, "the user's own lines stay");
  assert.equal(exclude.includes("/CLAUDE.local.md"), true, "adoption's patterns are still there");
  assert.equal(exclude.includes("/.bot/"), true);
  assert.equal(exclude.includes("/.claude/skills/review/SKILL.md"), true, "each managed copy is excluded");
  assert.equal(exclude.includes("/.agents/skills/review/SKILL.md"), false, "a copy Threebot does not own is not excluded");
  assert.equal((exclude.match(/threebot:project-bot:start/g) ?? []).length, 1, "one block, replaced not appended");
  assert.equal(await read(root, ".gitignore"), "node_modules\n", ".gitignore is never touched");

  // Syncing again replaces the block instead of piling a second one on top.
  await syncBotSkills({ workspaceRoot: root, adopted: entry, git: tracked });
  assert.equal(((await read(root, ".git/info/exclude")).match(/threebot:project-bot:start/g) ?? []).length, 1);
});

test("de-adoption removes only the copies Threebot still owns", async (t) => {
  const root = await workspace(t);
  const entry = adoptedAt(root);
  await canonical(root, "review", { "notes.md": "one\n" });
  await syncBotSkills({ workspaceRoot: root, adopted: entry, git: fakeGit([]) });
  await put(root, ".agents/skills/review/notes.md", "edited by hand\n");

  const cleanup = await cleanupAdoptedSkills({ entry, git: fakeGit([]) });
  assert.deepEqual(cleanup.preserved, [".agents/skills/review/notes.md"]);
  assert.deepEqual(cleanup.removed.sort(), [".agents/skills/review/SKILL.md", ".claude/skills/review/SKILL.md", ".claude/skills/review/notes.md"]);
  assert.equal(await read(root, ".agents/skills/review/notes.md"), "edited by hand\n");
  assert.equal(exists(root, ".claude"), false, "the folders it created and emptied are gone");
  assert.equal(exists(root, ".agents/skills/review/SKILL.md"), false);
  assert.deepEqual((await manifestOf(root)).projections, { ".agents/skills/review/notes.md": (await manifestOf(root)).projections[".agents/skills/review/notes.md"] });

  // A manifest it can't read means it touches nothing.
  await put(root, ".bot/skills/.manifest.json", "{}");
  const broken = await cleanupAdoptedSkills({ entry, git: fakeGit([]) });
  assert.equal(broken.manifestError, true);
  assert.deepEqual(broken.removed, []);
  assert.equal(await read(root, ".agents/skills/review/notes.md"), "edited by hand\n");
});

test("sharing a harness skill makes it canonical without faking a conflict in the folder it came from", async (t) => {
  const root = await workspace(t);
  await put(root, ".agents/skills/demo/SKILL.md", SKILL("Shared demo"));
  await put(root, ".agents/skills/demo/references/notes.md", "Notes.\n");

  const result = await adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "demo" });
  assert.equal(await read(root, ".bot/skills/demo/SKILL.md"), SKILL("Shared demo"));
  assert.equal(await read(root, ".bot/skills/demo/references/notes.md"), "Notes.\n");
  assert.equal(await read(root, ".agents/skills/demo/SKILL.md"), SKILL("Shared demo"), "the folder it came from is not rewritten");
  assert.deepEqual(result.adopted.targets.map((target) => target.status), ["synced", "synced"], "no false unmanaged conflict");
  assert.equal(await read(root, ".claude/skills/demo/SKILL.md"), SKILL("Shared demo"), "the other folder is projected");
  const manifest = await manifestOf(root);
  assert.equal(manifest.projections[".agents/skills/demo/SKILL.md"].sha256, sha(SKILL("Shared demo")));
  assert.equal(manifest.projections[".claude/skills/demo/references/notes.md"].sha256, sha("Notes.\n"));
  assert.equal(manifest.createdDirs.includes(".agents/skills/demo"), false, "a folder the user made is not Threebot's to remove");
  assert.deepEqual((await inspectBotSkillsSync({ workspaceRoot: root })).canonical[0].targets.map((target) => target.status), ["synced", "synced"]);
});

test("sharing from a folder that projects elsewhere leaves the other folder's own skill alone", async (t) => {
  const root = await workspace(t);
  await put(root, ".claude/skills/demo/SKILL.md", "The user's Claude skill.\n");
  await put(root, ".agents/skills/demo/SKILL.md", SKILL("Agents demo"));

  const result = await adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "demo" });
  assert.equal(await read(root, ".claude/skills/demo/SKILL.md"), "The user's Claude skill.\n");
  assert.equal(result.adopted.targets[1].status, "unmanaged");
  assert.equal(result.adopted.targets[1].destination, ".claude/skills/demo");
  assert.equal(result.adopted.targets[0].status, "synced");
  // Reported honestly by the page too, and by a later sync.
  assert.deepEqual((await syncBotSkills({ workspaceRoot: root })).canonical[0].targets.map((target) => target.status), ["synced", "unmanaged"]);
});

test("sharing a skill that this Bot already owns is refused, and so is a folder Threebot cannot read", async (t) => {
  const root = await workspace(t);
  await canonical(root, "demo");
  await put(root, ".agents/skills/demo/SKILL.md", SKILL("Agents demo"));
  await assert.rejects(adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "demo" }), (error: Error & { status?: number }) => error.status === 409 && /already has its own skill/u.test(error.message));
  await assert.rejects(adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: "../outside", slug: "demo" }), (error: Error & { status?: number }) => error.status === 400);
  await assert.rejects(adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "CON" }), (error: Error & { status?: number }) => error.status === 400);
  await assert.rejects(adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "missing" }), (error: Error & { status?: number }) => error.status === 409);
  assert.equal(isSkillSlug("good-name"), true);
  assert.equal(isSkillSlug("CON"), false);
  assert.equal(isSkillSlug("Uppercase"), false);
  assert.equal(isSkillSlug("../escape"), false);
});

test("sharing from the other harness folders copies the files and leaves that folder as the user's", async (t) => {
  const root = await workspace(t);
  await put(root, ".pi/skills/demo/SKILL.md", SKILL("Pi demo"));
  const result = await adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".pi/skills", slug: "demo" });
  assert.equal(await read(root, ".bot/skills/demo/SKILL.md"), SKILL("Pi demo"));
  assert.equal(await read(root, ".agents/skills/demo/SKILL.md"), SKILL("Pi demo"));
  assert.equal(await read(root, ".claude/skills/demo/SKILL.md"), SKILL("Pi demo"));
  assert.equal(await read(root, ".pi/skills/demo/SKILL.md"), SKILL("Pi demo"), "the source folder is untouched");
  assert.deepEqual(result.adopted.targets.map((target) => target.status), ["synced", "synced"]);
  // `.pi/skills` is not a folder Threebot projects into, so it is not claimed as a managed copy.
  assert.equal(Object.keys((await manifestOf(root)).projections).some((dest) => dest.startsWith(".pi/")), false);
});

test("a skill may keep files eight segments deep, and no deeper", async (t) => {
  const root = await workspace(t);
  // `SKILL.md` is one segment; `d1/…/d7/f.md` is eight, the deepest a projected copy's path can be.
  const nested = (segments: number) => `${Array.from({ length: segments - 1 }, (_, index) => `d${index + 1}`).join("/")}/f.md`;
  await canonical(root, "deep", { [nested(8)]: "eight\n" });
  const ok = await syncBotSkills({ workspaceRoot: root });
  assert.deepEqual(ok.canonical[0].targets.map((target) => target.status), ["synced", "synced"]);
  assert.equal(await read(root, `.agents/skills/deep/${nested(8)}`), "eight\n");

  // One folder more is nine segments: past what the projection path allows, so the skill is not read at all.
  await put(root, `.bot/skills/deep/${nested(9)}`, "nine\n");
  const tooDeep = await syncBotSkills({ workspaceRoot: root });
  assert.equal(tooDeep.incomplete, true);
  assert.deepEqual(tooDeep.canonical.find((skill) => skill.slug === "deep")?.targets.map((target) => target.status), ["pending", "pending"]);
  assert.equal(exists(root, `.agents/skills/deep/${nested(8)}`), true, "an incomplete inventory deletes nothing");
});

test("an incomplete scan never deletes a copy: a list it could not read whole is not a list", async (t) => {
  const root = await workspace(t);
  await canonical(root, "keep");
  await canonical(root, "other");
  await syncBotSkills({ workspaceRoot: root });
  // A stray file where skill folders live: a canonical folder this sync can't read as a whole.
  await put(root, ".bot/skills/stray.md", "not a skill\n");
  await rm(path.join(root, ".bot/skills/keep"), { recursive: true, force: true });

  const partial = await syncBotSkills({ workspaceRoot: root });
  assert.equal(partial.incomplete, true);
  assert.equal(partial.summary.deleted, 0, "nothing is deleted from a list that may be missing something");
  assert.equal(await read(root, ".agents/skills/keep/SKILL.md"), SKILL("Demo skill"), "the copy stays");

  // With the folder readable again the sync knows the skill is gone, and removes exactly its copies.
  await rm(path.join(root, ".bot/skills/stray.md"), { force: true });
  const whole = await syncBotSkills({ workspaceRoot: root });
  assert.equal(whole.incomplete, false);
  assert.equal(whole.summary.deleted, 2);
  assert.equal(exists(root, ".agents/skills/keep"), false);
});

test("a manifest that is a link, or too big to be one, is never read or written through", async (t) => {
  const root = await workspace(t);
  await canonical(root, "alpha");
  const outside = await mkdtemp(path.join(tmpdir(), "bot-skills-sync-manifest-"));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));
  const theirs = JSON.stringify({ version: 1, projections: {}, createdDirs: [] });
  await put(outside, "manifest.json", theirs);
  try { await symlink(path.join(outside, "manifest.json"), path.join(root, ".bot/skills/.manifest.json"), "file"); }
  catch { return t.skip("file links need extra privileges here"); }

  const linked = await syncBotSkills({ workspaceRoot: root });
  assert.equal(linked.manifestError, true);
  assert.equal(exists(root, ".agents/skills/alpha"), false, "nothing is written with a manifest it can't read");
  assert.equal(await read(outside, "manifest.json"), theirs, "the file it points at is untouched");

  // Far bigger than any real manifest, so it is not read at all, and it is left for its owner to fix.
  await rm(path.join(root, ".bot/skills/.manifest.json"), { force: true });
  const big = `${theirs}\n${" ".repeat(600 * 1024)}`;
  await put(root, ".bot/skills/.manifest.json", big);
  const oversized = await syncBotSkills({ workspaceRoot: root });
  assert.equal(oversized.manifestError, true);
  assert.equal(exists(root, ".agents/skills/alpha"), false);
  assert.equal((await read(root, ".bot/skills/.manifest.json")).length, big.length);
});

test("a shared skill's own folder is tracked, never owned: updating it is fine, deleting it is theirs", async (t) => {
  const root = await workspace(t);
  const entry = adoptedAt(root);
  await put(root, ".git/info/exclude", "# the user's own line\n");
  await put(root, ".agents/skills/demo/SKILL.md", SKILL("Shared demo"));
  await put(root, ".agents/skills/demo/references/notes.md", "Notes.\n");

  const shared = await adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "demo", adopted: entry, git: fakeGit([]) });
  assert.deepEqual(shared.adopted.targets.map((target) => target.status), ["synced", "synced"]);
  const manifest = await manifestOf(root);
  // They were here before Threebot shared them: it keeps them up to date, and they stay the user's.
  for (const dest of [".agents/skills/demo/SKILL.md", ".agents/skills/demo/references/notes.md"]) assert.equal(manifest.projections[dest].createdByThreebot, false, dest);
  for (const dest of [".claude/skills/demo/SKILL.md", ".claude/skills/demo/references/notes.md"]) assert.equal(manifest.projections[dest].createdByThreebot, true, dest);
  const exclude = await read(root, ".git/info/exclude");
  assert.equal(exclude.includes("/.claude/skills/demo/SKILL.md"), true, "the copies Threebot wrote are hidden from git");
  assert.equal(exclude.includes("/.agents/skills/demo/SKILL.md"), false, "the user's own files are not");

  // A new version of the canonical skill updates both copies, and ownership never drifts upwards.
  const v2 = SKILL("Shared demo v2");
  await put(root, ".bot/skills/demo/SKILL.md", v2);
  const updated = await syncBotSkills({ workspaceRoot: root, adopted: entry, git: fakeGit([]) });
  assert.equal(updated.summary.written, 2);
  assert.equal(await read(root, ".agents/skills/demo/SKILL.md"), v2);
  assert.equal(await read(root, ".claude/skills/demo/SKILL.md"), v2);
  assert.equal((await manifestOf(root)).projections[".agents/skills/demo/SKILL.md"].createdByThreebot, false);

  // Deleting the canonical skill takes only Threebot's copy; the original stays where the user put it.
  await rm(path.join(root, ".bot/skills/demo"), { recursive: true, force: true });
  const gone = await syncBotSkills({ workspaceRoot: root, adopted: entry, git: fakeGit([]) });
  assert.equal(await read(root, ".agents/skills/demo/SKILL.md"), v2);
  assert.equal(await read(root, ".agents/skills/demo/references/notes.md"), "Notes.\n");
  assert.equal(exists(root, ".claude/skills/demo/SKILL.md"), false);
  assert.equal(gone.summary.deleted, 2, "only the copies it had written");
  assert.deepEqual(Object.keys((await manifestOf(root)).projections), [], "and it stops tracking the files it did not write");
});

test("de-adoption keeps a file the user already had, and still removes the copies Threebot wrote", async (t) => {
  const root = await workspace(t);
  const entry = adoptedAt(root);
  await put(root, ".agents/skills/demo/SKILL.md", SKILL("Shared demo"));
  await adoptSkillToCanonical({ workspaceRoot: root, sourceFolder: ".agents/skills", slug: "demo", adopted: entry, git: fakeGit([]) });

  const cleanup = await cleanupAdoptedSkills({ entry, git: fakeGit([]) });
  assert.deepEqual(cleanup.preserved, [".agents/skills/demo/SKILL.md"]);
  assert.deepEqual(cleanup.removed, [".claude/skills/demo/SKILL.md"]);
  assert.equal(await read(root, ".agents/skills/demo/SKILL.md"), SKILL("Shared demo"), "the user's own file is still there");
  assert.equal(exists(root, ".claude/skills/demo/SKILL.md"), false);
  assert.deepEqual(Object.keys((await manifestOf(root)).projections), []);
});

test("adopted git lookup queries only the two projection roots even with many skill files", async (t) => {
  const root = await workspace(t);
  const entry = adoptedAt(root);
  // 7 skills × 20 files = 140 files (280 destinations), well inside caps and enough to hit Windows ENAMETOOLONG
  // if passed one pathspec per destination.
  for (let s = 0; s < 7; s++) {
    const extra: Record<string, string> = {};
    for (let f = 0; f < 19; f++) extra[`notes/file-${f}.md`] = `skill ${s} file ${f}\n`;
    await canonical(root, `skill-${s}`, extra);
  }
  const calls: string[][] = [];
  const trackedFile = ".claude/skills/skill-3/notes/file-7.md";
  const spyGit: Git = async (_cwd, args) => {
    calls.push(args);
    return fakeGit([trackedFile])(_cwd, args);
  };

  const first = await syncBotSkills({ workspaceRoot: root, adopted: entry, git: spyGit });
  const inspected = await inspectBotSkillsSync({ workspaceRoot: root, adopted: entry, git: spyGit });
  assert.equal(calls.length, 2);
  for (const args of calls) {
    assert.deepEqual(args, ["ls-files", "-z", "--", ":(literal).agents/skills", ":(literal).claude/skills"]);
  }
  const skill3 = first.canonical.find((item) => item.slug === "skill-3")!;
  assert.equal(skill3.targets[0].status, "synced");
  assert.deepEqual(skill3.targets[1], { root: ".claude/skills", destination: trackedFile, status: "git-tracked" });
  assert.equal(exists(root, trackedFile), false, "tracked file was never overwritten");
  assert.deepEqual(inspected.canonical.find((item) => item.slug === "skill-3")!.targets[1], skill3.targets[1]);
});

test("stray dotfiles and .tmp files inside a canonical skill are ignored instead of stalling sync", async (t) => {
  const root = await workspace(t);
  await canonical(root, "tidy", { "references/guide.md": "Guide.\n" });
  await put(root, ".bot/skills/tidy/.DS_Store", "mac");
  await put(root, ".bot/skills/tidy/.gitkeep", "");
  await put(root, ".bot/skills/tidy/SKILL.md.123.sync.tmp", "partial");
  await put(root, ".bot/skills/tidy/references/.DS_Store", "mac");
  await put(root, ".bot/skills/tidy/references/scratch.TMP", "temp");

  const result = await syncBotSkills({ workspaceRoot: root });
  assert.equal(result.incomplete, false);
  assert.equal(result.summary.written, 4, "SKILL.md + guide.md in both roots");
  assert.deepEqual(result.canonical[0].targets.map((target) => target.status), ["synced", "synced"]);
  assert.equal(exists(root, ".agents/skills/tidy/.DS_Store"), false);
  assert.equal(exists(root, ".agents/skills/tidy/.gitkeep"), false);
  assert.equal(exists(root, ".agents/skills/tidy/SKILL.md.123.sync.tmp"), false);
  assert.equal(exists(root, ".agents/skills/tidy/references/.DS_Store"), false);
  assert.equal(exists(root, ".agents/skills/tidy/references/scratch.TMP"), false);
});
