// Deletions in a Bot's `library/`, for node sync. The rule: a file deleted on one machine stays deleted there, and no
// other machine removes its copy until somebody says so on that machine.
//
// A deletion is an entry: which version of which file, where and when. Machines exchange entries as a union by id, so
// they also travel through machines in between, and `cancelled` wins over everything. While an entry is active, that
// version (or an older one) comes to no machine that doesn't have the file. A machine that does have it asks, in
// Settings → Machines. Answering is the only thing that moves a file to the trash (`answer`, from a signed-in route).
//
// Everything is kept per Bot in `.botapp/library-sync/<bot>.json`: the entries, and the files that were in the library at
// the last look. Only a file that was there and that the disk says doesn't exist any more counts as deleted. What was
// there is void when `library/` itself is another folder by now (replaced, or its disk isn't mounted): then files are
// copied back, as if this machine were new.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock.mts";
import { createSyncTrash } from "./sync-trash.mts";

export const LIBRARY_SYNC = "library-sync";
/** A file must be gone this long to count as deleted: some programs remove a file and then write it anew. */
const SETTLE_MS = 60_000;
const DAY = 24 * 60 * 60_000;
const KEEP_ENTRY_MS = 365 * DAY;
/** Of all Bots together, the newest. Nobody deletes that many by hand; it only bounds what a broken peer can store here. */
const MAX_ENTRIES = 50_000;
/** Entries per request to a peer: fits the size limit of its route, even with the longest paths. */
export const ENTRIES_PER_REQUEST = 4000;
const LIBRARY_PATH = /^([a-z0-9][a-z0-9-]{0,62})\/library\/./;

type Version = { sha256: string; mtimeMs: number };
type LibraryFile = Version & { path: string };
/** A deleted version of a file. `at` and `by`: when, and the name of the machine. */
export type Deletion = LibraryFile & { id: string; at: number; by: string; cancelled?: true };
type State = {
  /** Identity of the `library/` folder that `files` and `gone` are about; empty while there is none. */
  folder: string;
  /**
   * The files that were here at the last look, or came since. `unseen`: the disk still answers to the name, but sync
   * doesn't see a file there: it has other capitals now (on a disk that ignores them), or is a link, or too large.
   */
  files: Record<string, Version & { unseen?: true }>;
  /** By id. `gone`: this machine has seen that it doesn't have the file; if it is here again, somebody put it back. */
  entries: Record<string, Deletion & { gone?: true }>;
};
/** `by` is the machine where the files were deleted, `here` this one. */
export type DeletionQuestion = { bot: string; by: string; here: string; count: number };

export const isLibraryPath = (rel: string) => LIBRARY_PATH.test(rel);
export const libraryOf = (rel: string) => LIBRARY_PATH.exec(rel)?.[1];
const isObject = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const covers = (entry: Version, file: Version) => entry.sha256 === file.sha256 || file.mtimeMs <= entry.mtimeMs;
function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) (groups.get(keyOf(item)) ?? groups.set(keyOf(item), []).get(keyOf(item))!).push(item);
  return groups;
}
/** The entries that aren't cancelled, by path. */
const activeIn = (state: State) => groupBy(Object.values(state.entries).filter((entry) => !entry.cancelled), (entry) => entry.path);
/** One name on a disk that ignores case or how accents are written, two on another. */
const fold = (rel: string) => rel.normalize("NFC").toLowerCase();

