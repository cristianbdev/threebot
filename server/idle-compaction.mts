// Compacts a Bot's long conversation once it has been idle for a while.
//
// A Bot is one T3 thread that never ends, and every model call sends all of it again. While the provider
// still has it cached that is cheap. Once the cache lapses, the next message pays for the whole conversation
// at full price, and every later call keeps carrying it. So shortly before the cache lapses this sends
// T3's own `/compact`: the model sums the conversation up while reading it is still cheap, and the next
// message starts from the summary.
//
// T3 Code can do the same for Claude, but only as an opt-in for every thread on the machine, and for no other
// provider. This covers Bots' main conversations, on every provider whose `/compact` T3 knows. It follows
// T3's Settings → "Compact idle threads": "Never" turns it off. A conversation is compacted at most once
// per idle spell, never below T3's own threshold and never while something is pending.

/** T3 Code's own threshold: below it, reading the conversation again costs little. */
export const COMPACT_FROM_TOKENS = 200_000;
/** For a provider that doesn't say when its cache ends: nobody is mid-conversation any more, and the cache mostly still holds. */
export const COMPACT_AFTER_IDLE_MS = 25 * 60_000;
/** How long before a known cache end it starts, so the compaction itself still reads from the cache. */
const LEAD_MS = 3 * 60_000;
/** How long after that it is too late (the gateway was off, say): the cache is gone and the next message may never come. */
const LATE_MS = 10 * 60_000;
/** No cache lasts longer than this, so after it a conversation isn't even read. */
const LONGEST_IDLE_MS = 65 * 60_000;
/** The providers whose `/compact` T3 Code runs. Only Claude Code says when its cache ends. */
const DRIVERS = new Set(["claudeAgent", "codex", "antigravity"]);

type Model = { instanceId?: string; model?: string } | null;
type Run = { id: string; ordinal: number; status: string; startedAt?: string | null; completedAt?: string | null; userMessageId?: string | null; providerThreadId?: string | null; modelSelection?: Model; freshContext?: boolean };
/** The parts of T3's `orchestration.getThreadProjection` result read here. */
export type IdleProjection = {
  thread?: { archivedAt?: string | null; settledAt?: string | null; settledOverride?: string | null; snoozedUntil?: string | null; activeProviderThreadId?: string | null; modelSelection?: Model } | null;
  runs?: Run[] | null;
  messages?: { id?: string; text?: unknown; scheduledTaskId?: string | null }[] | null;
  providerThreads?: { id: string; firstRunOrdinal?: number | null; driver?: string; providerInstanceId?: string; contextUsage?: { usedTokens?: number } | null; pendingBackgroundTasks?: unknown[] | null }[] | null;
  providerTurns?: { providerThreadId?: string | null; tokenUsage?: { usedTokens?: number; promptCacheExpiresAt?: string | null; updatedAt?: string } | null }[] | null;
  runtimeRequests?: { status?: string }[] | null;
  contextTransfers?: { type?: string; status?: string }[] | null;
  turnItems?: { runId?: string | null; type?: string; status?: string; origin?: string }[] | null;
};
export type Due = { runId: string; instanceId: string; driver: string; from: number; until: number };

/** When an idle conversation should be compacted, or null when it shouldn't be. */
export function idleCompactionDue({ thread, runs, messages, providerThreads, providerTurns, runtimeRequests, contextTransfers, turnItems }: IdleProjection, now: number): Due | null {
  if (!thread || thread.archivedAt || thread.settledAt || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now) return null;
  // A queued message that was taken back leaves a cancelled run that never started.
  const run = (runs ?? []).filter(({ status, startedAt }) => status !== "cancelled" || startedAt).sort((a, b) => b.ordinal - a.ordinal)[0];
  const ended = Date.parse(run?.completedAt ?? "");
  if (!run || run.status !== "completed" || !Number.isFinite(ended)) return null;
  const message = (messages ?? []).find(({ id }) => id === run.userMessageId);
  // Never compact a compaction, whoever asked for it.
  if (typeof message?.text !== "string" || message.text.trim().toLowerCase() === "/compact") return null;
  if ((runtimeRequests ?? []).some(({ status }) => status === "pending")) return null;
  // What a side chat hands back goes with the next message a person sends, not with a `/compact`.
  if ((contextTransfers ?? []).some(({ type, status }) => type === "merge_back" && status === "pending")) return null;
  const session = (providerThreads ?? []).find(({ id }) => id === thread.activeProviderThreadId);
  if (!session?.driver || !session.providerInstanceId || !DRIVERS.has(session.driver)) return null;
  // `/compact` goes to the model chosen now. After a switch that is another conversation, or a cold cache.
  if (run.providerThreadId !== session.id || thread.modelSelection?.instanceId !== session.providerInstanceId || run.modelSelection?.model !== thread.modelSelection?.model) return null;
  // A routine that starts fresh in this chat has a session of its own, and the next message goes back to the chat's.
  const opener = (runs ?? []).find(({ ordinal }) => ordinal === session.firstRunOrdinal);
  if (opener?.freshContext && (messages ?? []).some(({ id, scheduledTaskId }) => id === opener.userMessageId && scheduledTaskId)) return null;
  // Work the turn left running wakes the Bot by itself. Delegated threads report in a message of their own.
  if (session.pendingBackgroundTasks?.length || (turnItems ?? []).some(({ runId, type, status, origin }) =>
    runId === run.id && !(type === "subagent" && origin === "app_owned") && ["pending", "running", "waiting"].includes(status ?? ""))) return null;
  const usage = (providerTurns ?? []).flatMap(({ providerThreadId, tokenUsage }) => providerThreadId === session.id && tokenUsage ? [tokenUsage] : [])
    .sort((a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""))[0];
  if ((usage?.usedTokens ?? session.contextUsage?.usedTokens ?? 0) < COMPACT_FROM_TOKENS) return null;
  const due = { runId: run.id, instanceId: session.providerInstanceId, driver: session.driver };
  if (session.driver !== "claudeAgent") return { ...due, from: ended + COMPACT_AFTER_IDLE_MS, until: ended + COMPACT_AFTER_IDLE_MS + LATE_MS };
  const expires = Date.parse(usage?.promptCacheExpiresAt ?? "");
  return Number.isFinite(expires) ? { ...due, from: expires - LEAD_MS, until: expires } : null;
}

