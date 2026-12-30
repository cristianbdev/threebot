// Deletions in a Bot's `library/` between machines that sync (issue #655), with real folders and the real handlers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import fsp, { appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createLibraryDeletions, LIBRARY_SYNC } from "./library-deletions.mts";
import { createNodeSync, parseSyncCapabilitiesHeader, SYNC_CAPABILITIES, SYNC_CAPABILITIES_HEADER, type NodeSync } from "./node-sync.mts";
import { createSyncTrash, SYNC_TRASH } from "./sync-trash.mts";

const TOKEN = "t".repeat(64);
const OLD = parseSyncCapabilitiesHeader("portable-bot-json,portable-agents-md");
const DAY = 24 * 60 * 60_000;
/** Folders can be locked against this process, to play one that can't be read or written to. */
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const slashes = (file: string) => file.split(path.sep).join("/");
type Machine = Awaited<ReturnType<typeof cluster>>[number];
type Options = { settleMs?: number; now?: () => number; beforeCommit?: (rel: string) => Promise<void>; /** Where `.botapp` is, if on another disk. */ appBase?: string };

/** Replaces functions of node:fs/promises until the test ends, or until the returned function is called. */
function patch(t: TestContext, functions: Record<string, unknown>) {
  const real = Object.fromEntries(Object.keys(functions).map((name) => [name, (fsp as any)[name]]));
  const set = (all: Record<string, unknown>) => { Object.assign(fsp, all); syncBuiltinESMExports(); };
  set(functions);
  t.after(() => set(real));
  return () => set(real);
}
/** Lets a folder answer to any capitals, as most disks of Macs and PCs do. */
function ignoreCapitals(t: TestContext, root: string) {
  const actual = (file: string) => path.relative(root, file).split(path.sep).reduce((dir, name) => {
    const names = existsSync(dir) ? readdirSync(dir) : [];
    return path.join(dir, names.includes(name) ? name : names.find((other) => other.toLowerCase() === name.toLowerCase()) ?? name);
  }, root);
  patch(t, Object.fromEntries(["copyFile", "link", "lstat", "mkdir", "open", "readdir", "readFile", "realpath", "rename", "rm", "rmdir", "stat", "unlink", "utimes", "writeFile"].map((name) => {
    const real = (fsp as any)[name];
    return [name, (...args: unknown[]) => real(...args.map((arg) => typeof arg === "string" && arg.startsWith(root + path.sep) ? actual(arg) : arg))];
  })));
}

/** Machines that all know each other, each with a Bot named Ada. */
async function cluster(t: TestContext, names: string[], options: Options = {}) {
  const nodes = new Map<string, NodeSync>();
  const down = new Set<string>();
  /** Requests as "from>to path"; a test can make one fail. */
  const log: string[] = [];
  const failing = new Set<string>();
  const origin = (name: string) => `https://100.64.0.${10 + names.indexOf(name)}`;
  const fetcherOf = (from: string) => async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const name = names.find((candidate) => origin(candidate) === u.origin)!;
    const call = `${from}>${name} ${init.method ?? "GET"} ${u.pathname.split("/").at(-1)}`;
    log.push(call);
    if (down.has(name) || down.has(from) || down.has(`${from}>${name}`)) throw new TypeError("fetch failed");
    if (failing.has(call)) return new Response("error", { status: 500 });
    const target = nodes.get(name)!;
    const headers = init.headers as Record<string, string>;
    assert.ok(await target.verifyBearer(headers.authorization));
    const clientCapabilities = parseSyncCapabilitiesHeader(headers[SYNC_CAPABILITIES_HEADER]);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (u.pathname === "/api/cluster/manifest") return Response.json({ ...await target.manifestForPeer(clientCapabilities), capabilities: SYNC_CAPABILITIES });
    if (u.pathname === "/api/cluster/deletions") return Response.json({ left: [...await target.mergeDeletions(body.deletions)] });
    if (init.method === "PUT") return Response.json({ applied: await target.applyIncomingFile(body.path, Buffer.from(body.contentBase64, "base64"), body.mtimeMs, body.epoch, { clientCapabilities }) });
    const file = await target.readSyncFile(u.searchParams.get("path")!, { clientCapabilities });
    return file ? new Response(new Uint8Array(file.bytes)) : new Response("not found", { status: 404 });
  };
  return Promise.all(names.map(async (name) => {
    // IGNORES_CAPITALS: a folder on a real disk that does, for the machine called "mac".
    const base = await mkdtemp(path.join(name === "mac" && process.env.IGNORES_CAPITALS || tmpdir(), `library-deletions-${name}-`));
    const appBase = options.appBase ? await mkdtemp(path.join(options.appBase, `library-deletions-${name}-`)) : path.join(base, "bots");
    t.after(() => Promise.all([base, appBase].map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))));
    const root = path.join(base, "bots"), appDir = path.join(appBase, ".botapp"), library = path.join(root, "ada", "library");
    const at = (rel: string) => path.join(library, ...rel.split("/"));
    const setUp = async () => {
      await mkdir(path.join(root, "ada", ".bot"), { recursive: true });
      await writeFile(path.join(root, "ada", ".bot", "bot.json"), JSON.stringify({ name: "Ada", label: "Finds things", createdAt: "2026-01-01T00:00:00.000Z" }));
      await mkdir(path.join(appDir, "machines"), { recursive: true });
      await writeFile(path.join(appDir, "machines", "cluster.json"), JSON.stringify({ clusterId: "c", clusterToken: TOKEN,
        peers: names.filter((other) => other !== name).map((other) => ({ id: other, label: other, url: origin(other), lastSyncedAt: null, lastError: null, requirePrivate: true })) }));
    };
    /** A new gateway process on the same folders. */
    const restart = () => nodes.set(name, createNodeSync({
      botsRoot: root, appDir, vaultFile: path.join(base, "vault.enc"), vaultKeyFile: path.join(base, "vault-key"), sessionSecretFile: path.join(appDir, "session-secret"),
      fetcher: fetcherOf(name), localEnvironmentId: async () => name, selfLabel: async () => name, deletionSettleMs: options.settleMs ?? 0, now: options.now, beforeCommit: options.beforeCommit,
    }));
    await setUp();
    restart();
    const list = async (dir: string) => (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile() && entry.name !== "days.json").map((entry) => slashes(path.relative(dir, path.join(entry.parentPath, entry.name)))).sort();
    const questions = async () => (await nodes.get(name)!.status()).deletionQuestions;
    return {
      name, root, appDir, library, at, restart, down, log, failing, origin, stateFile: path.join(appDir, LIBRARY_SYNC, "ada.json"), questions,
      get node() { return nodes.get(name)!; },
      sync: async () => (await nodes.get(name)!.syncAll()).flatMap((result) => result.error ?? []),
      write: async (rel: string, text: string, mtime = Date.now()) => {
        await mkdir(path.dirname(at(rel)), { recursive: true });
        await writeFile(at(rel), text);
        await utimes(at(rel), mtime / 1000, mtime / 1000);
      },
      read: (rel: string) => readFile(at(rel), "utf8").catch(() => null),
      remove: (rel: string) => rm(at(rel), { recursive: true }),
      /** The library as { name: content }. */
      files: async () => Object.fromEntries(await Promise.all((await list(library)).map(async (rel) => [rel, await readFile(at(rel), "utf8")]))) as Record<string, string>,
      trash: async () => (await list(path.join(appDir, SYNC_TRASH))).map((file) => file.split("/").slice(1).join("/")),
      /** The questions, as "count from machine". */
      asks: async () => (await questions()).map(({ by, count }) => `${count} from ${by}`).sort(),
      answer: async (choice: "delete" | "keep") => {
        for (const { bot, by } of await questions()) assert.equal((await nodes.get(name)!.answerDeletions(bot, choice, await nodes.get(name)!.deletionFiles(bot, by))).left, 0);
      },
      /** An empty new computer under the same name. */
      replace: async () => { await rm(root, { recursive: true }); await setUp(); restart(); },
    };
  }));
}

