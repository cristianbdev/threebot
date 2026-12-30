// "Always" on an approval card, enforced (threebot#597; what a rule covers is in docs/approvals.md).
//
// This follows T3's shell stream (shared with push, routine history and model failover). When a Bot's
// thread waits on an approval and that Bot has a saved rule, it reads the thread once and answers with
// T3's own `runtime-request.respond` if a rule covers exactly that request.
//
// Two things keep a rule from approving more than the person agreed to:
// - `liveAction` accepts only a request T3 describes in full, and `matchingRule` compares it whole.
// - Reading the thread is the last thing `handle` waits for. The settings, the rules and the decision
//   come after it, synchronously, and the answer goes out in the same step. So a rule deleted, or an
//   Always Ask line added, while T3 was answering is always seen.
//
// Anything unreadable, missing or unfamiliar leaves the card with the person. So does a failed answer:
// each request gets one attempt, since a retry could land on whatever T3 asks next under the same id.
import { randomUUID } from "node:crypto";
import type { AuditInput } from "./db.mts";
import { alwaysAskStops, approvalRuleHoldsSecret, cardAction, matchingRule, pauseStopped, sameRequest, type ApprovalAction, type ApprovalCard, type ApprovalRule, type ApprovalScope } from "../shared/approval-rules.mts";
import { isProjectEnrichmentSnapshot, type SharedT3Streams, type StreamHandleLike } from "./t3-observations.mts";
import { createThrottledLog, isTransientT3Error } from "./t3-transient.mts";

type Bot = { slug: string; projectId?: string | null; mainThreadId?: string | null; adopted?: boolean };

/** A thread from T3's shell, as far as this file reads it. */
export type ShellThread = {
  id: string;
  projectId?: string | null;
  archivedAt?: string | null;
  pendingRuntimeRequest?: unknown;
  pendingRuntimeRequests?: unknown;
  lineage?: { rootThreadId?: string | null; parentThreadId?: string | null } | null;
};
type ShellEvent = { kind?: string; snapshot?: { threads?: ShellThread[] | null } | null; thread?: ShellThread; threadId?: string; location?: string; resolvedRepositoryIdentityRoots?: unknown };

/** T3's thread projection, as far as an approval is read out of it. */
type NativeRef = { driver?: unknown; nativeId?: unknown } | null;
type PendingRequest = { id?: unknown; kind?: unknown; status?: unknown; nativeRequestRef?: NativeRef; responseCapability?: { type?: unknown } | null };
type ProjectionItem = ApprovalCard & { type?: unknown; runId?: unknown; requestId?: unknown; status?: unknown; input?: unknown };
export type Projection = { turnItems?: ProjectionItem[] | null; runtimeRequests?: PendingRequest[] | null };

