import clsx from "clsx";
import { useT } from "../i18n";
import { appConnectLink } from "../lib/mobileLink";

/**
 * On an Android phone's browser, such as after scanning the code with its camera: a way into the Threebot app.
 * The app shows the address and asks before it connects. Nothing anywhere else.
 */
export function OpenInApp({ className }: { className?: string }) {
  const t = useT();
  const standalone = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
  const link = standalone ? null : appConnectLink(navigator.userAgent, location.origin);
  return link && <a href={link} className={clsx("text-center text-[13.5px] text-accent underline-offset-2 hover:underline", className)}>{t("settings.mobile.openInApp")}</a>;
}