/** Syncs every machine a few times, as the timer would. */
async function rounds(machines: Machine[], times = 3) {
  for (let i = 0; i < times; i++) for (const machine of machines) await machine.sync();
}
async function assertAll(machines: Machine[], files: Record<string, string>) {
  for (const machine of machines) {
    assert.deepEqual(await machine.files(), files, machine.name);
    assert.deepEqual(await machine.asks(), [], machine.name);
  }
}
const all = { "old/1.md": "1", "old/2.md": "2", "keep.md": "keep" };
/** Machines that all have the same three files. */
async function synced(t: TestContext, names: string[], options?: Options) {
  const machines = await cluster(t, names, options);
  for (const [rel, text] of Object.entries(all)) await machines[0].write(rel, text, Date.now() - DAY);
  await rounds(machines);
  await assertAll(machines, all);
  return machines;
}

test("a deleted file stays deleted where it was deleted, and no other machine loses it until somebody there says so", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await a.remove("old");
  a.log.length = 0;
  for (let i = 0; i < 6; i++) {
    await rounds(i % 2 ? [c, b, a] : [a, b, c], 1);
    assert.deepEqual(await a.files(), { "keep.md": "keep" });
    for (const machine of [b, c]) {
      assert.deepEqual(await machine.files(), all);
      assert.deepEqual(await machine.trash(), []);
      assert.deepEqual(await machine.asks(), ["2 from a"]);
    }
    if (i === 3) for (const machine of [a, b, c]) machine.restart();
  }
  assert.deepEqual(a.log.filter((call) => call.endsWith("file")), [], "and nothing is sent just to be refused");
  assert.deepEqual(await a.asks(), []);
  assert.deepEqual((await b.node.deletionFiles("ada", "a")).map((file) => file.path).sort(), ["ada/library/old/1.md", "ada/library/old/2.md"]);

  await b.answer("delete");
  await rounds([c, a, b]);
  assert.deepEqual(await b.files(), { "keep.md": "keep" });
  assert.equal((await readdir(b.library)).includes("old"), false, "no empty folder is left");
  assert.deepEqual(await b.trash(), ["ada/library/old/1.md", "ada/library/old/2.md"]);
  assert.deepEqual(await c.files(), all, "the answer on one machine is none for another");
  await c.answer("delete");
  await rounds([a, b, c]);
  await assertAll([a, b, c], { "keep.md": "keep" });
  assert.deepEqual(await c.trash(), ["ada/library/old/1.md", "ada/library/old/2.md"]);

  // Moved back from the trash, a file is simply back.
  const [batch] = (await readdir(path.join(c.appDir, SYNC_TRASH))).filter((name) => name !== "days.json");
  await mkdir(c.at("old"));
  await rename(path.join(c.appDir, SYNC_TRASH, batch, "ada", "library", "old", "1.md"), c.at("old/1.md"));
  await rounds([a, b, c]);
  await assertAll([a, b, c], { "old/1.md": "1", "keep.md": "keep" });
});

test("“Keep and bring back” on one machine brings the files back everywhere, also where somebody had agreed", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await a.remove("old");
  await rounds([a, b, c]);
  await b.answer("delete");
  await rounds([a, b, c]);
  await c.answer("keep");
  await rounds([a, b, c]);
  await assertAll([a, b, c], all);
});

test("a laptop that is replaced while another machine is off doesn't bring the files back", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  a.down.add("c");
  await a.remove("old");
  await rounds([a, b]);
  await b.answer("delete");
  await a.replace();
  await rounds([a, b]);
  await assertAll([a, b], { "keep.md": "keep" });
  a.down.clear();
  await rounds([c, a, b]);
  assert.deepEqual(await c.asks(), ["2 from a"]);
  for (const machine of [a, b]) assert.deepEqual(await machine.files(), { "keep.md": "keep" });
  await c.answer("delete");
  await rounds([a, b, c]);
  await assertAll([a, b, c], { "keep.md": "keep" });
});

