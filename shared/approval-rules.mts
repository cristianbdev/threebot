// The one kind of approval a rule can answer, and the comparison that decides it (docs/approvals.md).
//
// T3 says what will run, and where, only for a Codex shell command: the command, its folder and Codex's
// reason. Every other card leaves some of that out (the folder, the tool, its input), so two different
// actions can look the same. Those always ask. Don't add a kind here unless its card has all three.
// No card says how much access Codex asks for, so the "Always" menu says that a rule covers any.
import { redactSecrets } from "./secret-text.mts";

/** What a rule covers: this command, in this folder, with this reason ("" when the card gave none). */
export type ApprovalAction = { command: string; cwd: string; reason: string };

/** Where a rule was saved, and the only place it works. */
export type ApprovalScope = {
  /** The Bot's own id, new each time a Bot is created: a later Bot with the same name inherits nothing. */
  instance: string;
  /** The T3 project of the thread, so a Bot that claims other threads as its own takes no rule there. */
  projectId: string;
  /** Only for an adopted Bot, which shares its project with the person's own threads: its chat. */
  threadId: string | null;
};

/** A saved "Always". The gateway keeps these in its signed policy file, one list per Bot. */
export type ApprovalRule = ApprovalAction & ApprovalScope & {
  id: string;
  /** Always Ask as it was when the person saved the rule. Any change to it since pauses the rule. */
  asked: string[];
  /** Set once Always Ask stopped it, so undoing that change doesn't bring the rule back. */
  paused?: boolean;
};

const MAX_TEXT = 1_000;
/** Line breaks, control characters, and blank or invisible ones that make a card read differently from what runs. */
const UNSAFE_TEXT = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Z}/u;
const ABSOLUTE_PATH = /^(?:\/|[a-z]:[\\/]|\\\\)/i;

/** Every field a plain Codex command card has. A card with any other field says something a rule can't hold. */
const CARD_FIELDS = new Set([
  "id", "threadId", "runId", "nodeId", "providerThreadId", "providerTurnId", "nativeItemRef", "parentItemId", "ordinal", "status",
  "startedAt", "completedAt", "updatedAt", "type", "requestId", "requestKind", "prompt", "reason",
]);

export type ApprovalCard = {
  requestKind?: unknown;
  prompt?: unknown;
  reason?: unknown;
  nativeItemRef?: { driver?: unknown; nativeId?: unknown } | null;
};

/** The action a card describes in full, or null when it isn't a Codex command or leaves anything open. */
export function cardAction(card: ApprovalCard): ApprovalAction | null {
  for (const [key, value] of Object.entries(card)) if (value !== undefined && value !== null && !CARD_FIELDS.has(key)) return null;
  if (card.requestKind !== "command" || card.nativeItemRef?.driver !== "codex" || typeof card.prompt !== "string") return null;
  const reason = card.reason ?? "";
  // T3 writes the command, then `cwd <folder>`. A third line is a network request or a longer command.
  const [command = "", folder = "", ...more] = card.prompt.split("\n");
  if (more.length || !folder.startsWith("cwd ") || typeof reason !== "string") return null;
  const cwd = folder.slice("cwd ".length);
  if (!command.trim() || !ABSOLUTE_PATH.test(cwd)) return null;
  if ([command, cwd, reason].some((text) => text.length > MAX_TEXT || UNSAFE_TEXT.test(text))) return null;
  return { command, cwd, reason };
}

/** Letters and digits only, so case, spacing, quotes and punctuation can't hide a match. */
const letters = (text: string) => text.normalize("NFKC").toUpperCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Whether an Always Ask line names this action. It errs towards asking: either text containing the other is enough. */
function namesAction(line: string, action: ApprovalAction): boolean {
  const card = letters(`${action.command} ${action.cwd} ${action.reason}`);
  // Codex wraps the command in a shell (`/bin/bash -lc "npm publish"`); a sentence would name only what is inside.
  const inner = letters(action.command.replace(/^.*?\s(?:-[a-z]*c|-Command|\/c)\s+/i, ""));
  // With and without a leading `command:`.
  return [line, line.slice(line.indexOf(":") + 1)].map(letters).some((text) => card.includes(text) || text.includes(inner));
}

/**
 * Whether Always Ask stops this rule. A line that names the action does. So does any change to the list since
 * the rule was saved: a line may be a sentence ("anything that deploys"), and only the person knows what it covers.
 */
export function alwaysAskStops(rule: ApprovalRule, alwaysAsk: readonly string[]): boolean {
  return !!rule.paused || rule.asked.length !== alwaysAsk.length || alwaysAsk.some((line, i) => line !== rule.asked[i] || namesAction(line, rule));
}

/** The same rules, with those that any of these Always Ask lists stops paused until they are saved again. */
export function pauseStopped(rules: ApprovalRule[], ...lists: (readonly string[])[]): ApprovalRule[] {
  return rules.map((rule) => !rule.paused && lists.some((list) => alwaysAskStops(rule, list)) ? { ...rule, paused: true } : rule);
}

/** Whether a rule is for exactly this action, in this place. */
export function sameRequest(rule: ApprovalRule, action: ApprovalAction & ApprovalScope): boolean {
  return (["instance", "projectId", "threadId", "command", "cwd", "reason"] as const).every((key) => rule[key] === action[key]);
}

/** The rule that answers this action, or null to leave it with the person. */
export function matchingRule(action: ApprovalAction & ApprovalScope, rules: readonly ApprovalRule[], alwaysAsk: readonly string[]): ApprovalRule | null {
  return rules.find((rule) => sameRequest(rule, action) && !alwaysAskStops(rule, alwaysAsk)) ?? null;
}

/** What "Never" adds to Always Ask: the command, or whatever text the card has. Null when it has none. */
export function alwaysAskLine(card: ApprovalCard & { title?: unknown }): string | null {
  const text = [cardAction(card)?.command, card.prompt, card.title].find((value): value is string => typeof value === "string" && !!letters(value));
  return text ? `${typeof card.requestKind === "string" && card.requestKind ? card.requestKind : "action"}: ${text.replace(/\s+/g, " ").trim()}`.slice(0, MAX_TEXT) : null;
}

/** A credential, a URL carrying one, or a token-shaped value. */
export function approvalRuleHoldsSecret(text: string): boolean {
  if (redactSecrets(text).redacted) return true;
  return [
    // A URL with a user, a password or a bare token before the @.
    /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i, /https?:\/\/[^\s/@]+@/i,
    // Command-line credentials.
    /(?:^|\s)(?:-u|--user)[\s=]*['"]?[^\s:'"]+:[^\s'"]+/i, /\b(?:mysql|mysqldump)\b[^\n]*\s-p\s*\S+/i,
    /\bdocker\s+login\b[^\n]*\s(?:-p|--password)[\s=]*\S+/i,
    /\b(?:MYSQL_PWD|PGPASSWORD|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY)\s*=\s*\S+/i,
    // A URL query or fragment carrying one.
    /[?&#](?:token|access_token|auth|key|api_key|apikey|secret|signature|sig|x-amz-signature)=[^\s&#]{8,}/i,
  ].some((pattern) => pattern.test(text));
}
