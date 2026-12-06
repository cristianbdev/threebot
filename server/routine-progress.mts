// One progress note per routine, kept in the Bot's own folder: `.bot/routines/<safe-id>.md`.
// T3 starts each run in a fresh session, so a routine done in parts (or one that must not report
// the same thing twice) has no memory of the last run. The note is that memory: a single text a
// run replaces whole, never a log. Each run's report stays in its conversation.
//
// The id names a file, so it is never used as a path: a readable slug plus a hash of the exact
// id keeps names distinct after sanitizing and bounds their length. A note is capped and checked
// for secrets: a later run reads it back, after a run that may have read anything.
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/** The most a note may hold. Bytes, not characters: a multi-byte note counts as it is stored. */
export const ROUTINE_PROGRESS_MAX_BYTES = 8 * 1024;
/** The same shape T3 uses for a routine id. A path separator or NUL never reaches the file name. */
const ROUTINE_ID = /^[\w:%.-]{1,600}$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const HASH = 12;

/**
 * A routine id checked as T3's own shape, then reduced to a file name: lowercase ASCII slug,
 * at most 48 characters, then a hash of the exact id. Two ids that sanitize alike stay apart,
 * and a 600-character id still makes a short name.
 */
export function safeRoutineId(value: unknown): string {
  if (typeof value !== "string" || !ROUTINE_ID.test(value)) {
    throw new Error("routineId must be a routine id from list_scheduled_tasks.");
  }
  const slug = value.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48).replace(/-+$/u, "");
  return `${slug || "routine"}-${createHash("sha256").update(value).digest("hex").slice(0, HASH)}`;
}

/** The note's file inside `botDir`; the path never leaves `.bot/routines`. */
export function routineProgressFile(botDir: string, routineId: unknown): string {
  const directory = path.join(botDir, ".bot", "routines");
  const file = path.join(directory, `${safeRoutineId(routineId)}.md`);
  if (path.dirname(file) !== directory) throw new Error("Invalid routine progress path.");
  return file;
}

// High-confidence shapes only, so a note that says "token" or "password" in prose still saves.
// A false positive is refused with a hint, never silently cut.
const SECRETS: { pattern: RegExp; label: string }[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u, label: "a private key" },
  { pattern: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/u, label: "an API key" },
  { pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/u, label: "an API key" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/u, label: "a GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/u, label: "a GitHub token" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/u, label: "an AWS access key" },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/u, label: "a Slack token" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, label: "a signed token" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/iu, label: "a bearer token" },
  { pattern: /\b(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_./+=~-]{12,}["']?/iu, label: "a password or key" },
];

export type RoutineProgress = {
  routineId: string;
  /** The whole note, or null when it has never been saved (or was cleared). */
  progress: string | null;
  updatedAt: string | null;
  bytes: number;
  maxBytes: number;
};

async function readText(file: string): Promise<{ text: string; updatedAt: string } | null> {
  try {
    const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
    return { text, updatedAt: stat.mtime.toISOString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Read a routine's note. A file larger than the cap is refused, never loaded into a prompt. */
export async function readRoutineProgress({ botDir, routineId }: { botDir: string; routineId: unknown }): Promise<RoutineProgress> {
  const file = routineProgressFile(botDir, routineId);
  const id = routineId as string;
  const saved = await readText(file);
  if (!saved) return { routineId: id, progress: null, updatedAt: null, bytes: 0, maxBytes: ROUTINE_PROGRESS_MAX_BYTES };
  const bytes = Buffer.byteLength(saved.text, "utf8");
  if (bytes > ROUTINE_PROGRESS_MAX_BYTES) {
    throw new Error(`The progress note is ${bytes} bytes; the limit is ${ROUTINE_PROGRESS_MAX_BYTES} (about 2,000 tokens). Open the file, shorten it, and save it again in one call.`);
  }
  return { routineId: id, progress: saved.text, updatedAt: saved.updatedAt, bytes, maxBytes: ROUTINE_PROGRESS_MAX_BYTES };
}

/**
 * Replace a routine's note whole. `content` is trimmed; an empty one clears the note. Longer
 * notes and secrets are refused (never cut), and the old note stays until a save is accepted.
 */
export async function saveRoutineProgress({ botDir, routineId, content }: { botDir: string; routineId: unknown; content: unknown }): Promise<RoutineProgress> {
  const file = routineProgressFile(botDir, routineId);
  const id = routineId as string;
  if (typeof content !== "string") throw new Error("content is required: the whole note, or an empty string to clear it.");
  const text = content.trim();
  if (!text) {
    await fs.rm(file, { force: true });
    return { routineId: id, progress: null, updatedAt: null, bytes: 0, maxBytes: ROUTINE_PROGRESS_MAX_BYTES };
  }
  if (CONTROL.test(text)) throw new Error("The note contains a control character. Save plain Markdown; hidden characters could carry instructions.");
  const secret = SECRETS.find(({ pattern }) => pattern.test(text));
  if (secret) throw new Error(`The note looks like it contains ${secret.label}. Keep passwords, keys and tokens in the Vault, and save where things stand without them.`);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > ROUTINE_PROGRESS_MAX_BYTES) {
    throw new Error(`The note is ${bytes} bytes; the limit is ${ROUTINE_PROGRESS_MAX_BYTES} (about 2,000 tokens). Keep where things stand and what is left, as a position ("handled up to #60") rather than a list of everything done; shorten it and save again.`);
  }
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // A unique temporary name keeps two saves from writing the same bytes to one file.
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, text, { mode: 0o600 });
    // Windows briefly refuses to replace a file another concurrent writer or reader has open.
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(temporary, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
      }
    }
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
  return { routineId: id, progress: text, updatedAt: new Date().toISOString(), bytes, maxBytes: ROUTINE_PROGRESS_MAX_BYTES };
}