test("a rename shows up as a new name and a question about the old one, and an edit made elsewhere survives it", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await rename(a.at("keep.md"), a.at("new.md"));
  await rounds([a, b, c]);
  // Until somebody answers, both names are on the other machines.
  for (const machine of [b, c]) {
    assert.deepEqual(await machine.files(), { ...all, "new.md": "keep" });
    assert.deepEqual(await machine.asks(), ["1 from a"]);
  }
  await b.answer("delete");
  // While c is off, the new name is renamed once more; c then turns out to have edited it.
  a.down.add("c");
  await rename(a.at("new.md"), a.at("newer.md"));
  await c.write("new.md", "edited");
  await rounds([a, b]);
  await b.answer("delete");
  a.down.clear();
  await rounds([c, b, a]);
  await c.answer("delete");
  await rounds([a, b, c]);
  await assertAll([a, b, c], { "old/1.md": "1", "old/2.md": "2", "new.md": "edited", "newer.md": "keep" });
});

test("a file that is deleted, put back, and deleted again on another machine is gone for one that was off meanwhile", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  a.down.add("c");
  await a.remove("keep.md");
  await rounds([a, b]);
  await a.write("keep.md", "keep", Date.now() - DAY);
  await rounds([a, b]);
  await assertAll([a, b], all);
  await b.remove("keep.md");
  await rounds([a, b]);
  assert.deepEqual(await a.asks(), ["1 from b"]);
  await a.answer("delete");
  a.down.clear();
  await rounds([c, a, b]);
  assert.deepEqual(await c.asks(), ["1 from b"]);
  for (const machine of [a, b]) assert.equal(await machine.read("keep.md"), null);
  await c.answer("delete");
  await rounds([a, b, c]);
  await assertAll([a, b, c], { "old/1.md": "1", "old/2.md": "2" });
});

test("a file that two people deleted stays deleted for one when the other puts it back", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await a.remove("keep.md");
  await rounds([a, b, c]);
  a.down.add("a");
  await b.remove("keep.md");
  await rounds([b, c]);
  await a.write("keep.md", "keep", Date.now() - DAY);
  a.down.clear();
  await rounds([a, b, c]);
  assert.equal(await b.read("keep.md"), null);
  for (const machine of [a, c]) assert.deepEqual([await machine.asks(), await machine.read("keep.md")], [["1 from b"], "keep"]);
});

test("a folder that is emptied and filled again needs no answer", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await rounds([a, b]);
  assert.deepEqual(await b.asks(), ["2 from a"]);
  // One as it was, one new. Files from before the deletion don't lose to it either: they are here, so they count.
  await a.write("old/1.md", "1", Date.now() - DAY);
  await a.write("old/2.md", "two");
  await rounds([b, a]);
  await assertAll([a, b], { ...all, "old/2.md": "two" });
  // Also when it had been deleted on both.
  for (const machine of [a, b]) await machine.remove("old/1.md");
  await rounds([a, b]);
  await b.write("old/1.md", "1", Date.now() - DAY);
  await rounds([a, b]);
  await assertAll([a, b], { ...all, "old/2.md": "two" });
});

test("an edit beats a deletion, and the deletion is over then", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await a.remove("keep.md");
  await b.write("keep.md", "edited");
  await rounds([a, b, c]);
  await assertAll([a, b, c], { ...all, "keep.md": "edited" });
  // Also when somebody goes back to the text that had been deleted, while the machine it was deleted on is off.
  await a.remove("keep.md");
  await rounds([a, b, c]);
  a.down.add("a");
  await b.write("keep.md", "edited more");
  await rounds([b, c]);
  await b.write("keep.md", "edited", Date.now() + 1000);
  await rounds([b, c]);
  for (const machine of [b, c]) assert.deepEqual(await machine.asks(), []);
  a.down.clear();
  await rounds([a, b, c]);
  await assertAll([a, b, c], { ...all, "keep.md": "edited" });
});

test("a state that can't be read leaves that library out of the sync, and counts for nothing else", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await a.sync();
  await a.write("new.md", "new");
  const known: Record<string, string> = { "keep.md": "keep", "new.md": "new" };
  for (const code of ["EMFILE", "EACCES"]) {
    await b.write(code, "from b");
    const { readFile: real } = fsp;
    fsp.readFile = (async (file: string, ...rest: []) => {
      if (String(file) === a.stateFile) throw Object.assign(new Error(code), { code });
      return real(file, ...rest);
    }) as typeof real;
    syncBuiltinESMExports();
    try {
      a.restart();
      const paused = [`The library isn't syncing for Ada: a can't read or save .botapp/library-sync/ada.json (${code}). Everything else syncs.`];
      assert.deepEqual(await a.sync(), paused);
      assert.deepEqual((await a.node.status()).peers.map((peer) => peer.lastError), paused, "Settings → Machines says so");
      assert.equal(await b.read("new.md"), code === "EMFILE" ? null : "new");
      assert.deepEqual([...await b.sync(), ...await a.sync(), ...await b.sync()], paused, code);
      assert.deepEqual(await a.files(), known, code);
      assert.deepEqual(await b.trash(), []);
    } finally { fsp.readFile = real; syncBuiltinESMExports(); }
    await rounds([a, b]);
    known[code] = "from b";
    assert.deepEqual(await a.files(), known);
    assert.deepEqual(await b.asks(), ["2 from a"]);
    assert.deepEqual((await a.node.status()).peers.map((peer) => peer.lastError), [null]);
  }
  // Damaged or missing is another matter: this machine then knows nothing, but the others still do.
  for (const damaged of ["{", "{}"]) {
    await writeFile(a.stateFile, damaged);
    a.restart();
    known[damaged] = "from b";
    await b.write(damaged, "from b");
    await rounds([a, b]);
    assert.deepEqual(await a.files(), known);
  }
});

test("a deletion travels while one side has removed the other, can't be reached, or is reached through a third", async (t) => {
  const [a, b, c] = await synced(t, ["a", "b", "c"]);
  await a.node.removePeer("b");
  a.down.add("a>c").add("c>a");
  await a.remove("old/1.md");
  await b.remove("old/2.md");
  await rounds([b, c]);
  await rounds([a, b, c]);
  assert.deepEqual(await a.asks(), ["1 from b"]);
  assert.deepEqual(await b.asks(), ["1 from a"]);
  assert.deepEqual(await c.asks(), ["1 from a", "1 from b"]);
  await a.answer("delete");
  await b.answer("delete");
  await c.answer("keep");
  await rounds([b, c]);
  await assertAll([a, b, c], all);
});

