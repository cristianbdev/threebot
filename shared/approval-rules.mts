// Settings → Permissions rules written by an approval card, and the one line a card and the
// gateway both match on.
//
// A rule saved by the card is versioned (`approval.v2 {…}`) and contains the exact identifying
// fields of the card. Matching is equality over those raw fields, never a pattern: no prefixes,
// no whitespace folding, and no joining of unrelated fields. Rules saved by older versions stay
// guidance in Settings and the Bot's instructions, but are never enforced by the gateway.
// Only known provider card shapes are eligible; a card that carries a distinguishing field the
// old line did not (reason, appName, driver, fullAccessOverride, summary) keys the whole rule.
import { redactSecrets } from "./secret-text.mts";

/** How much of the target an approval card keeps in its rule. A longer one is refused, never shortened. */
export const MAX_APPROVAL_RULE_TARGET = 160;

/** Prefix for rules saved by the versioned approval card. Older plain lines are guidance only. */
export const APPROVAL_RULE_PREFIX = "approval.v2 ";

/**
 * Request kinds an approval card renders and can save a rule for. A pending request of any other
 * kind (a question, a secret, a link or move card) is never auto-approved.
 */
const APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file_read",
  "permission",
  "mcp-elicitation",
  "mcp_elicitation",
  "approval",
]);

/** Kinds whose card text does not identify the operation (for example an ACP edit vs delete). */
const UNSAFE_APPROVAL_KINDS = new Set(["file-change", "file_change"]);

export function isApprovalRequestKind(kind: unknown): boolean {
  return typeof kind === "string" && APPROVAL_KINDS.has(kind);
}

/** Control characters, including line breaks, that never belong inside a one-line rule target. */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** Fallback titles that name no action: a rule keyed on one would match every action with that label. */
const GENERIC_APPROVAL_TARGETS = new Set([
  "ran command", "ran tool", "run mcp tool", "run tool", "command", "tool", "tool call", "mcp tool", "mcp tool call",
  "approval", "approval request", "permission request", "terminal", "bash", "shell",
  "changed files", "changed file", "read file", "read files", "searched files", "searched file",
]);

const GENERIC_APPROVAL_SENTENCE = /\b(?:asks?|requests?)\s+(?:for\s+)?(?:permission|access|approval)\b/i;

/** Known providers whose card shape we can fingerprint. An unknown driver is refused rather than guessed. */
const KNOWN_APPROVAL_DRIVERS = new Set([
  "antigravity", "opencode", "pi", "cursor", "claudeAgent", "codex", "codexAgent", "grok", "gemini",
  "githubCopilot", "copilot", "muse", "acp",
]);

/** Whether a target names one specific action rather than a wildcard or a generic fallback title. */
export function isIdentifyingApprovalTarget(value: unknown): boolean {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return false;
  if (!value || !/[a-z0-9]/i.test(value)) return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized || GENERIC_APPROVAL_TARGETS.has(normalized) || GENERIC_APPROVAL_SENTENCE.test(value)) return false;
  if (/^(?:read|edit|delete|write|create|change|run)\s+(?:a\s+)?file$/i.test(normalized)) return false;
  return true;
}

function ruleTarget(value: unknown): string {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) return "";
  return value.length <= MAX_APPROVAL_RULE_TARGET && isIdentifyingApprovalTarget(value) ? value : "";
}

/**
 * The identifying text a card shows: the prompt when it names the action, otherwise the title.
 * Raw whitespace is kept so two different commands never compare equal. Details that also change
 * the action (reason, appName, driver, …) are kept in the versioned rule payload, not joined here.
 */
export type ApprovalTextItem = {
  requestKind?: unknown;
  title?: unknown;
  prompt?: unknown;
  reason?: unknown;
  appName?: unknown;
  summary?: unknown;
  fullAccessOverride?: unknown;
  driver?: unknown;
  bot?: unknown;
  nativeItemRef?: { driver?: unknown; nativeId?: unknown } | null;
};

function cardDriver(item: ApprovalTextItem): string | undefined {
  const ref = item.nativeItemRef;
  if (typeof ref?.driver === "string" && ref.driver) return ref.driver;
  return typeof item.driver === "string" && item.driver ? item.driver : undefined;
}

export function approvalTarget(item: ApprovalTextItem): string {
  const rawPrompt = typeof item.prompt === "string" ? item.prompt : "";
  const rawTitle = typeof item.title === "string" ? item.title : "";
  if (CONTROL_CHARS.test(rawPrompt)) return rawPrompt;
  if (CONTROL_CHARS.test(rawTitle)) return rawTitle;
  if (isIdentifyingApprovalTarget(rawPrompt)) return rawPrompt;
  if (isIdentifyingApprovalTarget(rawTitle)) return rawTitle;
  return "";
}

