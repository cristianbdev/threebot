import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { STOPPED_MESSAGE } from "../../../shared/browser-protocol.mts";
import { start } from "../src/service-worker.mts";
import type { AskedQuestion } from "../src/types.mts";
import { FakeSocket, fakeChrome, tick, until } from "./fake-chrome.mts";

const policy = { blockedHosts: [], selfHosts: [], localNames: [], localPorts: [] };
const bot = { slug: "ada", instance: "i-1", name: "Ada" };

/** `surface: undefined` leaves the real one, the panel's. */
async function setup(t: TestContext, options: { surface?: boolean } = { surface: true }) {
  const chrome = fakeChrome();
  await chrome.api.storage.local.set({ state: { pairing: { address: "https://bots.example", deviceId: "d", token: "t" }, halted: null, bots: [] } });
  FakeSocket.all = [];
  const asked: AskedQuestion[] = [];
  const surface = "surface" in options && options.surface === undefined ? undefined : options.surface ? (question: AskedQuestion | null) => { if (question) asked.push(question); } : null;
  const app = start({ surface, link: { socket: (url) => new FakeSocket(url) as unknown as WebSocket } });
  t.after(() => app.link.close());
  const socket = await until(() => FakeSocket.all[0]);
  socket.open();
  await until(() => socket.frames.length);
  socket.say({ type: "welcome", leases: [] });
  let seq = 0;
  const open = async (who = bot) => {
    const id = `c${++seq}`;
    socket.say({ type: "lease.open", id, leaseId: `lease${seq}`, bot: who, url: "https://site.example/", deadlineMs: 1000 });
    return id;
  };
  const result = (id: string) => until(() => socket.frames.find((frame) => frame.type === "result" && frame.id === id));
  return { chrome, app, socket, asked, open, result };
}

test("nothing runs before the policy", async (t) => {
  const ctx = await setup(t);
  const id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "browser_error");
  assert.equal(ctx.chrome.tabs.size, 0);
  assert.equal(ctx.asked.length, 0);
});

test("with no panel every question is answered no, without making the gateway wait", async (t) => {
  const ctx = await setup(t, { surface: false });
  ctx.socket.say({ type: "policy", policy });
  const id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  assert.equal(ctx.chrome.tabs.size, 0);
  assert.ok(!ctx.socket.frames.some((frame) => frame.type === "waiting"));
});

test("a Bot is asked about once; a no holds for that instance only", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  let id = await ctx.open();
  await until(() => ctx.asked.length === 1);
  assert.ok(ctx.socket.frames.some((frame) => frame.type === "waiting" && frame.id === id));
  ctx.app.questions.answer(ctx.asked[0]!.id, false);
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  id = await ctx.open();
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
  assert.equal(ctx.asked.length, 1, "not asked again for a while");
  id = await ctx.open({ ...bot, instance: "i-2" });
  await until(() => ctx.asked.length === 2);
  ctx.app.questions.answer(ctx.asked[1]!.id, true);
  assert.equal((await ctx.result(id)).ok, true);
  id = await ctx.open({ ...bot, instance: "i-2" });
  assert.equal((await ctx.result(id)).ok, true);
  assert.equal(ctx.asked.length, 2, "remembered");
  // Allowing a second instance of the same slug keeps the first one allowed too.
  id = await ctx.open({ ...bot, instance: "i-3" });
  await until(() => ctx.asked.length === 3);
  ctx.app.questions.answer(ctx.asked[2]!.id, true);
  assert.equal((await ctx.result(id)).ok, true);
  id = await ctx.open({ ...bot, instance: "i-2" });
  assert.equal((await ctx.result(id)).ok, true);
  assert.equal(ctx.asked.length, 3, "earlier instance still remembered");
});

test("a lost socket cancels the question and opens nothing", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  await ctx.open();
  await until(() => ctx.asked.length === 1);
  ctx.socket.shut(1001);
  await tick(20);
  assert.equal(ctx.app.questions.current(), null);
  assert.equal(ctx.chrome.tabs.size, 0);
});

test("a lost socket cuts off a command that is running", async (t) => {
  const ctx = await setup(t);
  ctx.socket.say({ type: "policy", policy });
  const id = await ctx.open();
  await until(() => ctx.asked.length === 1);
  ctx.app.questions.answer(ctx.asked[0]!.id, true);
  const { lease } = await ctx.result(id);
  const tabs = ctx.chrome.tabs.size;
  ctx.socket.say({ type: "cmd", id: "x", leaseId: lease.leaseId, epoch: 1, command: { op: "closeTab", tabId: lease.tabs[0].tabId }, deadlineMs: 1000 });
  // Closing needs no address policy, which also goes with the socket: only the cancellation stops it.
  ctx.socket.shut(1001);
  await tick(50);
  assert.equal(ctx.chrome.tabs.size, tabs);
});