test("a disk that is rolled back to a moment when the file was deleted gets it back", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await rounds([a, b]);
  const snapshot = await mkdtemp(path.join(tmpdir(), "library-deletions-snapshot-"));
  t.after(() => rm(snapshot, { recursive: true, force: true }));
  await cp(a.appDir, snapshot, { recursive: true });
  await b.answer("keep");
  await rounds([a, b]);
  await assertAll([a, b], all);
  // The library keeps its folder in a rollback, so the state in the snapshot is valid.
  await a.remove("old");
  await cp(snapshot, a.appDir, { recursive: true, force: true });
  a.restart();
  await rounds([a, b]);
  await assertAll([a, b], all);
});

test("an edit in the instant before a file goes to the trash isn't lost", async (t) => {
  let edit: (() => Promise<void>) | null = null;
  const [a, b] = await synced(t, ["a", "b"], { beforeCommit: async (rel) => { if (rel.endsWith("keep.md")) await edit?.(); } });
  await a.remove("keep.md");
  await rounds([a, b]);
  const files = await b.node.deletionFiles("ada", "a");
  edit = () => appendFile(b.at("keep.md"), " more");
  assert.deepEqual(await b.node.answerDeletions("ada", "delete", files), { done: 0, left: 1 });
  edit = null;
  assert.equal(await b.read("keep.md"), "keep more");
  await rounds([a, b]);
  await assertAll([a, b], { ...all, "keep.md": "keep more" });
  // The list from before is worth nothing now, whatever the answer.
  await a.remove("keep.md");
  await rounds([a, b]);
  for (const choice of ["delete", "keep"] as const) assert.deepEqual(await b.node.answerDeletions("ada", choice, files), { done: 0, left: 1 });
  assert.deepEqual(await b.asks(), ["1 from a"]);
});

test("a file that can't be moved to the trash stays, with an error", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("keep.md");
  await rounds([a, b]);
  await writeFile(path.join(b.appDir, SYNC_TRASH), "in the way");
  await assert.rejects(b.answer("delete"), /1 of 1 files couldn't be moved to the sync trash/);
  assert.equal(await b.read("keep.md"), "keep");
  assert.deepEqual(await b.asks(), ["1 from a"]);
});

const isOtherDisk = existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev;
for (const isReal of [false, true]) test(`a library on a disk of its own can be answered about, too (${isReal ? "real" : "simulated"})`, { skip: isReal && !isOtherDisk }, async (t) => {
  let edit: (() => Promise<void>) | null = null;
  const [a, b] = await synced(t, ["a", "b"], { appBase: isReal ? "/dev/shm" : undefined, beforeCommit: async (rel) => { if (rel.endsWith("keep.md")) await edit?.(); } });
  const { copyFile: realCopy, rename: realRename } = fsp;
  if (!isReal) patch(t, { rename: async (from: string, to: string) => {
    if (from.startsWith(b.library) && to.startsWith(b.appDir)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    return realRename(from, to);
  } });
  const everything = async () => (await readdir(b.library, { recursive: true })).map(slashes).sort();
  await a.remove("old");
  await a.remove("keep.md");
  await rounds([a, b]);
  const files = await b.node.deletionFiles("ada", "a");
  const before = await everything();

  // The disk fills up half way: no error is swallowed, and nothing in the trash looks like the file.
  const halves: string[] = [];
  const undo = patch(t, { copyFile: async (from: string, to: string) => { await writeFile(to, ""); halves.push(...await b.trash()); throw Object.assign(new Error("full"), { code: "ENOSPC" }); } });
  await assert.rejects(b.node.answerDeletions("ada", "delete", files), /3 of 3 files couldn't be moved to the sync trash \(ENOSPC\)/);
  undo();
  assert.equal(fsp.copyFile, realCopy);
  assert.deepEqual([await everything(), await b.trash()], [before, []]);
  assert.ok(halves.length === 3 && halves.every((name) => /\/\.[^/]+\.tmp$/.test(name)), "not even if the computer had stopped there");

  // An edit between the copy and the removal wins.
  let calls = 0;
  edit = async () => { if (++calls === 2) await appendFile(b.at("keep.md"), " more"); };
  assert.deepEqual(await b.node.answerDeletions("ada", "delete", files), { done: 2, left: 1 });
  assert.deepEqual([calls, await everything(), await b.read("keep.md")], [2, ["keep.md"], "keep more"]);
  assert.deepEqual(await b.trash(), ["ada/library/old/1.md", "ada/library/old/2.md"]);
  const [batch] = (await readdir(path.join(b.appDir, SYNC_TRASH))).filter((name) => existsSync(path.join(b.appDir, SYNC_TRASH, name, "ada/library/old/1.md")));
  const copy = path.join(b.appDir, SYNC_TRASH, batch, "ada", "library", "old", "1.md");
  assert.deepEqual([await readFile(copy, "utf8"), (await stat(copy)).mtimeMs < Date.now() - DAY / 2], ["1", true], "whole, and with its date");
});

test("a sync trash that is a link gets nothing", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("keep.md");
  await rounds([a, b]);
  const elsewhere = path.join(b.root, "elsewhere");
  await mkdir(elsewhere);
  if (!await symlink(elsewhere, path.join(b.appDir, SYNC_TRASH), "junction").then(() => true, () => false)) return t.skip("no links here");
  await assert.rejects(b.answer("delete"), /not a plain folder/);
  assert.deepEqual([await b.read("keep.md"), await b.asks(), (await readdir(elsewhere, { recursive: true })).filter((name) => name.endsWith(".md"))], ["keep", ["1 from a"], []]);
});

test("an older Threebot gets no error, brings nothing back, and its edits still sync", async (t) => {
  const [a] = await synced(t, ["a", "b"]);
  await a.remove("old");
  a.down.add("b");
  await a.node.manifestForPeer(OLD);
  // It finds what it still has listed, so it has nothing to send. When it does send it, that is refused.
  const { files } = await a.node.manifestForPeer(OLD);
  assert.deepEqual(files.filter((file) => file.path.includes("/old/")).map(({ sha256, mtimeMs }) => ({ sha256, mtimeMs })), [{ sha256: sha("1"), mtimeMs: 1 }, { sha256: sha("2"), mtimeMs: 1 }]);
  const put = (rel: string, text: string, mtimeMs: number) => a.node.applyIncomingFile(`ada/library/${rel}`, Buffer.from(text), mtimeMs, undefined, { clientCapabilities: OLD });
  assert.equal(await put("old/1.md", "1", Date.now()), false);
  assert.equal(await put("old/1.md", "an older one", Date.now() - 2 * DAY), false);
  assert.deepEqual(await a.files(), { "keep.md": "keep" });
  assert.equal(await put("old/1.md", "edited", Date.now()), true);
  const { deletions } = await a.node.manifestForPeer(OLD);
  assert.deepEqual(await a.files(), { "keep.md": "keep", "old/1.md": "edited" });
  // Once somebody keeps the other one, it isn't listed any more, so that the older Threebot can send it.
  await a.node.mergeDeletions(deletions.map((entry) => ({ ...entry, cancelled: true })));
  assert.deepEqual((await a.node.manifestForPeer(OLD)).files.filter((file) => file.path.endsWith("2.md")), []);
});

test("a file must be gone for a minute, whatever happens to the clock", async (t) => {
  let clock = Date.now();
  const [a, b] = await synced(t, ["a", "b"], { settleMs: 60_000, now: () => clock });
  await a.remove("old");
  for (const passed of [0, 30_000, 29_000]) {
    clock += passed;
    await rounds([b, a], 1);
    assert.deepEqual(await a.files(), { "keep.md": "keep" }, "it isn't brought back meanwhile either");
    assert.deepEqual(await b.asks(), []);
  }
  await a.write("old/2.md", "2", Date.now() - DAY);
  await rounds([a, b], 1);
  clock += 2000;
  await rounds([a, b], 1);
  assert.deepEqual(await b.asks(), ["1 from a"]);
});

test("a file that sync just brought stays deleted when it is deleted before the next sync, also after a restart", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.write("new.md", "new");
  await a.sync();
  assert.equal(await b.read("new.md"), "new");
  await b.remove("new.md");
  await a.sync();
  assert.equal(await b.read("new.md"), null);
  assert.deepEqual(await a.asks(), ["1 from b"]);
  // Even when it is sent again before anything was written down or looked at.
  const send = () => b.node.applyIncomingFile("ada/library/again.md", Buffer.from("again"), Date.now() - DAY, undefined, {});
  assert.equal(await send(), true);
  await b.remove("again.md");
  assert.equal(await send(), false);
  await a.write("next.md", "next");
  await a.sync();
  await new Promise((resolve) => setTimeout(resolve, 1300));
  b.restart();
  await b.remove("next.md");
  await a.sync();
  assert.equal(await b.read("next.md"), null);
});

