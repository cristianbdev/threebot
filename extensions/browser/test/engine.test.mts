import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CDP_METHODS, createCdp } from "../src/cdp.mts";
import { fakeChrome } from "./fake-chrome.mts";

test("the CDP list is exactly this one, and nothing else is sent", async () => {
  assert.deepEqual([...CDP_METHODS].sort(), [
    "Accessibility.getFullAXTree", "Accessibility.getPartialAXTree",
    "DOM.focus", "DOM.getBoxModel", "DOM.getContentQuads", "DOM.getDocument",
    "DOM.getNodeForLocation", "DOM.scrollIntoViewIfNeeded",
    "Input.dispatchKeyEvent", "Input.dispatchMouseEvent", "Input.insertText",
    "Page.captureScreenshot", "Page.enable", "Page.getFrameTree", "Page.getLayoutMetrics", "Page.handleJavaScriptDialog",
    "Page.screencastFrameAck", "Page.startScreencast", "Page.stopScreencast",
    "Target.setAutoAttach",
  ]);
  const chrome = fakeChrome();
  const cdp = createCdp({ onCancel: () => {}, idleMs: 10 });
  const conn = await cdp.get(1);
  for (const method of ["Runtime.evaluate", "Network.getCookies", "Page.navigate", "DOM.resolveNode"]) {
    await assert.rejects(conn.send(null, method as never), /not allowed/);
  }
  assert.deepEqual([...new Set(chrome.sent.map((entry) => entry.method))], ["Page.enable", "Target.setAutoAttach"]);
  await cdp.release(1);
});

test("the built worker names no Runtime method", () => {
  const out = mkdtempSync(path.join(tmpdir(), "threebot-extension-build-"));
  try {
    const script = fileURLToPath(new URL("../../../scripts/build-extension.mts", import.meta.url));
    const built = spawnSync(process.execPath, [script, "--out", out], { encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    for (const bundle of ["sw.js", "overlay.js", "panel.js"]) {
      const code = readFileSync(path.join(out, bundle), "utf8");
      assert.doesNotMatch(code, /Runtime\./, `${bundle} must not name Runtime.*`);
      assert.doesNotMatch(code, /chrome\.scripting|chrome\.cookies/, `${bundle} must not use scripting/cookies`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