export function createLibraryDeletions({ botsRoot, appDir, isAllowed, selfLabel, settleMs = SETTLE_MS, now = Date.now, beforeMove }: {
  botsRoot: string;
  appDir: string;
  isAllowed: (rel: string) => boolean;
  /** What this machine is called, in the questions here and on others. */
  selfLabel: () => Promise<string>;
  settleMs?: number;
  now?: () => number;
  beforeMove?: (rel: string) => Promise<void>;
}) {
  const trash = createSyncTrash({ botsRoot, appDir, now, beforeMove });
  const stateDir = path.join(appDir, LIBRARY_SYNC);
  const stateFile = (slug: string) => path.join(stateDir, `${slug}.json`);
  /** Read once: only this process writes them. */
  const states = new Map<string, { text: string; state: State; active: ReturnType<typeof activeIn> }>();
  /** Files that sync wrote here since the last look. */
  const arrived = new Map<string, Map<string, Version>>();
  /** Since when a file that was here is missing. */
  const missingSince = new Map<string, number>();

  function remember(slug: string, text: string, state: State) {
    const known = { text, state, active: activeIn(state) };
    states.set(slug, known);
    return known;
  }

  /** Throws when the file is there and can't be read: taking that for "nothing is known" would bring files back. */
  async function read(slug: string) {
    const known = states.get(slug);
    if (known) return known;
    const text = await readFile(stateFile(slug), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    let saved: unknown;
    try { saved = JSON.parse(text); } catch {}
    const isValid = isObject(saved) && typeof saved.folder === "string" && isObject(saved.files) && isObject(saved.entries);
    return remember(slug, text, isValid ? saved as State : { folder: "", files: {}, entries: {} });
  }

  /** Inode and creation time of a real `library/` folder. A deleted folder's inode is soon used again, so not that alone. */
  async function folderOf(slug: string): Promise<string> {
    if (!(await lstat(path.join(botsRoot, slug)).catch(() => null))?.isDirectory()) return "";
    const info = await lstat(path.join(botsRoot, slug, "library"), { bigint: true }).catch(() => null);
    return info?.isDirectory() ? `${info.ino}:${info.birthtimeNs || `dev${info.dev}`}` : "";
  }

  /** Runs `work` on a Bot's state, one after the other, and saves what it changed. */
  async function change<T>(slug: string, work: (state: State) => T | Promise<T>): Promise<T> {
    return withFileLock(stateFile(slug), async () => {
      const { text: before, state: saved } = await read(slug);
      const state = structuredClone(saved);
      const folder = await folderOf(slug);
      if (folder !== state.folder) {
        Object.assign(state, { folder, files: {} });
        for (const entry of Object.values(state.entries)) delete entry.gone;
      }
      if (folder) Object.assign(state.files, Object.fromEntries(arrived.get(slug) ?? []));
      arrived.delete(slug);
      const result = await work(state);
      const entries = Object.values(state.entries).filter((entry) => now() - entry.at < KEEP_ENTRY_MS);
      state.entries = Object.fromEntries(entries.map((entry) => [entry.id, entry]));
      const text = JSON.stringify(state);
      if (text === before) return result;
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${stateFile(slug)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, text, { flag: "wx", mode: 0o600 });
        await rename(tmp, stateFile(slug));
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
      remember(slug, text, state);
      return result;
    });
  }

  /** True only when the disk says so, on a path without links: not for a file that can't be read or isn't synced. */
  async function isGone(rel: string): Promise<boolean> {
    const parts = rel.split("/");
    for (let depth = 3; depth <= parts.length; depth++) {
      const info = await lstat(path.join(botsRoot, ...parts.slice(0, depth))).catch((error) => String(error.code));
      if (typeof info === "string") return info === "ENOENT" || info === "ENOTDIR";
      // Also when a folder has the file's name now, or a file that of its folder.
      if (depth === parts.length) return info.isDirectory();
      if (!info.isDirectory()) return info.isFile();
    }
    return false;
  }

  /** The Bots in `slugs` whose state couldn't be read or saved, and why. Their libraries are left out of this sync. */
  async function forEach(slugs: Iterable<string>, work: (slug: string) => Promise<unknown>): Promise<Map<string, string>> {
    const failed = new Map<string, string>();
    for (const slug of slugs) {
      await work(slug).catch((error) => {
        failed.set(slug, error.code ?? error.message);
        console.error(`node sync: left out ${slug}'s library`, error.message);
      });
    }
    return failed;
  }

  const knownSlugs = async () => (await readdir(stateDir).catch((error) => { if (error.code === "ENOENT") return []; throw error; }))
    .flatMap((name) => /^([a-z0-9][a-z0-9-]{0,62})\.json$/.exec(name)?.[1] ?? []);

  /** Compares the libraries with the last look: makes entries for what was deleted, and cancels those of what is back. */
  async function look(localList: readonly LibraryFile[]): Promise<Map<string, string>> {
    let label: Promise<string> | undefined; // Asked for once: T3 may take seconds to say it.
    const libraries = new Map<string, Map<string, Version>>((await knownSlugs()).map((slug) => [slug, new Map()]));
    for (const { path: rel, sha256, mtimeMs } of localList) {
      const slug = libraryOf(rel);
      if (slug) libraries.set(slug, (libraries.get(slug) ?? new Map()).set(rel, { sha256, mtimeMs }));
    }
    return forEach(libraries.keys(), (slug) => change(slug, async (state) => {
      const here = libraries.get(slug)!;
      const newNames = new Set([...here.keys()].filter((rel) => !state.files[rel]).map(fold));
      const names = new Set([...here.keys()].map(fold));
      for (const [rel, file] of Object.entries(state.files)) {
        const isHere = here.has(rel);
        if (isHere || !(await isGone(rel))) {
          missingSince.delete(rel);
          if (!isHere) file.unseen = true;
          continue;
        }
        // Only its capitals or accents were changed. On another machine both names may be one file, so it is copied back.
        const isRespelled = newNames.has(fold(rel));
        const since = missingSince.get(rel) ?? now();
        missingSince.set(rel, since);
        if (!isRespelled && Math.abs(now() - since) < settleMs) continue;
        missingSince.delete(rel);
        delete state.files[rel];
        if (isRespelled) continue;
        // Also when another machine deleted it too: if somebody there puts it back, it is still deleted here.
        const entry = checked({ id: randomBytes(16).toString("hex"), path: rel, ...file, at: now(), by: await (label ??= selfLabel()) });
        if (entry) state.entries[entry.id] = entry;
      }
      for (const entry of Object.values(state.entries)) {
        const file = here.get(entry.path), known = state.files[entry.path];
        if (entry.cancelled) continue;
        if (file) {
          // Put back, or edited: the deletion is over. Looked at again, as it may have gone to the trash since it was listed.
          if ((entry.gone || !covers(entry, file)) && !(await isGone(entry.path))) entry.cancelled = true;
        } else if (!entry.gone && (known ? known.unseen && names.has(fold(entry.path)) : await isGone(entry.path))) entry.gone = true;
      }
      for (const [rel, file] of here) if (state.files[rel] || !(await isGone(rel))) state.files[rel] = file;
    }));
  }

  /** An entry with only the fields it should have, or null. Dates ahead of this clock would block real edits, or never expire. */
  function checked(raw: unknown): Deletion | null {
    if (!isObject(raw) || typeof raw.path !== "string" || raw.path.length > 1000 || !isLibraryPath(raw.path) || !isAllowed(raw.path)) return null;
    if (!/^[a-f0-9]{32}$/.test(String(raw.id)) || !/^[a-f0-9]{64}$/.test(String(raw.sha256))) return null;
    if (![raw.at, raw.mtimeMs].every((date) => Number.isFinite(date) && date >= 0) || typeof raw.by !== "string") return null;
    const by = raw.by.slice(0, 500).replace(/[\p{C}"“”„«»「」]/gu, "").trim().slice(0, 80) || "Threebot";
    return {
      id: String(raw.id), path: raw.path, sha256: String(raw.sha256), mtimeMs: Math.min(Math.floor(raw.mtimeMs), now() + DAY),
      at: Math.min(raw.at, now()), by, ...(raw.cancelled === true ? { cancelled: true } : {}),
    };
  }

  /** Takes over a peer's entries. Nothing in here touches a library. */
  async function merge(sent: unknown): Promise<Map<string, string>> {
    const valid = (Array.isArray(sent) ? sent.slice(0, 2 * MAX_ENTRIES) : []).flatMap((raw) => checked(raw) ?? []);
    const bots = groupBy(valid, (entry) => libraryOf(entry.path)!);
    const failed = await forEach(bots.keys(), (slug) => change(slug, (state) => {
      for (const entry of bots.get(slug)!) {
        const own = state.entries[entry.id];
        if (!own) state.entries[entry.id] = entry;
        else if (entry.cancelled) own.cancelled = true;
      }
    }));
    const tooMany = (await entries()).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(MAX_ENTRIES);
    const oldest = groupBy(tooMany, (entry) => libraryOf(entry.path)!);
    await forEach(oldest.keys(), (slug) => change(slug, (state) => { for (const { id } of oldest.get(slug)!) delete state.entries[id]; }));
    return failed;
  }

  /** Every entry, for a peer. */
  async function entries(): Promise<Deletion[]> {
    const all: Deletion[] = [];
    await forEach(await knownSlugs(), async (slug) => {
      for (const { gone, ...entry } of Object.values((await read(slug)).state.entries)) all.push(entry);
    });
    return all;
  }

  /** True when that version was deleted, here or elsewhere, and nobody brought it back. Also when that can't be told. */
  async function isDeleted(file: LibraryFile): Promise<boolean> {
    const known = await read(libraryOf(file.path)!).catch(() => null);
    return !known || Boolean(known.active.get(file.path)?.some((entry) => covers(entry, file)));
  }

  /** True when a version may not come to this machine, which doesn't have the file: it was deleted, or just went missing. */
  async function isRefused(file: LibraryFile): Promise<boolean> {
    if (await isDeleted(file)) return true;
    const slug = libraryOf(file.path)!;
    const { state } = await read(slug);
    const was = arrived.get(slug)?.get(file.path) ?? (state.folder === await folderOf(slug) ? state.files[file.path] : undefined);
    return Boolean(was && covers(was, file) && await isGone(file.path));
  }

  /** Sync wrote a file here. Saved a moment later, so that a thousand files don't save the state a thousand times. */
  function noteArrived({ path: rel, sha256, mtimeMs }: LibraryFile) {
    const slug = libraryOf(rel)!;
    if (!arrived.has(slug)) setTimeout(() => void forEach([slug], () => change(slug, () => {})), 1000).unref();
    arrived.set(slug, (arrived.get(slug) ?? new Map()).set(rel, { sha256, mtimeMs }));
  }

  /** The files here that were deleted on another machine, and which. Each once, for the last entry that came. */
  function asked({ state, active }: { state: State; active: ReturnType<typeof activeIn> }) {
    return Object.entries(state.files).flatMap(([rel, file]) => {
      if (file.unseen) return [];
      const open = active.get(rel)?.filter((entry) => covers(entry, file)) ?? [];
      return open.length ? [{ path: rel, sha256: file.sha256, by: open.at(-1)!.by }] : [];
    });
  }

  /** What Settings → Machines asks, once per Bot and machine. */
  async function questions(): Promise<DeletionQuestion[]> {
    const found: Array<Omit<DeletionQuestion, "here">> = [];
    await forEach(await knownSlugs(), async (bot) => {
      const counts = new Map<string, number>();
      for (const { by } of asked(await read(bot))) counts.set(by, (counts.get(by) ?? 0) + 1);
      for (const [by, count] of counts) found.push({ bot, by, count });
    });
    if (!found.length) return [];
    const here = await selfLabel();
    return found.map((question) => ({ ...question, here }));
  }

  async function questionFiles(bot: string, by: string) {
    return asked(await read(bot)).filter((file) => file.by === by).map(({ path: rel, sha256 }) => ({ path: rel, sha256 }));
  }

  /**
   * Carries out what the signed-in person chose for the files they were shown. "delete" moves these copies to the trash,
   * "keep" cancels the deletions, so that the files return to the machines where they are gone. A file that has changed,
   * or was answered since, is left alone.
   */
  async function answer(bot: string, choice: "delete" | "keep", files: ReadonlyArray<{ path: string; sha256: string }>) {
    const batch = trash.newBatch();
    let failure: Error | undefined;
    const done = await change(bot, async (state) => {
      const active = activeIn(state);
      const open = new Map(asked({ state, active }).map((file) => [file.path, file.sha256]));
      /** Records of the same file under other capitals. They go with it: nobody deleted those names. */
      const unseen = groupBy(Object.keys(state.files).filter((rel) => state.files[rel].unseen), fold);
      let count = 0;
      for (const { path: rel, sha256 } of files) {
        if (open.get(rel) !== sha256) continue;
        if (choice === "delete" && !(await trash.move(rel, sha256, batch).catch((error) => { failure ??= error; return false; }))) continue;
        for (const entry of active.get(rel)!) Object.assign(entry, choice === "keep" ? { cancelled: true } : { gone: true });
        if (choice === "delete") for (const name of [rel, ...unseen.get(fold(rel)) ?? []]) delete state.files[name];
        count++;
      }
      return count;
    });
    if (failure) throw Object.assign(new Error(`${files.length - done} of ${files.length} files couldn't be moved to the sync trash (${(failure as NodeJS.ErrnoException).code ?? failure.message}).`), { status: 500 });
    return { done, left: files.length - done };
  }

  return { look, merge, entries, isDeleted, isRefused, noteArrived, questions, questionFiles, answer, tidyTrash: trash.tidy };
}
