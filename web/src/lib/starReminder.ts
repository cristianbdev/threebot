// The one-time "Star Threebot on GitHub" reminder: shown only once Threebot has proven useful (three
// finished Bot turns, or a routine of the user's own; see valueSignals), and never again once Star or ×
// is clicked. The choice is saved in the gateway's settings (so every device knows), and
// in this browser too, so a failed save still keeps it away here.
import type { Bot, Settings, ThreadPreview, ThreadShell } from "./types";
import { completedReplies } from "./valueSignals";

export const STAR_URL = "https://github.com/swk-tools/threebot";
export const STAR_DISMISSED_KEY = "bot.starReminder.dismissed";

/**
 * Real usage: some Bot's conversation has finished a turn, and its roster line (the gateway's preview of
 * the latest message) is the Bot's reply. A fresh Bot, or one whose first turn is still running, isn't.
 */
export function hasCompletedReply(bots: Record<string, Bot>, threads: Record<string, ThreadShell>, previews: Record<string, ThreadPreview>): boolean {
  return Object.keys(completedReplies(bots, threads, previews)).length > 0;
}

export function dismissedHere(): boolean {
  try { return localStorage.getItem(STAR_DISMISSED_KEY) === "1"; } catch { return false; }
}

export function rememberDismissedHere() {
  try { localStorage.setItem(STAR_DISMISSED_KEY, "1"); } catch { /* Storage may be unavailable; the gateway keeps it. */ }
}

/**
 * Whether to offer it now: `valued` is enough real use (see starValueReached). Unknown settings (still
 * loading) count as dismissed, so it never flashes.
 */
export function starReminderDue(settings: Pick<Settings, "starReminderDismissed"> | null, valued: boolean, dismissedLocally: boolean): boolean {
  return Boolean(settings) && !settings!.starReminderDismissed && !dismissedLocally && valued;
}
