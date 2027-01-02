import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fromWirePolicy, type LeaseSnapshot } from "../../../shared/browser-protocol.mts";
import { createLeases, pickTabs, updatesFor } from "../src/leases.mts";
import type { LeaseRecord } from "../src/types.mts";
import { fakeChrome, tick } from "./fake-chrome.mts";

const bot = { slug: "ada", instance: "i", name: "Ada" };
const policy = fromWirePolicy({ blockedHosts: ["blocked.example"], selfHosts: [], localNames: [], localPorts: [] });

function setup(chrome = fakeChrome()) {
  const sent: any[] = [];
  const saved: LeaseRecord[][] = [];
  const released: number[] = [];
  const cancelled: string[] = [];
  const leases = createLeases({
    load: async () => ((await chrome.api.storage.session.get("leases")).leases ?? []) as LeaseRecord[],
    save: async (records) => { saved.push(structuredClone(records)); await chrome.api.storage.session.set({ leases: records }); },
    // What was last saved when each frame went out.
    send: (frame) => sent.push({ ...structuredClone(frame), savedEpoch: saved.at(-1)?.[0]?.epoch }),
    policy: () => policy,
    authorize: async () => {},
    cancel: (id) => cancelled.push(id),
    release: async (tabId) => void released.push(tabId),
    emptyMs: 20,
  });
  return { chrome, leases, sent, released, cancelled };
}
const ids = (lease: LeaseSnapshot | null) => lease?.tabs.map((tab) => tab.tabId);

test("a group gets its own window, and past 20 tabs the reported list stays put", async () => {
  const { chrome, leases } = setup();
  const lease = await leases.open("a", bot, "https://site.example/");
  assert.equal(lease.epoch, 1);
  assert.equal(chrome.tabs.get(lease.tabs[0]!.tabId)!.windowId, 100);
  for (let i = 0; i < 20; i++) {
    const tab = chrome.add(100, "https://site.example/more", false);
    tab.groupId = lease.tabGroupId;
  }
  await leases.sync();
  const first = ids(leases.snapshot("a"))!;
  assert.equal(first.length, 20);
  // The 21st moves to the front: what was reported stays.
  const extra = [...chrome.tabs.values()].at(-1)!;
  extra.index = -1;
  await leases.sync();
  assert.deepEqual(ids(leases.snapshot("a")), first);
  assert.equal(pickTabs([], [{ id: 1, windowId: 1, groupId: 1, index: 0, active: true, url: "chrome://settings" }])[0]!.origin, "null");
});

test("a blocked address opens nothing", async () => {
  const { chrome, leases } = setup();
  await assert.rejects(leases.open("a", bot, "https://blocked.example/"), { code: "url_blocked" });
  assert.equal(chrome.tabs.size, 0);
});

test("a group that loses tabs reports before the one that gains them (ARGUS-17)", () => {
  const lease = (leaseId: string, tabIds: number[]): LeaseSnapshot => ({ leaseId, epoch: 1, control: "bot", tabGroupId: 1, tabs: tabIds.map((tabId) => ({ tabId, origin: "null" })) });
  const out = updatesFor([lease("a", [1, 2]), lease("b", [3])], [lease("a", [1, 3]), lease("b", [2])]);
  assert.deepEqual(out.map((entry) => [entry.leaseId, ids(entry)]), [["a", [1]], ["b", []], ["a", [1, 3]], ["b", [2]]]);
});

test("a group empty for an instant survives; one that stays empty ends", async () => {
  const { chrome, leases, sent } = setup();
  const lease = await leases.open("a", bot, "https://site.example/");
  const tab = chrome.tabs.get(lease.tabs[0]!.tabId)!;
  // Moved between windows: out of its group for a moment (ADA-08).
  tab.groupId = -1;
  await leases.sync();
  tab.groupId = lease.tabGroupId;
  await tick(40);
  assert.ok(leases.snapshot("a"));
  chrome.tabs.delete(tab.id);
  await leases.sync();
  await tick(40);
  assert.equal(leases.snapshot("a"), null);
  assert.deepEqual(sent.at(-1), { type: "lease.ended", leaseId: "a", reason: "group_closed", savedEpoch: undefined });
});

