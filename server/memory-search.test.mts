import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { searchBotMemory } from "./memory-search.mts";

/** A Bot folder with both memory files, its journal and the shared file, as the gateway lays them out. */
async function fixture(t: import("node:test").TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-memory-search-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const botDir = path.join(root, "bots", "alpha");
  const sharedFile = path.join(root, "bots", ".botapp", "shared-memory.md");
  await mkdir(path.join(botDir, "memory", "notes", "chats", "deep"), { recursive: true });
  await mkdir(path.join(botDir, "memory", "notes", "deep"), { recursive: true });
  await mkdir(path.dirname(sharedFile), { recursive: true });
  await writeFile(
    path.join(botDir, "memory", "MEMORY.md"),
    [
      "# Memory",
      "",
      "## Normas",
      "- [decision] Nunca subir ni abrir un PR sin autorización explícita de Alex.",
      "- [decision] Los cambios que salen bien van como PR a nombre de Alex.",
      "",
      "## Estado",
      "- Versión: 0.1.38, con el gateway activo.",
      "- El tablero de proyectos vive en el proyecto Threebot.",
    ].join("\n"),
  );
  await writeFile(path.join(botDir, "memory", "log.md"), "# Log\n\n- 2026-05-01 Revisé el gateway y los tests de memoria.\n- 2026-05-02 Nada que anotar.\n");
  await writeFile(path.join(botDir, "memory", "notes", "project-board.md"), "# Tablero\n\nEl tablero de proyectos se guarda en projects.json.\n");
  await writeFile(path.join(botDir, "memory", "notes", "tablero.md"), "El tablero se guarda en projects.json y el tablero se ve en el navegador.\n");
  await writeFile(path.join(botDir, "memory", "notes", "chats", "memory.md"), "# Memoria\n\nLa memoria se copia como snapshot en AGENTS.md.\n");
  await writeFile(path.join(botDir, "memory", "notes", "chats", "deep", "notes.md"), "Notas muy dentro del árbol.\n");
  await writeFile(path.join(botDir, "memory", "notes", "deep", "z.md"), "Otra nota dentro del árbol.\n");
  await writeFile(sharedFile, "# Shared\n\n### Shared by all Bots\n- Nombre: Alex Rivera\n- Correo: alex@example.invalid\n");
  return { root, botDir, sharedFile };
}

test("search reads MEMORY.md, the shared file, the log and the notes at any depth", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const results = async (query: string, extra: Record<string, unknown> = {}) => (await searchBotMemory({ botDir, sharedFile, query, ...extra })).results;

  const decision = await results("decision");
  assert.equal(decision.length, 2);
  assert.equal(decision[0].source, "memory");
  assert.equal(decision[0].path, "memory/MEMORY.md");
  assert.equal(decision[0].heading, "Normas");
  // The block carries its heading, so the line before the decision is where it starts.
  assert.equal(decision[0].startLine, 3);
  assert.equal(decision[0].endLine, 4);
  assert.match(decision[0].snippet, /Nunca subir ni abrir un PR/);

  const shared = await results("Alex Rivera");
  assert.equal(shared[0].source, "shared");
  assert.equal(shared[0].path, ".botapp/shared-memory.md");
  assert.equal(shared[0].heading, "Shared by all Bots");
  assert.match(shared[0].snippet, /Nombre: Alex Rivera/);

  const log = await results("revisé el gateway");
  assert.equal(log[0].source, "log");
  assert.equal(log[0].path, "memory/log.md");
  assert.equal(log[0].startLine, 3);
  assert.equal(log[0].endLine, 3);

  const note = await results("projects.json");
  assert.equal(note[0].source, "notes");
  assert.equal(note[0].path, "memory/notes/project-board.md");

  assert.equal((await results("snapshot"))[0].path, "memory/notes/chats/memory.md");
  assert.equal((await results("Notas muy dentro"))[0].path, "memory/notes/chats/deep/notes.md");
  assert.equal((await results("Otra nota dentro"))[0].path, "memory/notes/deep/z.md");
});

test("scope picks one source and limit caps the hits", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const search = (extra: Record<string, unknown>) => searchBotMemory({ botDir, sharedFile, query: "memoria", ...extra });
  const scoped = (query: string, scope: string) => searchBotMemory({ botDir, sharedFile, query, scope });

  const all = await search({});
  assert.ok(new Set(all.results.map((hit) => hit.source)).size > 1);
  assert.equal(all.scope, "all");

  assert.deepEqual([...new Set((await scoped("proyecto", "memory")).results.map((hit) => hit.source))], ["memory"]);
  assert.deepEqual([...new Set((await scoped("snapshot", "notes")).results.map((hit) => hit.source))], ["notes"]);
  assert.deepEqual([...new Set((await scoped("example.invalid", "shared")).results.map((hit) => hit.source))], ["shared"]);
  assert.deepEqual([...new Set((await scoped("revisé", "log")).results.map((hit) => hit.source))], ["log"]);
  assert.deepEqual((await scoped("example.invalid", "memory")).results, []);

  const one = await search({ limit: 1 });
  assert.equal(one.results.length, 1);
  assert.ok(one.totalMatches > 1);
  assert.equal(one.truncated, true);
  const roomy = await search({ limit: 30 });
  assert.equal(roomy.results.length, roomy.totalMatches);
  assert.equal(roomy.truncated, false);
});

