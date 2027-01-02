// Tests for paired-browser device credentials (My Browser Phase 2a):
// - Hash-only 0600 store excluded from node-sync, bounded, fail-closed on disk errors
// - Strict Settings -> Labs gate (with Labs off: no device auth, no framing header changes, 404 on routes)
// - Device path allowlist (blocks Vault, secrets, settings mutations, untracked SSE, etc.)
// - proxyT3 strips X-Threebot-Device before forwarding to upstream T3
// - hasCookieSession matches authed() precedence (THREEBOT_TRUST_LOCAL + password regression check)
// - Live connection revocation: revoking one browser, changing password, or turning Labs off closes open SSE & WebSockets.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createBrowserDevices, DEVICE_HEADER, isDeviceAllowedPath, MAX_BROWSER_DEVICES } from "./browser-devices.mts";
import { filterDeviceMessage, isDeviceCall, isDeviceUpgradePath } from "./device-rpc.mts";
import { createGatewayAuth, COOKIE } from "./gateway-auth.mts";
import { createStaticServer, frameAncestorsCsp, readBody, requireJson, send } from "./gateway-http.mts";
import { isAllowedSyncPath } from "./node-sync.mts";
import { createAuthRoutes } from "./routes/auth.mts";
import { createBrowserDeviceRoutes } from "./routes/browser-devices.mts";
import { createEventStream } from "./routes/events.mts";
import { proxyT3 } from "./t3-proxy.mts";

const EXT_A = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXT_B = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const key = () => "the sign-in secret";

const tempDirs: string[] = [];
async function makeTmp(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "threebot-browser-devices-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function fakeSocket(deviceId?: string): Socket & { destroyed: boolean; threebotDeviceId?: string } {
  const ee = new EventEmitter() as unknown as Socket & { destroyed: boolean; threebotDeviceId?: string };
  ee.destroyed = false;
  ee.destroy = (() => {
    if (!ee.destroyed) {
      ee.destroyed = true;
      ee.emit("close");
    }
    return ee;
  }) as Socket["destroy"];
  if (deviceId) ee.threebotDeviceId = deviceId;
  return ee;
}