// ---------- the command text T3 doesn't send ----------

/** A tool call or approval item, as far as pairing a command with its approval reads it. */
export type CommandTextItem = {
  id?: unknown;
  type?: unknown;
  runId?: unknown;
  title?: unknown;
  input?: unknown;
  nativeItemRef?: { driver?: unknown; nativeId?: unknown } | null;
};

/** One tool call: same run, same driver, same native id. A card must never borrow another call's command. */
export function commandKey(item: CommandTextItem): string | null {
  const ref = item.nativeItemRef;
  return typeof ref?.nativeId === "string" && ref.nativeId && typeof ref.driver === "string" && ref.driver
    ? JSON.stringify([typeof item.runId === "string" ? item.runId : null, ref.driver, ref.nativeId])
    : null;
}

/** The command behind each native tool call. `null` marks an ambiguous key (two command items for one call). */
export function commandTexts(items: readonly CommandTextItem[]): Map<string, { input: string; title: string | null } | null> {
  const found = new Map<string, { input: string; title: string | null } | null>();
  for (const item of items) {
    const key = commandKey(item);
    if (item.type !== "command_execution" || !key || typeof item.input !== "string" || !item.input.trim()) continue;
    found.set(key, found.has(key) ? null : { input: item.input, title: typeof item.title === "string" ? item.title : null });
  }
  return found;
}

/**
 * Some agents (Antigravity) send the command under a name T3 doesn't read, so the approval's prompt
 * is only the tool's title ("Ran command"). The command item for the same native tool call carries
 * the command as `input`; a card shows that instead, so a rule saved from that card holds it too.
 */
export function withCommandText<T extends ApprovalTextItem & CommandTextItem>(
  approval: T,
  commands: Map<string, { input: string; title: string | null } | null>,
): T {
  if (approval.requestKind !== "command" || approval.nativeItemRef?.driver !== "antigravity") return approval;
  const key = commandKey(approval);
  const tool = key ? commands.get(key) : undefined;
  const prompt = typeof approval.prompt === "string" ? approval.prompt : "";
  if (!tool || (prompt && prompt !== tool.title)) return approval;
  return { ...approval, prompt: tool.input };
}

// ---------- versioned rules ----------

export type ApprovalRuleSubject = {
  kind: string;
  prompt?: string;
  title?: string;
  reason?: string;
  appName?: string;
  summary?: string;
  fullAccessOverride?: string;
  driver?: string;
  bot?: string;
};

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The exact action a card describes. Fields that change what will happen are part of the rule:
 * a reason ("Runs outside the sandbox"), an MCP appName, a provider driver, or a full-access
 * override makes a different action from the same prompt without it.
 */
export function approvalRuleSubject(item: ApprovalTextItem): ApprovalRuleSubject | null {
  const kind = typeof item.requestKind === "string" ? item.requestKind.trim() : "";
  if (!isApprovalRequestKind(kind)) return null;
  const driver = cardDriver(item);
  if (driver && !KNOWN_APPROVAL_DRIVERS.has(driver)) return null;
  const bot = optionalString(item.bot)?.trim();
  const target = approvalTarget(item);
  if (!target || !bot) return null;
  const subject: ApprovalRuleSubject = { kind, bot };
  const fields: Array<[keyof ApprovalRuleSubject, unknown]> = [
    ["prompt", item.prompt], ["title", item.title], ["reason", item.reason], ["appName", item.appName],
    ["summary", item.summary], ["fullAccessOverride", item.fullAccessOverride], ["driver", driver],
  ];
  for (const [key, value] of fields) {
    const text = optionalString(value);
    if (text === undefined) continue;
    if (CONTROL_CHARS.test(text) || text.length > MAX_APPROVAL_RULE_TARGET) return null;
    if (approvalRuleHoldsSecret(text)) return null;
    subject[key] = text;
  }
  return subject;
}

/** The versioned rule a card saves, or null when the card can't name exactly one action. */
export function approvalCardRule(item: ApprovalTextItem): string | null {
  const subject = approvalRuleSubject(item);
  return subject ? `${APPROVAL_RULE_PREFIX}${JSON.stringify(subject)}` : null;
}

