import { releasesBehind } from "./staleUpdate.ts";

/**
 * The first Android beta is the only version that never looks for updates, so its page has to say it.
 * Later ones ask GitHub themselves and show their own bar (mobile/android, UpdateNotice.java).
 */
const LAST_WITHOUT_OWN_NOTICE = "0.1.71";
const SNOOZED_KEY = "threebot.androidAppUpdateSnoozed";
/** As long as the app's own "Not now" (Update.java). */
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether the page runs in an Android app that is older than `available` and can't say so itself. */
export function needsAndroidAppNotice(userAgent: string, available: string | undefined): boolean {
  const installed = /\bThreebotAndroid\/(\d+\.\d+\.\d+)(?![\w.-])/.exec(userAgent)?.[1];
  return Boolean(installed) && releasesBehind(LAST_WITHOUT_OWN_NOTICE, installed) === 0 && releasesBehind(installed, available) > 0;
}

export function androidAppNoticeSnoozed(now = Date.now()): boolean {
  try {
    const until = Number(localStorage.getItem(SNOOZED_KEY));
    // A clock that was moved back can't hide it for longer.
    return now < until && until - now <= SNOOZE_MS;
  } catch { return false; }
}

export function snoozeAndroidAppNotice(now = Date.now()): void {
  try { localStorage.setItem(SNOOZED_KEY, String(now + SNOOZE_MS)); } catch { /* Storage may be unavailable: it shows again next time. */ }
}