const tellsCapitals = !existsSync(import.meta.filename.toUpperCase());
test("on a disk that ignores capitals, nobody loses a file because its old name was deleted elsewhere", { skip: !tellsCapitals }, async (t) => {
  const [mac, linux] = await synced(t, ["mac", "linux"]);
  if (!process.env.IGNORES_CAPITALS) ignoreCapitals(t, mac.root);
  const respell = async (from: string, to: string) => { await rename(mac.at(from), mac.at("between")); await rename(mac.at("between"), mac.at(to)); };
  await respell("keep.md", "Keep.md");
  await respell("old", "Old");
  assert.equal(await mac.read("keep.md"), "keep", "the disk still answers to the old name");
  const renamed = { "Old/1.md": "1", "Old/2.md": "2", "Keep.md": "keep" };
  await rounds([mac, linux]);
  assert.deepEqual(await linux.files(), { ...all, ...renamed });
  await linux.remove("keep.md");
  await linux.remove("old");
  await rounds([mac, linux]);
  await assertAll([mac, linux], renamed);
  // Not even when the trash is told to: the folder has no file that is spelled like this.
  const trash = createSyncTrash({ botsRoot: mac.root, appDir: mac.appDir, now: Date.now });
  for (const [rel, text] of [["keep.md", "keep"], ["old/1.md", "1"]]) assert.equal(await trash.move(`ada/library/${rel}`, sha(text), trash.newBatch()), false);
  assert.deepEqual(await mac.files(), renamed);
  // Renamed back, it has been put back.
  await respell("Keep.md", "keep.md");
  await rounds([mac, linux]);
  assert.deepEqual(await linux.files(), { ...renamed, "keep.md": "keep" });
  for (const machine of [mac, linux]) assert.deepEqual(await machine.asks(), []);

  // The other way round, a file that still has the old name gets the new one. That was edited, so the Mac knows both.
  await rename(linux.at("Old/2.md"), linux.at("Old/Two.md"));
  await mac.remove("Old/2.md");
  await mac.write("Old/two.md", "2");
  await rounds([mac, linux]);
  await linux.write("Old/Two.md", "two", Date.now() + 1000);
  await rounds([mac, linux]);
  await linux.remove("Old/two.md");
  await rounds([mac, linux]);
  await mac.answer("delete");
  await rounds([mac, linux]);
  assert.deepEqual([(await mac.files())["Old/Two.md"], await linux.asks()], ["two", []]);
});

test("a copy that sync no longer carries is not asked about", async (t) => {
  const moved: string[] = [];
  const [a, b] = await synced(t, ["a", "b"], { beforeCommit: async (rel) => { moved.push(rel); } });
  await b.write("keep.md", "x".repeat(10 * 1024 * 1024 + 1));
  await a.remove("keep.md");
  await rounds([a, b]);
  assert.deepEqual(await b.asks(), []);
  // Once it does again, there is something to ask. Nobody put the file back.
  await b.write("keep.md", "keep", Date.now() - DAY);
  await rounds([a, b]);
  assert.deepEqual([await b.asks(), await a.read("keep.md")], [["1 from a"], null]);
  await b.answer("delete");
  // Also when it changes while the question is open: then the answer settles that, and doesn't touch the file.
  await a.remove("old");
  await rounds([a, b]);
  assert.deepEqual(await b.asks(), ["2 from a"]);
  const files = await b.node.deletionFiles("ada", "a");
  await b.write("old/1.md", "x".repeat(10 * 1024 * 1024 + 1));
  moved.length = 0;
  assert.deepEqual(await b.node.answerDeletions("ada", "delete", files), { done: 1, left: 1 });
  assert.deepEqual([moved, await b.asks()], [["ada/library/old/2.md"], []]);
});

