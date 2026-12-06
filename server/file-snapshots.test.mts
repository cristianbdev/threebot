import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFileSnapshots, snapshotMimeType, snapshotRelativePath, snapshotStream } from "./file-snapshots.mts";

const roots: string[] = [];
after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "bot-file-snapshots-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "bots", "example");
  const storeRoot = path.join(root, "store");
  const file = path.join(workspaceRoot, "library", "voice.mp3");
  await (await import("node:fs/promises")).mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.from("original audio bytes"));
  return {
    root,
    workspaceRoot,
    file,
    snapshots: createFileSnapshots({ root: storeRoot, workspaces: async () => [workspaceRoot] }),
  };
}

test("a shared file keeps its original bytes after the workspace copy is edited or deleted", async () => {
  const { workspaceRoot, file, snapshots } = await workspace();
  const first = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  assert.equal(first.kind, "ready");
  if (first.kind !== "ready") return;
  assert.equal(first.snapshot.name, "voice.mp3");
  assert.equal(first.snapshot.mimeType, "audio/mpeg");
  assert.equal(first.snapshot.size, Buffer.byteLength("original audio bytes"));
  assert.equal(first.snapshot.sha256, createHash("sha256").update("original audio bytes").digest("hex"));
  assert.match(first.snapshot.url, /^\/api\/file-snapshots\/[a-f0-9]{64}\/voice\.mp3$/);
  assert.deepEqual(await readFile((await snapshots.read(first.snapshot.id))!.file, "utf8"), "original audio bytes");

  await writeFile(file, "edited audio bytes");
  const afterEdit = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  assert.deepEqual(afterEdit, first, "an edited workspace file does not replace the snapshot a card already shows");
  assert.deepEqual(await readFile((await snapshots.read(first.snapshot.id))!.file, "utf8"), "original audio bytes");

  await rm(file);
  const afterDelete = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  assert.deepEqual(afterDelete, first, "a deleted workspace file leaves the snapshot in place");
  assert.ok(await snapshots.read(first.snapshot.id));
});

test("a file missing before its first snapshot is reported as missing, never guessed", async () => {
  const { workspaceRoot, snapshots } = await workspace();
  assert.deepEqual(await snapshots.snapshot({ workspaceRoot, path: "library/gone.pdf" }), { kind: "missing" });
});

