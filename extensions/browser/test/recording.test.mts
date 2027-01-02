import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createCdp } from "../src/cdp.mts";
import { createRecordingManager, HARD_MAX_DURATION_SEC } from "../src/recording.mts";
import { fakeChrome } from "./fake-chrome.mts";

describe("recording manager", () => {
  test("starts, clamps duration, rejects duplicates, and stops cleanly", async () => {
    const started: Array<{ tabId: number; everyNthFrame: number }> = [];
    const stopped: number[] = [];
    let changes = 0;
    const mgr = createRecordingManager({
      startScreencast: async (tabId, opts) => { started.push({ tabId, everyNthFrame: opts.everyNthFrame }); },
      stopScreencast: async (tabId) => { stopped.push(tabId); },
      onChange: () => { changes++; },
    });

    const res = await mgr.start("lease-1", 42, { fps: 99, maxDurationSec: 999 });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.recording.tabId, 42);
    assert.equal(res.recording.maxDurationSec, HARD_MAX_DURATION_SEC);
    assert.equal(mgr.hasAny(), true);
    assert.equal(started.length, 1);

    // Duplicate start on same lease rejected
    assert.deepEqual(await mgr.start("lease-1", 42), { ok: false, error: "already_recording" });

    // Stop by tabId works (e.g. sensitive_domain or tab removed)
    assert.equal(await mgr.stopForTab(42, "sensitive_domain"), true);
    assert.equal(mgr.hasAny(), false);
    assert.equal(mgr.publicFor("lease-1"), null);
    assert.deepEqual(stopped, [42]);
    assert.ok(changes >= 2);
  });

  test("ARGUS-03: concurrent start + stopForTab during in-flight startScreencast fails closed", async () => {
    let resolveStart!: () => void;
    const stopped: number[] = [];
    const mgr = createRecordingManager({
      startScreencast: () => new Promise<void>((r) => { resolveStart = r; }),
      stopScreencast: async (tabId) => { stopped.push(tabId); },
      onChange: () => {},
    });

    const p1 = mgr.start("lease-1", 99);
    // Second concurrent start on same lease is immediately rejected
    assert.deepEqual(await mgr.start("lease-1", 99), { ok: false, error: "already_recording" });
    // Stop arrives while startScreencast is still in flight
    assert.equal(await mgr.stopForTab(99, "sensitive_domain"), true);
    resolveStart();
    assert.deepEqual(await p1, { ok: false, error: "cancelled" });
    assert.equal(mgr.hasAny(), false);
    assert.deepEqual(stopped, [99]);
  });

  test("ARGUS-01 & ARGUS-02: cdp.visible preserves active screencast and stopScreencast never re-attaches after release", async () => {
    const chrome = fakeChrome();
    let attaches = 0;
    const origAttach = (globalThis as any).chrome.debugger.attach;
    (globalThis as any).chrome.debugger.attach = async (...args: unknown[]) => {
      attaches++;
      return origAttach(...args);
    };
    const cdp = createCdp({ onCancel: () => {}, idleMs: 60_000 });
    await cdp.startScreencast(1, { format: "jpeg", quality: 65, maxWidth: 1280, maxHeight: 720, everyNthFrame: 6 });
    const conn = await cdp.get(1);
    const beforeCount = chrome.sent.length;
    assert.equal(await conn.visible(50), true);
    // visible() must NOT send 16x16 Page.startScreencast or Page.stopScreencast while recording
    assert.equal(chrome.sent.length, beforeCount);

    await cdp.release(1);
    const attachesBeforeStop = attaches;
    // stopScreencast on already-released tab must NOT re-attach chrome.debugger
    await cdp.stopScreencast(1);
    assert.equal(attaches, attachesBeforeStop);
  });

  test("stopAll stops every active recording", async () => {
    const stopped: number[] = [];
    const mgr = createRecordingManager({
      startScreencast: async () => {},
      stopScreencast: async (tabId) => { stopped.push(tabId); },
      onChange: () => {},
    });
    await mgr.start("l1", 10);
    await mgr.start("l2", 20);
    assert.equal(mgr.hasAny(), true);
    await mgr.stopAll("human_control");
    assert.equal(mgr.hasAny(), false);
    assert.deepEqual(stopped.sort((a, b) => a - b), [10, 20]);
  });
});
