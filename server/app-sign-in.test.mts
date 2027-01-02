import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, sign as signBytes } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { appSignInCode, createAppSignIn, sealForApp } from "./app-sign-in.mts";
import { cookies, createGatewayAuth, type GatewayAuth } from "./gateway-auth.mts";
import { sameOriginRequest } from "./request-origin.mts";
import { createAuthRoutes } from "./routes/auth.mts";

const TEAM = "team.cloudflareaccess.com", AUD = "aud-tag", EMAIL = "sample@example.com", PASSWORD = "correct horse";
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
function accessToken(claims: Record<string, unknown> = {}, key = signer.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid: "k1" })}.${b64({ aud: [AUD], iss: `https://${TEAM}`, email: EMAIL, exp: now + 3600, ...claims })}`;
  return `${body}.${signBytes("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

/** What the phone app does with the answer. */
function openAsApp(app: ReturnType<typeof createECDH>, origin: string, { k, d }: { k: string; d: string }) {
  const theirs = Buffer.from(k, "base64url"), sealed = Buffer.from(d, "base64url");
  const info = Buffer.concat([Buffer.from(`threebot-app-sign-in-v1\0${origin}\0`), app.getPublicKey(), theirs]);
  const key = Buffer.from(hkdfSync("sha256", app.computeSecret(theirs), Buffer.alloc(0), info, 44));
  const decipher = createDecipheriv("aes-256-gcm", key.subarray(0, 32), key.subarray(32));
  decipher.setAuthTag(sealed.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8")) as { v: number; cookies: { name: string; value: string; expires: number }[] };
}
function newApp() {
  const app = createECDH("prime256v1");
  return { app, key: app.generateKeys().toString("base64url") };
}

const realFetch = globalThis.fetch;
const logged: string[] = [];
const realLog = { log: console.log, warn: console.warn, error: console.error };
before(() => {
  globalThis.fetch = (async (url: unknown) => {
    assert.equal(String(url), `https://${TEAM}/cdn-cgi/access/certs`);
    return { ok: true, json: async () => ({ keys: [{ ...signer.publicKey.export({ format: "jwk" }), kid: "k1" }] }) };
  }) as unknown as typeof fetch;
  for (const level of ["log", "warn", "error"] as const) console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
});
after(() => { globalThis.fetch = realFetch; Object.assign(console, realLog); });
beforeEach(() => { logged.length = 0; });

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };
async function gateway(env: Record<string, string>, password: string, run: (g: { auth: GatewayAuth; dir: string; origin: string; ask: (method: string, target: string, headers?: Record<string, string>, body?: unknown) => Promise<Answer>; restart: () => Promise<GatewayAuth> }) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "threebot-app-sign-in-"));
  const start = () => createGatewayAuth({ appDir: dir, dataRoot: dir, localPort: 0, envPassword: password, appUrl: "", secondaryProfile: false, env });
  const auth = await start();
  const send = (res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const readBody = async (req: http.IncomingMessage) => { const parts: Buffer[] = []; for await (const part of req) parts.push(part as Buffer); return JSON.parse(Buffer.concat(parts).toString("utf8")); };
  const routes = createAuthRoutes({ ...auth, readBody, send, isHttps: () => true, revokeSession: auth.revokeAppSession });
  const signIn = createAppSignIn({
    ...auth, cookies, appSession: auth.makeAppSession, checkOrigin: (req) => sameOriginRequest(req), readBody, send, getLocale: () => "en",
    requireJson: (req) => { if (!/^application\/json/.test(req.headers["content-type"] ?? "")) throw new Error("not JSON"); },
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    try { if (!(await routes.handle(req, res, url)) && !(await signIn.handle(req, res, url))) send(res, 404, {}); } catch { send(res, 400, {}); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = "bot.example.com", origin = `https://${host}`;
  const ask = (method: string, target: string, headers: Record<string, string> = {}, body?: unknown) => new Promise<Answer>((resolve, reject) => {
    const req = http.request({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", method, path: target, headers: { host, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9", ...(body === undefined ? {} : { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" }), ...headers } }, async (res) => {
      const parts: Buffer[] = [];
      for await (const part of res) parts.push(part as Buffer);
      resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts).toString("utf8") });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  try { await run({ auth, dir, origin, ask, restart: start }); } finally { server.closeAllConnections(); server.close(); await rm(dir, { recursive: true, force: true }); }
}
const ACCESS = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, CF_ACCESS_EMAILS: EMAIL };
/** Nothing between "intent:" and "#": any address there could be returned to another app (see APPS). */
const ANDROID = /^intent:#Intent;action=dev\.threebot\.mobile\.SIGNED_IN;package=dev\.threebot\.mobile;S\.k=([\w-]{87});S\.d=([\w-]+);end$/;
const answerIn = (url: string) => { const found = ANDROID.exec(url); assert.ok(found, url); return { k: found[1], d: found[2] }; };

test("a Cloudflare Access session reaches only the app that asked, encrypted", async () => {
  await gateway(ACCESS, "", async ({ ask, origin }) => {
    const { app, key } = newApp(), token = accessToken();
    const headers = { "cf-access-jwt-assertion": token };
    const page = await ask("GET", `/auth/app?app=android&key=${key}`, headers);
    assert.equal(page.status, 200);
    assert.match(page.body, /bot\.example\.com/);
    assert.match(page.body, /sample@example\.com/);
    assert.ok(page.body.includes(`>${appSignInCode(Buffer.from(key, "base64url"))}<`));
    assert.match(page.body, /<button id="go" disabled>Continue/);
    assert.ok(!page.body.includes(token), "the page never holds the session");
    assert.equal(page.headers["cache-control"], "no-store");
    assert.equal(page.headers["referrer-policy"], "no-referrer");
    assert.equal(page.headers["x-frame-options"], "DENY");
    assert.match(String(page.headers["content-security-policy"]), /default-src 'none'.*frame-ancestors 'none'/);
    const answer = await ask("POST", "/auth/app", headers, { app: "android", key });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["cache-control"], "no-store");
    const { url } = JSON.parse(answer.body);
    const sealed = answerIn(url);
    assert.ok(!url.includes(token.split(".")[2]));
    const opened = openAsApp(app, origin, sealed);
    assert.deepEqual(opened.cookies.map(({ name, value }) => [name, value]), [["CF_Authorization", token]]);
    assert.equal(opened.cookies[0].expires, JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp);
    // Another key, or another gateway's origin, opens nothing.
    assert.throws(() => openAsApp(newApp().app, origin, sealed));
    assert.throws(() => openAsApp(app, "https://other.example.com", sealed));
    assert.deepEqual(logged.filter((line) => line.includes(token) || line.includes(key)), []);
  });
});

test("Firefox, which can't return to the app, is told so", async () => {
  await gateway(ACCESS, "", async ({ ask }) => {
    const page = (agent: string) => ask("GET", `/auth/app?app=android&key=${newApp().key}`, { "cf-access-jwt-assertion": accessToken(), "user-agent": agent });
    const firefox = await page("Mozilla/5.0 (Android 16; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0");
    assert.match(firefox.body, /Firefox can&#39;t open the app/);
    assert.doesNotMatch(firefox.body, /<button|<script/);
    assert.match((await page("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36")).body, /<button id="go"/);
  });
});

test("signing out works when the disk can't keep it", async () => {
  await gateway({}, PASSWORD, async ({ auth, dir, ask }) => {
    const own = auth.makeAppSession({ headers: { cookie: `bot_session=${auth.makeSession()}` } } as http.IncomingMessage)!;
    await mkdir(path.join(dir, "revoked-sessions.json"));
    const out = await ask("GET", "/api/logout", { cookie: `bot_session=${own.value}` });
    assert.equal(out.status, 200);
    assert.match(String(out.headers["set-cookie"]), /^bot_session=;/);
    assert.equal(auth.validSession(own.value), false);
  });
});

test("each key is answered once, and only with a session", async () => {
  await gateway(ACCESS, "", async ({ ask }) => {
    const { key } = newApp(), headers = { "cf-access-jwt-assertion": accessToken() };
    assert.equal((await ask("POST", "/auth/app", {}, { app: "android", key })).status, 401);
    for (const bad of [accessToken({ exp: 1 }), accessToken({ aud: ["another"] }), accessToken({ email: "other@example.com" }), accessToken({}, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey)]) {
      assert.equal((await ask("POST", "/auth/app", { "cf-access-jwt-assertion": bad }, { app: "android", key })).status, 401);
    }
    const both = await Promise.all([0, 1].map(() => ask("POST", "/auth/app", headers, { app: "android", key })));
    assert.deepEqual(both.map(({ status }) => status).sort(), [200, 409], "a refused try doesn't use the key up; two at once don't both get an answer");
    assert.equal((await ask("POST", "/auth/app", headers, { app: "android", key })).status, 409);
  });
});

test("only the gateway's own page can ask, for an app it knows, with a real key", async () => {
  await gateway(ACCESS, "", async ({ ask }) => {
    const { key } = newApp(), headers = { "cf-access-jwt-assertion": accessToken() }, body = { app: "android", key };
    for (const over of [{ origin: "https://evil.example" }, { origin: "null" }, { origin: "https://bot.example.com:8443" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }] as Record<string, string>[]) {
      assert.equal((await ask("POST", "/auth/app", { ...headers, ...over }, body)).status, 403, JSON.stringify(over));
    }
    assert.equal((await ask("POST", "/auth/app", { ...headers, "content-type": "text/plain" }, body)).status, 400);
    const raw = Buffer.from(key, "base64url"), off = Buffer.from(raw);
    off[64] ^= 1;
    for (const bad of [undefined, "", 7, key.slice(1), `${key}A`, `${key.slice(0, -1)}!`, off.toString("base64url"), Buffer.alloc(65).toString("base64url")]) {
      assert.equal((await ask("POST", "/auth/app", headers, { app: "android", key: bad })).status, 400, String(bad));
    }
    for (const app of ["ios", "constructor", "__proto__", "android;package=evil", "", undefined, ["android"]]) {
      assert.equal((await ask("POST", "/auth/app", headers, { app, key })).status, 400, String(app));
      if (!Array.isArray(app)) assert.equal((await ask("GET", `/auth/app?app=${encodeURIComponent(String(app))}&key=${key}`, headers)).status, 400);
    }
    const hostile = await ask("GET", `/auth/app?app=android&key=${encodeURIComponent('"><script>alert(1)</script>')}`, headers);
    assert.equal(hostile.status, 400);
    assert.doesNotMatch(hostile.body, /alert/);
    assert.equal((await ask("POST", "/auth/app", headers, body)).status, 200, "none of that used the key up");
  });
});

test("with a password, the app gets its own session, which ends with the browser's and can be ended alone", async () => {
  await gateway({}, PASSWORD, async ({ auth, dir, ask, origin, restart }) => {
    const { app, key } = newApp();
    const page = await ask("GET", `/auth/app?app=android&key=${key}`);
    assert.match(page.body, /type="password"/);
    assert.ok(!page.body.includes(appSignInCode(Buffer.from(key, "base64url"))), "nothing to approve before signing in");
    assert.equal((await ask("POST", "/auth/app", {}, { app: "android", key })).status, 401);
    const login = await ask("POST", "/api/login", {}, { password: PASSWORD });
    const own = login.headers["set-cookie"]!.map((cookie) => cookie.split(";")[0]).find((cookie) => cookie.startsWith("bot_session="))!;
    const sealed = answerIn(JSON.parse((await ask("POST", "/auth/app", { cookie: own }, { app: "android", key })).body).url);
    const [cookie, ...rest] = openAsApp(app, origin, sealed).cookies;
    assert.deepEqual([cookie.name, rest.length], ["bot_session", 0]);
    const ownValue = own.slice("bot_session=".length);
    assert.notEqual(cookie.value, ownValue);
    assert.equal(cookie.value.split(".")[1], ownValue.split(".")[1], "no longer than the browser's");
    assert.equal(cookie.expires, Math.floor(Number(ownValue.split(".")[1]) / 1000));
    const mine = { cookie: `bot_session=${cookie.value}` };
    assert.equal(JSON.parse((await ask("GET", "/api/session", mine)).body).authenticated, true);
    // Another site can't end it; the app's Forget can, and the browser stays signed in.
    assert.equal((await ask("GET", "/api/logout", { ...mine, "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal(auth.validSession(cookie.value), true);
    await ask("GET", "/api/logout", mine);
    assert.equal(auth.validSession(cookie.value), false);
    assert.equal(auth.validSession(ownValue), true);
    assert.equal((await restart()).validSession(cookie.value), false, "still ended after a restart");
    assert.ok(!(await readFile(path.join(dir, "revoked-sessions.json"), "utf8")).includes(cookie.value.split(".")[3]), "only the id is kept");
    // Signing out in the browser doesn't fill that list, and a made-up id isn't a session.
    await ask("GET", "/api/logout", { cookie: own });
    assert.equal(Object.keys(JSON.parse(await readFile(path.join(dir, "revoked-sessions.json"), "utf8"))).length, 1);
    const [v, exp, , sig] = cookie.value.split(".");
    assert.equal(auth.validSession(`${v}.${exp}.${"0".repeat(32)}.${sig}`), false);
    assert.equal(auth.validSession(`${v}.${exp}.${sig}`), false, "the id can't be dropped");
  });
});

test("a Threebot password behind Cloudflare Access it isn't set up for hands over both", async () => {
  await gateway({}, PASSWORD, async ({ auth, ask, origin }) => {
    const { app, key } = newApp(), token = accessToken();
    const answer = await ask("POST", "/auth/app", { cookie: `bot_session=${auth.makeSession()}; CF_Authorization=${token}` }, { app: "android", key });
    assert.deepEqual(openAsApp(app, origin, answerIn(JSON.parse(answer.body).url)).cookies.map(({ name }) => name), ["CF_Authorization", "bot_session"]);
  });
});

test("the Android app's own test opens this answer", async () => {
  // mobile/android/tests/SignInTest.java holds the same values: change them together.
  const app = createECDH("prime256v1");
  app.setPrivateKey(Buffer.alloc(32, 7));
  assert.equal(app.getPublicKey().toString("base64url"), VECTOR.key);
  assert.equal(appSignInCode(app.getPublicKey()), VECTOR.code);
  assert.deepEqual(openAsApp(app, "https://bot.example.com", VECTOR), { v: 1, cookies: [{ name: "bot_session", value: `v1.4102444800000.${"0a".repeat(16)}.${"0b".repeat(32)}`, expires: 4102444800 }] });
  const java = await readFile(new URL("../mobile/android/tests/SignInTest.java", import.meta.url), "utf8");
  for (const value of Object.values(VECTOR)) assert.ok(java.includes(value), value);
  const again = sealForApp(app.getPublicKey(), "https://bot.example.com", { v: 1, cookies: [] });
  assert.notEqual(again.k, sealForApp(app.getPublicKey(), "https://bot.example.com", { v: 1, cookies: [] }).k, "a new key pair every time");
});
const VECTOR = {
  "key": "BB4YUy_UdUwC8wQdnHXOszuD_9gax85P6ILMscmLxYlupGwxHE4v9A3ZajZT5uRURdMt_khuztdcepDGoYiBwKM",
  "code": "G83-82X",
  "k": "BP-PfyEb0TOOQxyj5QkmzrosBD6i51jy2532VkWsgLLkAi1ik3yYpahLzEYN4sp6hWeMucZWqHFA04wxbb9Brmg",
  "d": "8EwJ_ltX7HvsWRknYcP02d3AUvEwYUXpwFzEzXQ3l5vyCwrVeMNoGbwIEyvpy8FfMfH-ABkNqBpBSsiILs5Mw-0k4f7U2hdfujAiYL9VY3kguO-v4FRAhzLrYtJl2L8eJhm97bbWi9aYbYjo3BIApno-H0nLjB4ox5FKLGpZf2T5Rm4hDMa8SylZjgujKAbZUgUi_fQTnt4xQbm9H0xiRYy4ri-bWRw2ZQ8KzcWJ6SpdKDFZ8wrRuVwnkfpXbHtcgGNZpHXsw427b0-v"
};
