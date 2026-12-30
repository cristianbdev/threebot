// What a provider needs in T3 Code before its sign-in can work: to be turned on, and to have its
// command-line app installed. T3 Code does both on its own machine, and only when someone clicks.
import { t3 } from "./t3";
import { isRecord, watchProviderData } from "./providerData";
import { applyServerConfig, useApp } from "../store";
import type { Provider } from "./types";

/** T3's `ProviderInstallState`, the parts shown here. */
export type ProviderInstallState = {
  operationId: string | null;
  phase: "idle" | "downloading" | "extracting" | "verifying" | "succeeded" | "failed" | "cancelled";
  downloadedBytes: number;
  totalBytes: number | null;
  message: string | null;
};
export const isInstalling = (state: ProviderInstallState | null) =>
  state?.phase === "downloading" || state?.phase === "extracting" || state?.phase === "verifying";

/** T3's placeholder until its first check of a provider ends: it reads as not installed, but nothing is known. */
const isPending = (provider: Provider) => provider.installed === false && provider.status === "warning" && provider.auth?.status === "unknown";
/** The provider is on, and T3 Code didn't find its app. */
export const appMissing = (provider: Provider) => provider.enabled && provider.installed === false && !isPending(provider);

/** What stands before this provider's sign-in and can be done from here. A T3 Code that doesn't say gets null. */
export function providerNeed(provider: Provider | undefined): "turn-on" | "checking" | "install" | null {
  // "unavailable": T3 can't run this account (a locked secret, a policy) and reports it as off. Turning it on won't help.
  if (!provider || provider.availability === "unavailable") return null;
  if (!provider.enabled) return "turn-on";
  if (provider.setup?.canInstall !== true) return null;
  return isPending(provider) ? "checking" : appMissing(provider) ? "install" : null;
}

export const storedProvider = (instanceId?: string) => useApp.getState().allProviders.find((provider) => provider.instanceId === instanceId);

/** Follow T3's live provider records until this one passes, or time runs out. */
function waitForProvider(instanceId: string, passes: (provider: Provider) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let finished = false;
    let stop = () => {};
    const finish = (passed: boolean) => { finished = true; clearTimeout(timer); stop(); resolve(passed); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    stop = watchProviderData((data) => {
      if (finished) return;
      applyServerConfig(data);
      const provider = storedProvider(instanceId);
      if (provider && passes(provider)) finish(true);
    }, () => {});
    // The first answer can come at once, before `stop` was set.
    if (finished) stop();
  });
}

/**
 * Turn a provider on, as T3's own switch does: its saved entry goes back whole with only `enabled` changed.
 * Stored secrets arrive blanked and marked, and T3 keeps the real ones. Answers whether T3 then has it on.
 */
export async function turnOnProvider({ instanceId, driver }: Provider, timeoutMs = 15_000): Promise<boolean> {
  const settings = await t3.call<unknown>("server.getSettings", {}, { timeoutMs });
  // Without the saved entries, writing one could drop what the user set there.
  if (!isRecord(settings) || !isRecord(settings.providerInstances)) return false;
  const saved = settings.providerInstances[instanceId];
  const instance = isRecord(saved) ? saved : { driver };
  // Older settings can also say `enabled: false` inside `config`, which would keep it off.
  const config = isRecord(instance.config) && instance.config.enabled === false ? { config: { ...instance.config, enabled: true } } : {};
  await t3.call("server.updateSettings", {
    patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance: { ...instance, enabled: true, ...config } },
  }, { timeoutMs });
  return waitForProvider(instanceId, (provider) => provider.enabled, timeoutMs);
}

export const startProviderInstall = (instanceId: string) =>
  t3.call<ProviderInstallState>("provider.install.start", { instanceId }, { timeoutMs: 30_000 });
export const cancelProviderInstall = (instanceId: string, operationId: string) =>
  t3.call<ProviderInstallState>("provider.install.cancel", { instanceId, operationId }, { timeoutMs: 15_000 });

/** T3's live install state, opening with the current one, so a reload or a second device shows a running install too. */
export function watchProviderInstall(instanceId: string, onState: (state: ProviderInstallState) => void): () => void {
  let stream: ReturnType<typeof t3.stream> | undefined;
  let stopped = false;
  const start = () => {
    stream?.cancel();
    // A cancelled stream can still deliver what was already on its way.
    stream = t3.stream("provider.install.subscribe", { instanceId }, (state) => { if (!stopped) onState(state); });
  };
  const stopReconnect = t3.onReconnect(start);
  start();
  return () => { stopped = true; stopReconnect(); stream?.cancel(); };
}
