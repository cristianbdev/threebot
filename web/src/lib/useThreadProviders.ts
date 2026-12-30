import { useEffect, useState } from "react";
import { useApp } from "../store";
import type { Provider } from "./types";
import { workspaceEnvironment } from "./workspaceTransport";

const NONE: Provider[] = [];

/**
 * The providers of the machine a thread runs on. A linked machine's are read only while `watch` is on, and
 * `loading` is true until they arrive or fail. The reader loads on first use, so the composer stays out of
 * the model picker's code.
 */
export function useThreadProviders(threadId: string | null | undefined, watch: boolean): { providers: Provider[]; loading: boolean } {
  const ready = useApp((s) => s.providers);
  const all = useApp((s) => s.allProviders);
  const environmentId = threadId ? workspaceEnvironment(threadId) : undefined;
  const linked = useApp((s) => environmentId !== undefined && !s.machines?.some((machine) => machine.local && machine.environmentId === environmentId));
  const [read, setRead] = useState<{ environmentId: string; providers: Provider[] } | null>(null);

  useEffect(() => {
    if (!watch || !linked || !threadId || environmentId === undefined) return;
    // A new read may answer where the last one failed.
    setRead((current) => current?.providers === NONE ? null : current);
    let stop = () => {};
    let active = true;
    // A failed read ends the wait. What an earlier read returned still stands.
    const failed = () => {
      if (active) setRead((current) => current?.environmentId === environmentId ? current : { environmentId, providers: NONE });
    };
    void import("./providerData").then(({ isRecord, watchProviderDataForScope }) => {
      if (!active) return;
      stop = watchProviderDataForScope((value) => {
        if (active && isRecord(value) && Array.isArray(value.providers)) setRead({ environmentId, providers: value.providers.filter(isRecord) as unknown as Provider[] });
      }, failed, { threadId });
    }).catch(failed);
    return () => { active = false; stop(); };
  }, [watch, linked, threadId, environmentId]);

  if (!linked) return { providers: all.length ? all : ready, loading: false };
  const current = read?.environmentId === environmentId ? read : null;
  return { providers: current?.providers ?? NONE, loading: current === null };
}
