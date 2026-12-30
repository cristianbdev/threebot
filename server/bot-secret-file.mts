// Reads a secret a Bot generated itself (vault_save_login's botFile) without trusting its path.
// Only a private, regular file directly inside the Bot's own `.bot/secrets/` is accepted: that folder is
// never synced to another machine, is git-ignored for a Bot that lives in the owner's project, and holds
// nothing the owner made. Errors never repeat the path or the content: a Bot may have mixed them up.
import { constants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { assertInside, FsSafeError } from "./fs-safe.mts";

export const BOT_SECRETS_DIR = ".bot/secrets";
export const MAX_BOT_SECRET_BYTES = 8 * 1024;
/** Masking ignores anything shorter, so a shorter secret could be printed later in plain sight. */
const MIN_BOT_SECRET_LENGTH = 8;

export interface BotSecretFile {
  value: string;
  /** Deletes the file if it is still the one that was read. False when it isn't, or when it can't be deleted. */
  remove(): Promise<boolean>;
}

const windows = process.platform === "win32";
/** Same file, untouched: a change to its content, links, owner or mode moves ctime. */
const unchanged = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** `swapped` runs between the path check and the open, so a test can play the attacker. */
export async function readBotSecretFile(workspaceRoot: string, file: unknown, swapped?: () => Promise<void>): Promise<BotSecretFile> {
  const where = `Write the secret to a new file directly in ${BOT_SECRETS_DIR}/ in your folder, on the computer Threebot runs on, and pass its path.`;
  if (typeof file !== "string" || !file.trim()) throw new Error(`botFile must be a path. ${where}`);

  /** The file's path with every link refused, and what is there now. */
  const locate = async () => {
    const root = await fs.realpath(workspaceRoot);
    const full = await assertInside(workspaceRoot, file, { allowRoot: false, rejectSymlinks: true, mustExist: true });
    if (path.dirname(full) !== path.join(root, ...BOT_SECRETS_DIR.split("/"))) throw new FsSafeError("elsewhere", "PATH_TRAVERSAL");
    return { full, stat: await fs.lstat(full, { bigint: true }) };
  };
  const refuse = (error: unknown): never => {
    if (error instanceof FsSafeError && error.code !== "ENOENT") throw new Error(`botFile must be a file directly in your own ${BOT_SECRETS_DIR}/ folder, with no links. ${where}`);
    throw new Error(`That file can't be read. ${where}`);
  };

  const found = await locate().catch(refuse);
  // Before opening: opening a device can already do something.
  if (!found.stat.isFile()) throw new Error("botFile must be a regular file.");
  await swapped?.();

  let bytes: Buffer, opened: BigIntStats;
  // A link put there since is refused, and a FIFO doesn't hang the gateway. Windows has neither flag (0).
  const handle = await fs.open(found.full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(refuse);
  try {
    // From here on only the open file counts; the path must still lead to it.
    opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new Error("botFile must be a regular file.");
    const again = await locate().catch(refuse);
    if (again.stat.dev !== opened.dev || again.stat.ino !== opened.ino) throw new Error("That file changed while it was read. Try again.");
    if (opened.nlink !== 1n) throw new Error("That file has another name (a hard link) somewhere. Write the secret to a new file.");
    if (!windows) {
      if (opened.uid !== BigInt(process.getuid!())) throw new Error("That file belongs to another user of this computer. Write the secret to a new file.");
      if ((opened.mode & 0o077n) !== 0n) throw new Error("Other users could read that file. Run chmod 600 on it, then save it again.");
    }
    if (opened.size > BigInt(MAX_BOT_SECRET_BYTES)) throw new Error(`That file is too large: at most ${MAX_BOT_SECRET_BYTES / 1024} KB.`);
    // One byte more than allowed, so a file still being written can't slip past the size check.
    const buffer = Buffer.alloc(MAX_BOT_SECRET_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    bytes = buffer.subarray(0, length);
    if (!unchanged(opened, await handle.stat({ bigint: true })) || BigInt(length) !== opened.size) throw new Error("That file changed while it was read. Finish writing it, then save it again.");
  } finally {
    await handle.close().catch(() => {});
  }

  const text = bytes.toString("utf8");
  if (text.includes("\0") || text.startsWith("\uFEFF") || !Buffer.from(text, "utf8").equals(bytes)) {
    throw new Error("That file isn't plain UTF-8 text, so it wasn't saved. For a binary key, save a base64 copy of it and say so in hints; keep the original until that is saved.");
  }
  // A password or token on one line loses the newline a shell adds. A file of several lines (a PEM key) is kept exactly.
  const line = text.replace(/\r?\n$/, "");
  const value = /[\r\n]/.test(line) ? text : line;
  if (value.trim().length < MIN_BOT_SECRET_LENGTH) throw new Error(`That secret is empty or too short. Generate at least ${MIN_BOT_SECRET_LENGTH} characters.`);

  return {
    value,
    async remove() {
      try {
        const now = await locate();
        if (!unchanged(now.stat, opened)) return false;
        await fs.unlink(now.full);
        return true;
      } catch {
        return false;
      }
    },
  };
}