test("after welcome, the group that loses a tab reports before the one that gains it (ARGUS-29)", async (t) => {
  const c = fakeChrome();
  const url = "https://site.example/";
  for (let i = 0; i < 3; i++) c.add(1, url);
  c.tabs.get(1)!.groupId = 10;
  c.tabs.get(2)!.groupId = c.tabs.get(3)!.groupId = 20;
  const record = (leaseId: string, tabGroupId: number, ids: number[]) => ({ leaseId, bot, epoch: 1, control: "bot", tabGroupId, tabs: ids.map((tabId) => ({ tabId, origin: "https://site.example" })), ownTabs: ids });
  await c.api.storage.session.set({ leases: [record("a", 10, [1]), record("b", 20, [2, 3])] });
  await c.api.storage.local.set({ state: { pairing: { address: "https://bots.example", deviceId: "d", token: "t" }, halted: null, bots: [] } });
  FakeSocket.all = [];
  const app = start({ link: { socket: (u) => new FakeSocket(u) as unknown as WebSocket } });
  t.after(() => app.link.close());
  const socket = await until(() => FakeSocket.all[0]);
  socket.open();
  await until(() => socket.frames.length);
  c.tabs.get(3)!.groupId = 10;
  await app.leases.sync();
  socket.say({ type: "welcome", leases: ["a", "b"] });
  await tick(50);
  const sent = socket.frames.filter((frame) => frame.type === "lease.update").map((frame) => [frame.lease.leaseId, frame.lease.tabs.map((tab: { tabId: number }) => tab.tabId)]);
  assert.deepEqual(sent, [["b", [2]], ["a", [1, 3]]]);
});

async function allowed(t: TestContext) {
  const ctx = await setup(t, { surface: undefined });
  ctx.socket.say({ type: "policy", policy });
  const panel = ctx.chrome.connect();
  const id = await ctx.open();
  const question = await until(() => panel.state()?.question);
  panel.say({ type: "answer", id: question.id, yes: true });
  const { lease } = await ctx.result(id);
  return { ...ctx, panel, lease };
}

test("the panel gets the whole state without the token, answers, and no window opens beside it", async (t) => {
  const ctx = await allowed(t);
  const state = await until(() => ctx.panel.state()?.groups.length && ctx.panel.state());
  assert.equal(state.connection, "online");
  assert.equal(state.address, "https://bots.example");
  assert.deepEqual([state.groups[0].bot, state.groups[0].control, state.groups[0].tabs[0].host], ["Ada", "bot", "site.example"]);
  assert.deepEqual(state.bots, [bot]);
  assert.ok(!ctx.panel.messages.some((message) => /"token"|"t"/.test(JSON.stringify(message))));
  assert.equal(ctx.chrome.popups.size, 0);
  assert.equal(ctx.chrome.badge.text, "1");
});

test("the panel takes over, hands back, adds a web tab only and stops; a removed Bot loses its group", async (t) => {
  const ctx = await allowed(t);
  const { leaseId, tabGroupId } = ctx.lease;
  ctx.panel.say({ type: "takeOver", leaseId });
  await until(() => ctx.panel.state().groups[0]?.control === "human");
  ctx.panel.say({ type: "handBack", leaseId });
  await until(() => ctx.panel.state().groups[0]?.control === "bot");
  const own = ctx.chrome.add(1, "chrome://settings"), web = ctx.chrome.add(1, "https://mine.example/");
  ctx.panel.say({ type: "addTab", leaseId, tabId: own.id });
  ctx.panel.say({ type: "addTab", leaseId, tabId: web.id });
  await until(() => ctx.panel.state().groups[0]?.tabs.length === 2);
  assert.equal(ctx.chrome.tabs.get(own.id)!.groupId, -1);
  assert.equal(ctx.chrome.tabs.get(web.id)!.groupId, tabGroupId);
  ctx.panel.say({ type: "forgetBot", slug: bot.slug, instance: bot.instance });
  await until(() => ctx.panel.state().groups.length === 0 && ctx.panel.state().bots.length === 0);
  assert.ok(ctx.socket.frames.some((frame) => frame.type === "lease.ended" && frame.reason === "stopped"));
  assert.ok(ctx.chrome.tabs.has(web.id), "the person's tab is never closed");
});

test("with no panel the question gets a window; closing it is a no", async (t) => {
  const ctx = await setup(t, { surface: undefined });
  ctx.socket.say({ type: "policy", policy });
  const id = await ctx.open();
  await until(() => ctx.chrome.popups.size);
  const [windowId, url] = [...ctx.chrome.popups][0]!;
  assert.equal(url, "chrome-extension://self/panel.html#popup");
  assert.equal(ctx.chrome.badge.text, "!");
  const popup = ctx.chrome.connect(url);
  await until(() => popup.state()?.question);
  assert.ok(ctx.socket.frames.some((frame) => frame.type === "waiting"));
  await ctx.chrome.api.windows.remove(windowId);
  assert.equal((await ctx.result(id)).error.code, "refused_by_user");
});

