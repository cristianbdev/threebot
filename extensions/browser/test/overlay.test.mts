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
    assert.deepEqual(sent[1]!.msg, { type: "tb:overlay", state: s2 });

    // Tab leaves lease -> clears overlay with state: null
    await broadcaster.sync(new Map());
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2], { tabId: 10, msg: { type: "tb:overlay", state: null } });
  });

  test("ARGUS-04: after MV3 SW restart, broadcaster still clears tabs persisted in chrome.storage.session", async () => {
    const sessionStore = new Map<string, unknown>();
    (globalThis as any).chrome = {
      storage: {
        session: {
          get: async (key: string) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
          set: async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) sessionStore.set(k, v); },
          remove: async (key: string) => { sessionStore.delete(key); },
        },
      },
    };
    const sent: Array<{ tabId: number; msg: OverlayMessage }> = [];
    const b1 = createOverlayBroadcaster(async (tabId, msg) => { sent.push({ tabId, msg }); });
    const s1 = buildOverlayState({ leaseId: "l1", botName: "Bolt", control: "bot" });
    await b1.sync(new Map([[77, s1]]));
    assert.equal(sent.length, 1);

    // Simulate MV3 SW restart: new broadcaster instance sees tab 77 from session storage and clears it
    const b2 = createOverlayBroadcaster(async (tabId, msg) => { sent.push({ tabId, msg }); });
    await b2.sync(new Map());
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], { tabId: 77, msg: { type: "tb:overlay", state: null } });
    assert.equal(sessionStore.size, 0);
  });
});
