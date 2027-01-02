// Compacts a Bot's long conversation once it has been idle for a while.
//
// A Bot is one T3 thread that never ends, and every model call sends all of it again. While the provider
// still has it cached that is cheap. Once the cache lapses, the next message pays for the whole conversation
// at full price, and every later call keeps carrying it. So shortly before the cache lapses this sends
// T3's own `/compact`: the model sums the conversation up while reading it is still cheap, and the next
// message starts from the summary.
//
// T3 Code can do the same for Claude, but only as an opt-in for every thread on the machine. This covers
// Bots' main conversations, on Claude and Antigravity. Codex is left out: its cache outlasts an idle hour, so
// there is no moment to beat, and compacting its long chats saved next to nothing. Settings → Models →
// "Sum up long chats while idle" says for which of the two, and T3's own "Compact idle threads: Never" still
// wins. It starts out on Claude alone, where we measured what a Bot remembers afterwards. A conversation is
// compacted at most once per idle spell, never below T3's own threshold, never while something is pending, and
// never on an account that pays per token.
import type { IdleCompactionMode } from "../shared/idle-compaction.mts";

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
/**
 * The providers it runs on, and which of their sign-ins are a plan and not a bill per token. These are T3's
 * `auth.type` values: for Claude the plan's own name or one of the three below, for Antigravity one of four.
 * Only Claude Code says when its cache ends.
 */
const ON_A_PLAN: Record<string, (authType: string) => boolean> = {
  claudeAgent: (type) => !["apiKey", "bedrock", "cloudProvider"].includes(type),
  antigravity: (type) => ["oauth-personal", "oauth-business"].includes(type),
};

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
  if (!session?.driver || !session.providerInstanceId || !(session.driver in ON_A_PLAN)) return null;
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

/** The parts of T3's `server.getConfig` result read here. */
export type IdleConfig = {
  settings?: Record<string, any> | null;
  providers?: { instanceId?: string; driver?: string; auth?: { type?: string | null } | null; slashCommands?: { name?: string }[] | null }[] | null;
};

/** Whether this account can compact, has a plan that pays for it, and T3's "Compact idle threads" isn't "Never". Anything unknown is a no. */
export function idleCompactionAllowed({ settings, providers }: IdleConfig, instanceId: string): boolean {
  // Off as well on a T3 Code without that setting.
  if (!settings || !("idleCompaction" in settings || "compactIdleThreads" in settings)) return false;
  const own = settings.providerInstances?.[instanceId]?.config?.idleCompaction;
  const mode = typeof own === "string" && own !== "default" ? own : settings.idleCompaction ?? settings.compactIdleThreads;
  if (mode === "off") return false;
  const provider = (providers ?? []).find((entry) => entry.instanceId === instanceId);
  // T3's own apps look for the command first too: without it, the `/compact` only fails.
  return !!provider?.auth?.type && ON_A_PLAN[provider.driver ?? ""]?.(provider.auth.type) === true && (provider.slashCommands ?? []).some(({ name }) => name === "compact");
}

