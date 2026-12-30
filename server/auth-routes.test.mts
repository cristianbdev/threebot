import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGatewayAuth } from "./gateway-auth.mts";
import { createAuthRoutes } from "./routes/auth.mts";

const PASSWORD = "correct horse";
const sign = (value: string) => createHmac("sha256", "test-secret").update(value).digest("hex");

function setup() {
  const routes = createAuthRoutes({
    cookieName: "bot_session",
    makeSession: () => "session",
    sign,
    passwordRequired: async () => true,
    passwordMatches: async (password) => password === PASSWORD,
    authed: async () => false,
    hasAccess: false,
    readBody: async (req) => (req as unknown as { body: unknown }).body,
    send: (res, status, _body, headers = {}) => {
      Object.assign(res, { status, headers });
    },
    isHttps: () => false,
  });
  /** Posts a login from `peer` (the socket address) with optional headers; returns status and set-cookie. */
  async function login(peer: string, password: string, headers: Record<string, string> = {}) {
    const req = { method: "POST", headers, socket: { remoteAddress: peer }, body: { password } } as unknown as IncomingMessage;
    const res = {} as ServerResponse & { status: number; headers: Record<string, string | string[]> };
    assert.equal(await routes.handle(req, res, new URL("http://gateway/api/login")), true);
    return { status: res.status, cookies: [res.headers["set-cookie"] ?? []].flat() };
  }
  return { login };
}

async function statuses(n: number, attempt: (i: number) => Promise<{ status: number }>) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await attempt(i)).status);
  return out;
}
const LOCKED = [...Array(5).fill(401), ...Array(7).fill(429)];

test("a client that is not a local proxy cannot dodge the lockout by rotating X-Forwarded-For", async () => {
  const { login } = setup();
  assert.deepEqual(await statuses(12, (i) => login("192.0.2.10", "wrong", { "x-forwarded-for": `10.0.0.${i}` })), LOCKED);
  // Its own correct password is locked out too, whatever header it sends.
  assert.equal((await login("192.0.2.10", PASSWORD, { "x-forwarded-for": "10.9.9.9" })).status, 429);
  // A different peer is unaffected.
  assert.equal((await login("192.0.2.11", PASSWORD)).status, 200);
});

test("behind a proxy on this machine, each forwarded client gets its own lockout", async () => {
  const { login } = setup();
  // cloudflared / tailscale serve connect from loopback and append the real client as the last hop.
  // An attacker can prepend entries, but not change the last one.
  assert.deepEqual(await statuses(12, (i) => login("127.0.0.1", "wrong", { "x-forwarded-for": `10.0.0.${i}, 203.0.113.5` })), LOCKED);
  assert.equal((await login("::ffff:127.0.0.1", "wrong", { "x-forwarded-for": "203.0.113.5" })).status, 429);
  // Another real client behind the same proxy still gets in.
  assert.equal((await login("127.0.0.1", PASSWORD, { "x-forwarded-for": "198.51.100.20" })).status, 200);
  assert.equal((await login("::1", PASSWORD, { "x-forwarded-for": "198.51.100.21" })).status, 200);
  // A local request with no header (a browser on this machine) is keyed on loopback, separately.
  assert.equal((await login("127.0.0.1", PASSWORD)).status, 200);
});

test("one client cannot lock a known device out of a key they share", async () => {
  const { login } = setup();
  // A device signs in once and keeps the device cookie it is given.
  const first = await login("127.0.0.1", PASSWORD);
  assert.equal(first.status, 200);
  const device = first.cookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("bot_device="));
  assert.ok(device, "a successful login sets a device cookie");
  // Someone else behind the same header-less proxy burns the shared key's attempts.
  assert.deepEqual(await statuses(12, () => login("127.0.0.1", "wrong")), LOCKED);
  // The known device still signs in with the right password.
  assert.equal((await login("127.0.0.1", PASSWORD, { cookie: `other=1; ${device}` })).status, 200);
  // A forged or tampered device cookie counts as no cookie.
  assert.equal((await login("127.0.0.1", PASSWORD, { cookie: "bot_device=d1.abc.0000" })).status, 429);
  assert.equal((await login("127.0.0.1", PASSWORD, { cookie: `${device}x` })).status, 429);
  // A session-signed value is not a device cookie, and a device cookie's signature is not a session's.
  const sessionValue = `v1.${Date.now() + 1e9}`;
  assert.equal((await login("127.0.0.1", PASSWORD, { cookie: `bot_device=${sessionValue}.${sign(sessionValue)}` })).status, 429);
  const [id, sig] = [device.slice("bot_device=".length, device.lastIndexOf(".")), device.slice(device.lastIndexOf(".") + 1)];
  assert.notEqual(sig, sign(id));
  // A device's wrong guesses lock only that device, not the shared key's other known devices.
  const other = (await login("127.0.0.2", PASSWORD)).cookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("bot_device="))!;
  assert.deepEqual(await statuses(12, () => login("127.0.0.1", "wrong", { cookie: device })), LOCKED);
  assert.equal((await login("127.0.0.1", PASSWORD, { cookie: other })).status, 200);
});

test("guesses sent at the same time count one by one", async () => {
  const { login } = setup();
  const all = await Promise.all(Array.from({ length: 200 }, () => login("192.0.2.50", "wrong")));
  assert.ok(all.filter(({ status }) => status === 401).length <= 5, "only the free attempts get an answer");
  assert.ok(all.some(({ status }) => status === 429));
});

test("a right password clears its own attempt", async () => {
  const { login } = setup();
  assert.deepEqual(await statuses(12, () => login("192.0.2.51", PASSWORD)), Array(12).fill(200));
});

test("one IPv6 network counts as one client", async () => {
  const { login } = setup();
  assert.deepEqual(await statuses(12, (i) => login(`2001:db8:1:2:${i}::${i + 1}`, "wrong")), LOCKED);
  assert.equal((await login("2001:0db8:0001:0002::9", "wrong")).status, 429, "the same network written in full");
  assert.equal((await login("2001:db8:1:3::1", PASSWORD)).status, 200, "the network beside it");
  assert.equal((await login("fe80::1%eth0", PASSWORD)).status, 200);
});

test("a new BOT_PASSWORD ends the sessions from before it, and a plain restart keeps them", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-auth-"));
  const start = (envPassword: string) => createGatewayAuth({ appDir: dir, dataRoot: dir, localPort: 0, envPassword, appUrl: "", secondaryProfile: false, env: {} });
  try {
    const open = (await start("")).makeSession();
    assert.equal((await start("")).validSession(open), true, "a restart without a password");
    const first = await start("first password");
    assert.equal(first.validSession(open), false, "a session from before there was a password");
    const session = first.makeSession();
    assert.equal((await start("first password")).validSession(session), true, "a restart with the same password");
    assert.equal((await start("second password")).validSession(session), false, "a session from before the change");
    const file = path.join(dir, "last-env-password.json");
    assert.doesNotMatch(await readFile(file, "utf8"), /second password/);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    // An update from a version without the file signs nobody out.
    const current = await start("second password");
    const kept = current.makeSession();
    await rm(file);
    assert.equal((await start("second password")).validSession(kept), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
