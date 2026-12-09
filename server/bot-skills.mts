// Read-only view of the skills a Bot keeps in its own workspace. Skills belong to the harnesses
// (Claude, Codex, Pi, Antigravity), so a folder one harness reads is invisible to another.
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { SKILL_ROOTS } from "./bot-archive.mts";

/** A dialog is not a file manager: cap what one scan may list, and what it may look at to get there. */
export const SKILLS_MAX_COUNT = 200;
export const SKILLS_MAX_CANDIDATES = 500;
export const SKILL_FILE_MAX_BYTES = 64 * 1024;

export type SkillFolder = (typeof SKILL_ROOTS)[number];
export type BotSkill = { name: string; title: string; description: string; folder: SkillFolder; path: string };
/** `incomplete` means some folder could not be inspected, so an empty list may not be the whole story. */
export type BotSkillScan = { skills: BotSkill[]; incomplete: boolean };

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Whether `resolved` is a real descendant of `canonicalRoot`. Both are absolute and were canonicalised
 * with `realpath` first, so the relative path settles it: empty is the root itself, `..` climbs out, and
 * an absolute answer means another drive or a UNC share. Windows folds case because it keeps two names
 * for one file.
 */
export function isStrictlyWithin(canonicalRoot: string, resolved: string): boolean {
  const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const relative = path.relative(fold(canonicalRoot), fold(resolved));
  if (!relative || relative === "..") return false;
  if (path.isAbsolute(relative)) return false;
  return !relative.startsWith(`..${path.sep}`);
}

/**
 * A skill file's bytes, or why it was skipped. A link is followed only while every destination it
 * resolves to stays inside the Bot's own folder: checked before opening, so an outside file is never
 * read, and checked again afterwards, so a name swapped in between is still caught.
 *
 * This narrows the window a concurrent writer on this machine needs; it is not the guarantee
 * `openat2(RESOLVE_BENEATH)` gives on Linux, because Node exposes no such call on every platform.
 */