test("accents, case and word order don't matter, and the phrase, heading and note name win", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const results = async (query: string) => (await searchBotMemory({ botDir, sharedFile, query })).results;

  const plain = await results("decision");
  const accented = await results("DECISIÓN");
  assert.deepEqual(accented.map((hit) => [hit.path, hit.startLine]), plain.map((hit) => [hit.path, hit.startLine]));
  // A word written without its accent still finds the accented one in the file.
  assert.equal((await results("revise"))[0].path, "memory/log.md");
  assert.equal((await results("revisé"))[0].path, "memory/log.md");

  const phrase = await results("snapshot en AGENTS.md");
  const loose = await results("snapshot AGENTS");
  assert.equal(phrase[0].path, "memory/notes/chats/memory.md");
  const sameHit = (hits: { path: string; score: number }[]) => hits.find((hit) => hit.path === "memory/notes/chats/memory.md")!.score;
  assert.ok(sameHit(phrase) > sameHit(loose));
  // The block with the whole phrase comes first, not a block that only shares a word with it.
  assert.ok(phrase[0].score > phrase[1].score);

  // The note's name counts: `notes/tablero.md` beats the note that only has "Tablero" as a heading.
  const board = await results("tablero");
  assert.equal(board[0].path, "memory/notes/tablero.md");
  assert.equal(board[0].heading, null);
  assert.ok(board.findIndex((hit) => hit.path === "memory/notes/project-board.md") > 0);
  assert.equal((await results("decision"))[0].heading, "Normas");
});

test("a query finds a whole word or nothing at all", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const none = await searchBotMemory({ botDir, sharedFile, query: "ornitorrinco" });
  assert.deepEqual(none.results, []);
  assert.equal(none.totalMatches, 0);
  assert.ok(none.searchedFiles >= 7);

  // "ai" is not found inside "saltar"; "PR" is its own word in two decisions.
  assert.equal((await searchBotMemory({ botDir, sharedFile, query: "ai" })).results.length, 0);
  assert.equal((await searchBotMemory({ botDir, sharedFile, query: "PR" })).results.length, 2);
});

test("tool arguments are checked before anything is read", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const search = (extra: Record<string, unknown>) => searchBotMemory({ botDir, sharedFile, query: "memoria", ...extra });

  await assert.rejects(search({ query: "  " }), /query is required/u);
  await assert.rejects(search({ query: 42 }), /query is required/u);
  await assert.rejects(search({ query: "x".repeat(501) }), /limited to 500 characters/u);
  assert.equal((await search({ query: "x".repeat(500) })).query.length, 500);
  await assert.rejects(search({ query: "???" }), /at least one word or number/u);
  await assert.rejects(search({ scope: "everything" }), /scope must be one of all, memory, shared, notes, log/u);
  await assert.rejects(search({ limit: 0 }), /limit must be a whole number from 1 to 30/u);
  await assert.rejects(search({ limit: 31 }), /limit must be a whole number/u);
  await assert.rejects(search({ limit: 2.5 }), /limit must be a whole number/u);
  assert.deepEqual(await search({ limit: undefined }), await search({ limit: 10 }));
});