type ShellThread = { id: string; status?: string | null; activityRunStatus?: string | null; pendingRuntimeRequest?: unknown; archivedAt?: string | null; latestRunId?: string | null; latestRunRequestedAt?: string | null; latestRunCompletedAt?: string | null };
const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function createIdleCompaction({ mode, mainThreadIds, threads, projection, config, dispatch, now = Date.now, log = () => {} }: {
  /** Threebot's own setting. */
  mode: () => Promise<IdleCompactionMode>;
  /** The main conversations of the Bots on this machine. */
  mainThreadIds: () => Promise<(string | null | undefined)[]>;
  /** T3's thread list; `fresh` when it must be read again. */
  threads: (fresh: boolean) => Promise<ShellThread[]>;
  projection: (threadId: string) => Promise<IdleProjection | null>;
  config: () => Promise<IdleConfig | null>;
  dispatch: (command: Record<string, unknown>) => Promise<unknown>;
  now?: () => number;
  log?: (line: string) => void;
}) {
  /** The idle run of each conversation, and when to look at it again; null when it is settled. */
  const seen = new Map<string, { runId: string; at: number | null }>();
  /** When each conversation was last sent a `/compact`. */
  const sent = new Map<string, { from: number; to: number }>();
  let scanning = false;
  const isIdle = (thread: ShellThread) => !thread.archivedAt && !thread.pendingRuntimeRequest && !ACTIVE.has(thread.activityRunStatus ?? thread.status ?? "");

  /** A long conversation is a big read, so each idle run is read once to learn when it is due, and once then. */
  async function look(thread: ShellThread & { latestRunId: string }, chosen: IdleCompactionMode): Promise<number | null> {
    const allowed = await config() ?? {};
    const due = idleCompactionDue(await projection(thread.id) ?? {}, now());
    if (!due || due.runId !== thread.latestRunId || now() >= due.until || !idleCompactionAllowed(allowed, due.instanceId)) return null;
    if (chosen === "claude" && due.driver !== "claudeAgent") return null;
    if (now() < due.from) return due.from;
    // That read takes a while, and someone may have written meanwhile.
    const current = (await threads(true)).find(({ id }) => id === thread.id);
    if (!current || !isIdle(current) || current.latestRunId !== due.runId) return null;
    const sending = { from: now(), to: Infinity };
    sent.set(thread.id, sending);
    try {
      await dispatch({
        type: "message.dispatch",
        // The ids T3 gives its own: if both want to compact after this run, the second is the same command.
        commandId: `server:idle-compact:${thread.id}:${due.runId}`, messageId: `idle-compact:${thread.id}:${due.runId}`,
        threadId: thread.id, text: "/compact", attachments: [], createdBy: "agent", creationSource: "server",
        // Marked like this, T3 Code 0.1.17 and later check once more that the conversation is still idle, and no app lists
        // it. An older T3 Code only hides it. Every T3 Code drops a marked one for a provider other than Claude.
        ...(due.driver === "claudeAgent" ? { idleCompaction: "beforeCacheExpires" } : {}),
        dispatchMode: { type: "start_immediately" },
      });
    } finally { sending.to = now(); }
    log(`idle compaction: ${thread.id} (${due.driver})`);
    return null;
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    scanning = true;
    try {
      const chosen = await mode();
      if (chosen === "off") return;
      const mine = new Set((await mainThreadIds()).filter(Boolean));
      const idle = (await threads(false)).filter((thread): thread is ShellThread & { latestRunId: string } => {
        const age = now() - Date.parse(thread.latestRunCompletedAt ?? "");
        return mine.has(thread.id) && isIdle(thread) && !!thread.latestRunId && age >= COMPACT_AFTER_IDLE_MS - LEAD_MS && age < LONGEST_IDLE_MS;
      });
      for (const id of seen.keys()) if (!idle.some((thread) => thread.id === id)) seen.delete(id);
      for (const thread of idle) {
        const known = seen.get(thread.id);
        if (known?.runId === thread.latestRunId && (known.at === null || now() < known.at)) continue;
        // Settled before the read: a thread that can't be read is left alone until its next run.
        seen.set(thread.id, { runId: thread.latestRunId, at: null });
        try { seen.set(thread.id, { runId: thread.latestRunId, at: await look(thread, chosen) }); }
        catch (error) { log(`idle compaction: ${thread.id} skipped: ${(error as Error).message}`); }
      }
    } catch { /* T3 is away: the next scan looks again. */ } finally { scanning = false; }
  }
  /** The newest run of this conversation, when it is a `/compact` sent from here; known without reading the conversation. */
  function compactedRun(thread: ShellThread | undefined): string | null {
    const sending = thread && sent.get(thread.id);
    const at = Date.parse(thread?.latestRunRequestedAt ?? "");
    return sending && at >= sending.from && at <= sending.to ? thread.latestRunId ?? null : null;
  }
  return { scan, compactedRun };
}