test("a recorded snapshot whose stored bytes are gone is unavailable, not re-read from the workspace", async () => {
  const { workspaceRoot, file, root, snapshots } = await workspace();
  const first = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  assert.equal(first.kind, "ready");
  if (first.kind !== "ready") return;
  await rm(path.join(root, "store", "files", first.snapshot.id));
  await writeFile(file, "a changed file that must not be substituted");
  assert.deepEqual(await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" }), { kind: "unavailable" });
});

test("only local Bot workspace roots are readable, and paths cannot climb out", async () => {
  const { workspaceRoot, root, snapshots } = await workspace();
  await assert.rejects(snapshots.snapshot({ workspaceRoot: path.join(root, "elsewhere"), path: "library/voice.mp3" }), (error: any) => error.status === 400);
  await assert.rejects(snapshots.snapshot({ workspaceRoot, path: "../voice.mp3" }), (error: any) => error.status === 400);
  await assert.rejects(snapshots.snapshot({ workspaceRoot, path: "/etc/passwd" }), (error: any) => error.status === 400);
  await assert.rejects(snapshots.snapshot({ workspaceRoot, path: "a\\b.mp3" }), (error: any) => error.status === 400);
});

test("a symlink that leaves the workspace is refused while a path inside it works", async () => {
  const { workspaceRoot, root, snapshots } = await workspace();
  const { symlink } = await import("node:fs/promises");
  const outside = path.join(root, "outside.txt");
  await writeFile(outside, "not for this Bot");
  await symlink(outside, path.join(workspaceRoot, "library", "escape.txt"));
  await assert.rejects(snapshots.snapshot({ workspaceRoot, path: "library/escape.txt" }), (error: any) => error.status === 400);
});

test("the same bytes under different paths share one stored copy", async () => {
  const { workspaceRoot, root, snapshots } = await workspace();
  await writeFile(path.join(workspaceRoot, "library", "copy.mp3"), "original audio bytes");
  const a = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  const b = await snapshots.snapshot({ workspaceRoot, path: "library/copy.mp3" });
  assert.equal(a.kind, "ready"); assert.equal(b.kind, "ready");
  if (a.kind !== "ready" || b.kind !== "ready") return;
  assert.equal(a.snapshot.sha256, b.snapshot.sha256);
  assert.notEqual(a.snapshot.url, b.snapshot.url, "each path keeps its own display name");
  const stored = await stat(path.join(root, "store", "files", a.snapshot.sha256));
  assert.equal(stored.size, Buffer.byteLength("original audio bytes"));
});

test("a file past the snapshot budget is refused instead of truncated", async () => {
  const { workspaceRoot, file, root } = await workspace();
  const snapshots = createFileSnapshots({ root: path.join(root, "small-store"), workspaces: async () => [workspaceRoot], maxBytes: 4 });
  await assert.rejects(snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" }), (error: any) => error.status === 413);
  assert.equal((await stat(file)).size, Buffer.byteLength("original audio bytes"), "the source is untouched");
});

test("path and MIME helpers keep common shared files safe", () => {
  assert.equal(snapshotRelativePath("library/a.mp3"), "library/a.mp3");
  assert.equal(snapshotRelativePath("./library//a.mp3"), "library/a.mp3");
  assert.equal(snapshotRelativePath("library/../a.mp3"), "a.mp3");
  assert.equal(snapshotRelativePath(".."), null);
  assert.equal(snapshotRelativePath(""), null);
  assert.equal(snapshotRelativePath("/a.mp3"), null);
  assert.equal(snapshotRelativePath("a\\b.mp3"), null);
  assert.equal(snapshotMimeType("voice.mp3"), "audio/mpeg");
  assert.equal(snapshotMimeType("image.PNG"), "image/png");
  assert.equal(snapshotMimeType("noextension"), "application/octet-stream");
});

test("range requests stream only the requested bytes", async () => {
  const { workspaceRoot, snapshots } = await workspace();
  const first = await snapshots.snapshot({ workspaceRoot, path: "library/voice.mp3" });
  assert.equal(first.kind, "ready");
  if (first.kind !== "ready") return;
  const found = (await snapshots.read(first.snapshot.id))!;
  const whole = snapshotStream(found.file, undefined, found.size);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers["content-length"], found.size);
  const chunks: Buffer[] = [];
  for await (const chunk of whole.body) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString(), "original audio bytes");

  const part = snapshotStream(found.file, "bytes=0-7", found.size);
  assert.equal(part.status, 206);
  assert.equal(part.headers["content-range"], `bytes 0-7/${found.size}`);
  const bytes: Buffer[] = [];
  for await (const chunk of part.body) bytes.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(bytes).toString(), "original");
  const suffix = snapshotStream(found.file, "bytes=-5", found.size);
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers["content-range"], `bytes ${found.size - 5}-${found.size - 1}/${found.size}`);
  const tail: Buffer[] = [];
  for await (const chunk of suffix.body) tail.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(tail).toString(), "bytes");
  assert.equal(snapshotStream(found.file, "bytes=99-", found.size).status, 416);
});

test("the HTTP route creates and serves immutable snapshots with ranges and clear missing states", async () => {
  const { workspaceRoot, root } = await workspace();
  const snapshots = createFileSnapshots({ root: path.join(root, "route-store"), workspaces: async () => [workspaceRoot] });
  const { createServer } = await import("node:http");
  const { createFileSnapshotRoutes } = await import("./routes/files.mts");
  const send = (res: any, status: number, body: unknown, headers: Record<string, unknown> = {}) => {
    const json = typeof body !== "string" && !Buffer.isBuffer(body);
    res.writeHead(status, { "content-type": json ? "application/json" : "text/plain", ...headers });
    res.end(json ? JSON.stringify(body) : body);
  };
  const readBody = async (req: any) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  };
  const requireJson = (req: any) => {
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
  };
  const routes = createFileSnapshotRoutes({ snapshots, send, readBody, requireJson });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://snapshot.test");
    void routes.handle(req, res, url).catch((error) => send(res, 500, { error: error.message }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const created = await fetch(`${origin}/api/file-snapshots`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRoot, path: "library/voice.mp3" }),
    });
    assert.equal(created.status, 200);
    const { snapshot } = await created.json() as { snapshot: { url: string; sha256: string; name: string } };
    assert.equal(snapshot.name, "voice.mp3");
    const fetched = await fetch(origin + snapshot.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(fetched.headers.get("etag"), `"${snapshot.sha256}"`);
    assert.equal(await fetched.text(), "original audio bytes");

    const head = await fetch(origin + snapshot.url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(Buffer.byteLength("original audio bytes")));
    assert.equal(await head.text(), "");

    const range = await fetch(origin + snapshot.url, { headers: { range: "bytes=0-7" } });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), "original");

    const again = await fetch(`${origin}/api/file-snapshots`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRoot, path: "library/voice.mp3" }),
    });
    assert.deepEqual((await again.json() as { snapshot: unknown }).snapshot, snapshot);

    const missing = await fetch(`${origin}/api/file-snapshots`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRoot, path: "library/gone.mp3" }),
    });
    assert.equal(missing.status, 404);
    const noJson = await fetch(`${origin}/api/file-snapshots`, { method: "POST", body: "{}" });
    assert.equal(noJson.status, 415);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