test("a side panel opening takes the question from the window, and closing it brings the window back", async (t) => {
  const ctx = await setup(t, { surface: undefined });
  ctx.socket.say({ type: "policy", policy });
  await ctx.open();
  await until(() => ctx.chrome.popups.size === 1);
  const panel = ctx.chrome.connect();
  await until(() => ctx.chrome.popups.size === 0);
  assert.ok(ctx.app.questions.current(), "still being asked");
  panel.close();
  await until(() => ctx.chrome.popups.size === 1);
});

test("only this extension's own panel is listened to", async (t) => {
  const ctx = await setup(t, { surface: undefined });
  for (const port of [ctx.chrome.connect("chrome-extension://self/other.html"), ctx.chrome.connect("https://evil.example/panel.html"), ctx.chrome.connect(undefined, "other")]) {
    assert.equal(port.open(), false);
    port.say({ type: "unpair" });
  }
  await tick(30);
  assert.ok((await ctx.chrome.api.storage.local.get("state")).state);
  assert.equal(ctx.app.link.online(), true);
});

test("after Stop all, reopening for that Bot is refused without asking again", async (t) => {
  const ctx = await setup(t, { surface: undefined });
  ctx.socket.say({ type: "policy", policy });
  const panel = ctx.chrome.connect();
  const id1 = await ctx.open();
  await until(() => panel.state()?.question);
  panel.say({ type: "answer", id: panel.state()!.question!.id, yes: true });
  assert.equal((await ctx.result(id1)).ok, true);
  // Stop all holds that Bot off for the cooldown window even though it was previously allowed.
  panel.say({ type: "stopAll" });
  await until(() => ctx.app.leases.all().length === 0);
  const id2 = await ctx.open();
  const res = await ctx.result(id2);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "refused_by_user");
  assert.equal(res.error.message, STOPPED_MESSAGE);
  assert.equal(ctx.app.questions.current(), null);
});

/** The same browser with a new worker, as after Chrome put the last one to sleep. */
async function restart(t: TestContext, ctx: { app: ReturnType<typeof start> }, wake?: () => void) {
  ctx.app.link.close();
  FakeSocket.all = [];
  const app = start({ surface: () => {}, link: { socket: (url) => new FakeSocket(url) as unknown as WebSocket } });
  t.after(() => app.link.close());
  wake?.();
  const socket = await until(() => FakeSocket.all[0]);
  socket.open();
  await until(() => socket.frames.length);
  const welcome = (leases: string[] = []) => { socket.say({ type: "welcome", leases }); socket.say({ type: "policy", policy }); };
  const open = async (id: string, who = bot) => {
    socket.say({ type: "lease.open", id, leaseId: id, bot: who, url: "https://site.example/", deadlineMs: 1000 });
    return (await until(() => socket.frames.find((frame) => frame.type === "result" && frame.id === id))) as { ok: boolean; error: { code: string; message: string } };
  };
  return { app, socket, welcome, open };
}
const bob = { slug: "bob", instance: "i-9", name: "Bob" };

test("Stop holds after the worker and Threebot restart, for that Bot only", async (t) => {
  const ctx = await allowed(t);
  const { state } = await ctx.chrome.api.storage.local.get("state") as { state: { bots: object[] } };
  await ctx.chrome.api.storage.local.set({ state: { ...state, bots: [bot, bob] } });
  ctx.panel.say({ type: "stop", leaseId: ctx.lease.leaseId });
  await until(() => ctx.app.leases.all().length === 0 && "refused" in ctx.chrome.stored.local);
  const next = await restart(t, ctx);
  next.welcome();
  const again = await next.open("again");
  assert.deepEqual([again.ok, again.error.code, again.error.message], [false, "refused_by_user", STOPPED_MESSAGE]);
  assert.equal((await next.open("bob", bob)).ok, true);
});

test("the shortcut that wakes a sleeping worker stops and holds off every Bot allowed here", async (t) => {
  const ctx = await allowed(t);
  const { state } = await ctx.chrome.api.storage.local.get("state") as { state: { bots: object[] } };
  await ctx.chrome.api.storage.local.set({ state: { ...state, bots: [bot, bob] } });
  // Pressed before anything stored was read back.
  const next = await restart(t, ctx, () => ctx.chrome.events.command.emit("stop-all"));
  await until(() => next.app.leases.all().length === 0);
  next.welcome();
  for (const who of [bot, bob]) assert.equal((await next.open(who.slug, who)).error?.code, "refused_by_user", who.slug);
});

