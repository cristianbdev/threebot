import assert from "node:assert/strict";
import { test } from "node:test";
import { needsAndroidAppNotice } from "../src/lib/androidAppUpdate.ts";

const webView = (app: string) => `Mozilla/5.0 (Linux; Android 15; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36${app}`;

test("only an Android app that can't look for updates itself is told about a newer one", () => {
  assert.equal(needsAndroidAppNotice(webView(" ThreebotAndroid/0.1.71"), "0.1.72"), true);
  assert.equal(needsAndroidAppNotice(webView(" ThreebotAndroid/0.1.71"), "0.1.71"), false);
  assert.equal(needsAndroidAppNotice(webView(" ThreebotAndroid/0.1.71"), undefined), false);
  // From here the app shows its own bar; two would say the same thing.
  assert.equal(needsAndroidAppNotice(webView(" ThreebotAndroid/0.1.72"), "0.1.73"), false);
  assert.equal(needsAndroidAppNotice(webView(""), "0.1.72"), false);
});
