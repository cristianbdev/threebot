import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { openBrowser, openCommand, shouldOpenBrowser } from "./open-browser.mts";

test("threebot up opens the browser on a desktop, but not with --no-open, in CI, over SSH or headless", () => {
  assert.equal(shouldOpenBrowser({ env: {}, platform: "darwin" }), true);
  assert.equal(shouldOpenBrowser({ env: {}, platform: "win32" }), true);
  assert.equal(shouldOpenBrowser({ env: { DISPLAY: ":0" }, platform: "linux" }), true);
  assert.equal(shouldOpenBrowser({ env: {}, platform: "linux" }), false, "no display");
  assert.equal(shouldOpenBrowser({ flag: false, env: {}, platform: "darwin" }), false);
  assert.equal(shouldOpenBrowser({ env: { THREEBOT_NO_OPEN: "1" }, platform: "darwin" }), false);
  assert.equal(shouldOpenBrowser({ env: { CI: "true" }, platform: "darwin" }), false);
  assert.equal(shouldOpenBrowser({ env: { CI: "false" }, platform: "darwin" }), true);
  assert.equal(shouldOpenBrowser({ env: { SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" }, platform: "darwin" }), false);
});

test("the opener command per platform keeps the URL one argument", () => {
  const url = "http://127.0.0.1:3780/?a=1&b=2";
  assert.deepEqual(openCommand(url, "darwin"), ["open", [url]]);
  assert.deepEqual(openCommand(url, "linux"), ["xdg-open", [url]]);
  assert.deepEqual(openCommand(url, "win32"), ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]);
});

test("openBrowser resolves false instead of throwing when the opener is missing", async () => {
  const fake = (event: "spawn" | "error") => (() => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit(event, event === "error" ? new Error("ENOENT") : undefined));
    return child;
  }) as never;
  assert.equal(await openBrowser("http://127.0.0.1:3780", { platform: "linux", spawnImpl: fake("spawn") }), true);
  assert.equal(await openBrowser("http://127.0.0.1:3780", { platform: "linux", spawnImpl: fake("error") }), false);
  const throws = (() => { throw new Error("nope"); }) as never;
  assert.equal(await openBrowser("http://127.0.0.1:3780", { platform: "linux", spawnImpl: throws }), false);
});