test("Stop all takes back the question of a Bot that was being asked about", async (t) => {
  const ctx = await setup(t, { surface: undefined });
  ctx.socket.say({ type: "policy", policy });
  const panel = ctx.chrome.connect();
  const id = await ctx.open();
  await until(() => panel.state()?.question);
  panel.say({ type: "stopAll" });
  assert.deepEqual((await ctx.result(id)).error, { code: "refused_by_user", message: STOPPED_MESSAGE });
  assert.equal(ctx.app.questions.current(), null);
  assert.equal(ctx.chrome.tabs.size, 0);
});

test("removing a stopped Bot lets it be asked about again", async (t) => {
  const ctx = await allowed(t);
  ctx.panel.say({ type: "stop", leaseId: ctx.lease.leaseId });
  await until(() => ctx.app.leases.all().length === 0);
  assert.equal((await ctx.result(await ctx.open())).error.code, "refused_by_user");
  ctx.panel.say({ type: "forgetBot", slug: bot.slug, instance: bot.instance });
  await until(() => !Object.keys(ctx.chrome.stored.local.refused as object).length);
  await ctx.open();
  assert.equal((await until(() => ctx.panel.state().question)).type, "bot");
});

test("a Bot whose group a person held when Threebot restarted doesn't get another", async (t) => {
  const ctx = await allowed(t);
  await ctx.app.leases.setControl(ctx.lease.leaseId, "human");
  const next = await restart(t, ctx);
  next.welcome([]);
  await until(() => next.app.leases.all().length === 0);
  assert.equal((await next.open("again")).error?.code, "refused_by_user");
});

test("addTab refuses to group a tab whose origin changed or that is still loading", async (t) => {
  const ctx = await allowed(t);
  const mine = ctx.chrome.add(1, "https://one.example/page");
  // Tab navigated to two.example before the panel label refreshed.
  mine.url = "https://two.example/page";
  ctx.panel.say({ type: "addTab", leaseId: ctx.lease.leaseId, tabId: mine.id, expectedOrigin: "https://one.example" });
  await tick(30);
  assert.equal(mine.groupId, -1, "must not group a tab whose origin changed");
  // A tab still loading with a matching origin is also not grouped until settled.
  mine.url = "https://one.example/page";
  mine.status = "loading";
  ctx.panel.say({ type: "addTab", leaseId: ctx.lease.leaseId, tabId: mine.id, expectedOrigin: "https://one.example" });
  await tick(30);
  assert.equal(mine.groupId, -1, "must not group a navigating tab");
  // Settled tab with matching origin groups normally.
  mine.status = "complete";
  ctx.panel.say({ type: "addTab", leaseId: ctx.lease.leaseId, tabId: mine.id, expectedOrigin: "https://one.example" });
  await until(() => mine.groupId !== -1);
});

test("a tab shared from the chat must be in view, and taking it back leaves the Bot its group", async (t) => {
  const ctx = await allowed(t);
  const { leaseId, tabGroupId } = ctx.lease;
  const mine = ctx.chrome.add(1, "https://one.example/page"), front = ctx.chrome.add(1, "https://front.example/");
  const share = async (tab: { id: number }, expectedOrigin: string) => {
    const id = `s${ctx.panel.messages.length}`;
    ctx.panel.say({ type: "shareTab", id, leaseId, tabId: tab.id, expectedOrigin });
    const { ok, error } = await until(() => ctx.panel.messages.find((message) => message.type === "shareResult" && message.id === id));
    return ok ? "ok" : error;
  };
  assert.equal(await share(mine, "https://one.example"), "tab_changed");
  Object.assign(mine, { active: true });
  front.active = false;
  assert.equal(await share(mine, "https://two.example"), "origin_changed");
  assert.equal(mine.groupId, -1);
  assert.equal(await share(mine, "https://one.example"), "ok");
  assert.equal(mine.groupId, tabGroupId);

  ctx.panel.say({ type: "unshareTab", leaseId: "another" });
  await tick(30);
  assert.equal(mine.groupId, tabGroupId);
  ctx.panel.say({ type: "unshareTab", leaseId });
  await until(() => mine.groupId === -1 && mine.windowId === 1);
  assert.equal(ctx.app.leases.snapshot(leaseId)?.control, "bot");
  assert.ok(!ctx.socket.frames.some((frame) => frame.type === "lease.ended"));
  assert.equal((await ctx.result(await ctx.open())).ok, true, "the Bot isn't held off");

  // A tab the person had already put there stays when the message that names it again isn't sent.
  ctx.panel.say({ type: "addTab", leaseId, tabId: mine.id });
  await until(() => mine.groupId === tabGroupId);
  assert.equal(await share(mine, "https://one.example"), "ok");
  ctx.panel.say({ type: "unshareTab", leaseId });
  await tick(30);
  assert.equal(mine.groupId, tabGroupId);
});