async function readSkillFile(canonicalRoot: string, relative: string): Promise<{ bytes: Buffer } | { skipped: "missing" | "unsafe" }> {
  const file = path.join(canonicalRoot, ...relative.split("/"));
  let handle: fs.FileHandle | undefined;
  try {
    const entry = await fs.lstat(file);
    // A folder that happens to be named SKILL.md is not a skill file, whatever reading it would do.
    if (!entry.isFile() && !entry.isSymbolicLink()) return { skipped: "unsafe" };
    let target: string;
    try {
      target = await fs.realpath(file);
    } catch {
      // The entry is there but resolves nowhere: a broken link, or a loop. It is not a missing skill.
      return { skipped: "unsafe" };
    }
    if (!isStrictlyWithin(canonicalRoot, target)) return { skipped: "unsafe" };
    // Reject non-regular targets (such as a symlink to a FIFO or folder) before opening.
    if (!(await fs.stat(target)).isFile()) return { skipped: "unsafe" };
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile()) return { skipped: "unsafe" };
    // The name still has to resolve inside, to the very file that was opened.
    const [resolved, current] = await Promise.all([fs.realpath(file), fs.stat(file)]);
    if (!isStrictlyWithin(canonicalRoot, resolved) || current.ino !== opened.ino || current.dev !== opened.dev) return { skipped: "unsafe" };
    const size = Math.min(opened.size, SKILL_FILE_MAX_BYTES);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { bytes: bytes.subarray(0, offset) };
  } catch (error) {
    return { skipped: isMissing(error) ? "missing" : "unsafe" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const unquote = (value: string) => {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) return trimmed.slice(1, -1).replace(/\\(["'\\])/g, "$1");
  return trimmed;
};
// One line is what the dialog shows, so block scalars keep their words and lose their layout.
const flatten = (value: string) => value.replace(/\s+/g, " ").trim();

/** The two fields a skill declares for itself, from the small YAML subset skill files use. */
export function parseSkillFrontmatter(text: string): { name: string | null; description: string | null } {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return { name: null, description: null };
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end < 0) return { name: null, description: null };
  const found: Record<string, string> = {};
  for (let index = 1; index < end; index++) {
    const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    const [, key, raw] = match;
    if (!["name", "description"].includes(key)) continue;
    const value = raw.trim();
    if (/^[|>][+-]?$/.test(value)) {
      // A block scalar: the following lines, while they stay indented.
      const block: string[] = [];
      while (index + 1 < end && (/^\s/.test(lines[index + 1]) || !lines[index + 1].trim())) block.push(lines[++index]);
      found[key] = flatten(block.join("\n"));
    } else found[key] = flatten(unquote(value));
  }
  return { name: found.name || null, description: found.description || null };
}

/**
 * One harness folder. It may itself be a link, but only one that lands inside the Bot's workspace, and
 * a folder that is simply absent is a Bot with no skills there rather than a failure.
 */
async function listSkillsRoot(canonicalRoot: string, folder: SkillFolder) {
  try {
    const resolved = await fs.realpath(path.join(canonicalRoot, ...folder.split("/")));
    if (!isStrictlyWithin(canonicalRoot, resolved)) return { entries: [], incomplete: true };
    if (!(await fs.stat(resolved)).isDirectory()) return { entries: [], incomplete: false };
    return { entries: await fs.readdir(resolved, { withFileTypes: true }), incomplete: false };
  } catch (error) {
    return { entries: [], incomplete: !isMissing(error) };
  }
}

/** Whether one candidate entry is a real folder this Bot owns, following a link only while it stays inside. */
async function isOwnedFolder(canonicalRoot: string, skillsDir: string, name: string): Promise<boolean> {
  try {
    // A link to a plain file claims to be a skill folder and is not one; a link out is not this Bot's.
    const resolved = await fs.realpath(path.join(skillsDir, name));
    if (!isStrictlyWithin(canonicalRoot, resolved)) return false;
    return (await fs.stat(resolved)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The skills in the four harness folders of a Bot's workspace. Only direct children, and a link only
 * while it resolves inside that same workspace at every level.
 */
export async function scanBotSkills(workspaceRoot: string): Promise<BotSkillScan> {
  const skills: BotSkill[] = [];
  let incomplete = false;
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(workspaceRoot);
    if (!(await fs.stat(canonicalRoot)).isDirectory()) return { skills, incomplete: true };
  } catch {
    // A workspace that is gone, unreadable or not a folder cannot be reported as holding no skills.
    return { skills, incomplete: true };
  }
  let candidates = 0;
  for (const folder of SKILL_ROOTS) {
    const root = await listSkillsRoot(canonicalRoot, folder);
    if (root.incomplete) incomplete = true;
    const skillsDir = path.join(canonicalRoot, ...folder.split("/"));
    for (const entry of root.entries) {
      // The budget bounds the work even when every entry is a link, a file or a directory of its own.
      if (candidates >= SKILLS_MAX_CANDIDATES) { incomplete = true; break; }
      candidates++;
      // node_modules is never a skill, and a plain file is not a candidate at all.
      if (entry.name === "node_modules") continue;
      if (!entry.isSymbolicLink() && !entry.isDirectory()) continue;
      if (skills.length >= SKILLS_MAX_COUNT) { incomplete = true; break; }
      if (!(await isOwnedFolder(canonicalRoot, skillsDir, entry.name))) { incomplete = true; continue; }
      const relative = `${folder}/${entry.name}/SKILL.md`;
      const file = await readSkillFile(canonicalRoot, relative);
      if (!("bytes" in file)) {
        // A folder without a SKILL.md is not a skill; anything else is a read that could not be completed.
        if (file.skipped === "unsafe") incomplete = true;
        continue;
      }
      const declared = parseSkillFrontmatter(file.bytes.toString("utf8"));
      skills.push({ name: entry.name, title: declared.name ?? entry.name, description: declared.description ?? "", folder, path: relative });
    }
  }
  return { skills, incomplete };
}