/** Whether T3's "Compact idle threads" allows it. Off as well on a T3 Code without that setting. */
export function idleCompactionAllowed(settings: Record<string, any> | null, instanceId: string): boolean {
  if (!settings || !("idleCompaction" in settings || "compactIdleThreads" in settings)) return false;
  const own = settings.providerInstances?.[instanceId]?.config?.idleCompaction;
  const mode = typeof own === "string" && own !== "default" ? own : settings.idleCompaction ?? settings.compactIdleThreads;
  return mode !== "off";
}

type ShellThread = { id: string; status?: string | null; activityRunStatus?: string | null; pendingRuntimeRequest?: unknown; archivedAt?: string | null; latestRunId?: string | null; latestRunCompletedAt?: string | null };
const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function createIdleCompaction({ mainThreadIds, threads, projection, settings, dispatch, now = Date.now, log = () => {} }: {
  /** The main conversations of the Bots on this machine. */
  mainThreadIds: () => Promise<(string | null | undefined)[]>;
  threads: () => Promise<ShellThread[]>;
  projection: (threadId: string) => Promise<IdleProjection | null>;
  settings: () => Promise<Record<string, any> | null>;
  dispatch: (command: Record<string, unknown>) => Promise<unknown>;
  now?: () => number;
  log?: (line: string) => void;
}) {
  /** The idle run of each conversation, and when to look at it again; null when it is settled. */
  const seen = new Map<string, { runId: string; at: number | null }>();
  let scanning = false;

  /** A long conversation is a big read, so each idle run is read once to learn when it is due, and once then. */
  async function look(thread: ShellThread & { latestRunId: string }): Promise<number | null> {
    const due = idleCompactionDue(await projection(thread.id) ?? {}, now());
    if (!due || due.runId !== thread.latestRunId || now() >= due.until) return null;
    if (now() < due.from) return due.from;
    if (!idleCompactionAllowed(await settings(), due.instanceId)) return null;
    await dispatch({
      type: "message.dispatch",
      // The ids T3 gives its own: if both want to compact after this run, the second is the same command.
      commandId: `server:idle-compact:${thread.id}:${due.runId}`, messageId: `idle-compact:${thread.id}:${due.runId}`,
      threadId: thread.id, text: "/compact", attachments: [], createdBy: "agent", creationSource: "server",
      // Marked like this, T3 checks once more that the conversation is still idle. It does so for Claude only, and drops it for the others.
      ...(due.driver === "claudeAgent" ? { idleCompaction: "beforeCacheExpires" } : {}),
      dispatchMode: { type: "start_immediately" },
    });
    log(`idle compaction: ${thread.id} (${due.driver})`);
    return null;
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    try {
      const mine = new Set((await mainThreadIds()).filter(Boolean));
      const idle = (await threads()).filter((thread): thread is ShellThread & { latestRunId: string } => {
        const age = now() - Date.parse(thread.latestRunCompletedAt ?? "");
        return mine.has(thread.id) && !thread.archivedAt && !thread.pendingRuntimeRequest && !ACTIVE.has(thread.activityRunStatus ?? thread.status ?? "")
          && !!thread.latestRunId && age >= COMPACT_AFTER_IDLE_MS - LEAD_MS && age < LONGEST_IDLE_MS;
      });
      for (const id of seen.keys()) if (!idle.some((thread) => thread.id === id)) seen.delete(id);
      for (const thread of idle) {
        const known = seen.get(thread.id);
        if (known?.runId === thread.latestRunId && (known.at === null || now() < known.at)) continue;
        // Settled before the read: a thread that can't be read is left alone until its next run.
        seen.set(thread.id, { runId: thread.latestRunId, at: null });
        try { seen.set(thread.id, { runId: thread.latestRunId, at: await look(thread) }); }
        catch (error) { log(`idle compaction: ${thread.id} skipped: ${(error as Error).message}`); }
      }
    } catch { /* T3 is away: the next scan looks again. */ } finally { scanning = false; }
  }
  return { scan };
}
