// Which tab groups exist, who controls each and which tabs they hold. The only writer of `epoch`.
// Tabs are read from Chrome's groups, never kept by hand.
import { MAX_LEASE_TABS, MAX_ORIGIN_CHARS, NO_PAGE_MESSAGE, checkUrl, type LeaseControl, type LeaseEndReason, type LeaseSnapshot, type LeaseTab, type UrlPolicy } from "../../../shared/browser-protocol.mts";
import { Refusal, type Bot, type LeaseRecord } from "./types.mts";

export type LeaseDeps = {
  load(): Promise<LeaseRecord[]>;
  save(leases: LeaseRecord[]): Promise<void>;
  send(frame: { type: "lease.update"; lease: LeaseSnapshot } | { type: "lease.ended"; leaseId: string; reason: LeaseEndReason }): void;
  policy(): UrlPolicy | null;
  /** Whether this Bot may open a group here, asking the person the first time. Throws the refusal. */
  authorize(bot: Bot, url: string, leaseId: string): Promise<void>;
  /** Cancels this lease's questions. */
  cancel(leaseId: string): void;
  /** Lets go of the debugger. */
  release(tabId: number): Promise<void>;
  openMs?: number;
  emptyMs?: number;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function originOf(url: string | undefined): string {
  const parsed = URL.parse(url ?? "");
  const origin = parsed?.protocol === "http:" || parsed?.protocol === "https:" ? parsed.origin : "null";
  return origin.length > MAX_ORIGIN_CHARS ? "null" : origin;
}

/** The tabs already reported stay, the rest fill up by position, so the list doesn't shuffle past the limit. */
export function pickTabs(previous: readonly LeaseTab[], tabs: readonly chrome.tabs.Tab[]): LeaseTab[] {
  const known = new Set(previous.map((tab) => tab.tabId));
  const sorted = tabs.filter((tab) => tab.id !== undefined).sort((a, b) => a.index - b.index);
  return [...sorted.filter((tab) => known.has(tab.id!)), ...sorted.filter((tab) => !known.has(tab.id!))]
    .slice(0, MAX_LEASE_TABS).map((tab) => ({ tabId: tab.id!, origin: originOf(tab.url || tab.pendingUrl) }));
}

/**
 * The messages that take the gateway from `before` to `after`: each group that loses tabs reports without the ones it
 * gains first, so a tab that moved is never claimed by two groups (the gateway would keep it with the first).
 */
export function updatesFor(before: readonly LeaseSnapshot[], after: readonly LeaseSnapshot[]): LeaseSnapshot[] {
  const out: LeaseSnapshot[] = [];
  const ids = (lease?: LeaseSnapshot) => new Set(lease?.tabs.map((tab) => tab.tabId));
  const sent = new Map(before.map((lease) => [lease.leaseId, lease]));
  for (const lease of after) {
    const had = ids(sent.get(lease.leaseId)), has = ids(lease);
    if (![...had].some((id) => !has.has(id))) continue;
    const kept = { ...lease, tabs: lease.tabs.filter((tab) => had.has(tab.tabId)) };
    out.push(kept);
    sent.set(lease.leaseId, kept);
  }
  for (const lease of after) if (JSON.stringify(sent.get(lease.leaseId)) !== JSON.stringify(lease)) out.push(lease);
  return out;
}

const snapshotOf = ({ leaseId, epoch, control, tabGroupId, tabs }: LeaseRecord): LeaseSnapshot => ({ leaseId, epoch, control, tabGroupId, tabs });

export const sameBot = (a: Bot, b: Bot) => a.slug === b.slug && a.instance === b.instance;

export function createLeases(deps: LeaseDeps) {
  const openMs = deps.openMs ?? 15_000;
  const emptyMs = deps.emptyMs ?? 500;
  const leases = new Map<string, LeaseRecord>();
  const opening = new Map<string, AbortController>();
  const emptied = new Set<string>();
  let syncing: Promise<void> = Promise.resolve();

  const ready = deps.load().then((stored) => { for (const lease of stored) leases.set(lease.leaseId, lease); });
  const persist = () => deps.save([...leases.values()]);
  const paint = (lease: LeaseRecord) => chrome.tabGroups
    .update(lease.tabGroupId, { title: lease.bot.name, color: lease.control === "bot" ? "blue" : "yellow" }).catch(() => {});

  function held(leaseId: string): LeaseRecord {
    const lease = leases.get(leaseId);
    if (!lease) throw new Refusal("lease_ended");
    return lease;
  }

  async function syncNow() {
    const changes: Array<[LeaseRecord, LeaseTab[]]> = [];
    for (const lease of [...leases.values()]) {
      if (lease.tabGroupId < 0) continue;
      changes.push([lease, pickTabs(lease.tabs, await chrome.tabs.query({ groupId: lease.tabGroupId }).catch(() => []))]);
    }
    const before = [...leases.values()].map(snapshotOf);
    let changed = false;
    for (const [lease, found] of changes) {
      if (!leases.has(lease.leaseId)) continue;
      let tabs = found;
      // Out of the group is out of the Bot's reach, at once.
      for (const { tabId } of lease.tabs) if (!found.some((tab) => tab.tabId === tabId)) await deps.release(tabId);
      if (!found.length) {
        // Moving a group to another window empties it for an instant: what still exists and nobody else holds stays.
        const elsewhere = new Set(changes.flatMap(([other, theirs]) => other === lease ? [] : theirs.map((tab) => tab.tabId)));
        const alive = await Promise.all(lease.tabs.map((tab) => chrome.tabs.get(tab.tabId).then(() => !elsewhere.has(tab.tabId), () => false)));
        tabs = lease.tabs.filter((_, index) => alive[index]);
        if (!emptied.has(lease.leaseId)) {
          emptied.add(lease.leaseId);
          setTimeout(() => void endIfEmpty(lease.leaseId), emptyMs);
        }
      } else emptied.delete(lease.leaseId);
      if (JSON.stringify(tabs) === JSON.stringify(lease.tabs)) continue;
      lease.tabs = tabs;
      changed = true;
    }
    if (!changed) return;
    await persist();
    for (const lease of updatesFor(before, [...leases.values()].map(snapshotOf))) deps.send({ type: "lease.update", lease });
  }

  async function endIfEmpty(leaseId: string) {
    const lease = leases.get(leaseId);
    if (!lease) return;
    const tabs = await chrome.tabs.query({ groupId: lease.tabGroupId }).catch(() => []);
    if (!tabs.length) return end(leaseId, "group_closed", true);
    emptied.delete(leaseId);
    await sync();
  }

  /** One at a time, so two reads can't report out of order. */
  function sync(): Promise<void> {
    return syncing = syncing.then(() => ready).then(syncNow).catch((error) => console.warn("sync failed", (error as Error).message));
  }

  /** Terminal and idempotent, also while opening. `notify` tells the gateway, for what was decided here. */
  async function end(leaseId: string, reason: LeaseEndReason, notify = false) {
    await ready;
    opening.get(leaseId)?.abort();
    deps.cancel(leaseId);
    const lease = leases.get(leaseId);
    if (!lease) return;
    leases.delete(leaseId);
    emptied.delete(leaseId);
    await persist();
    if (notify) deps.send({ type: "lease.ended", leaseId, reason });
    const tabs = lease.tabGroupId < 0 ? [] : await chrome.tabs.query({ groupId: lease.tabGroupId }).catch(() => []);
    const ids = tabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]);
    // Also those listed while the group was held empty.
    for (const tabId of new Set([...ids, ...lease.tabs.map((tab) => tab.tabId)])) await deps.release(tabId);
    // Only what the Bot opened is ever closed; the person's own tabs just leave the group.
    const close = reason === "bot_closed" || reason === "open_failed" ? ids.filter((id) => lease.ownTabs.includes(id)) : [];
    const keep = ids.filter((id) => !close.includes(id));
    if (keep.length) await chrome.tabs.ungroup(keep).catch(() => {});
    for (const tabId of close) await chrome.tabs.remove(tabId).catch(() => {});
  }

  /** Waits for the page to leave about:blank and load. A slow page isn't an error. */
  async function settle(tabId: number, signal?: AbortSignal) {
    const until = Date.now() + openMs;
    while (Date.now() < until && !signal?.aborted) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url && tab.url !== "about:blank" && tab.status === "complete") return;
      await sleep(100);
    }
  }

  function allowed(url: string) {
    const policy = deps.policy();
    if (!policy) throw new Refusal("browser_error", "No address policy yet.");
    if (!checkUrl(url, policy).ok) throw new Refusal("url_blocked");
  }

  /** An address that saves a file, or answers nothing, leaves the tab as it was made. */
  async function assertPage(tabId: number) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.url === "about:blank") throw new Refusal("url_blocked", NO_PAGE_MESSAGE);
  }

  /** While a person holds any of a Bot's groups, it gets no other. */
  function assertNotHeld(bot: Bot) {
    for (const lease of leases.values()) if (lease.control === "human" && sameBot(lease.bot, bot)) throw new Refusal("human_in_control");
  }

  async function open(leaseId: string, bot: Bot, url: string): Promise<LeaseSnapshot> {
    await ready;
    const abort = new AbortController();
    opening.set(leaseId, abort);
    let created: number | undefined;
    const check = () => { if (abort.signal.aborted) throw new Refusal("lease_ended"); };
    try {
      allowed(url);
      assertNotHeld(bot);
      await deps.authorize(bot, url, leaseId);
      check();
      assertNotHeld(bot);
      allowed(url);
      // One window per group: two in one window would hide each other.
      const window = await chrome.windows.create({ url: "about:blank", focused: false });
      const windowId = window.id;
      const tabId = created = window.tabs?.[0]?.id;
      if (windowId === undefined || tabId === undefined) throw new Refusal("browser_error");
      check();
      const tabGroupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      const lease: LeaseRecord = { leaseId, bot, epoch: 1, control: "bot", tabGroupId, tabs: [{ tabId, origin: "null" }], ownTabs: [tabId] };
      check();
      // Nothing is awaited between this and the group being listed: from then on, taking over covers it too.
      assertNotHeld(bot);
      leases.set(leaseId, lease);
      await persist();
      await paint(lease);
      check();
      await chrome.tabs.update(tabId, { url });
      await settle(tabId, abort.signal);
      await assertPage(tabId);
      await sync();
      check();
      return snapshotOf(held(leaseId));
    } catch (error) {
      await end(leaseId, "open_failed");
      // Only the tab made here, which takes its window with it unless the person has put another in.
      if (created !== undefined) await chrome.tabs.remove(created).catch(() => {});
      throw error;
    } finally {
      opening.delete(leaseId);
    }
  }

  async function openTab(leaseId: string, url: string, guard: () => void): Promise<number> {
    await sync();
    const lease = held(leaseId);
    if (lease.tabs.length >= MAX_LEASE_TABS) throw new Refusal("invalid_arguments", "This tab group has as many tabs as allowed.");
    allowed(url);
    const group = await chrome.tabs.query({ groupId: lease.tabGroupId });
    const windowId = group[0]?.windowId;
    if (windowId === undefined) throw new Refusal("lease_ended");
    // It may come to the front only where nothing of the person's is in view.
    const active = (await chrome.tabs.query({ windowId })).every((tab) => tab.groupId === lease.tabGroupId);
    guard();
    const tab = await chrome.tabs.create({ windowId, url: "about:blank", active });
    const tabId = tab.id!;
    // The tab exists from here on: a failure can't say that nothing happened.
    try {
      await chrome.tabs.group({ tabIds: [tabId], groupId: lease.tabGroupId });
      lease.ownTabs.push(tabId);
      await persist();
      await chrome.tabs.update(tabId, { url });
      await settle(tabId);
      await assertPage(tabId);
      await sync();
      return tabId;
    } catch (error) {
      if (!(error instanceof Refusal) || error.code !== "url_blocked") throw new Refusal("ambiguous_outcome");
      await chrome.tabs.remove(tabId).catch(() => {});
      await sync();
      throw error;
    }
  }

  async function closeTab(leaseId: string, tabId: number, guard: () => void) {
    await sync();
    const lease = held(leaseId);
    if (!lease.tabs.some((tab) => tab.tabId === tabId)) throw new Refusal("tab_not_in_lease");
    guard();
    await deps.release(tabId);
    if (lease.ownTabs.includes(tabId)) await chrome.tabs.remove(tabId);
    else await chrome.tabs.ungroup([tabId]);
    await sync();
  }

  /**
   * Control of everything the group's Bot has here changes hands at once. The new epoch is saved before anything else
   * happens, so a command half done is cut off.
   */
  async function setControl(leaseId: string, control: LeaseControl) {
    await ready;
    const bot = leases.get(leaseId)?.bot;
    if (!bot) return;
    const changed = [...leases.values()].filter((lease) => sameBot(lease.bot, bot) && lease.control !== control);
    for (const lease of changed) {
      lease.epoch++;
      lease.control = control;
    }
    if (!changed.length) return;
    await persist();
    for (const lease of changed) {
      deps.cancel(lease.leaseId);
      deps.send({ type: "lease.update", lease: snapshotOf(lease) });
    }
    for (const lease of changed) {
      await paint(lease);
      for (const tab of lease.tabs) await deps.release(tab.tabId);
    }
  }

  /** Works with no connection, and on a group still being opened or asked about. */
  async function stop(leaseId: string) {
    await ready;
    opening.get(leaseId)?.abort();
    deps.cancel(leaseId);
    const lease = leases.get(leaseId);
    if (!lease) return;
    lease.epoch++;
    await persist();
    await end(leaseId, "stopped", true);
  }

  return {
    ready,
    open,
    openTab,
    closeTab,
    end,
    stop,
    setControl,
    sync,
    /** Gives up on the groups still being opened: nobody is waiting for them any more. */
    abortOpening() {
      for (const abort of opening.values()) abort.abort();
    },
    async stopAll() {
      await ready;
      // Invalidate every group and cancel pending opens/questions BEFORE awaiting per-group cleanup,
      // so a stalled tabs.ungroup on group A can never leave group B passing guard/verifyTab.
      for (const abort of opening.values()) abort.abort();
      for (const leaseId of new Set([...leases.keys(), ...opening.keys()])) deps.cancel(leaseId);
      const all = [...leases.values()];
      leases.clear();
      emptied.clear();
      for (const lease of all) lease.epoch++;
      await persist();
      for (const lease of all) deps.send({ type: "lease.ended", leaseId: lease.leaseId, reason: "stopped" });
      await Promise.all(all.map(async (lease) => {
        const tabs = lease.tabGroupId < 0 ? [] : await chrome.tabs.query({ groupId: lease.tabGroupId }).catch(() => []);
        const ids = tabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]);
        for (const tabId of new Set([...ids, ...lease.tabs.map((tab) => tab.tabId)])) await deps.release(tabId);
        if (ids.length) await chrome.tabs.ungroup(ids).catch(() => {});
      }));
    },
    /** A person puts one of their tabs in a Bot's group. Returns where it was, or null if it was in that group already. */
    async addTab(leaseId: string, tabId: number): Promise<{ windowId: number; index: number } | null> {
      await ready;
      const { tabGroupId } = held(leaseId);
      const { groupId, windowId, index } = await chrome.tabs.get(tabId);
      if (groupId === tabGroupId) return null;
      // The group has its own window. A window whose last tab leaves closes, and the side panel with it.
      if ((await chrome.tabs.query({ windowId })).length === 1) await chrome.tabs.create({ windowId, active: false });
      await chrome.tabs.group({ groupId: tabGroupId, tabIds: [tabId] });
      await sync();
      return { windowId, index };
    },
    /** A person takes that tab back. The rest of the group goes on. */
    async returnTab(leaseId: string, tabId: number, to: { windowId: number; index: number }) {
      await ready;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.groupId !== leases.get(leaseId)?.tabGroupId) return;
      await chrome.tabs.ungroup([tabId]);
      await sync();
      // Their window may be gone: then it stays where it is.
      await chrome.tabs.move(tabId, to).then(() => chrome.tabs.update(tabId, { active: true })).catch(() => {});
    },
    /** A tab opened by one the Bot opened is the Bot's too. */
    async opened(tabId: number, openerTabId: number) {
      await ready;
      for (const lease of leases.values()) {
        if (!lease.ownTabs.includes(openerTabId) || lease.ownTabs.includes(tabId)) continue;
        lease.ownTabs.push(tabId);
        await persist();
      }
    },
    /** Chrome gave a tab a new id. */
    async replaced(added: number, removed: number) {
      await ready;
      for (const lease of leases.values()) lease.ownTabs = lease.ownTabs.map((id) => id === removed ? added : id);
      await persist();
      await sync();
    },
    leaseOf: (tabId: number): string | null => [...leases.values()].find((lease) => lease.tabs.some((tab) => tab.tabId === tabId))?.leaseId ?? null,
    bot: (leaseId: string): Bot | null => leases.get(leaseId)?.bot ?? null,
    snapshot(leaseId: string): LeaseSnapshot | null {
      const lease = leases.get(leaseId);
      return lease ? snapshotOf(lease) : null;
    },
    all: (): LeaseSnapshot[] => [...leases.values()].map(snapshotOf),
    /** As of the last `sync`. While a group is empty its tabs are still listed, but none is the Bot's to use. */
    guard(leaseId: string, epoch: number, tabId?: number) {
      const lease = held(leaseId);
      if (lease.control === "human") throw new Refusal("human_in_control");
      if (lease.epoch !== epoch) throw new Refusal("stale_epoch");
      if (tabId !== undefined && (emptied.has(leaseId) || !lease.tabs.some((tab) => tab.tabId === tabId))) throw new Refusal("tab_not_in_lease");
    },
    /** Live group-membership check right before input, so a dragged-out tab stops at once even before listeners run. */
    async verifyTab(leaseId: string, epoch: number, tabId: number) {
      const lease = held(leaseId);
      if (lease.control === "human") throw new Refusal("human_in_control");
      if (lease.epoch !== epoch) throw new Refusal("stale_epoch");
      if (emptied.has(leaseId) || !lease.tabs.some((tab) => tab.tabId === tabId)) throw new Refusal("tab_not_in_lease");
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.groupId !== lease.tabGroupId) {
        void sync();
        throw new Refusal("tab_not_in_lease");
      }
    },
  };
}
export type Leases = ReturnType<typeof createLeases>;
