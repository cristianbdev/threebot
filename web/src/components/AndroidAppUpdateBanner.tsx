import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useT } from "../i18n";
import type { SystemInfo } from "../lib/api";
import { androidAppNoticeSnoozed, needsAndroidAppNotice, snoozeAndroidAppNotice } from "../lib/androidAppUpdate";
import { watchSystem } from "./updates";

/** Inside an Android app too old to look for updates itself: links the newer APK, which opens in the phone's browser. */
export function AndroidAppUpdateBanner() {
  const t = useT();
  const [app, setApp] = useState<SystemInfo["androidApp"]>(null);
  const [snoozed, setSnoozed] = useState(androidAppNoticeSnoozed);
  useEffect(() => watchSystem((info) => setApp(info.androidApp)), []);

  if (snoozed || !app || !needsAndroidAppNotice(navigator.userAgent, app.version)) return null;
  const text = t("settings.updates.androidAppBanner", { version: app.version });
  return (
    <div role="status" className="stale-update-banner flex min-h-11 w-full shrink-0 items-center gap-2 border-b border-line bg-sidebar px-3 py-1.5 text-[13px] leading-4 text-fg">
      <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
      <a
        href={app.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-7 shrink-0 items-center rounded-full bg-pill px-3 text-[12px] font-medium whitespace-nowrap text-pill-fg transition-opacity hover:opacity-90"
      >
        {t("settings.updates.androidAppDownload")}
      </a>
      <button
        type="button"
        onClick={() => { snoozeAndroidAppNotice(); setSnoozed(true); }}
        aria-label={t("common.dismiss")}
        title={t("common.dismiss")}
        className="grid size-7 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