function canonicalSubject(subject: ApprovalRuleSubject): string {
  const ordered: ApprovalRuleSubject = { kind: subject.kind };
  const keys: Array<keyof ApprovalRuleSubject> = ["bot", "prompt", "title", "reason", "appName", "summary", "fullAccessOverride", "driver"];
  for (const key of keys) if (subject[key] !== undefined) ordered[key] = subject[key];
  return JSON.stringify(ordered);
}

function parseSubject(value: unknown): ApprovalRuleSubject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const allowed = new Set(["kind", "bot", "prompt", "title", "reason", "appName", "summary", "fullAccessOverride", "driver"]);
  for (const key of Object.keys(source)) if (!allowed.has(key)) return null;
  const kind = typeof source.kind === "string" ? source.kind.trim() : "";
  if (!isApprovalRequestKind(kind)) return null;
  const subject: ApprovalRuleSubject = { kind };
  for (const key of ["bot", "prompt", "title", "reason", "appName", "summary", "fullAccessOverride", "driver"] as const) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== "string" || CONTROL_CHARS.test(source[key])) return null;
    if (source[key].length > MAX_APPROVAL_RULE_TARGET || approvalRuleHoldsSecret(source[key])) return null;
    subject[key] = source[key];
  }
  if (!approvalTarget(subject) || !subject.bot?.trim() || subject.bot.length > 64) return null;
  return subject;
}

function subjectsEqual(a: ApprovalRuleSubject, b: ApprovalRuleSubject): boolean {
  return canonicalSubject(a) === canonicalSubject(b);
}

export type ParsedApprovalRule =
  | { version: 2; requestKind: string; target: string; subject: ApprovalRuleSubject; rule: string }
  | { version: 1; requestKind: string; target: string; rule: string };

/**
 * A saved rule as either a version-2 card rule or a legacy `<kind>: <target>` line. Legacy rules
 * are kept for Always Ask matching and Settings guidance, but never enforce an allow.
 */
export function parseApprovalRule(rule: unknown): ParsedApprovalRule | null {
  if (typeof rule !== "string" || CONTROL_CHARS.test(rule)) return null;
  const trimmed = rule.trim();
  if (trimmed.startsWith(APPROVAL_RULE_PREFIX)) {
    let value: unknown;
    try { value = JSON.parse(trimmed.slice(APPROVAL_RULE_PREFIX.length)); } catch { return null; }
    const subject = parseSubject(value);
    if (!subject) return null;
    return { version: 2, requestKind: subject.kind, target: approvalTarget(subject), subject, rule: trimmed };
  }
  const match = /^([a-z][a-z0-9_-]{0,31}):\s*(\S(?:.*\S)?)$/i.exec(trimmed);
  if (!match) return null;
  const requestKind = match[1]!;
  const target = ruleTarget(match[2]!);
  return target ? { version: 1, requestKind: requestKind.toLowerCase(), target, rule: trimmed } : null;
}

/** Legacy plain line builder, kept for typed Always Ask rules. Card saves use approvalCardRule. */
export function approvalRuleLine(requestKind: unknown, target: unknown): string | null {
  const kind = typeof requestKind === "string" ? requestKind.trim() : "";
  const text = ruleTarget(target);
  return kind && text ? `${kind}: ${text}` : null;
}

export function matchesApprovalRule(rule: unknown, requestKind: unknown, target: unknown): boolean {
  const parsed = parseApprovalRule(rule);
  const kind = typeof requestKind === "string" ? requestKind.trim() : "";
  const text = ruleTarget(target);
  return !!parsed && !!kind && !!text && parsed.requestKind === kind && parsed.target === text;
}

export type ApprovalRuleRefusal = "empty" | "multiline" | "non_identifying" | "secret" | "too_long";

/** Why a card can't save a versioned rule, or null when it can. */
export function approvalCardRefusal(item: ApprovalTextItem): ApprovalRuleRefusal | null {
  const kind = typeof item.requestKind === "string" ? item.requestKind.trim() : "";
  if (UNSAFE_APPROVAL_KINDS.has(kind)) return "non_identifying";
  for (const value of [item.prompt, item.title, item.reason, item.appName, item.summary, item.fullAccessOverride, cardDriver(item)]) {
    if (typeof value !== "string" || !value) continue;
    if (CONTROL_CHARS.test(value)) return "multiline";
    if (approvalRuleHoldsSecret(value)) return "secret";
    if (value.length > MAX_APPROVAL_RULE_TARGET) return "too_long";
  }
  const target = approvalTarget(item);
  const refusal = approvalRuleRefusal(target);
  if (refusal === "empty" && [item.prompt, item.title].some((value) => typeof value === "string" && value.trim().length > 0)) return "non_identifying";
  return refusal;
}

