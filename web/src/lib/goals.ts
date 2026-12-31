import type { TranslateFn, MessageKey } from "../i18n";
import type { ThreadGoal } from "./types";

/** T3's goal statuses; anything else is kept and shown with the underscore-to-space fallback. */
const GOAL_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  active: "chat.goal.status.active",
  paused: "chat.goal.status.paused",
  blocked: "chat.goal.status.blocked",
  usage_limited: "chat.goal.status.usageLimited",
  budget_limited: "chat.goal.status.budgetLimited",
  complete: "chat.goal.status.complete",
};

/** The readable label for a goal status, also for a value a newer T3 may add. */
export function goalStatusLabel(status: string, t: TranslateFn): string {
  const key = GOAL_STATUS_KEYS[status];
  return key ? t(key) : status.replaceAll("_", " ");
}

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * The goal T3 puts on a thread shell (`orchestration.subscribeShell`): `goal?: ThreadGoal | null`.
 * Older shells omit it and a thread without a goal sends null. Decode tolerantly: keep a goal whose
 * objective and status are strings, keep an unknown status as-is, and drop malformed optional fields.
 */
export function decodeGoal(value: unknown): ThreadGoal | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.objective !== "string" || r.objective.trim() === "") return null;
  if (typeof r.status !== "string" || r.status.trim() === "") return null;
  const goal: ThreadGoal = { objective: r.objective, status: r.status };
  if (typeof r.startedAt === "string" || r.startedAt === null) goal.startedAt = r.startedAt;
  if (typeof r.resumeOnWake === "boolean") goal.resumeOnWake = r.resumeOnWake;
  if (finiteNumber(r.tokensUsed) !== null) goal.tokensUsed = finiteNumber(r.tokensUsed);
  if (finiteNumber(r.tokenBudget) !== null) goal.tokenBudget = finiteNumber(r.tokenBudget);
  else if (r.tokenBudget === null) goal.tokenBudget = null;
  if (finiteNumber(r.timeUsedSeconds) !== null) goal.timeUsedSeconds = finiteNumber(r.timeUsedSeconds);
  if (finiteNumber(r.checks) !== null) goal.checks = finiteNumber(r.checks);
  if (typeof r.lastCheck === "string" || r.lastCheck === null) goal.lastCheck = r.lastCheck;
  return goal;
}
