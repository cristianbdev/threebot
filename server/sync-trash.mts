// Where a library file goes when somebody here agrees that it goes too: `.botapp/sync-trash/<time>/<sync path>`, for
// 30 days. Nothing in node sync calls `move`: only the signed-in person's answer does (see library-deletions.mts).
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock.mts";

export const SYNC_TRASH = "sync-trash";
const KEEP_DAYS = 30;
const BATCH = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{6}$/;

/** True only while every one of these folders, from `root` down, is a real folder and not a link. */
async function areRealFolders(root: string, segments: readonly string[]): Promise<boolean> {
  for (let depth = 1; depth <= segments.length; depth++) {
    const info = await lstat(path.join(root, ...segments.slice(0, depth))).catch(() => null);
    if (!info?.isDirectory()) return false;
  }
  return true;
}

async function shaOf(file: string): Promise<string | null> {
  if (!(await lstat(file).catch(() => null))?.isFile()) return null;
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

export function createSyncTrash({ botsRoot, appDir, now, beforeMove }: {
  botsRoot: string;
  appDir: string;
  now: () => number;
  /** Test hook, called right before a file is moved. */
  beforeMove?: (rel: string) => Promise<void>;
}) {
  const newBatch = () => `${new Date(now()).toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;

  /** Moves a library file with exactly this content to the trash. False when it is another one by now, and stays. */
  async function move(rel: string, sha256: string, batch: string): Promise<boolean> {
    const parents = rel.split("/").slice(0, -1);
    const file = path.join(botsRoot, ...rel.split("/"));
    const target = path.join(appDir, SYNC_TRASH, batch, ...rel.split("/"));
    return withFileLock(file, async () => {
      if (!(await areRealFolders(botsRoot, parents)) || await shaOf(file) !== sha256) return false;
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      if (!(await areRealFolders(appDir, [SYNC_TRASH, batch, ...parents]))) throw new Error("The sync trash is not a plain folder.");
      await beforeMove?.(rel);
      await rename(file, target);
      if (await shaOf(target) !== sha256) {
        // Saved in the moment before the move: back it goes, unless there is a new file already. Then both stay.
        await link(target, file).catch(() => copyFile(target, file, constants.COPYFILE_EXCL)).then(() => unlink(target), () => {});
        return false;
      }
      // Folders that this emptied, but never the library itself.
      for (let depth = parents.length; depth > 2; depth--) {
        if (!(await rmdir(path.join(botsRoot, ...parents.slice(0, depth))).then(() => true, () => false))) break;
      }
      return true;
    });
  }

  /**
   * Empties what is old. Counts the different days on which this ran, not the age by the clock: one that jumps a year
   * ahead must not empty the trash.
   */
  async function tidy(): Promise<void> {
    const folder = path.join(appDir, SYNC_TRASH);
    if (!(await areRealFolders(appDir, [SYNC_TRASH]))) return;
    const file = path.join(folder, "days.json");
    await withFileLock(file, async () => {
      const before = await readFile(file, "utf8").catch(() => "");
      let days: Record<string, string[]> = {};
      try { days = JSON.parse(before); } catch {}
      const today = new Date(now()).toISOString().slice(0, 10);
      const after: Record<string, string[]> = {};
      for (const batch of (await readdir(folder)).filter((name) => BATCH.test(name))) {
        const seen = [...new Set([...Array.isArray(days?.[batch]) ? days[batch] : [], today])];
        if (seen.length > KEEP_DAYS) await rm(path.join(folder, batch), { recursive: true, force: true });
        else after[batch] = seen;
      }
      const text = JSON.stringify(after);
      if (text !== before) await writeFile(file, text, { mode: 0o600 });
    });
  }

  return { newBatch, move, tidy };
}
