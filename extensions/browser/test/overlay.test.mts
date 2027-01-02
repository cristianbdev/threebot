import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildOverlayState, createOverlayBroadcaster, resolveAccent, type OverlayMessage } from "../src/overlay-sync.mts";

describe("overlay-sync", () => {
  test("resolveAccent maps named Bot colors and safe hex, rejecting unsafe CSS", () => {
    assert.equal(resolveAccent("violet"), "#8b5cf6");
    assert.equal(resolveAccent("#10b981"), "#10b981");
    assert.equal(resolveAccent("url(javascript:alert(1))"), "#3b82f6");
    assert.equal(resolveAccent("red; position:fixed"), "#3b82f6");
    assert.equal(resolveAccent(null), "#3b82f6");
  });

  test("buildOverlayState strips control characters and produces sanitized state", () => {
    const state = buildOverlayState({
      leaseId: "lease-1",
      botName: "Bolt\u202e\u0007",
      control: "bot",
      color: "indigo",
      recording: true,
    });
    assert.deepEqual(state, {
      active: true,
      leaseId: "lease-1",
      botName: "Bolt",
      control: "bot",
      accent: "#6366f1",
      recording: true,
    });
  });

  test("broadcaster deduplicates unchanged tab states and clears tabs removed from leases", async () => {
    const sent: Array<{ tabId: number; msg: OverlayMessage }> = [];
    const broadcaster = createOverlayBroadcaster(async (tabId, msg) => {
      sent.push({ tabId, msg });
    });

    const s1 = buildOverlayState({ leaseId: "l1", botName: "Bolt", control: "bot", color: "teal" });
    await broadcaster.sync(new Map([[10, s1]]));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { tabId: 10, msg: { type: "tb:overlay", state: s1 } });

    // Identical state is deduplicated
    await broadcaster.sync(new Map([[10, s1]]));
    assert.equal(sent.length, 1);

    // Control flips to human -> pushes updated state
    const s2 = buildOverlayState({ leaseId: "l1", botName: "Bolt", control: "human", color: "teal" });
    await broadcaster.sync(new Map([[10, s2]]));
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.msg.state?.control, "human");

    // Tab leaves lease -> clears overlay with state: null
    await broadcaster.sync(new Map());
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2], { tabId: 10, msg: { type: "tb:overlay", state: null } });
  });
});