export function approvalRuleRefusal(target: unknown): ApprovalRuleRefusal | null {
  if (typeof target !== "string") return "empty";
  if (CONTROL_CHARS.test(target)) return "multiline";
  if (!target) return "empty";
  if (target.length > MAX_APPROVAL_RULE_TARGET) return "too_long";
  if (!isIdentifyingApprovalTarget(target)) return "non_identifying";
  if (approvalRuleHoldsSecret(target)) return "secret";
  return null;
}

/** A credential, a URL carrying one, or a token-shaped value. */
export function approvalRuleHoldsSecret(text: string): boolean {
  if (!text) return false;
  // Rules are JSON-encoded on disk; test raw values so quotes/backslashes cannot beat the masker.
  try {
    const json = JSON.parse(text.startsWith(APPROVAL_RULE_PREFIX) ? text.slice(APPROVAL_RULE_PREFIX.length) : text);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      return Object.values(json).some((value) => typeof value === "string" && approvalRuleHoldsSecret(value));
    }
  } catch {}
  if (redactSecrets(text).redacted) return true;
  // A URL with a user or password in it, including a bare token before @.
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i.test(text)) return true;
  if (/https?:\/\/[^\s/@]+@/i.test(text)) return true;
  // Common command-line credential flags.
  if (/(?:^|\s)(?:-u|--user)\s+(?:['"])?[^\s:'"]+:[^\s'"]+/i.test(text)) return true;
  if (/\b(?:mysql|mysqldump)\b[^\n]*\s-p(?:\s+)?\S+/i.test(text)) return true;
  if (/\bdocker\s+login\b[^\n]*\s(?:-p(?:\s+|=)?|--password(?:\s+|=)?)\S+/i.test(text)) return true;
  if (/\b(?:MYSQL_PWD|PGPASSWORD|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY)\s*=\s*\S+/i.test(text)) return true;
  if (/(?:^|\s)-u\s*[^\s:]+:[^\s]+/i.test(text)) return true;
  // A URL query or fragment carrying a credential.
  if (/[?&#](?:token|access_token|auth|key|api_key|apikey|secret|signature|sig|x-amz-signature)=[^\s&#]{8,}/i.test(text)) return true;
  return false;
}

function matchesAlwaysAsk(rule: unknown, item: ApprovalTextItem, subject: ApprovalRuleSubject): boolean {
  const parsed = parseApprovalRule(rule);
  if (!parsed) {
    // A plain typed command without a kind is still the action the person meant to always ask about.
    const target = typeof rule === "string" && !CONTROL_CHARS.test(rule) ? normalizeAction(rule) : "";
    return !!target && target === normalizeAction(approvalTarget(item));
  }
  return normalizeAction(parsed.target) === normalizeAction(approvalTarget(item));
}

function normalizeAction(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The rule that answers this pending approval, or null to leave it asking. Only versioned rules
 * saved by the current card can allow an action; legacy rules remain guidance. An Always Ask rule
 * for the same action wins over an allow, including when typed as a plain `<kind>: <target>`.
 */
export function decideApprovalRule({
  requestKind,
  target,
  item,
  alwaysAsk = [],
  allowWithoutAsking = [],
}: {
  requestKind?: unknown;
  target?: unknown;
  item?: ApprovalTextItem;
  alwaysAsk?: readonly unknown[];
  allowWithoutAsking?: readonly unknown[];
}): { rule: string } | null {
  const card: ApprovalTextItem = item ?? { requestKind, prompt: target };
  const subject = approvalRuleSubject(card);
  if (!subject) return null;
  for (const rule of alwaysAsk) if (matchesAlwaysAsk(rule, card, subject)) return null;
  for (const rule of allowWithoutAsking) {
    if (typeof rule !== "string") continue;
    const parsed = parseApprovalRule(rule);
    // Rules saved before the versioned card are guidance only.
    if (!parsed || parsed.version !== 2) continue;
    if (!subjectsEqual(parsed.subject, subject)) continue;
    if (approvalRuleHoldsSecret(rule)) return null;
    return { rule };
  }
  return null;
}

/** Saved rules as arrays of strings, whatever the settings file holds. */
export function readRules(rules: unknown): { alwaysAsk: string[]; allowWithoutAsking: string[] } {
  const source = (rules && typeof rules === "object" ? rules : {}) as { alwaysAsk?: unknown; allowWithoutAsking?: unknown };
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  return { alwaysAsk: list(source.alwaysAsk), allowWithoutAsking: list(source.allowWithoutAsking) };
}