test("tombstones, other files and links out of memory are never read", async (t) => {
  const { root, botDir, sharedFile } = await fixture(t);
  const outsideDir = path.join(root, "outside");
  const secret = path.join(outsideDir, "secret.md");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(secret, "El código del cofre es 1234.\n");
  await writeFile(path.join(botDir, "memory", "tombstones.json"), JSON.stringify(["- El código del cofre es 1234."]));
  await writeFile(`${sharedFile}.tombstones.json`, JSON.stringify(["- Nombre: Alex Rivera"]));
  await writeFile(path.join(botDir, "memory", "notes", "tombstones.json"), JSON.stringify(["cofre"]));
  await writeFile(path.join(botDir, "memory", "notes", "raw.txt"), "El código del cofre es 1234.\n");
  // Directory junction works even without elevated privileges on Windows.
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(outsideDir, path.join(botDir, "memory", "notes", "escape-dir"), dirLinkType);
  // A redirected `.botapp` or Bot data directory is refused too.
  const linkedBotDir = path.join(root, "bots", "linked-bot");
  await symlink(botDir, linkedBotDir, dirLinkType);
  const linkedAppDir = path.join(root, "bots", "linked-botapp");
  await symlink(path.dirname(sharedFile), linkedAppDir, dirLinkType);
  assert.deepEqual((await searchBotMemory({ botDir: linkedBotDir, sharedFile: path.join(linkedAppDir, "shared-memory.md"), query: "decision" })).results, []);
  assert.deepEqual((await searchBotMemory({ botDir, sharedFile: path.join(linkedAppDir, "shared-memory.md"), query: "Alex", scope: "shared" })).results, []);

  // File symlinks require elevation on some Windows runners; cover them everywhere they are allowed.
  let fileLinksOk = false;
  try {
    await symlink(secret, path.join(botDir, "memory", "notes", "escape.md"));
    await symlink(path.join(botDir, "memory", "tombstones.json"), path.join(botDir, "memory", "notes", "tombstone-link.md"));
    await rm(path.join(botDir, "memory", "log.md"));
    await symlink(secret, path.join(botDir, "memory", "log.md"));
    fileLinksOk = true;
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }

  const found = await searchBotMemory({ botDir, sharedFile, query: "cofre" });
  assert.deepEqual(found.results, []);
  assert.doesNotMatch(JSON.stringify(found), /1234/u);

  if (fileLinksOk) {
    // The journal is a link out of the Bot's folder: the log scope is empty, not the secret.
    const log = await searchBotMemory({ botDir, sharedFile, query: "cofre", scope: "log" });
    assert.deepEqual(log.results, []);
    assert.equal(log.searchedFiles, 0);

    // A shared file that is a symlink (outside `.botapp` OR to a sibling like tombstones/vault) is refused.
    const elsewhere = path.join(outsideDir, "shared.md");
    await writeFile(elsewhere, "Cofre compartido.\n");
    const linked = path.join(root, "bots", ".botapp", "linked.md");
    await symlink(elsewhere, linked);
    assert.deepEqual((await searchBotMemory({ botDir, sharedFile: linked, query: "cofre" })).results, []);
    const siblingSecret = path.join(root, "bots", ".botapp", "vault-sibling.txt");
    await writeFile(siblingSecret, "Cofre en vault.\n");
    const linkedSibling = path.join(root, "bots", ".botapp", "linked-sibling.md");
    await symlink(siblingSecret, linkedSibling);
    assert.deepEqual((await searchBotMemory({ botDir, sharedFile: linkedSibling, query: "cofre" })).results, []);
  }
});

test("long headings and snippets stay bounded in tool output", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  await writeFile(
    path.join(botDir, "memory", "notes", "long-heading.md"),
    `# ${"titulo ".repeat(100)}\n\nHallazgo con marcador unico.\n`,
  );
  const found = await searchBotMemory({ botDir, sharedFile, query: "marcador unico", scope: "notes" });
  assert.equal(found.results.length, 1);
  assert.ok((found.results[0].heading?.length ?? 0) <= 200);
  assert.ok(found.results[0].heading?.endsWith("…"));
});

test("a huge file and a full notes folder are skipped and reported as truncated", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  await mkdir(path.join(botDir, "memory", "notes", "many"), { recursive: true });
  await writeFile(path.join(botDir, "memory", "notes", "huge.md"), `${"palabra ".repeat(200)}\n`.repeat(400));
  for (let index = 0; index < 210; index += 1) await writeFile(path.join(botDir, "memory", "notes", "many", `note-${index}.md`), `Nota ${index} sobre el cofre.\n`);

  const capped = await searchBotMemory({ botDir, sharedFile, query: "cofre" });
  assert.equal(capped.truncated, true);
  // The walk stops at 200 notes: the four earlier ones and the first 196 of the 210 here.
  assert.equal(capped.totalMatches, 196);
  assert.equal(capped.results.length, 10);

  // The huge note is past the size cap, so its words are never read.
  const huge = await searchBotMemory({ botDir, sharedFile, query: "palabra", scope: "notes", limit: 1 });
  assert.deepEqual(huge.results, []);
  assert.equal(huge.truncated, true);
});

test("a missing folder or file is no results, never an error", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-memory-search-empty-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const nothing = await searchBotMemory({ botDir: path.join(root, "nothing-here"), sharedFile: path.join(root, "shared-memory.md"), query: "memoria" });
  assert.deepEqual(nothing.results, []);
  assert.equal(nothing.searchedFiles, 0);
  assert.equal(nothing.truncated, false);

  const botDir = path.join(root, "bot");
  await mkdir(path.join(botDir, "memory"), { recursive: true });
  const noFiles = await searchBotMemory({ botDir, sharedFile: path.join(root, "shared-memory.md"), query: "memoria" });
  assert.deepEqual(noFiles.results, []);
  assert.equal(noFiles.searchedFiles, 0);
});

test("paths are returned with forward slashes and the display prefix asked for", async (t) => {
  const { botDir, sharedFile } = await fixture(t);
  const adopted = await searchBotMemory({ botDir, sharedFile, query: "tablero", displayPrefix: ".bot/memory" });
  assert.equal(adopted.results[0].path, ".bot/memory/notes/tablero.md");
  assert.equal(adopted.query, "tablero");
  for (const hit of (await searchBotMemory({ botDir, sharedFile, query: "memoria" })).results) {
    assert.doesNotMatch(hit.path, /\\/u);
  }
});
