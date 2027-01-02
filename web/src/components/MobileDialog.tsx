import { useEffect, useState } from "react";
import { api, type AccessState } from "../lib/api";
import { mobileLink, type MobileLink } from "../lib/mobileLink";
import { isAndroidWebView } from "../lib/nativeShare";
import { OTHER_DOCS, REMOTE_DOCS, type HelpTopicId } from "../lib/remoteSetup";
import { openDialog, useApp } from "../store";
import { HelpTip } from "./HelpTip";
import { QrCode } from "./QrCode";
import { Address } from "./RemoteAccessPane";
import { Modal, Pill, Spinner } from "./ui";
import { useT } from "../i18n";

/** Opens Settings › Remote access in place of this dialog. */
function openRemoteAccess() {
  useApp.setState({ settingsPane: "access" });
  openDialog("settings");
}

function Steps({ items }: { items: string[] }) {
  return <ol className="space-y-2">
    {items.map((text, index) => <li key={index} className="flex items-start gap-2.5 text-[13px] leading-5">
      <span aria-hidden="true" className="mt-0.5 grid size-[18px] shrink-0 place-items-center rounded-full bg-hover text-[11px] text-muted">{index + 1}</span>
      <span className="min-w-0">{text}</span>
    </li>)}
  </ol>;
}

/** What this popup is for, where its values come from, what happens next and what to do if it fails. */
function Guidance({ items }: { items: [string, React.ReactNode][] }) {
  return <dl className="mobile-guidance mt-4 space-y-1.5 rounded-xl bg-hover/60 p-3 text-[12.5px] leading-5">
    {items.map(([term, text]) => <div key={term}><dt className="inline font-medium">{term} </dt><dd className="inline text-muted">{text}</dd></div>)}
  </dl>;
}

