// Content-addressed snapshots of workspace files that a chat card, thumbnail, player or viewer shows.
//
// A Bot's workspace is mutable: the same Markdown link can point at a new file a minute later, or at
// nothing. A shared deliverable therefore gets one immutable copy the first time the app asks for it.
// The copy is stored by SHA-256 (identical bytes are shared) and an index remembers which copy a
// workspace path got, so a later edit never replaces what an older message already showed.
//
// A recorded path whose bytes have gone is reported as unavailable, never re-read from the workspace:
// substituting the changed file would quietly change an old message.

import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

/** The largest file kept whole. Mirrors the reference design's shared-file limit. */
export const SNAPSHOT_MAX_BYTES = 100 * 1024 * 1024;

const SHA256 = /^[a-f0-9]{64}$/;

type IndexEntry = { sha256: string; name: string; size: number; mimeType: string; createdAt: string };
type Index = { version: 1; entries: Record<string, IndexEntry> };

export type FileSnapshot = { id: string; name: string; size: number; mimeType: string; sha256: string; url: string };
export type SnapshotResult =
  | { kind: "ready"; snapshot: FileSnapshot }
  | { kind: "missing" }
  | { kind: "unavailable" };

const fail = (message: string, status: number) => Object.assign(new Error(message), { status });

const MIME: Record<string, string> = {
  ".avif": "image/avif", ".bmp": "image/bmp", ".gif": "image/gif", ".ico": "image/x-icon",
  ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".webp": "image/webp", ".heic": "image/heic",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".ogv": "video/ogg",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
  ".flac": "audio/flac", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg",
  ".pdf": "application/pdf", ".json": "application/json", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".xml": "text/xml; charset=utf-8", ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function snapshotMimeType(name: string): string {
  return MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

/** A workspace-relative path as the app sends it: no roots, backslashes, controls or climbing out. */
export function snapshotRelativePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  if (value.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  return parts.length ? parts.join("/") : null;
}

const within = (root: string, candidate: string) => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

function validEntry(value: unknown): value is IndexEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.sha256 === "string" && SHA256.test(entry.sha256)
    && typeof entry.name === "string" && entry.name.length > 0
    && Number.isSafeInteger(entry.size) && Number(entry.size) >= 0
    && typeof entry.mimeType === "string"
    && typeof entry.createdAt === "string";
}

function validIndex(value: unknown): value is Index {
  if (!value || typeof value !== "object") return false;
  const index = value as Record<string, unknown>;
  if (index.version !== 1 || !index.entries || typeof index.entries !== "object" || Array.isArray(index.entries)) return false;
  return Object.values(index.entries as Record<string, unknown>).every(validEntry);
}

const snapshotUrl = (entry: IndexEntry) => `/api/file-snapshots/${entry.sha256}/${encodeURIComponent(entry.name)}`;
const publicSnapshot = (entry: IndexEntry): FileSnapshot => ({
  id: entry.sha256, name: entry.name, size: entry.size, mimeType: entry.mimeType, sha256: entry.sha256, url: snapshotUrl(entry),
});
const keyFor = (workspaceRoot: string, relative: string) => createHash("sha256").update(workspaceRoot).update("\0").update(relative).digest("hex");

async function realpathOrNull(file: string): Promise<string | null> {
  try { return await fs.realpath(file); } catch { return null; }
}

/**
 * One immutable snapshot per workspace path, content-addressed under `root/files/<sha256>`.
 * `workspaces` names the local folders the gateway may read; a workspace root outside them is refused.
 */
export function createFileSnapshots({
  root,
  workspaces,
  maxBytes = SNAPSHOT_MAX_BYTES,
  log = () => {},
}: {
  root: string;
  workspaces: () => Promise<string[]>;
  maxBytes?: number;
  log?: (message: string, error?: unknown) => void;
}) {
  const files = path.join(root, "files");
  const indexFile = path.join(root, "index.json");
  let index: Index | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  /** Concurrent asks for the same path share one copy, so two cards cannot race two snapshots. */
  const pending = new Map<string, Promise<SnapshotResult>>();

  async function load(): Promise<Index> {
    if (index) return index;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(indexFile, "utf8"));
      if (!validIndex(parsed)) throw new Error("The snapshot index is not readable");
      index = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      index = { version: 1, entries: {} };
    }
    return index;
  }

  function save(state: Index): Promise<unknown> {
    // Serialize index writes: the same app has several paths asking at once.
    writes = writes.then(async () => {
      await fs.mkdir(root, { recursive: true });
      const temporary = `${indexFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temporary, indexFile);
    });
    return writes;
  }

  async function allowedWorkspace(requested: unknown): Promise<string | null> {
    if (typeof requested !== "string" || requested.length === 0) return null;
    const actual = await realpathOrNull(path.resolve(requested));
    if (!actual) return null;
    for (const workspace of await workspaces()) {
      const known = await realpathOrNull(path.resolve(workspace));
      if (known && known === actual) return actual;
    }
    return null;
  }

  async function attempt(workspaceRoot: string, relative: string): Promise<SnapshotResult> {
    const folder = await allowedWorkspace(workspaceRoot);
    if (!folder) throw fail("That folder is not one of this machine's Bot workspaces.", 400);
    const key = keyFor(folder, relative);
    let state: Index;
    try { state = await load(); }
    catch (error) {
      log("file snapshots: the index is unreadable", error);
      return { kind: "unavailable" };
    }
    const existing = state.entries[key];
    if (existing) {
      const stored = await fs.stat(path.join(files, existing.sha256)).catch(() => null);
      // Never fall back to the workspace here: that would substitute an edited file for the snapshot.
      return stored?.isFile() ? { kind: "ready", snapshot: publicSnapshot(existing) } : { kind: "unavailable" };
    }

    const candidate = path.resolve(folder, relative);
    if (!within(folder, candidate)) throw fail("That file is outside the Bot's workspace.", 400);
    const file = await realpathOrNull(candidate);
    if (!file) return { kind: "missing" };
    if (!within(folder, file)) throw fail("That file is outside the Bot's workspace.", 400);
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return { kind: "missing" };
    if (stat.size > maxBytes) throw fail("That file is too large to keep as a snapshot.", 413);

    let bytes: Buffer;
    try { bytes = await fs.readFile(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      throw error;
    }
    // The file may have grown between the stat and the read; the budget still applies to the bytes kept.
    if (bytes.length > maxBytes) throw fail("That file is too large to keep as a snapshot.", 413);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await fs.mkdir(files, { recursive: true });
    const stored = path.join(files, sha256);
    const exists = await fs.stat(stored).catch(() => null);
    if (!exists?.isFile()) {
      const temporary = `${stored}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(temporary, bytes, { mode: 0o600 });
      await fs.rename(temporary, stored);
    }
    const name = path.basename(relative);
    const entry: IndexEntry = { sha256, name, size: bytes.length, mimeType: snapshotMimeType(name), createdAt: new Date().toISOString() };
    state.entries[key] = entry;
    await save(state);
    return { kind: "ready", snapshot: publicSnapshot(entry) };
  }

  return {
    async snapshot({ workspaceRoot, path: relative }: { workspaceRoot: unknown; path: unknown }): Promise<SnapshotResult> {
      const normalized = snapshotRelativePath(relative);
      if (!normalized) throw fail("Send a workspace-relative file path.", 400);
      if (typeof workspaceRoot !== "string" || !workspaceRoot) throw fail("Send the Bot's workspace folder.", 400);
      const key = `${workspaceRoot}\0${normalized}`;
      const running = pending.get(key);
      if (running) return running;
      const work = attempt(workspaceRoot, normalized).finally(() => pending.delete(key));
      pending.set(key, work);
      return work;
    },

    /** The stored bytes for a content id, or null when the snapshot is gone. */
    async read(id: unknown): Promise<{ file: string; size: number } | null> {
      if (typeof id !== "string" || !SHA256.test(id)) return null;
      const file = path.join(files, id);
      const stat = await fs.stat(file).catch(() => null);
      return stat?.isFile() ? { file, size: stat.size } : null;
    },
  };
}

export type FileSnapshots = ReturnType<typeof createFileSnapshots>;

/** Stream stored bytes, honouring a single byte range so audio and video can seek. */
export function snapshotStream(file: string, range: string | undefined, size: number): { status: number; headers: Record<string, string | number>; body: Readable } {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
  if (!match) return { status: 200, headers: { "accept-ranges": "bytes", "content-length": size }, body: createReadStream(file) };
  // `bytes=-N` asks for the last N bytes; `bytes=N-` asks from N to the end.
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2] || 0));
  const end = match[2] && match[1] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
    return { status: 416, headers: { "content-range": `bytes */${size}` }, body: Readable.from([]) };
  }
  return {
    status: 206,
    headers: { "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 },
    body: createReadStream(file, { start, end }),
  };
}
