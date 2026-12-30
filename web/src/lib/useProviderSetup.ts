// The step before a provider's sign-in: turn it on, or install its app. One hook for every card that
// offers sign-in, so the wizard and Settings say and do the same thing.
import { useEffect, useRef, useState } from "react";
import { PROVIDER_CLIS } from "../../../shared/provider-cli.mts";
import { refreshProviders } from "../store";
import { useT } from "../i18n";
import { cancelProviderInstall, isInstalling, providerNeed, startProviderInstall, storedProvider, turnOnProvider, watchProviderInstall, type ProviderInstallState } from "./providerApp";
import type { Provider } from "./types";

export type ProviderSetup = {
  /** What it says about the provider now. */
  note: string;
  /** Something is happening: show progress, not the button. */
  busy: boolean;
  error: string | null;
  action: { label: string; run: () => void } | null;
  cancel: (() => void) | null;
};

/** The setup step `provider` still needs, or null; and whether its app was installed while this was open. */
export function useProviderSetup(provider: Provider | undefined, name: string): { setup: ProviderSetup | null; installed: string | null } {
  const t = useT();
  const need = providerNeed(provider);
  const instanceId = provider?.instanceId;
  const cli = provider && Object.hasOwn(PROVIDER_CLIS, provider.driver) ? PROVIDER_CLIS[provider.driver] : undefined;
  const app = cli?.app ?? name;
  const [working, setWorking] = useState(false);
  // An error belongs to the step it happened in: the next step's button does something else.
  const [failed, setFailed] = useState<{ need: typeof need; message: string } | null>(null);
  const error = failed?.need === need ? failed.message : null;
  const [install, setInstall] = useState<ProviderInstallState | null>(null);
  /** The install clicked here, or seen running here. */
  const followed = useRef<string | null>(null);
  /** The last install update, so the same one sent again after a reconnect isn't taken for news. */
  const seen = useRef("");

  useEffect(() => { setInstall(null); setFailed(null); followed.current = null; seen.current = ""; }, [instanceId]);
  useEffect(() => {
    if (need !== "install" || !instanceId) return;
    return watchProviderInstall(instanceId, (state) => {
      if (isInstalling(state)) followed.current = state.operationId;
      // T3's own word on an install outranks a call that got no answer.
      const update = `${state.operationId}:${state.phase}`;
      if (state.operationId && update !== seen.current) setFailed(null);
      seen.current = update;
      setInstall(state);
    });
  }, [need, instanceId]);

  // T3 looks at the provider again when an install ends. Ask for that answer: this page may not be listening.
  const done = install?.phase === "succeeded" && install.operationId === followed.current ? install.operationId : null;
  const checked = useRef<string | null>(null);
  useEffect(() => {
    if (!done || need !== "install" || checked.current === done) return;
    checked.current = done;
    setWorking(true);
    void refreshProviders().finally(() => {
      setWorking(false);
      if (providerNeed(storedProvider(instanceId)) === "install") setFailed({ need, message: t("providers.connect.installFailed", { app }) });
    });
  }, [done, need, instanceId, app, t]);

  const attempt = async (work: () => Promise<boolean>, message: string) => {
    setWorking(true);
    setFailed(null);
    try { if (!await work()) setFailed({ need, message }); }
    catch (cause) { setFailed({ need, message: cause instanceof Error && cause.message ? cause.message : message }); }
    finally { setWorking(false); }
  };

  if (!provider || !need) return { setup: null, installed: done ? app : null };
  if (need === "turn-on") {
    return { installed: null, setup: {
      note: t("providers.connect.off", { provider: name }), busy: working, error, cancel: null,
      action: { label: t("common.turnOn"), run: () => void attempt(() => turnOnProvider(provider), t("providers.connect.turnOnFailed", { provider: name })) },
    } };
  }
  if (need === "checking") return { installed: null, setup: { note: t("common.checking"), busy: true, error: null, action: null, cancel: null } };

  const running = isInstalling(install);
  const percent = install?.phase === "downloading" && install.totalBytes ? Math.min(100, Math.round(install.downloadedBytes / install.totalBytes * 100)) : null;
  const missing = t("providers.connect.missing", { app });
  const failure = error ?? (install?.phase === "failed" ? install.message || t("providers.connect.installFailed", { app }) : null);
  const operationId = running ? install?.operationId : null;
  return { installed: null, setup: {
    note: running ? `${t("providers.connect.installing", { app })}${percent === null ? "" : ` ${percent}%`}`
      : working ? t("common.checking")
        : cli ? `${missing} ${t("providers.connect.installWith", { vendor: cli.vendor })}` : missing,
    busy: running || working,
    error: running || working ? null : failure,
    action: { label: failure ? t("common.tryAgain") : t("providers.connect.install", { app }), run: () => void attempt(async () => {
      const started = await startProviderInstall(provider.instanceId);
      followed.current = started.operationId;
      // The live updates may already be past this answer.
      setInstall((current) => current?.operationId === started.operationId ? current : started);
      return true;
    }, t("providers.connect.installFailed", { app })) },
    cancel: operationId ? () => void cancelProviderInstall(provider.instanceId, operationId).catch(() => {}) : null,
  } };
}