type Rpc = { call: (tag: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> };

/** What the person has decided, as it is on disk now. */
export type ApprovalPolicy = { autoReview: boolean; alwaysAsk: string[]; instance: string; rules: ApprovalRule[] };

/** How many requests a thread's answer is remembered for, so one is never answered twice. */
const REMEMBERED = 200;

/** The settings an approval depends on. Throws when settings.json doesn't plainly say them: that is not "nothing to ask about". */
export function approvalSettings(raw: string): Pick<ApprovalPolicy, "autoReview" | "alwaysAsk"> {
  const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const saved: unknown = JSON.parse(raw);
  const { autoReview = true, rules = {} } = plain(saved) ? saved : { rules: null };
  const { alwaysAsk = [] } = plain(rules) ? rules : { alwaysAsk: null };
  if (typeof autoReview !== "boolean" || !Array.isArray(alwaysAsk) || !alwaysAsk.every((line) => typeof line === "string")) {
    throw new Error("settings.json has approval settings this version can't read");
  }
  return { autoReview, alwaysAsk };
}

/** A shell thread waiting on a command approval, or on something T3 doesn't name. */
export function awaitsApproval(thread: ShellThread): boolean {
  if (thread.archivedAt) return false;
  const many = Array.isArray(thread.pendingRuntimeRequests) ? thread.pendingRuntimeRequests : [];
  return [thread.pendingRuntimeRequest, ...many].some((value) => {
    if (!value || typeof value !== "object") return false;
    const { status = "pending", kind } = value as PendingRequest;
    return status === "pending" && (!kind || kind === "command");
  });
}

/**
 * The action a pending request would run, or null when T3's projection leaves any doubt. The card's text
 * isn't enough: a Codex approval can also be for input to a running command, or for one step inside it.
 * So the tool call it belongs to must be there, still running, and hold exactly the card's command.
 */
export function liveAction(projection: Projection | null | undefined, requestId: string): ApprovalAction | null {
  const requests = (projection?.runtimeRequests ?? []).filter((request) => request?.id === requestId);
  const cards = (projection?.turnItems ?? []).filter((item) => item?.type === "approval_request" && item.requestId === requestId);
  const [request, card] = [requests[0], cards[0]];
  if (requests.length !== 1 || cards.length !== 1 || !request || !card) return null;
  if (request.status !== "pending" || request.kind !== "command" || request.responseCapability?.type !== "live" || card.status !== "waiting") return null;
  const action = cardAction(card);
  const call = card.nativeItemRef;
  // Its own id: Codex gives a step inside a command, or input to it, a separate one.
  if (!action || !call?.nativeId || request.nativeRequestRef?.driver !== call.driver || request.nativeRequestRef?.nativeId !== call.nativeId) return null;
  const calls = (projection?.turnItems ?? []).filter((item) => item?.type === "command_execution"
    && item.nativeItemRef?.driver === call.driver && item.nativeItemRef?.nativeId === call.nativeId);
  return calls.length === 1 && calls[0]!.status === "running" && calls[0]!.runId === card.runId && calls[0]!.input === action.command ? action : null;
}

/**
 * The one Bot a thread belongs to: its own chat, anything in its project, or what descends from its chat.
 * A Bot can edit the ids it is known by, so a thread two Bots claim is nobody's.
 */
export function botThreadOwner(bots: readonly Bot[], thread: ShellThread): Bot | null {
  const claims = bots.filter((bot) => (!!bot.mainThreadId && bot.mainThreadId === thread.id)
    // An adopted Bot shares its project with the person's own threads, so only its chat is its own.
    || (!bot.adopted && !!bot.projectId && bot.projectId === thread.projectId)
    || (!bot.adopted && !!bot.mainThreadId && [thread.lineage?.rootThreadId, thread.lineage?.parentThreadId].includes(bot.mainThreadId)));
  return claims.length === 1 ? claims[0]! : null;
}

/** Where a rule saved on this thread works. Null without a project: there would be nothing to hold it to. */
function scopeOf(owner: Bot, thread: ShellThread, instance: string): ApprovalScope | null {
  return thread.projectId ? { instance, projectId: thread.projectId, threadId: owner.adopted ? thread.id : null } : null;
}

export function createAutoApprover({
  streams,
  rpc,
  bots,
  policy,
  updateRules,
  audit,
  maskText = (text) => text,
  log = console.error,
  now = () => new Date(),
  retryMs = 1_000,
  maxRetryMs = 30_000,
}: {
  streams: Pick<SharedT3Streams, "subscribeShell">;
  rpc: () => Promise<Rpc>;
  bots: () => Promise<readonly Bot[]>;
  /** One Bot's policy, read from disk. Synchronous on purpose, and throws when any of it can't be read. */
  policy: (slug: string) => ApprovalPolicy;
  updateRules: (slug: string, change: (rules: ApprovalRule[]) => ApprovalRule[]) => Promise<void>;
  audit?: (entry: AuditInput) => void;
  maskText?: (text: string) => string;
  log?: (line: string) => void;
  now?: () => Date;
  retryMs?: number;
  maxRetryMs?: number;
}) {
  const threads = new Map<string, ShellThread>();
  const answered = new Set<string>();
  const quiet = createThrottledLog(log, { now: () => now().getTime() });
  /** Threads being read, and whether something changed since that read began. */
  const reading = new Map<string, { again: boolean; done: Promise<void> }>();
  let failures = 0;
  let stopped = false;
  let shell: StreamHandleLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  let started: Promise<void> | null = null;

  const readThread = async (client: Rpc, threadId: string) =>
    await client.call("orchestration.getThreadProjection", { threadId }, 20_000) as Projection | null;

  /** Answers the pending approvals of one thread that a saved rule covers exactly. */
  async function handle(threadId: string, state: { again: boolean }) {
    const waiting = threads.get(threadId);
    if (!waiting || !awaitsApproval(waiting)) return;
    const owner = botThreadOwner(await bots(), waiting);
    // Without a rule there is nothing to read the thread for.
    const before = owner && policy(owner.slug);
    if (!owner || !before?.rules.length) return;
    // Always Ask can also change outside Settings (a linked machine's sync, an editor). Undoing that brings no rule back.
    if (before.rules.some((rule) => !rule.paused && alwaysAskStops(rule, before.alwaysAsk))) {
      await updateRules(owner.slug, (rules) => pauseStopped(rules, before.alwaysAsk));
    }
    const client = await rpc();
    const projection = await readThread(client, threadId);
    // From here to the sends nothing is awaited, so what is read here is what holds when the answer goes out.
    // The thread changed while T3 answered: what it answered may be old, and the next read is already due.
    if (state.again) return;
    const thread = threads.get(threadId);
    if (stopped || !thread || !awaitsApproval(thread) || botThreadOwner([owner], thread) !== owner) return;
    const { autoReview, alwaysAsk, instance, rules } = policy(owner.slug);
    // With Full access the rules are switched off.
    if (!autoReview) return;
    const scope = scopeOf(owner, thread, instance);
    const sent: Promise<void>[] = [];
    for (const { id: requestId } of projection?.runtimeRequests ?? []) {
      if (typeof requestId !== "string" || answered.has(`${threadId}:${requestId}`)) continue;
      const action = liveAction(projection, requestId);
      const rule = action && scope && matchingRule({ ...action, ...scope }, rules, alwaysAsk);
      if (!rule) continue;
      answered.add(`${threadId}:${requestId}`);
      for (const oldest of answered) { if (answered.size <= REMEMBERED) break; answered.delete(oldest); }
      const answer = client.call("orchestration.dispatchCommand", {
        commandId: randomUUID(), type: "runtime-request.respond", threadId, requestId, decision: "accept",
      }, 20_000);
      sent.push(answer.then(() => record("ok"), (error: Error) => record("error", error.message)));
      const record = (status: "ok" | "error", error?: string) => {
        const target = maskText(rule.command);
        log(`auto-approve: ${owner.slug} ${threadId} ${error ? `couldn't answer (${error})` : "answered"} "${target}"`);
        try { audit?.({ botSlug: owner.slug, action: "approval.auto", target, status, threadId, details: { requestId, ruleId: rule.id, cwd: maskText(rule.cwd) } }); }
        catch (failure) { log(`auto-approve: couldn't record the audit entry: ${(failure as Error).message}`); }
      };
    }
    await Promise.all(sent);
  }

  /** Reads a waiting thread, one read at a time: changes that arrive meanwhile share the next one. */
  function handleSoon(threadId: string): Promise<void> {
    const current = reading.get(threadId);
    if (current) { current.again = true; return current.done; }
    const state = { again: false, done: Promise.resolve() };
    reading.set(threadId, state);
    state.done = (async () => {
      do {
        state.again = false;
        try { await handle(threadId, state); quiet.recover("work"); }
        catch (error) {
          // Nothing was answered. The card waits for the person, and the thread's next change looks again.
          quiet.warn("work", `auto-approve: ${isTransientT3Error(error) ? "T3 unreachable" : "left a request asking"}: ${(error as Error).message}`);
        }
      } while (state.again && !stopped);
      reading.delete(threadId);
    })();
    return state.done;
  }

  function onShell(event: ShellEvent) {
    if (isProjectEnrichmentSnapshot(event)) return;
    if (event.kind === "snapshot") {
      threads.clear();
      for (const thread of event.snapshot?.threads ?? []) if (typeof thread?.id === "string" && thread.id) threads.set(thread.id, thread);
      // Still waiting while the gateway was away (a restart or a reconnect): look at it now.
      for (const thread of threads.values()) if (awaitsApproval(thread)) void handleSoon(thread.id);
      return;
    }
    if (event.kind === "thread.removed" && typeof event.threadId === "string") { threads.delete(event.threadId); return; }
    if (event.kind !== "thread.updated" || !event.thread || typeof event.thread.id !== "string") return;
    if (event.location === "archive") { threads.delete(event.thread.id); return; }
    threads.set(event.thread.id, event.thread);
    if (awaitsApproval(event.thread)) void handleSoon(event.thread.id);
  }

  /**
   * "Always" on a card. The rule is built from the thread as T3 has it now, by the same reading that will
   * match it later, and only if that is still what the person was shown. Returns false when it can't be a rule.
   */
  async function saveFromCard(input: { threadId: string; requestId: string; prompt: string; reason: string }): Promise<boolean> {
    const thread = threads.get(input.threadId);
    const owner = thread && botThreadOwner(await bots(), thread);
    if (!thread || !owner) return false;
    // Read first: a line added, or the Bot replaced, while T3 answers must not count as agreed to.
    const { instance, alwaysAsk } = policy(owner.slug);
    const scope = scopeOf(owner, thread, instance);
    const action = liveAction(await readThread(await rpc(), input.threadId), input.requestId);
    if (!action || !scope || `${action.command}\ncwd ${action.cwd}` !== input.prompt || action.reason !== input.reason) return false;
    if (Object.values(action).some((text) => approvalRuleHoldsSecret(text) || maskText(text) !== text)) return false;
    const covers = { ...action, ...scope };
    const saved: ApprovalRule = { id: randomUUID(), ...covers, asked: alwaysAsk };
    // Always Ask already names it. A rule that could only wait for that line to go is not what "Always" says.
    if (alwaysAskStops(saved, alwaysAsk)) return false;
    // Saving it again replaces it, which is how a rule that Always Ask paused comes back.
    await updateRules(owner.slug, (rules) => [...rules.filter((rule) => !sameRequest(rule, covers)), saved]);
    // The card it was saved from is the first one it covers.
    void handleSoon(input.threadId);
    return true;
  }

  async function run() {
    while (!stopped) {
      let delivered = false;
      const arrived = () => {
        if (delivered) return;
        delivered = true;
        quiet.recover("streams", `auto-approve: T3 streams back${failures ? ` after ${failures} failed reconnect${failures === 1 ? "" : "s"}` : ""}`);
        failures = 0;
      };
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          const fail = (error: unknown) => { if (!settled) { settled = true; reject(error); } };
          shell = streams.subscribeShell((event: unknown) => { arrived(); onShell(event as ShellEvent); });
          if (shell) shell.done.then(done, fail);
        });
      } catch (error) {
        if (!stopped) quiet.warn("streams", `auto-approve: T3 stream ended: ${(error as Error).message}`);
      } finally {
        try { shell?.cancel(); } catch {}
        shell = null;
      }
      if (stopped) break;
      if (!delivered) failures += 1;
      // A T3 restart takes 5–15 s: the first retries stay quick, then a longer outage backs off.
      const delay = failures <= 3 ? retryMs : Math.min(maxRetryMs, retryMs * 2 ** (failures - 3));
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(() => { timer = null; wake = null; resolve(); }, delay);
        timer.unref?.();
      });
    }
  }

  return {
    start() {
      if (!started) started = run();
      return started;
    },
    stop() {
      stopped = true;
      try { shell?.cancel(); } catch {}
      if (timer) { clearTimeout(timer); timer = null; }
      wake?.();
      wake = null;
    },
    saveFromCard,
    /** For tests: the work queued for one thread. */
    idle(threadId: string) { return reading.get(threadId)?.done ?? Promise.resolve(); },
  };
}

export type AutoApprover = ReturnType<typeof createAutoApprover>;