test("only a file that the disk says doesn't exist counts as deleted", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  const big = "x".repeat(10 * 1024 * 1024 + 1);
  await a.write("keep.md", big);
  await rm(a.at("old/1.md"));
  await symlink(a.at("keep.md"), a.at("old/1.md")).catch(() => writeFile(a.at("old/1.md"), "1"));
  await rounds([a, b]);
  assert.deepEqual(await b.files(), all);
  assert.deepEqual(await b.asks(), []);
  assert.equal(await a.read("keep.md"), big, "a peer's old copy doesn't replace what sync doesn't carry");
  if (canLock) {
    await chmod(a.at("old"), 0);
    await rounds([a, b]).finally(() => chmod(a.at("old"), 0o700));
    assert.deepEqual(await b.asks(), []);
  }
  // Only the capitals changed: on another machine both may be one file.
  await rename(a.at("old/2.md"), a.at("old/2.MD"));
  await rounds([a, b]);
  assert.deepEqual(await b.asks(), []);
  assert.equal(await a.read("old/2.md"), "2");
  // With both names there, either can be deleted.
  if ((await readdir(a.at("old"))).includes("2.md") && (await readdir(a.at("old"))).includes("2.MD")) {
    await a.remove("old/2.MD");
    await rounds([a, b]);
    assert.deepEqual(await b.asks(), ["1 from a"]);
  }
});

test("a library folder that is missing or another one is filled again, except for what was deleted before", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("keep.md");
  await rounds([a, b]);
  const left = { "old/1.md": "1", "old/2.md": "2" };
  for (const isEmptyFolderThere of [false, true]) {
    await rename(a.library, `${a.library}-${isEmptyFolderThere}`);
    if (isEmptyFolderThere) await mkdir(a.library);
    await rounds([a, b]);
    assert.deepEqual(await a.files(), left);
    assert.deepEqual(await b.files(), all);
    assert.deepEqual(await b.asks(), ["1 from a"]);
  }
  // A new folder often gets the inode of the one that was just deleted; the creation time tells them apart.
  const { lstat: real } = fsp;
  let created = 1n;
  const undo = patch(t, { lstat: async (file: string, options: any) => Object.assign(await real(file, options), file === a.library && options?.bigint ? { ino: 1n, birthtimeNs: created } : {}) });
  await rounds([a, b]);
  await rename(a.library, `${a.library}-same-inode`);
  await mkdir(a.library);
  created = 2n;
  await rounds([a, b]);
  assert.deepEqual([await a.files(), await b.asks()], [left, ["1 from a"]]);
  undo();
  // A backup that still has the file is asked about, too. It doesn't count as putting it back.
  await rename(a.library, `${a.library}-old`);
  await cp(b.library, a.library, { recursive: true });
  await rounds([a, b]);
  assert.deepEqual([await a.asks(), await b.asks()], [["1 from a"], ["1 from a"]]);
  // Nothing is asked about a Bot that isn't there.
  await rm(path.join(b.root, "ada"), { recursive: true });
  await b.node.manifestForPeer(OLD);
  assert.deepEqual(await b.asks(), []);
});

test("a deletion that can't be written down leaves the library out of the sync", { skip: !canLock }, async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await b.write("new.md", "new");
  await a.write("own.md", "own");
  await chmod(path.dirname(a.stateFile), 0o500);
  try {
    assert.match((await a.sync()).join(), /isn't syncing for Ada: .*\(EACCES\)/);
    assert.deepEqual(await a.files(), { "keep.md": "keep", "own.md": "own" });
    assert.deepEqual(await b.files(), { ...all, "new.md": "new" });
    await chmod(path.dirname(a.stateFile), 0);
    assert.deepEqual((await a.node.status()).deletionQuestions, [], "the page still loads");
  } finally { await chmod(path.dirname(a.stateFile), 0o700); }
  await rounds([a, b]);
  assert.deepEqual(await a.files(), { "keep.md": "keep", "new.md": "new", "own.md": "own" });
  assert.deepEqual(await b.asks(), ["2 from a"]);
});

test("an answer never follows a link out of the library", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await rounds([a, b]);
  const files = await b.node.deletionFiles("ada", "a");
  const elsewhere = path.join(b.root, "elsewhere");
  await rename(b.at("old"), elsewhere);
  if (!await symlink(elsewhere, b.at("old"), "junction").then(() => true, () => false)) return t.skip("no links here");
  assert.deepEqual(await b.node.answerDeletions("ada", "delete", files), { done: 0, left: 2 });
  assert.equal((await readdir(elsewhere)).length, 2);
  // Nor does a link whose target is away count as a deletion.
  await rename(elsewhere, `${elsewhere}-away`);
  await rounds([a, b]);
  assert.deepEqual([(await b.node.manifestForPeer(OLD)).deletions.length, await a.asks()], [2, []]);
  // A library that is a link itself is left as it is.
  await rename(b.library, `${b.root}/library`);
  await symlink(`${b.root}/library`, b.library, "junction");
  await a.remove("keep.md");
  await rounds([a, b]);
  assert.deepEqual([await b.read("keep.md"), await b.asks()], ["keep", []]);
});

