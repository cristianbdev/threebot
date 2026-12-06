import type { Bot } from "./types";

/** Bots this device shared to, most recent first. Kept per browser, like the selected Bot. */
export const SHARE_RECENT_KEY = "threebot.share.recent";
export const SHARE_RECENT_LIMIT = 3;

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "getItem" | "setItem">;

export function readShareRecipients(storage: ReadStorage = localStorage): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(SHARE_RECENT_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))].slice(0, SHARE_RECENT_LIMIT);
  } catch {
    return [];
  }
}

/** Remember a successful handoff. A failure never moves a Bot up the list. */
export function rememberShareRecipient(slug: string, storage: WriteStorage = localStorage): string[] {
  const next = [slug, ...readShareRecipients(storage).filter((item) => item !== slug)].slice(0, SHARE_RECENT_LIMIT);
  try {
    storage.setItem(SHARE_RECENT_KEY, JSON.stringify(next));
  } catch { /* Quota/private-mode failures must not cost the send that just worked. */ }
  return next;
}

type RecentThread = { lastVisitedAt?: string | null; updatedAt?: string | null };

/**
 * Up to three shortcuts: the Bots shared to last, then the Bots used last on this device. The
 * full roster stays below them, so this is a shortcut and never the only way to pick a Bot.
 */
export function recentShareBots({ bots, threads, recipients }: {
  bots: Record<string, Bot>;
  threads: Record<string, RecentThread>;
  recipients: string[];
}): Bot[] {
  const available = Object.values(bots).filter((bot) => !bot.hidden);
  const bySlug = new Map(available.map((bot) => [bot.slug, bot]));
  const chosen: Bot[] = [];
  for (const slug of recipients) {
    const bot = bySlug.get(slug);
    if (bot && !chosen.includes(bot)) chosen.push(bot);
  }
  const recency = (bot: Bot) => {
    const thread = bot.mainThreadId ? threads[bot.mainThreadId] : undefined;
    return Date.parse(thread?.lastVisitedAt ?? thread?.updatedAt ?? bot.updatedAt ?? bot.createdAt ?? "") || 0;
  };
  const rest = available
    .filter((bot) => !chosen.includes(bot))
    .sort((a, b) => recency(b) - recency(a) || a.name.localeCompare(b.name));
  for (const bot of rest) {
    if (chosen.length >= SHARE_RECENT_LIMIT) break;
    chosen.push(bot);
  }
  return chosen.slice(0, SHARE_RECENT_LIMIT);
}
