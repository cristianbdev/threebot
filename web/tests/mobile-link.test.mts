import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

// Bundles the pure link helper (and uqr) the way the app builds them; the dialog around them is DOM work.
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "mobile-link-test-entry",
    resolveId: (id) => id.endsWith("virtual:mobile-link") ? "\0mobile-link" : undefined,
    load: (id) => id === "\0mobile-link" ? `
      export { appConnectLink, mobileLink } from ${JSON.stringify(`${src}lib/mobileLink.ts`)};
      export { renderSVG } from "uqr";` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:mobile-link", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "bot-mobile-link-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { appConnectLink, mobileLink, renderSVG } = await import(pathToFileURL(file).href);
after(async () => { await rm(dir, { recursive: true, force: true }); });

// AccessState fixtures, everything off by default.
const state = (tailscale = {}, tunnel = {}) => ({
  password: { set: true, fromEnv: false },
  tailscale: { installed: true, enabled: false, fromEnv: false, users: [], ...tailscale },
  tunnel: { enabled: false, url: null, error: null, available: true, ...tunnel },
  cloudflareAccess: null,
});

test("a serving Tailscale link wins over an open Cloudflare one", () => {
  assert.deepEqual(mobileLink(state({ enabled: true, url: "https://mac.tail5678.ts.net" }, { enabled: true, url: "https://example.trycloudflare.com" })),
    { kind: "tailscale", url: "https://mac.tail5678.ts.net" });
});

test("only Cloudflare on gives the Cloudflare link", () => {
  assert.deepEqual(mobileLink(state({}, { enabled: true, url: "https://example.trycloudflare.com" })),
    { kind: "cloudflare", url: "https://example.trycloudflare.com" });
});

test("a Tailscale link that has stopped serving falls back to Cloudflare", () => {
  assert.deepEqual(mobileLink(state({ enabled: true, url: "https://mac.tail5678.ts.net", serving: false }, { enabled: true, url: "https://example.trycloudflare.com" })),
    { kind: "cloudflare", url: "https://example.trycloudflare.com" });
});

test("nothing set up leaves the chooser", () => {
  assert.deepEqual(mobileLink(state()), { kind: "none" });
});

test("landingOnly suppresses a Cloudflare quick-tunnel link so Get Threebot for mobile shows no app QR", () => {
  assert.deepEqual(
    mobileLink({ ...state({}, { enabled: true, url: "https://example.trycloudflare.com" }), landingOnly: true }),
    { kind: "none" },
  );
  assert.deepEqual(
    mobileLink({ ...state({ enabled: true, url: "https://mac.tail5678.ts.net" }, { enabled: true, url: "https://example.trycloudflare.com" }), landingOnly: true }),
    { kind: "tailscale", url: "https://mac.tail5678.ts.net" },
  );
});

test("the QR renderer produces SVG markup for the link", () => {
  assert.match(renderSVG("https://mac.tail5678.ts.net"), /<svg/);
});

test("only an Android browser is offered the app, with an address the app asks about", () => {
  const phone = "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36";
  const link = appConnectLink(phone, "https://bot.example.com:8443");
  assert.ok(link?.startsWith("intent://connect?url=https%3A%2F%2Fbot.example.com%3A8443%2F#Intent;scheme=threebot;"));
  assert.match(link ?? "", /S\.browser_fallback_url=https%3A%2F%2Fthreebot\.dev%2F/);
  assert.equal(appConnectLink(`${phone} ThreebotAndroid/0.1.71`, "https://bot.example.com"), null, "already in the app");
  assert.equal(appConnectLink(phone, "http://127.0.0.1:3780"), null);
  assert.equal(appConnectLink(phone, "https://studio.local:3788"), null, "a link can't carry the Mac's certificate");
  assert.equal(appConnectLink("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15", "https://bot.example.com"), null);
});
