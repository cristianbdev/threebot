// The Memory tab as the app sees it: a Bot's `memory/MEMORY.md` and the shared memory file,
// whole, as plain text. Saves carry the revision they started from, so they never silently
// replace an edit the Bot made in the meantime.

import type { MemoryScope, MemorySnapshotStats } from "../../../shared/memory-snapshot.mts";

export type { MemoryScope };

/** `snapshot` is what a new session loads of this file; an older gateway doesn't send it. */
export type MemoryFile = { path: string; text: string; revision: string; snapshot?: MemorySnapshotStats };

export type MemoryFiles = { bot: MemoryFile; shared: MemoryFile; tidyPrompt: string };

export type TidyFrequency = "off" | "weekly" | "nightly";
export type TidyResult = { frequency: TidyFrequency; task: { id: string; enabled: boolean; threadId: string | null; schedule: unknown } | null };

export type MemorySaveResult =
  | { ok: true; revision: string }
  | { ok: false; code: "conflict"; message: string; revision: string; text: string };

async function request<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined, cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  // A conflict is an answer the tab handles, not a failure.
  if (!res.ok && res.status !== 409) throw Object.assign(new Error(body?.message ?? body?.error ?? `HTTP ${res.status}`), { body });
  return { status: res.status, body: body as T };
}

export const memoryApi = {
  get: async (slug: string) => (await request<MemoryFiles>(`/api/memory?slug=${encodeURIComponent(slug)}`)).body,
  notes: async (slug: string) => (await request<{ notes: string[] }>(`/api/bots/${encodeURIComponent(slug)}/memory/notes`)).body.notes,
  note: async (slug: string, name: string) => (await request<{ name: string; text: string }>(`/api/bots/${encodeURIComponent(slug)}/memory/notes/${encodeURIComponent(name)}`)).body.text,
  save: async (input: { slug: string; scope: MemoryScope; text: string; expectedRevision: string }) =>
    (await request<MemorySaveResult>("/api/memory", { method: "PUT", body: JSON.stringify(input) })).body,
  tidy: async (slug: string, frequency: TidyFrequency) => {
    const result = await request<TidyResult & { error?: string }>("/api/memory/tidy", { method: "POST", body: JSON.stringify({ slug, frequency }) });
    if (result.status !== 200) throw new Error(result.body?.error ?? "Couldn't change the tidy schedule");
    return result.body;
  },
};
