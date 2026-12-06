import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { resetFileSnapshots, workspaceFileSnapshot } from "../src/lib/fileSnapshots.ts";

const sha = "a".repeat(64);
const snapshot = { id: sha, name: "voice.mp3", size: 1946, mimeType: "audio/mpeg", sha256: sha, url: `/api/file-snapshots/${sha}/voice.mp3` };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => resetFileSnapshots());

function recorder(responses: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error("no response left");
      return next();
    },
  };
}

test("a workspace file asks for one immutable snapshot and reuses it for every card", async () => {
  const network = recorder([() => json({ snapshot })]);
  const first = await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch });
  assert.deepEqual(first, { kind: "ready", snapshot });
  assert.equal(network.calls.length, 1);
  assert.equal(network.calls[0].url, "/api/file-snapshots");
  assert.equal(network.calls[0].init?.method, "POST");
  assert.equal(network.calls[0].init?.credentials, "same-origin");
  assert.deepEqual(JSON.parse(String(network.calls[0].init?.body)), { workspaceRoot: "/workspace/bots/example", path: "library/voice.mp3" });

  const second = await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch });
  assert.deepEqual(second, first);
  assert.equal(network.calls.length, 1, "the second card does not ask again");
});

test("missing and unavailable snapshots are final outcomes, not reasons to sign the live file", async () => {
  const missing = recorder([() => json({ error: "gone" }, 404)]);
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/gone.pdf", { fetch: missing.fetch }), { kind: "missing" });
  resetFileSnapshots();
  const unavailable = recorder([() => json({ error: "snapshot deleted" }, 410)]);
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/gone.pdf", { fetch: unavailable.fetch }), { kind: "unavailable" });
});

test("an older gateway or a network failure is unsupported so the caller can sign live", async () => {
  for (const response of [() => new Response("<html>app</html>", { status: 200 }), () => json({ snapshot: { ...snapshot, url: "https://evil.example/x" } }), () => { throw new Error("offline"); }]) {
    resetFileSnapshots();
    const network = recorder([response]);
    assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch }), { kind: "unsupported" });
  }
});

test("a failed ask is retried after the workspace or gateway recovers", async () => {
  const network = recorder([() => json({ error: "gone" }, 404), () => json({ snapshot })]);
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch }), { kind: "missing" });
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch }), { kind: "ready", snapshot });
  assert.equal(network.calls.length, 2);
});

test("an abortable ask does not share or poison the session cache", async () => {
  const network = recorder([() => json({ snapshot }), () => json({ snapshot })]);
  const controller = new AbortController();
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch, signal: controller.signal }), { kind: "ready", snapshot });
  assert.equal(network.calls.length, 1, "a request with a signal is not cached");
  const again = await workspaceFileSnapshot("/workspace/bots/example", "library/voice.mp3", { fetch: network.fetch });
  assert.deepEqual(again, { kind: "ready", snapshot });
  assert.equal(network.calls.length, 2);
});

test("invalid input never reaches the network", async () => {
  const network = recorder([]);
  assert.deepEqual(await workspaceFileSnapshot("", "library/voice.mp3", { fetch: network.fetch }), { kind: "unsupported" });
  assert.deepEqual(await workspaceFileSnapshot("/workspace/bots/example", "", { fetch: network.fetch }), { kind: "unsupported" });
  assert.equal(network.calls.length, 0);
});
