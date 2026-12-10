import { useEffect, useState } from "react";
import clsx from "clsx";
import { Star, X } from "lucide-react";
import { saveSettings, useApp } from "../store";
import { api } from "../lib/api";
import { STAR_URL, dismissedHere, rememberDismissedHere, starReminderDue } from "../lib/starReminder";
import { useStarValueReached } from "../lib/valueSignals";

/**
 * A quiet one-time card at the foot of the Bot list, shown only after real value: three finished Bot turns
 * or a routine of the user's own, never on a cold boot. Star (which opens
 * GitHub in a new tab, or the system browser in the installed app) and × both put it away for good.
 */
export function StarReminder({ large = false }: { large?: boolean }) {
  const settings = useApp((s) => s.settings);
  const valued = useStarValueReached();
  const [dismissed, setDismissed] = useState(dismissedHere);
  // The app may have painted from this device's saved copy: ask the gateway before offering it, in case
  // another device already dismissed it.
  const [confirmed, setConfirmed] = useState(false);
  const due = starReminderDue(settings, valued, dismissed);
  useEffect(() => {
    if (!due || confirmed) return;
    let live = true;
    api.settings().then((fresh) => {
      if (!live) return;
      if (fresh.starReminderDismissed) { rememberDismissedHere(); setDismissed(true); }
      else setConfirmed(true);
    }).catch(() => { /* Offer it another time. */ });
    return () => { live = false; };
  }, [due, confirmed]);
  // Once offered it stays for this session, even while the next turn runs and "completed" clears.
  if (dismissed || settings?.starReminderDismissed || !confirmed) return null;
  const dismiss = () => {
    setDismissed(true);
    rememberDismissedHere();
    void saveSettings({ starReminderDismissed: true }).catch(() => { /* This browser remembers it anyway. */ });
  };
  return (
    <div className={clsx("star-reminder mb-2 flex shrink-0 items-center gap-2 rounded-xl border border-line bg-elevated/60 py-1.5 ps-3 pe-1", large ? "mx-4" : "mx-2")} role="note" aria-label="Star Threebot on GitHub">
      <p className="min-w-0 flex-1 truncate text-[12.5px] text-muted">Enjoying Threebot?</p>
      <a href={STAR_URL} target="_blank" rel="noopener noreferrer" onClick={dismiss} aria-label="Star Threebot on GitHub" title="Star Threebot on GitHub"
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-pill-soft px-2.5 text-[12.5px] font-medium text-fg hover:bg-active">
        <Star size={13} aria-hidden="true" />Star
      </a>
      <button type="button" onClick={dismiss} aria-label="Dismiss" title="Don't show again"
        className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