test("the new epoch is saved before anyone is told; Stop works offline; a restart keeps the groups", async () => {
  const chrome = fakeChrome();
  const first = setup(chrome);
  await first.leases.open("a", bot, "https://site.example/");
  await first.leases.setControl("a", "human");
  const update = first.sent.at(-1);
  assert.deepEqual([update.type, update.lease.epoch, update.lease.control, update.savedEpoch], ["lease.update", 2, "human", 2]);
  assert.deepEqual(first.cancelled, ["a"]);
  assert.throws(() => first.leases.guard("a", 2), { code: "human_in_control" });
  await first.leases.setControl("a", "bot");
  assert.throws(() => first.leases.guard("a", 1), { code: "stale_epoch" });

  // The worker restarts: the same storage, a new module.
  const second = setup(chrome);
  await second.leases.ready;
  assert.equal(second.leases.snapshot("a")?.epoch, 3);
  await second.leases.stopAll();
  assert.equal(second.leases.snapshot("a"), null);
  assert.equal(second.sent.at(-1).reason, "stopped");
  assert.throws(() => second.leases.guard("a", 3), { code: "lease_ended" });
});

test("a tab taken out of its group is refused and let go of (ARGUS-27)", async () => {
  const { chrome, leases, released } = setup();
  const lease = await leases.open("a", bot, "https://site.example/");
  const first = lease.tabs[0]!.tabId;
  const second = await leases.openTab("a", "https://site.example/two", () => {});
  leases.guard("a", 1, first);
  await chrome.api.tabs.ungroup([first]);
  await leases.sync();
  assert.throws(() => leases.guard("a", 1, first), { code: "tab_not_in_lease" });
  assert.deepEqual(released, [first]);
  leases.guard("a", 1, second);
  // The last one out: the group is held for a moment, but the tab is no longer the Bot's.
  await chrome.api.tabs.ungroup([second]);
  await leases.sync();
  assert.throws(() => leases.guard("a", 1, second), { code: "tab_not_in_lease" });
  assert.deepEqual(released, [first, second]);
  await tick(40);
  assert.equal(leases.snapshot("a"), null);
});

test("only the Bot's own tabs are ever closed", async (t: TestContext) => {
  for (const reason of ["bot_closed", "stopped"] as const) {
    await t.test(reason, async () => {
      const { chrome, leases, released } = setup();
      const lease = await leases.open("a", bot, "https://site.example/");
      const own = lease.tabs[0]!.tabId;
      const mine = chrome.add(1, "https://mine.example/");
      await leases.addTab("a", mine.id);
      await leases.end("a", reason);
      assert.equal(chrome.tabs.has(own), reason !== "bot_closed");
      assert.equal(chrome.tabs.get(mine.id)!.groupId, -1);
      assert.ok(released.includes(mine.id));
    });
  }
  const { chrome, leases } = setup();
  await leases.open("a", bot, "https://site.example/");
  const mine = chrome.add(1, "https://mine.example/");
  await leases.addTab("a", mine.id);
  await leases.closeTab("a", mine.id, () => {});
  assert.equal(chrome.tabs.get(mine.id)!.groupId, -1, "closeTab takes it out of the group, no more");
});

