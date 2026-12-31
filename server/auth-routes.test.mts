import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
    readBody: async (req) => {
      const { body } = req as unknown as { body: { password: unknown } };
      if (body.password instanceof Error) throw body.password;
      return body;
    },
    send: (res, status, _body, headers = {}) => {
      Object.assign(res, { status, headers });
    },
    isHttps: () => false,
  });
  /** Posts a login from `peer` (the socket address) with optional headers; returns status and set-cookie. */
  async function login(peer: string, password: string | Error, headers: Record<string, string> = {}) {
    const req = { method: "POST", headers, socket: { remoteAddress: peer }, body: { password } } as unknown as IncomingMessage;
    const res = {} as ServerResponse & { status: number; headers: Record<string, string | string[]> };
    assert.equal(await routes.handle(req, res, new URL("http://gateway/api/login")), true);
    return { status: res.status, cookies: [res.headers["set-cookie"] ?? []].flat() };
  }
  async function logout(headers: Record<string, string>) {
    const res = {} as ServerResponse & { status: number };
    await routes.handle({ method: "GET", headers } as unknown as IncomingMessage, res, new URL("http://gateway/api/logout"));
    return res.status;
  }
  return { login, logout };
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

test("a right password is never refused because of requests beside it", async () => {
  const { login } = setup();
  assert.deepEqual(await statuses(12, () => login("192.0.2.51", PASSWORD)), Array(12).fill(200));
  const together = await Promise.all(Array.from({ length: 12 }, () => login("192.0.2.51", PASSWORD)));
  assert.deepEqual(together.map(({ status }) => status), Array(12).fill(200));
  // Requests cut off or damaged on the way are not guesses.
  for (let i = 0; i < 12; i++) await assert.rejects(login("192.0.2.52", new Error("cut off")));
  assert.equal((await login("192.0.2.52", PASSWORD)).status, 200);
});

test("another site's image tag can't sign the owner out", async () => {
  const { logout } = setup();
  for (const site of ["cross-site", "same-site"]) assert.equal(await logout({ "sec-fetch-site": site }), 403, site);
  for (const site of ["same-origin", "none"]) assert.equal(await logout({ "sec-fetch-site": site }), 200, site);
  assert.equal(await logout({}), 200, "a browser too old to say, or an app");
});

test("one IPv6 network counts as one client", async () => {
  const { login } = setup();
  assert.deepEqual(await statuses(12, (i) => login(`2001:db8:1:2:${i}::${i + 1}`, "wrong")), LOCKED);
  assert.equal((await login("2001:0db8:0001:0002::9", "wrong")).status, 429, "the same network written in full");
  assert.equal((await login("2001:db8:1:3::1", PASSWORD)).status, 200, "the network beside it");
  assert.equal((await login("fe80::1%eth0", PASSWORD)).status, 200);
  assert.deepEqual(await statuses(12, () => login("fd7a:115c:a1e0::1", "wrong")), LOCKED);
  assert.equal((await login("fd7a:115c:a1e0::2", PASSWORD)).status, 200, "another device on the same tailnet");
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

test("an empty session secret is replaced, so nobody can sign with it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-auth-"));
  const file = path.join(dir, "session-secret");
  const start = (envPassword: string) => createGatewayAuth({ appDir: dir, dataRoot: dir, localPort: 0, envPassword, appUrl: "", secondaryProfile: false, env: {} });
  try {
    await start("a password");
    const value = `v1.${Date.now() + 60_000}`;
    const forged = `${value}.${createHmac("sha256", "").update(value).digest("hex")}`;
    for (const password of ["a password", "another password", ""]) {
      await writeFile(file, "");
      const auth = await start(password);
      assert.equal(auth.validSession(forged), false);
      assert.match(await readFile(file, "utf8"), /^[0-9a-f]{64}$/);
    }
    // Secrets go in through a rename, so a crash leaves the old one or the new one.
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("linked machines that get the same new BOT_PASSWORD still share their sessions", async () => {
  const dirs = await Promise.all([0, 1].map(() => mkdtemp(path.join(tmpdir(), "threebot-auth-"))));
  const start = (dir: string, envPassword: string) => createGatewayAuth({ appDir: dir, dataRoot: dir, localPort: 0, envPassword, appUrl: "", secondaryProfile: false, env: {} });
  try {
    for (const dir of dirs) await writeFile(path.join(dir, "session-secret"), "shared-secret");
    for (const dir of dirs) await start(dir, "first password");
    const [a, b] = [await start(dirs[0], "second password"), await start(dirs[1], "second password")];
    assert.equal(b.validSession(a.makeSession()), true);
  } finally {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  }
});

test("a damaged or locked password file neither stops the gateway nor signs anyone out", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-auth-"));
  const file = path.join(dir, "last-env-password.json");
  const start = (envPassword: string) => createGatewayAuth({ appDir: dir, dataRoot: dir, localPort: 0, envPassword, appUrl: "", secondaryProfile: false, env: {} });
  try {
    const session = (await start("a password")).makeSession();
    for (const text of ["", '{"salt":"ab', "{}", "[]", '"text"', '{"salt":1,"hash":2}', '{"salt":"AAAA","hash":"!"}']) {
      await writeFile(file, text);
      assert.equal((await start("a password")).validSession(session), true, text || "empty");
      assert.equal(typeof JSON.parse(await readFile(file, "utf8")).hash, "string", "written again");
    }
    await rm(file);
    await mkdir(file);
    assert.equal((await start("a password")).validSession(session), true, "a folder in its place");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      await rm(file, { recursive: true });
      await start("a password");
      await chmod(file, 0o400);
      assert.equal((await start("another password")).validSession(session), false, "read-only: still starts and still signs out");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