test("a list of files from before an answer changes nothing, and what a peer can store is limited", async (t) => {
  const [a] = await cluster(t, ["a"]);
  let asked = 0;
  const deletions = createLibraryDeletions({ botsRoot: a.root, appDir: a.appDir, isAllowed: () => true, selfLabel: async () => { asked++; return "a"; }, settleMs: 0 });
  await a.write("1.md", "1");
  const file = { path: "ada/library/1.md", sha256: sha("1"), mtimeMs: Math.floor((await stat(a.at("1.md"))).mtimeMs) };
  const entry = { ...file, id: "a".repeat(32), at: Date.now(), by: "b" };
  await deletions.look([file]);
  await deletions.merge([entry]);
  assert.deepEqual(await deletions.answer("ada", "delete", [file]), { done: 1, left: 0 });
  await deletions.look([file]);
  assert.deepEqual(await deletions.entries(), [entry]);
  await deletions.merge([{ ...entry, cancelled: true }, entry]);
  assert.equal(await deletions.isRefused(file), false, "cancelled wins, and the file may come back");
  // A limit for all Bots together, also for those that aren't here yet. The newest stay, and equal dates don't get around it.
  const flood = (bot: string, from: number, length: number) => deletions.merge(Array.from({ length }, (_, i) => ({ ...entry, path: `${bot}/library/1.md`, id: (from + i).toString(16).padStart(32, "0"), at: entry.at - 1000 })));
  await flood("not-here", 0, 20_000);
  await flood("nor-this-one", 20_000, 40_000);
  const kept = await deletions.entries();
  assert.equal(kept.length, 50_000);
  assert.ok(kept.some(({ id }) => id === entry.id) && kept.some((one) => one.path.startsWith("not-here/")));
  // T3 is asked for this machine's name once, however many files are gone.
  const files = Array.from({ length: 5 }, (_, i) => ({ ...file, path: `ada/library/gone-${i}.md` }));
  await deletions.look(files);
  for (const one of files) deletions.noteArrived(one);
  await deletions.look([]);
  assert.deepEqual([(await deletions.entries()).filter(({ path: rel }) => rel.includes("gone-")).length, asked], [5, 1]);
});

test("no file moves in a sync that couldn't exchange the deletions first", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  await a.remove("old");
  await a.write("new.md", "new");
  a.failing.add("a>b POST deletions");
  assert.equal((await a.sync()).length, 1);
  assert.equal(await b.read("new.md"), null);
  a.failing.clear();
  a.log.length = 0;
  assert.deepEqual(await a.sync(), []);
  assert.deepEqual(a.log, ["a>b GET manifest", "a>b POST deletions", "a>b PUT file"]);
  a.log.length = 0;
  await a.sync();
  assert.deepEqual(a.log, ["a>b GET manifest"], "what the peer knows isn't sent again");
});

test("what a peer sends is checked, and can't remove a file or block an edit for good", async (t) => {
  const [a, b] = await synced(t, ["a", "b"]);
  const good = { id: "a".repeat(32), path: "ada/library/keep.md", sha256: sha("keep"), mtimeMs: 1, at: Date.now(), by: "b" };
  const { by, ...noLabel } = good;
  const bad = [null, "x", noLabel, { ...good, path: "ada/library/../../x" }, { ...good, path: "ada/memory/x.md" }, { ...good, path: ".botapp/settings.json" }, { ...good, path: `ada/library/${"x".repeat(1000)}` },
    { ...good, sha256: "x" }, { ...good, id: "1" }, { ...good, at: "now" }, { ...good, at: -1 }, { ...good, mtimeMs: NaN }, { ...good, at: Date.now() - 366 * DAY }];
  const leftOut = await a.node.mergeDeletions(bad.map((entry, i) => typeof entry !== "object" || entry?.id === "1" ? entry : { ...entry, id: String(10 + i).repeat(16) }));
  assert.equal(leftOut.size, 0);
  for (const odd of [undefined, {}, "x"]) await a.node.mergeDeletions(odd);
  assert.deepEqual((await a.node.manifestForPeer(OLD)).deletions, []);
  await a.node.mergeDeletions([{ ...good, mtimeMs: Date.now() * 2, at: Date.now() * 2, by: `\u202e”${"b".repeat(200)}\n`, gone: true, extra: 1 }]);
  assert.deepEqual(await a.questions(), [{ bot: "ada", by: "b".repeat(80), here: "a", count: 1 }]);
  const [entry] = (await a.node.manifestForPeer(OLD)).deletions;
  assert.ok(entry.at <= Date.now() && entry.mtimeMs <= Date.now() + DAY);
  assert.deepEqual(Object.keys(entry).sort(), ["at", "by", "id", "mtimeMs", "path", "sha256"]);
  await rounds([a, b]);
  for (const machine of [a, b]) assert.deepEqual(await machine.files(), all);
});

test("entries end after a year, and the trash is emptied after 30 days on which sync ran", async (t) => {
  let clock = Date.now();
  const [a, b] = await synced(t, ["a", "b"], { now: () => clock });
  await a.remove("old");
  await rounds([a, b]);
  const [first, second] = await b.node.deletionFiles("ada", "a");
  await b.node.answerDeletions("ada", "delete", [first]);
  for (let day = 0; day < 29; day++) {
    clock += DAY;
    await b.sync();
  }
  clock += 200 * DAY; // A clock that is wrong for a while.
  await rounds([a, b]);
  clock -= 200 * DAY;
  await b.sync();
  assert.equal((await b.trash()).length, 1, "days count, not dates");
  clock += DAY;
  await b.sync();
  assert.deepEqual(await b.trash(), []);
  assert.equal(await a.read(second.path.slice("ada/library/".length)), null);
  clock += 340 * DAY;
  await rounds([a, b]);
  await assertAll([a, b], { "keep.md": "keep", "old/2.md": "2" });
});

/** The same numbers for the same seed. */
function random(seed: number) {
  return (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % below;
  };
}