function GuideLink({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">{children}</a>;
}

function Option({ title, badge, text, items, topic }: { title: string; badge?: string; text: string; items: string[]; topic?: HelpTopicId }) {
  return <div className="rounded-xl border border-line p-3.5">
    <div className="flex items-center gap-2">
      <span className="inline-flex items-center text-[14px] font-medium">{title}{topic && <HelpTip topic={topic} />}</span>
      {badge && <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{badge}</span>}
    </div>
    <p className="mt-1 text-[12.5px] leading-5 text-muted">{text}</p>
    <div className="mt-3"><Steps items={items} /></div>
  </div>;
}

/** Every stable release carries the signed Android app under this name, so the link never changes. */
const ANDROID_APK = "https://github.com/swk-tools/threebot/releases/latest/download/Threebot.apk";

/** The Android app as another way in, with what it can't do yet. Left out inside that app. */
function AndroidApp() {
  const t = useT();
  if (isAndroidWebView(navigator.userAgent)) return null;
  return <p className="mt-4 text-[12.5px] leading-5 text-muted">
    <span className="font-medium text-fg">{t("settings.mobile.androidApp")}</span> {t("settings.mobile.androidAppDesc")}{" "}
    <GuideLink href={ANDROID_APK}>{t("settings.mobile.androidAppDownload")}</GuideLink> · <GuideLink href={OTHER_DOCS.androidApp}>{t("settings.mobile.androidAppGuide")}</GuideLink>
  </p>;
}

function LinkView({ link }: { link: MobileLink }) {
  const t = useT();
  if (link.kind === "none") return <>
    <div className="min-h-0 overflow-y-auto p-4">
      <p className="text-[13px] leading-5 text-muted">{t("settings.mobile.noLinkIntro")}</p>
      <div className="mt-3 space-y-3">
        <Option title="Tailscale" topic="tailscale" badge={t("common.recommended")} text={t("settings.mobile.tailscaleOptionDesc")}
          items={[t("settings.mobile.tailscaleStepInstall"), t("settings.mobile.tailscaleStepHttps"), t("settings.mobile.tailscaleStepEnable")]} />
        <Option title={t("settings.remoteAccess.cloudflareLinkTitle")} topic="cloudflareLink" text={t("settings.mobile.cloudflareOptionDesc")}
          items={[t("settings.mobile.cloudflareStepPassword"), t("settings.mobile.cloudflareStepEnable")]} />
      </div>
      <Guidance items={[
        [t("settings.mobile.guideWhere"), t("settings.mobile.guideWhereDesc")],
        [t("settings.mobile.guideNext"), t("settings.mobile.guideNextDesc")],
        [t("settings.mobile.guideIfFails"), <>{t("settings.mobile.guideIfFailsBefore")} <GuideLink href={REMOTE_DOCS.phone}>{t("settings.mobile.stepByStepGuide")}</GuideLink> {t("settings.mobile.guideIfFailsAfter")}</>],
      ]} />
      <AndroidApp />
    </div>
    <div className="shrink-0 border-t border-line p-3">
      <Pill className="h-10 w-full" onClick={openRemoteAccess}>{t("settings.mobile.openRemoteAccess")}</Pill>
    </div>
  </>;
  return <div className="min-h-0 overflow-y-auto p-4">
    <p className="mb-4 text-[13px] leading-5 text-muted">{t("settings.mobile.scanPrompt")}</p>
    <div className="flex flex-col items-center gap-2"><QrCode url={link.url} className="size-[184px]" /><Address url={link.url} /></div>
    {link.kind === "tailscale" ? <>
      <div className="mt-4"><Steps items={[t("settings.mobile.tailscaleQrStepInstall"), t("settings.mobile.qrStepScan"), t("settings.mobile.qrStepAddHome")]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">{t("settings.mobile.tailscalePrivateNote")}</p>
      <p className="mt-2 text-[12.5px] text-muted">{t("settings.mobile.tailscaleCantUse")} <button type="button" onClick={openRemoteAccess} className="text-accent underline-offset-2 hover:underline">{t("settings.mobile.useCloudflareInstead")}</button></p>
      <Guidance items={[
        [t("settings.mobile.guideWhatIs"), <>{t("settings.mobile.tailscaleWhatIsBefore")}<HelpTip topic="tailscale" />{t("settings.mobile.tailscaleWhatIsAfter")}</>],
        [t("settings.mobile.guideIfNotOpen"), <>{t("settings.mobile.tailscaleIfNotOpenBefore")} <GuideLink href={REMOTE_DOCS.troubleshooting}>{t("settings.mobile.troubleshooting")}</GuideLink>{t("settings.mobile.sentenceEnd")}</>],
      ]} />
    </> : <>
      <div className="mt-4"><Steps items={[t("settings.mobile.cloudflareQrStepScan"), t("settings.mobile.qrStepAddHomeShort")]} /></div>
      <p className="mt-4 text-[12.5px] leading-5 text-muted">{t("settings.mobile.cloudflarePublicNote")}</p>
      <Guidance items={[
        [t("settings.mobile.guideWhatIs"), <>{t("settings.mobile.cloudflareWhatIsBefore")}<HelpTip topic="cloudflareLink" />{t("settings.mobile.cloudflareWhatIsAfter")}</>],
        [t("settings.mobile.guideIfNotOpen"), <>{t("settings.mobile.cloudflareIfNotOpenBefore")} <GuideLink href={REMOTE_DOCS.troubleshooting}>{t("settings.mobile.troubleshooting")}</GuideLink>{t("settings.mobile.sentenceEnd")}</>],
      ]} />
    </>}
    <AndroidApp />
  </div>;
}

/** Account menu → "Get Threebot for mobile": a QR code that opens Threebot on the phone. */
export function MobileDialog() {
  const t = useT();
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const load = async () => {
    try { setState(await api.access()); setError(""); }
    catch (e) { setError(e instanceof Error ? e.message : t("common.error")); }
  };
  useEffect(() => { void load(); }, []);

  return <Modal title={t("nav.getMobileApp")} onClose={() => openDialog(null)} className="w-[420px] max-w-full">
    {!state
      ? <div className="min-h-0 overflow-y-auto p-4">
        {error
          ? <div className="flex flex-col items-center gap-3 py-6 text-center">
            <p role="alert" className="text-[13px] text-danger">{error}</p>
            <Pill onClick={() => void load()}>{t("common.retry")}</Pill>
          </div>
          : <div role="status" className="grid h-24 place-items-center"><Spinner size={18} /></div>}
      </div>
      : state.localOnly
        ? <div className="min-h-0 overflow-y-auto p-4"><p className="text-[13px] leading-5 text-muted">{t("settings.mobile.localOnlyNote")}</p></div>
        : <LinkView link={mobileLink(state)} />}
  </Modal>;
}