async function httpRequest(port: number, reqPath: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: reqPath,
      method: opts.method ?? "GET",
      headers: opts.headers,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function openSse(port: number, headers: Record<string, string>) {
  return new Promise<{ req: http.ClientRequest; res: http.IncomingMessage; closed: Promise<void> }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/api/events", method: "GET", headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Expected 200 SSE, got ${res.statusCode}`));
      }
      const closed = new Promise<void>((done) => {
        res.once("end", done);
        res.once("close", done);
      });
      res.once("data", () => resolve({ req, res, closed }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("browser-devices store (Phase 2a)", () => {
  it("stores only SHA-256 hashes at mode 0600, stays outside node-sync, enforces cap, and coexists across pairings", async () => {
    const dir = await makeTmp();
    const file = path.join(dir, "browser-embed-devices.json");
    assert.equal(isAllowedSyncPath(".botapp/browser-embed-devices.json"), false);

    const logs: string[] = [];
    const store = createBrowserDevices({ key, file, log: (line) => logs.push(line) });
    const first = await store.issue({ label: "Brave Laptop", extensionOrigin: EXT_A });
    const second = await store.issue({ label: "Chrome Work", extensionOrigin: EXT_A });
    assert.notEqual(first.device.id, second.device.id);
    assert.equal(store.list().length, 2);

    const raw = await fs.readFile(file, "utf8");
    const secret = first.credential.split(".")[2]!;
    assert.equal(raw.includes(secret), false, "plaintext secret must never be written to disk");
    if (process.platform !== "win32") {
      const stat = await fs.stat(file);
      assert.equal(stat.mode & 0o777, 0o600);
    }

    assert.equal(store.verifyHeader(undefined).status, "absent");
    assert.equal(store.verifyHeader("").status, "absent");
    assert.equal(store.verifyHeader(first.credential).status, "valid");
    assert.equal(store.verifyHeader(second.credential).status, "valid");
    assert.equal(store.verifyHeader("tbd1.0000000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").status, "invalid");
    assert.equal(store.verifyHeader("not-a-token").status, "invalid");
    assert.equal(logs.length, 1, "invalid header warnings are rate-limited");

    await store.flush();
    const reloaded = createBrowserDevices({ key, file });
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.verifyHeader(first.credential).status, "valid");
    await reloaded.flush();

    // Bounded device cap.
    for (let i = 2; i < MAX_BROWSER_DEVICES; i++) {
      await store.issue({ label: `B-${i}`, extensionOrigin: EXT_A });
    }
    await assert.rejects(() => store.issue({ label: "Overflow", extensionOrigin: EXT_A }), /Too many paired browsers/);
  });

  it("serializes concurrent issue() calls so no newly issued device is lost (ARGUS-09)", async () => {
    const dir = await makeTmp();
    const file = path.join(dir, "concurrent.json");
    const store = createBrowserDevices({ key, file });
    const [a, b, c] = await Promise.all([
      store.issue({ label: "A", extensionOrigin: EXT_A }),
      store.issue({ label: "B", extensionOrigin: EXT_B }),
      store.issue({ label: "C", extensionOrigin: EXT_A }),
    ]);
    assert.equal(store.list().length, 3);
    const reloaded = createBrowserDevices({ key, file });
    assert.equal(reloaded.list().length, 3);
    assert.equal(reloaded.verifyHeader(a.credential).status, "valid");
    assert.equal(reloaded.verifyHeader(b.credential).status, "valid");
    assert.equal(reloaded.verifyHeader(c.credential).status, "valid");
    await reloaded.flush();
  });

  it("fails closed on disk errors: issue does not mutate memory; revoke still calls onRevoke", async () => {
    const dir = await makeTmp();
    // Point file at a directory path so writeTextAtomic fails on rename.
    const badPath = path.join(dir, "unwritable-dir");
    await fs.mkdir(badPath);
    const badStore = createBrowserDevices({ key, file: badPath });
    await assert.rejects(() => badStore.issue({ label: "Fail", extensionOrigin: EXT_A }));
    assert.equal(badStore.list().length, 0, "failed issue must not leak into memory or CSP");

    // Now test revoke when disk becomes unwritable after issuing.
    const file = path.join(dir, "devices.json");
    const store = createBrowserDevices({ key, file });
    const revokedIds: string[] = [];
    store.setOnRevoke((id) => revokedIds.push(id));
    const a = await store.issue({ label: "A", extensionOrigin: EXT_A });
    await fs.rm(file);
    await fs.mkdir(file); // make target a directory so rename fails
    await assert.rejects(() => store.revoke(a.device.id));
    assert.deepEqual(revokedIds, [a.device.id], "onRevoke must still fire fail-closed when disk persistence fails");
    assert.equal(store.verifyHeader(a.credential).status, "invalid");
  });

  it("restricts device credentials to chat-only paths and blocks Vault, secrets, and admin mutations", () => {
    // Allowed chat / embed paths
    assert.equal(isDeviceAllowedPath("GET", "/api/events"), true);
    assert.equal(isDeviceAllowedPath("GET", "/api/browser-devices/self"), true);
    assert.equal(isDeviceAllowedPath("GET", "/api/settings"), true);
    assert.equal(isDeviceAllowedPath("GET", "/api/bots"), true);
    for (const p of ["/api/bots/scout", "/api/bots/scout/avatar.png", `/api/bots/scout/avatar/${"a".repeat(64)}.webp`, "/api/bots/scout/badge.png", "/api/bots/scout/open-tasks", "/api/bots/scout/skills", "/api/rooms/r1"]) {
      assert.equal(isDeviceAllowedPath("GET", p), true, p);
    }
    assert.equal(isDeviceAllowedPath("GET", "/t3/api/orchestration/threads/t1/history"), true);
    assert.equal(isDeviceAllowedPath("GET", "/t3/environments/env-1/api/orchestration/threads/t1/history"), true);
    assert.equal(isDeviceAllowedPath("GET", "/t3/api/assets/signed/picture.png"), true);
    assert.equal(isDeviceAllowedPath("PUT", "/t3/api/attachments/upload/signed"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/voice/cloud/transcribe"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/voice/custom-transcription/transcribe"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/voice/read-aloud"), true);
    assert.equal(isDeviceAllowedPath("GET", "/api/t3/features"), true);
    assert.equal(isDeviceAllowedPath("GET", "/api/mcp/projects/p1/effective"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/thread-previews"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/rooms/r1/messages"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/rooms/r1/stop"), true);
    assert.equal(isDeviceAllowedPath("POST", "/api/settings/always-ask"), true);

    // Blocked privilege-escalation / secret / untracked SSE paths
    for (const [method, p] of [
      ["GET", "/api/vault"],
      ["GET", "/api/vault/export.csv"],
      ["GET", "/api/vault/123"],
      ["POST", "/api/secrets/reveal"],
      ["PUT", "/api/settings"],
      ["PUT", "/api/settings/always-ask"],
      ["POST", "/api/rooms"],
      ["PATCH", "/api/rooms/r1"],
      ["DELETE", "/api/rooms/r1"],
      ["POST", "/api/rooms/r1/reset"],
      ["PUT", "/api/access/password"],
      ["POST", "/api/access/tailscale"],
      ["POST", "/api/access/tunnel"],
      ["POST", "/api/browser-devices"],
      ["GET", "/api/browser-devices"],
      ["DELETE", "/api/browser-devices/0123456789abcdef"],
      ["POST", "/api/browser-bridge/pairing-code"],
      ["PUT", "/api/browser-bridge/blocked-hosts"],
      ["POST", "/api/mcp"],
      ["GET", "/api/mcp/projects/p1"],
      ["PUT", "/api/mcp/projects/p1/effective"],
      ["GET", "/api/mcp/projects/p1/x/effective"],
      ["PUT", "/api/t3/features"],
      ["POST", "/api/approval-rules"],
      ["POST", "/api/profiles"],
      ["POST", "/api/updates/apply"],
      ["PUT", "/api/voice/settings"],
      ["POST", "/api/executor"],
      ["GET", "/api/projects/events"],
      ["GET", "/api/machines/env1/threads/t1/stream"],
      ["GET", "/api/t3/providers/auth/123/events"],
      ["POST", "/api/t3/guest-shares"],
      ["GET", "/api/access"],
      // A Bot's files, and whatever is added under a path that is open.
      ["GET", "/api/bots/scout/export"],
      ["HEAD", "/api/bots/scout/export"],
      ["GET", "/api/bots/scout/export/"],
      ["GET", "/api/bots/scout/memory/notes"],
      ["GET", "/api/bots/scout/memory/notes/plans.md"],
      ["GET", "/api/bots/scout/routines/r1/progress"],
      ["GET", "/api/bots/scout/anything-new"],
      ["GET", "/api/rooms/r1/anything-new"],
      ["GET", "/api/usage/accounts"],
      ["GET", "/api/themes/openvsx/search"],
      ["GET", "/t3/api/orchestration/snapshot"],
      ["GET", "/t3/environments/env-1/api/orchestration/threads/t1"],
      // T3 Code's own sign-in and everything else its token opens.
      ["POST", "/t3/api/auth/pairing-token"],
      ["POST", "/t3/environments/env-1/api/auth/pairing-token"],
      ["GET", "/t3/api/auth/session"],
      ["POST", "/t3/oauth/token"],
      ["POST", "/t3/api/orchestration/dispatch"],
      ["GET", "/t3/api/orchestration/../auth/session"],
      ["GET", "/t3/api/orchestration/%2e%2e/auth/session"],
      ["GET", "/t3/api/assets/..%2fauth%2fsession"],
      ["GET", "/t3/api/assets//../auth/session"],
      ["GET", "/t3/"],
      ["GET", "/t3/environments/"],
    ] as const) {
      assert.equal(isDeviceAllowedPath(method, p), false, `${method} ${p} must be blocked for device credentials`);
    }
  });
});

describe("paired browsers stay cut off", () => {
  it("a new sign-in secret ends every browser, whoever changed it and however the gateway learns of it", async () => {
    const file = path.join(await makeTmp(), "devices.json");
    let secret = "before";
    const store = createBrowserDevices({ key: () => secret, file });
    const { credential } = await store.issue({ label: "A", extensionOrigin: EXT_A });
    assert.deepEqual(store.origins(), [EXT_A]);
    await store.flush();

    // `threebot password` only writes the new secret; the gateway starts again with it.
    const restarted = createBrowserDevices({ key: () => "after", file });
    assert.equal(restarted.verifyHeader(credential).status, "invalid");
    assert.deepEqual([restarted.list(), restarted.origins()], [[], []], "one that can't get in isn't shown or allowed to frame");

    secret = "after";
    assert.equal(store.verifyHeader(credential).status, "invalid");
  });

  it("a removal that couldn't be saved stays in view, and trying again saves it", async () => {
    const dir = await makeTmp(), file = path.join(dir, "devices.json"), aside = path.join(dir, "aside.json");
    const store = createBrowserDevices({ key, file });
    const a = await store.issue({ label: "A", extensionOrigin: EXT_A });
    const b = await store.issue({ label: "B", extensionOrigin: EXT_B });
    await fs.rename(file, aside);
    await fs.mkdir(file);
    await assert.rejects(() => store.revoke(a.device.id));
    assert.equal(store.verifyHeader(a.credential).status, "invalid");
    assert.deepEqual(store.list().map((d) => d.label), ["A", "B"]);
    assert.deepEqual(store.origins(), [EXT_B]);

    await fs.rmdir(file);
    await fs.rename(aside, file);
    assert.equal(await store.revoke(a.device.id), true);
    assert.deepEqual(store.list().map((d) => d.label), ["B"]);
    const restarted = createBrowserDevices({ key, file });
    assert.equal(restarted.verifyHeader(a.credential).status, "invalid");
    assert.equal(restarted.verifyHeader(b.credential).status, "valid");
    await restarted.flush();
    await store.flush();
    assert.equal(await store.revoke(a.device.id), false);
    assert.ok(!(await fs.readFile(file, "utf8")).includes(a.device.id), "a removed browser leaves nothing in the file");
  });

  it("a removed browser is out at once, also while another write is under way", async () => {
    const store = createBrowserDevices({ key, file: path.join(await makeTmp(), "devices.json") });
    const a = await store.issue({ label: "A", extensionOrigin: EXT_A });
    const b = await store.issue({ label: "B", extensionOrigin: EXT_B });
    const ended: string[] = [];
    store.setOnRevoke((id) => ended.push(id));
    assert.equal(store.verifyHeader(a.credential).status, "valid", "and starts saving when it was last used");
    const removing = store.revoke(a.device.id);
    assert.equal(store.verifyHeader(a.credential).status, "invalid");
    assert.equal(await removing, true);
    const all = store.revokeAll();
    assert.equal(store.verifyHeader(b.credential).status, "invalid");
    assert.equal(await all, 1);
    assert.deepEqual(ended, [a.device.id, b.device.id]);
    await store.flush();
  });

  it("a socket ticket works once, for half a minute, while its browser is paired", async (t) => {
    const store = createBrowserDevices({ key, file: path.join(await makeTmp(), "devices.json") });
    const { device } = await store.issue({ label: "A", extensionOrigin: EXT_A });
    const ticket = store.socketTicket(device.id);
    assert.equal(store.redeemSocketTicket(ticket), device.id);
    assert.equal(store.redeemSocketTicket(ticket), null);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const late = store.socketTicket(device.id);
    t.mock.timers.tick(30_000);
    assert.equal(store.redeemSocketTicket(late), null);
    // However many are asked for, only the newest are kept.
    const first = store.socketTicket(device.id);
    const { device: other } = await store.issue({ label: "B", extensionOrigin: EXT_B });
    const theirs = store.socketTicket(other.id);
    let newest = "";
    for (let i = 0; i < 300; i++) newest = store.socketTicket(device.id);
    assert.equal(store.redeemSocketTicket(first), null);
    assert.equal(store.redeemSocketTicket(newest), device.id);
    assert.equal(store.redeemSocketTicket(theirs), other.id, "another browser's ticket still works");
    assert.equal(store.verifyId(device.id).status, "valid");
    await store.revoke(device.id);
    assert.equal(store.verifyId(device.id).status, "invalid");
    assert.equal(store.verifyId("").status, "invalid");
  });

  it("says so when its file can't be read, and lets nobody in", async () => {
    const file = path.join(await makeTmp(), "devices.json");
    await fs.writeFile(file, "[{");
    const logs: string[] = [];
    const store = createBrowserDevices({ key, file, log: (line) => logs.push(line) });
    assert.deepEqual(store.list(), []);
    assert.match(logs.join(), /pair again/);
  });
});

describe("what a paired browser may ask T3 Code for", () => {
  const request = (tag: string, payload: unknown = {}, id = "1") => ({ _tag: "Request", id, tag, payload, headers: [] });

  it("lets the chat's calls through and answers the others itself", () => {
    const say = request("orchestration.dispatchCommand", { type: "message.dispatch", text: "hi" });
    assert.deepEqual(filterDeviceMessage(JSON.stringify(say)), { forward: JSON.stringify(say), refused: [] });
    for (const message of [{ _tag: "Ping" }, { _tag: "Ack", requestId: "1" }, { _tag: "Interrupt", requestId: "1" }]) {
      assert.equal(filterDeviceMessage(JSON.stringify(message))!.forward, JSON.stringify(message));
    }
    const mixed = filterDeviceMessage(JSON.stringify([say, request("terminal.open", {}, "2")]))!;
    assert.equal(mixed.forward, JSON.stringify([say]));
    const answer = JSON.parse(mixed.refused[0]!);
    assert.deepEqual([answer._tag, answer.requestId, answer.exit._tag], ["Exit", "2", "Failure"]);
    assert.match(answer.exit.cause[0].error.message, /normal tab/);
  });

  it("refuses terminals, files, settings, sign-ins, routines and project changes", () => {
    for (const tag of ["terminal.open", "terminal.write", "projects.writeFile", "projects.readFile", "filesystem.browse", "server.updateSettings",
      "subscribeAuthAccess", "provider.auth.start", "peerLinks.answerRequest", "secrets.answerRequest", "scheduledTasks.runNow", "scheduledTasks.upsert",
      "orchestration.launchThread", "shell.openInEditor", "preview.open", "not.a.method", "constructor", "__proto__"]) {
      assert.equal(filterDeviceMessage(JSON.stringify(request(tag)))!.forward, null, tag);
    }
    assert.equal(isDeviceCall("orchestration.dispatchCommand", { type: "project.update" }), false);
    assert.equal(isDeviceCall("orchestration.dispatchCommand", { type: ["message.dispatch"] }), false);
    const model = { type: "project.update", commandId: "c", projectId: "p", defaultModelSelection: { model: "m" } };
    assert.equal(isDeviceCall("projects.mutate", model), true, "the model picker in the chat");
    assert.equal(isDeviceCall("projects.mutate", { ...model, workspaceRoot: "/" }), false);
    assert.equal(isDeviceCall("projects.mutate", { type: "project.delete", commandId: "c", projectId: "p" }), false);
    assert.equal(isDeviceCall("server.setHtmlPreviewTheme", { theme: {} }), false, "T3 Code's settings");
  });

  it("ends the connection on anything that isn't T3's protocol, and never passes on the original text", () => {
    for (const text of ["", "not json", "1", "null", "[null]", '{"_tag":"Response"}', '{"tag":"terminal.open"}', '{"_tag":"Request","id":1,"tag":"terminal.open"}']) {
      assert.equal(filterDeviceMessage(text), null, text);
    }
    // Two values for one name: what T3 reads is what was checked.
    const twice = filterDeviceMessage('{"_tag":"Request","id":"1","tag":"terminal.open","tag":"server.getConfig","payload":{}}')!;
    assert.equal(twice.forward, '{"_tag":"Request","id":"1","tag":"server.getConfig","payload":{}}');
  });

  it("opens the chat's sockets, not the Bots' screen", () => {
    for (const allowed of ["/t3/ws", "/t3/environments/env-1/ws", "/api/voice/cloud/live"]) assert.equal(isDeviceUpgradePath(allowed), true, allowed);
    for (const refused of ["/t3/api/preview-stream/ws", "/t3/environments/env-1/api/preview-stream/ws", "/t3/ws/", "/t3/%77s", "/ws"]) assert.equal(isDeviceUpgradePath(refused), false, refused);
  });
});

describe("proxyT3 strips X-Threebot-Device", () => {
  it("never forwards X-Threebot-Device to upstream T3 servers", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const proxy = http.createServer((req, res) => {
      void proxyT3(req, res, "/api/test", { baseUrl: `http://127.0.0.1:${upstreamPort}`, token: "t3-secret" });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const proxyPort = (proxy.address() as AddressInfo).port;
    try {
      const res = await httpRequest(proxyPort, "/t3/api/test", {
        headers: { [DEVICE_HEADER]: "tbd1.0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      });
      assert.equal(res.status, 200);
      assert.equal(seenHeaders[DEVICE_HEADER], undefined, "X-Threebot-Device must be stripped before proxying to T3");
      assert.equal(seenHeaders.authorization, "Bearer t3-secret");
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

describe("frameAncestorsCsp and static server Labs gate", () => {
  it("validates approved extension origins and never emits wildcard chrome-extension:", () => {
    assert.equal(frameAncestorsCsp([]), "frame-ancestors 'self'");
    assert.equal(frameAncestorsCsp([EXT_A, EXT_A, "https://evil.example", "chrome-extension://short"]), `frame-ancestors 'self' ${EXT_A}`);
  });

  it("leaves HTML framing headers untouched when Labs is off, and enforces strict per-origin CSP when Labs is on", async () => {
    const dir = await makeTmp();
    await fs.writeFile(path.join(dir, "index.html"), "<!doctype html><html><body>hi</body></html>");
    let labEnabled = false;
    let origins: string[] = [];
    const serve = createStaticServer(dir, {
      frameAncestors: async () => (labEnabled ? origins : null),
    });
    const srv = http.createServer((req, res) => { void serve(req, res, new URL(req.url!, "http://x").pathname); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    try {
      // Labs OFF: exact baseline headers (no CSP frame-ancestors).
      const offRes = await httpRequest(port, "/");
      assert.equal(offRes.status, 200);
      assert.equal(offRes.headers["content-security-policy"], undefined);
      assert.equal(offRes.headers.vary, "Accept-Encoding");

      // Labs ON with 0 approved extensions: strict 'self' even on Sec-Fetch-Dest: empty.
      labEnabled = true;
      const onEmpty = await httpRequest(port, "/", { headers: { "sec-fetch-dest": "empty" } });
      assert.equal(onEmpty.headers["content-security-policy"], "frame-ancestors 'self'");

      // Labs ON with EXT_A approved: only EXT_A allowed.
      origins = [EXT_A];
      const onApproved = await httpRequest(port, "/", { headers: { "sec-fetch-dest": "iframe" } });
      assert.equal(onApproved.headers["content-security-policy"], `frame-ancestors 'self' ${EXT_A}`);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe("gateway auth, Labs-off invariant, hasCookieSession precedence, and live-connection revocation", () => {
  async function startTestGateway(initialLabOn: boolean, env: Record<string, string> = {}) {
    const dir = await makeTmp();
    const appDir = path.join(dir, ".botapp");
    await fs.mkdir(appDir, { recursive: true });
    let labEnabled = initialLabOn;

    const events = createEventStream({ heartbeatMs: 60_000 });
    const auth = await createGatewayAuth({
      appDir,
      dataRoot: dir,
      localPort: 0,
      envPassword: "test-password-1234",
      appUrl: "",
      secondaryProfile: false,
      env,
      onSessionEnded: () => events.closeAll(),
      browserLabOn: async () => labEnabled,
    });
    auth.onDeviceRevoked((deviceId) => events.closeForDevice(deviceId));
    auth.onAllDevicesClosed(() => events.closeAllDevices());

    const authRoutes = createAuthRoutes({
      cookieName: auth.cookieName,
      makeSession: auth.makeSession,
      sign: auth.sign,
      passwordRequired: auth.passwordRequired,
      passwordMatches: auth.passwordMatches,
      authed: auth.authed,
      canLogin: auth.canLogin,
      hasAccess: auth.hasAccess,
      readBody,
      send,
      isHttps: () => false,
      deviceStatus: auth.deviceStatusFromRequest,
    });
    const deviceRoutes = createBrowserDeviceRoutes({
      devices: auth.browserDevices,
      labOn: async () => labEnabled,
      hasCookieSession: auth.hasCookieSession,
      send,
      readBody,
      requireJson,
    });

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      if (await authRoutes.handle(req, res, url)) return;
      const authResult = await auth.authenticateRequest(req);
      if (authResult.kind === "none") return send(res, 401, { error: "login required" });
      if (authResult.kind === "device" && !isDeviceAllowedPath(req.method ?? "GET", url.pathname)) {
        return send(res, 401, { error: "login required" });
      }
      if (url.pathname === "/api/events" && req.method === "GET") {
        events.handle(req, res, authResult.kind === "device" ? authResult.deviceId : undefined);
        return;
      }
      try { if (await deviceRoutes.handle(req, res, url)) return; }
      catch (error) { return send(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message }); }
      return send(res, 200, { ok: true });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const cookieHeader = `${COOKIE}=${auth.makeSession()}`;

    return {
      port,
      auth,
      events,
      cookieHeader,
      setLab: (on: boolean) => {
        const wasOn = labEnabled;
        labEnabled = on;
        if (wasOn && !on) auth.closeAllDeviceConnections();
      },
      close: async () => {
        events.closeAll();
        auth.dropUpgraded();
        await new Promise<void>((r) => srv.close(() => r()));
      },
    };
  }

  it("preserves THREEBOT_TRUST_LOCAL + password precedence in hasCookieSession even when Labs is off", async () => {
    const gw = await startTestGateway(false, { THREEBOT_TRUST_LOCAL: "1" });
    try {
      const req = {
        headers: { host: `127.0.0.1:${gw.port}` },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage;
      assert.equal(await gw.auth.authed(req), true);
      assert.equal(await gw.auth.hasCookieSession(req), true, "hasCookieSession must match authed() precedence for trusted local");
    } finally {
      await gw.close();
    }
  });

  it("with Labs off, ignores device credentials, omits device from /api/session, and returns 404 on device routes", async () => {
    const gw = await startTestGateway(false);
    try {
      const issued = await gw.auth.browserDevices.issue({ label: "Pre-existing", extensionOrigin: EXT_A });
      const devHeaders = { [DEVICE_HEADER]: issued.credential };

      const sess = await httpRequest(gw.port, "/api/session", { headers: devHeaders });
      assert.equal(sess.status, 200);
      assert.deepEqual(JSON.parse(sess.body), { authenticated: false, passwordRequired: true, accessLogin: false });

      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: devHeaders })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/browser-devices", { headers: { cookie: gw.cookieHeader } })).status, 404);
      assert.equal((await httpRequest(gw.port, "/api/browser-devices/self", { headers: { cookie: gw.cookieHeader, ...devHeaders } })).status, 404);
    } finally {
      await gw.close();
    }
  });

  it("enforces path allowlist, cookie-only admin routes, and closes ONLY the revoked device's open SSE & WebSockets", async () => {
    const gw = await startTestGateway(true);
    try {
      const issueResA = await httpRequest(gw.port, "/api/browser-devices", {
        method: "POST",
        headers: { cookie: gw.cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ extensionOrigin: EXT_A, label: "Brave A" }),
      });
      assert.equal(issueResA.status, 200);
      const devA = JSON.parse(issueResA.body) as { deviceId: string; credential: string };

      const issueResB = await httpRequest(gw.port, "/api/browser-devices", {
        method: "POST",
        headers: { cookie: gw.cookieHeader, "content-type": "application/json" },
        body: JSON.stringify({ extensionOrigin: EXT_B, label: "Brave B" }),
      });
      const devB = JSON.parse(issueResB.body) as { deviceId: string; credential: string };

      const sessA = await httpRequest(gw.port, "/api/session", { headers: { [DEVICE_HEADER]: devA.credential } });
      assert.deepEqual(JSON.parse(sessA.body), { authenticated: true, passwordRequired: true, accessLogin: false, device: "valid" });
      assert.equal((await httpRequest(gw.port, "/api/browser-devices/self", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 200);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 200);

      // Device credential is blocked from Vault, settings mutations, and device management.
      assert.equal((await httpRequest(gw.port, "/api/vault/export.csv", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/settings", { method: "PUT", headers: { [DEVICE_HEADER]: devA.credential }, body: "{}" })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/browser-devices", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 401);
      assert.equal((await httpRequest(gw.port, `/api/browser-devices/${devB.deviceId}`, { method: "DELETE", headers: { [DEVICE_HEADER]: devA.credential } })).status, 401);

      const sseA = await openSse(gw.port, { [DEVICE_HEADER]: devA.credential });
      const sseB = await openSse(gw.port, { [DEVICE_HEADER]: devB.credential });
      const sseCookie = await openSse(gw.port, { cookie: gw.cookieHeader });
      const wsA = fakeSocket(devA.deviceId);
      const wsB = fakeSocket(devB.deviceId);
      const wsCookie = fakeSocket();
      gw.auth.upgraded.add(wsA);
      gw.auth.upgraded.add(wsB);
      gw.auth.upgraded.add(wsCookie);
      assert.equal(gw.events.clientCount(), 3);

      const del = await httpRequest(gw.port, `/api/browser-devices/${devA.deviceId}`, { method: "DELETE", headers: { cookie: gw.cookieHeader } });
      assert.equal(del.status, 200);

      await sseA.closed;
      assert.equal(wsA.destroyed, true);
      assert.equal(wsB.destroyed, false);
      assert.equal(wsCookie.destroyed, false);
      assert.equal(gw.events.clientCount(), 2);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: devB.credential } })).status, 200);

      sseB.req.destroy();
      sseCookie.req.destroy();
    } finally {
      await gw.close();
    }
  });

  it("changing the password revokes every paired browser and closes all open device SSE & WebSockets", async () => {
    const gw = await startTestGateway(true);
    try {
      const devA = await gw.auth.browserDevices.issue({ label: "Brave A", extensionOrigin: EXT_A });
      const devB = await gw.auth.browserDevices.issue({ label: "Brave B", extensionOrigin: EXT_B });
      const sseA = await openSse(gw.port, { [DEVICE_HEADER]: devA.credential });
      const sseB = await openSse(gw.port, { [DEVICE_HEADER]: devB.credential });
      const wsA = fakeSocket(devA.device.id);
      const wsB = fakeSocket(devB.device.id);
      gw.auth.upgraded.add(wsA);
      gw.auth.upgraded.add(wsB);

      await gw.auth.rotateSessionSecret();

      await Promise.all([sseA.closed, sseB.closed]);
      assert.equal(wsA.destroyed, true);
      assert.equal(wsB.destroyed, true);
      assert.equal(gw.events.clientCount(), 0);
      assert.equal(gw.auth.browserDevices.list().length, 0);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: devA.credential } })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: devB.credential } })).status, 401);
    } finally {
      await gw.close();
    }
  });

  it("a sign-in that ends while its pairing request is still arriving pairs nothing", async () => {
    for (const end of ["password", "lab"] as const) {
      const gw = await startTestGateway(true);
      try {
        const body = JSON.stringify({ extensionOrigin: EXT_A });
        const answer = new Promise<number>((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port: gw.port, path: "/api/browser-devices", method: "POST", headers: { cookie: gw.cookieHeader, "content-type": "application/json", "content-length": body.length } },
            (res) => { res.resume(); resolve(res.statusCode!); });
          req.on("error", reject);
          req.write(body.slice(0, 5));
          // Let in by its cookie, it now waits for the rest.
          setTimeout(async () => {
            if (end === "password") await gw.auth.rotateSessionSecret(); else gw.setLab(false);
            req.end(body.slice(5));
          }, 50);
        });
        assert.equal(await answer, 401, end);
        assert.deepEqual(gw.auth.browserDevices.list(), [], end);
      } finally {
        await gw.close();
      }
    }
  });

  it("a new BOT_PASSWORD ends paired browsers once, and later starts keep everyone signed in", async () => {
    const dir = await makeTmp(), appDir = path.join(dir, ".botapp");
    await fs.mkdir(appDir, { recursive: true });
    const start = (envPassword: string) => createGatewayAuth({ appDir, dataRoot: dir, localPort: 0, envPassword, appUrl: "", secondaryProfile: false, env: {}, browserLabOn: async () => true });
    const first = await start("old-password-1234");
    const { credential } = await first.browserDevices.issue({ label: "A", extensionOrigin: EXT_A });
    const withKey = { headers: { [DEVICE_HEADER]: credential } } as unknown as IncomingMessage;
    assert.ok(await first.deviceIdFromRequest(withKey));
    await first.browserDevices.flush();

    const changed = await start("new-password-1234");
    assert.equal(await changed.deviceIdFromRequest(withKey), null);
    const session = changed.makeSession();
    const again = await start("new-password-1234");
    assert.equal(again.sign("same"), changed.sign("same"), "the next start finds the new password already noted");
    assert.ok(session);
  });

  it("turning Labs off closes open device SSE & WebSockets while keeping cookie connections alive", async () => {
    const gw = await startTestGateway(true);
    try {
      const dev = await gw.auth.browserDevices.issue({ label: "Brave A", extensionOrigin: EXT_A });
      const sseDev = await openSse(gw.port, { [DEVICE_HEADER]: dev.credential });
      const sseCookie = await openSse(gw.port, { cookie: gw.cookieHeader });
      const wsDev = fakeSocket(dev.device.id);
      const wsCookie = fakeSocket();
      gw.auth.upgraded.add(wsDev);
      gw.auth.upgraded.add(wsCookie);

      gw.setLab(false);

      await sseDev.closed;
      assert.equal(wsDev.destroyed, true);
      assert.equal(wsCookie.destroyed, false);
      assert.equal(gw.events.clientCount(), 1);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { [DEVICE_HEADER]: dev.credential } })).status, 401);
      assert.equal((await httpRequest(gw.port, "/api/settings", { headers: { cookie: gw.cookieHeader } })).status, 200);

      sseCookie.req.destroy();
    } finally {
      await gw.close();
    }
  });
});