// More with SYNC_SEEDS=1-500.
const [firstSeed, lastSeed] = (process.env.SYNC_SEEDS ?? "1-12").split("-").map(Number);
for (let seed = firstSeed; seed <= lastSeed; seed++) test(`whatever happens in whatever order, sync removes nothing and the answers settle everything (seed ${seed})`, async (t) => {
  const pick = random(seed);
  const oneOf = <T,>(items: readonly T[]) => items[pick(items.length)];
  let clock = Math.floor(Date.now() / 1000) * 1000 - DAY;
  const machines = await cluster(t, ["a", "b", "c", "d"].slice(0, 2 + pick(3)), { now: () => clock, settleMs: oneOf([0, 1500]) });
  const { down } = machines[0];
  const names = ["1.md", "2.md", "sub/3.md", "sub/4.md", "sub/deep/5.md"];
  const steps: string[] = [];
  const versions: Array<{ rel: string; text: string; mtime: number }> = [];
  const versionOf = (text: string | undefined) => versions.find((version) => version.text === text)?.mtime ?? -1;
  /** What was deleted on a machine and must stay away from it: nobody has changed it, put it back or kept it since. */
  let away: Array<{ machine: Machine; rel: string; mtime: number }> = [];
  /** What each machine had after its last sync, unless it was deleted since. */
  const had = new Map<Machine, Record<string, string>>();

  const sync = async (machine: Machine) => {
    const before = await Promise.all(machines.map((one) => one.files()));
    const errors = await machine.sync();
    for (const [i, one] of machines.entries()) {
      const files = await one.files();
      for (const [rel, text] of Object.entries(before[i])) assert.ok(files[rel] === text || versionOf(files[rel]) > versionOf(text), `sync took ${rel} from ${one.name}\n${steps.join("\n")}`);
      for (const gone of away) assert.ok(gone.machine !== one || !(gone.rel in files), `${gone.rel} came back to ${one.name}\n${steps.join("\n")}`);
    }
    // A machine that reaches nobody doesn't look either.
    if (errors.length < machines.length - 1) had.set(machine, await machine.files());
  };
  /** What a machine has written down: nothing else outlives a restart, or a new library folder. */
  const saved = async (machine: Machine) => {
    const state = JSON.parse(await readFile(machine.stateFile, "utf8").catch(() => `{"files":{},"entries":{}}`));
    const nameOf = (rel: string) => rel.slice("ada/library/".length);
    const entries = Object.values(state.entries as Record<string, { path: string; cancelled?: true }>).filter((entry) => !entry.cancelled);
    const inode = await stat(machine.library).then((info) => String(info.ino), () => "");
    const files = Object.entries(state.folder?.split(":")[0] === inode ? state.files as Record<string, { mtimeMs: number }> : {});
    return { files: new Map(files.map(([rel, file]) => [nameOf(rel), file.mtimeMs])), deleted: new Set(entries.map((entry) => nameOf(entry.path))) };
  };
  const written = (rel: string) => { away = away.filter((gone) => gone.rel !== rel); };
  const answer = async (machine: Machine, isAll: boolean) => {
    for (const { bot, by } of await machine.questions()) {
      const choice = oneOf(["delete", "keep"] as const);
      const files = (await machine.node.deletionFiles(bot, by)).filter(() => isAll || pick(2));
      const before = await machine.files();
      const { done } = await machine.node.answerDeletions(bot, choice, files);
      steps.push(`${machine.name}: ${choice} ${files.map((file) => file.path)} (${done})`);
      const after = await machine.files();
      assert.deepEqual(Object.keys(before).filter((rel) => !(rel in after)).length, choice === "delete" ? done : 0);
      if (choice === "keep") for (const file of files) written(file.path.slice("ada/library/".length));
    }
  };

  for (let step = 0; step < 60; step++) {
    clock += 1000;
    const machine = oneOf(machines), files = await machine.files(), rel = oneOf(names), kind = pick(20);
    if (kind < 7) { steps.push(`${machine.name}: sync`); await sync(machine); continue; }
    if (kind < 10) {
      steps.push(`${machine.name}: write ${rel}`);
      versions.push({ rel, text: `${step}`, mtime: clock });
      await machine.write(rel, `${step}`, clock);
      written(rel);
    } else if (kind < 14) {
      const gone = oneOf([[rel], [rel], Object.keys(files).filter((name) => name.startsWith("sub/"))]).filter((name) => name in files);
      steps.push(`${machine.name}: delete ${gone}`);
      for (const name of gone) {
        const others = await Promise.all(machines.map((one) => one.read(name)));
        const known = had.get(machine)?.[name];
        delete had.get(machine)?.[name];
        // Somebody else's edit since then is news here, and wins.
        if (known !== undefined && others.every((text) => text === known || versionOf(text ?? undefined) <= versionOf(known))) away.push({ machine, rel: name, mtime: versionOf(known) });
        await machine.remove(name);
      }
    } else if (kind === 14 && rel in files) {
      const name = oneOf(names.filter((other) => !(other in files)).concat("other.md"));
      steps.push(`${machine.name}: rename ${rel} to ${name}`);
      await mkdir(path.dirname(machine.at(name)), { recursive: true });
      await rename(machine.at(rel), machine.at(name));
      delete had.get(machine)?.[rel];
      written(name);
    } else if (kind === 15 && versions.length) {
      const old = oneOf(versions);
      steps.push(`${machine.name}: put back ${old.rel} from ${old.text}`);
      await machine.write(old.rel, old.text, old.mtime);
      written(old.rel);
    } else if (kind === 16) {
      const link = oneOf([machine.name, `${machine.name}>${oneOf(machines).name}`]);
      steps.push(`${link}: ${down.has(link) ? "on" : "off"}`);
      if (!down.delete(link)) down.add(link);
    } else if (kind === 17) {
      const isNewFolder = pick(2) === 0;
      const { files: known, deleted } = await saved(machine);
      steps.push(`${machine.name}: ${isNewFolder ? "other library folder" : "restart"}`);
      if (isNewFolder) await rename(machine.library, `${machine.library}-${step}`).catch(() => {});
      else machine.restart();
      away = away.filter((gone) => gone.machine !== machine || deleted.has(gone.rel) || (!isNewFolder && known.get(gone.rel) === gone.mtime));
      had.set(machine, Object.fromEntries(Object.entries(had.get(machine) ?? {}).filter(([name, text]) => !isNewFolder && known.get(name) === versionOf(text))));
    } else await answer(machine, false);
  }

  down.clear();
  for (let i = 0; ; i++) {
    for (let round = 0; round < 4; round++) for (const machine of machines) { clock += 1000; await sync(machine); }
    if (!(await Promise.all(machines.map((machine) => machine.questions()))).flat().length) break;
    assert.ok(i < 10, `still asking\n${steps.join("\n")}`);
    steps.push("answer everything");
    for (const machine of machines) await answer(machine, true);
  }
  for (const machine of machines) assert.deepEqual(await machine.files(), await machines[0].files(), `${machine.name} differs from a\n${steps.join("\n")}`);
});