test("a tab taken back returns to where it was, and the group goes on", async () => {
  const { chrome, leases, sent, released } = setup();
  const lease = await leases.open("a", bot, "https://site.example/");
  const mine = chrome.add(1, "https://mine.example/"), other = chrome.add(1, "https://other.example/");
  const from = await leases.addTab("a", mine.id);
  assert.deepEqual(from, { windowId: 1, index: 0 });
  assert.equal(mine.windowId, 100);
  assert.equal(await leases.addTab("a", mine.id), null, "already there: nothing to take back");
  sent.length = 0;
  await leases.returnTab("a", mine.id, from!);
  assert.deepEqual([mine.groupId, mine.windowId, mine.active, released], [-1, 1, true, [mine.id]]);
  assert.deepEqual(sent.map((frame) => [frame.type, ids(frame.lease)]), [["lease.update", ids(lease)]]);
  assert.equal(leases.snapshot("a")!.epoch, lease.epoch);
  // Not in the group any more, or its window gone: it is left alone.
  await leases.returnTab("a", other.id, { windowId: 100, index: 0 });
  assert.equal(other.windowId, 1);
  await leases.addTab("a", mine.id);
  await leases.returnTab("a", mine.id, { windowId: 999, index: 0 });
  assert.deepEqual([mine.groupId, mine.windowId], [-1, 100]);
});

test("the last tab of a window leaves one behind, so the window and its side panel stay", async () => {
  const { chrome, leases } = setup();
  await leases.open("a", bot, "https://site.example/");
  const only = chrome.add(1, "https://mine.example/");
  await leases.addTab("a", only.id);
  assert.equal([...chrome.tabs.values()].filter((tab) => tab.windowId === 1).length, 1);
  const second = chrome.add(1, "https://two.example/");
  await leases.addTab("a", second.id);
  assert.equal([...chrome.tabs.values()].filter((tab) => tab.windowId === 1).length, 1, "another tab was there already");
});

test("taking over holds all that Bot has here and refuses it another group; handing back returns all", async () => {
  const { leases, sent, cancelled } = setup();
  const bob = { slug: "bob", instance: "i", name: "Bob" };
  for (const [id, who] of [["a", bot], ["b", bot], ["c", bob]] as const) await leases.open(id, who, "https://site.example/");
  sent.length = 0;
  await leases.setControl("a", "human");
  assert.deepEqual(leases.all().map((lease) => lease.control), ["human", "human", "bot"]);
  assert.deepEqual([sent.map((frame) => frame.lease.leaseId), cancelled], [["a", "b"], ["a", "b"]]);
  assert.throws(() => leases.guard("b", 1), { code: "human_in_control" });
  await assert.rejects(leases.open("d", bot, "https://site.example/"), { code: "human_in_control" });
  await leases.open("e", bob, "https://site.example/");
  await leases.setControl("b", "bot");
  assert.deepEqual(leases.all().map((lease) => lease.control), ["bot", "bot", "bot", "bot"]);
  await leases.open("f", bot, "https://site.example/");
});

test("a group being opened when the person takes over another isn't made", async () => {
  const { chrome, leases } = setup();
  await leases.open("a", bot, "https://site.example/");
  const tabs = chrome.tabs.size;
  const { group } = chrome.api.tabs;
  chrome.api.tabs.group = async (options) => { await leases.setControl("a", "human"); return group(options); };
  await assert.rejects(leases.open("b", bot, "https://site.example/"), { code: "human_in_control" });
  assert.equal(chrome.tabs.size, tabs, "its tab is gone");
});

test("stopAll invalidates every group before awaiting per-group cleanup", async () => {
  const { chrome, leases, cancelled } = setup();
  const a = await leases.open("a", bot, "https://site.example/");
  const b = await leases.open("b", bot, "https://site.example/");
  const { ungroup } = chrome.api.tabs;
  let releaseUngroup!: () => void;
  const paused = new Promise<void>((resolve) => { releaseUngroup = resolve; });
  chrome.api.tabs.ungroup = async (ids) => {
    if (ids.includes(a.tabs[0]!.tabId)) await paused;
    return ungroup(ids);
  };
  const stopping = leases.stopAll();
  // Even while group A's tabs.ungroup is stalled, group B is already invalidated for both guard and verifyTab.
  await tick(10);
  assert.throws(() => leases.guard("b", 1, b.tabs[0]!.tabId), { code: "lease_ended" });
  await assert.rejects(leases.verifyTab("b", 1, b.tabs[0]!.tabId), { code: "lease_ended" });
  assert.ok(cancelled.includes("a") && cancelled.includes("b"));
  releaseUngroup();
  await stopping;
});
