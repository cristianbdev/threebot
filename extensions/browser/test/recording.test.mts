import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createRecordingManager, HARD_MAX_DURATION_SEC } from "../src/recording.mts";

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
