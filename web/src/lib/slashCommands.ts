import type { MessageKey } from "../../../shared/i18n/types.mts";
import { goalControls, type WorkGoal } from "./runtimeApi";

export type SlashCommandId =
  | "clear"
  | "side"
  | "goal"
  | "goal-pause"
  | "goal-resume"
  | "goal-clear";

export type SlashCommand = {
  id: SlashCommandId;
  /** Display token shown in the popover (e.g. "/clear", "/goal <objective>", "/goal pause"). */
  command: string;
  /** Exact text inserted into the composer on pick (never auto-executes). */
  insertText: string;
  /** Localized short description key. */
  descriptionKey: MessageKey;
  /** True when the command cannot run right now (e.g. attachments present). */
  disabled?: boolean;
};

export type SlashMenuMatch = {
  /** Slice [start, end] in the draft text that picking a command replaces. */
  start: number;
  end: number;
  /** Lowercased query after the leading '/', e.g. "", "go", "goal", "goal pa". */
  query: string;
  /** True when the user explicitly typed "/goal" (with or without trailing space/subquery). */
  explicitGoal: boolean;
  /** Non-null when the user typed "/goal " and is entering a subcommand or objective. */
  goalSubquery: string | null;
  /** True when non-whitespace text follows the matched command token. */
  hasTrailingText: boolean;
};

/** `loading`: a linked machine has not said yet, so the menu says nothing about goals. */
export type GoalSupport = "supported" | "unsupported" | "unknown" | "loading";

export type GoalCapableProvider = {
  driver?: string | null;
  version?: string | null;
  slashCommands?: ReadonlyArray<{ name?: string | null }> | null;
};

export type SlashMenuContext = {
  freshOn: boolean;
  sideChatsOn: boolean;
  embedded: boolean;
  hasAttachments: boolean;
  /** Driver of the active provider/model (e.g. "codex", "claudeAgent", "opencode", "antigravity", "pi"), or null if unknown. */
  driver: string | null;
  /** Native goal support of the active provider, when known. */
  goalSupport?: GoalSupport;
  /** Active goal on the current thread, if any. */
  goal: WorkGoal | null;
  /** Driver owning the current goal, if known. */
  goalDriver?: string | null;
};

export type SlashMenuResult = {
  commands: SlashCommand[];
  /** Optional banner shown once above disabled commands (e.g. attachments present). */
  disabledNoticeKey: MessageKey | null;
  /** Contextual status notice when commands is empty (e.g. Pi /goal unsupported or objective hint). */
  noticeKey: MessageKey | null;
};

const GOAL_ALWAYS_SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
]);

const GOAL_SUBCOMMAND_NAMES = ["pause", "resume", "clear"] as const;

function parseSemver(version: string | null | undefined): [number, number, number] | null {
  if (typeof version !== "string") return null;
  const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastVersion(version: string | null | undefined, min: [number, number, number]): boolean | null {
  const parsed = parseSemver(version);
  if (!parsed) return null;
  for (let i = 0; i < 3; i++) {
    if (parsed[i] !== min[i]) return parsed[i] > min[i];
  }
  return true;
}

/**
 * Matches T3 Code's native-goal capability rules:
 * - codex and claudeAgent always support goals.
 * - opencode requires CLI >= 2.2.5 (unknown when version is absent).
 * - antigravity advertises "goal" in provider slashCommands (unknown when commands are not yet populated).
 * - Other known drivers do not support goals; missing driver is unknown.
 */
export function resolveGoalSupport(provider: GoalCapableProvider | null | undefined): GoalSupport {
  const driver = typeof provider?.driver === "string" && provider.driver.length > 0 ? provider.driver : null;
  if (!driver) return "unknown";
  if (GOAL_ALWAYS_SUPPORTED_DRIVERS.has(driver)) return "supported";
  if (driver === "opencode") {
    const ok = isAtLeastVersion(provider?.version, [2, 2, 5]);
    return ok === null ? "unknown" : ok ? "supported" : "unsupported";
  }
  if (driver === "antigravity") {
    const cmds = provider?.slashCommands;
    if (!Array.isArray(cmds) || cmds.length === 0) return "unknown";
    return cmds.some((c) => c?.name === "goal") ? "supported" : "unsupported";
  }
  return "unsupported";
}

const COMMAND_NAMES = ["clear", "side", "btw", "goal"];

/** Whether the typed text is a whole command, so Enter sends it instead of completing it. */
export function isCompleteCommand(typed: string): boolean {
  return /^\/(?:clear|side|btw|goal(?:\s+(?:pause|resume|clear))?)\s*$/i.test(typed);
}

export function isGoalSupportedDriver(driver: string | null | undefined): boolean {
  return resolveGoalSupport(driver ? { driver } : null) === "supported";
}

/**
 * Detects an active slash-command query at the start of the composer text.
 * Returns null for paths (second '/'), multi-line text before the caret,
 * completed non-goal commands with trailing space, or free-form goal objectives.
 */
export function activeSlashQuery(text: string, caret: number): SlashMenuMatch | null {
  if (caret < 1 || caret > text.length) return null;
  const before = text.slice(0, caret);
  if (before.includes("\n") || before.includes("\r")) return null;
  const leading = before.match(/^([ \t]*)\//);
  if (!leading) return null;
  const start = leading[1].length;
  const afterSlash = before.slice(start + 1);
  // A second slash means a path or URL fragment (e.g. /home/user) — never hijack it.
  if (afterSlash.includes("/")) return null;

  const lower = afterSlash.toLowerCase();
  const spaceIndex = lower.search(/\s/);

  if (spaceIndex === -1) {
    // Extend end to the end of the current word token so mid-word carets (/go|al) replace cleanly.
    let end = caret;
    while (end < text.length && !/[\s/]/.test(text[end])) end++;
    const fullWord = text.slice(start + 1, end).toLowerCase();
    if (text[end] === "/") return null;
    // Mid-word in something else (/status, /srv): a pick would cut the user's own word in two.
    if (end > caret && !COMMAND_NAMES.some((name) => name.startsWith(fullWord))) return null;
    return {
      start,
      end,
      query: fullWord,
      explicitGoal: fullWord === "goal",
      goalSubquery: null,
      hasTrailingText: text.slice(end).trim().length > 0,
    };
  }

  const head = lower.slice(0, spaceIndex);
  // Only "/goal ..." has subcommands; "/side <prompt>", "/btw <prompt>", and "/clear ..." close the menu.
  if (head !== "goal") return null;

  const rest = lower.slice(spaceIndex + 1);
  // Once the user is typing a multi-word objective (a space after the first arg), get out of the way.
  if (/\s/.test(rest)) return null;

  let end = caret;
  while (end < text.length && !/[\s/]/.test(text[end])) end++;
  if (text[end] === "/") return null;

  const fullWord = text.slice(start + 1 + spaceIndex + 1, end).toLowerCase();
  const matchesSubcommand =
    fullWord === "" ||
    GOAL_SUBCOMMAND_NAMES.some((name) => name.startsWith(fullWord));

  if (!matchesSubcommand) return null;

  return {
    start,
    end,
    query: fullWord ? `goal ${fullWord}` : "goal",
    explicitGoal: true,
    goalSubquery: fullWord,
    hasTrailingText: text.slice(end).trim().length > 0,
  };
}

export function resolveSlashMenu(
  match: SlashMenuMatch,
  ctx: SlashMenuContext,
): SlashMenuResult {
  const disabled = ctx.hasAttachments;
  const disabledNoticeKey: MessageKey | null = disabled
    ? "chat.composer.slash.noAttachments"
    : null;

  const goalSupport: GoalSupport =
    ctx.goalSupport ?? resolveGoalSupport(ctx.driver ? { driver: ctx.driver } : null);
  const goalSupported = goalSupport === "supported";

  // Explicit "/goal" or "/goal ..." on an unknown or unsupported harness (e.g. Pi, old OpenCode): show contextual notice.
  if (match.explicitGoal && !goalSupported) {
    return {
      commands: [],
      disabledNoticeKey: null,
      noticeKey:
        goalSupport === "unsupported"
          ? "chat.composer.slash.goalUnsupported"
          : goalSupport === "loading" ? null : "chat.composer.slash.goalAvailabilityUnknown",
    };
  }

  // Subcommand mode: "/goal " or "/goal pa" / "/goal cl" / "/goal re"
  if (match.goalSubquery !== null) {
    // Subcommands take no extra arguments, so omit them when trailing text is already present.
    if (match.hasTrailingText) {
      return { commands: [], disabledNoticeKey: null, noticeKey: null };
    }
    const goalDriver = ctx.goalDriver ?? ctx.driver ?? "";
    const controls =
      goalDriver === "opencode" && ctx.goal
        ? [
            ...(ctx.goal.status === "complete"
              ? []
              : [ctx.goal.status === "active" ? ("pause" as const) : ("resume" as const)]),
            "clear" as const,
          ]
        : goalControls(goalDriver, ctx.goal);
    const subcommands: SlashCommand[] = [];
    for (const control of controls) {
      if (match.goalSubquery && !control.startsWith(match.goalSubquery)) continue;
      if (control === "pause") {
        subcommands.push({
          id: "goal-pause",
          command: "/goal pause",
          insertText: "/goal pause",
          descriptionKey: "chat.composer.slash.goalPauseDesc",
          disabled,
        });
      } else if (control === "resume") {
        subcommands.push({
          id: "goal-resume",
          command: "/goal resume",
          insertText: "/goal resume",
          descriptionKey: "chat.composer.slash.goalResumeDesc",
          disabled,
        });
      } else if (control === "clear") {
        subcommands.push({
          id: "goal-clear",
          command: "/goal clear",
          insertText: "/goal clear",
          descriptionKey: "chat.composer.slash.goalClearDesc",
          disabled,
        });
      }
    }
    if (subcommands.length > 0) {
      return { commands: subcommands, disabledNoticeKey, noticeKey: null };
    }
    return {
      commands: [],
      disabledNoticeKey: null,
      noticeKey: match.goalSubquery === "" ? "chat.composer.slash.goalObjectiveHint" : null,
    };
  }

  // Top-level commands available in this conversation context.
  const all: { aliases: string[]; item: SlashCommand }[] = [];
  if (ctx.freshOn && !match.hasTrailingText) {
    all.push({
      aliases: ["clear"],
      item: {
        id: "clear",
        command: "/clear",
        insertText: "/clear",
        descriptionKey: "chat.composer.slash.clearDesc",
        disabled,
      },
    });
  }
  if (ctx.sideChatsOn && !ctx.embedded) {
    all.push({
      aliases: ["side", "btw"],
      item: {
        id: "side",
        command: "/side <prompt>",
        insertText: "/side ",
        descriptionKey: "chat.composer.slash.sideDesc",
        disabled,
      },
    });
  }
  if (goalSupported) {
    all.push({
      aliases: ["goal"],
      item: {
        id: "goal",
        command: "/goal <objective>",
        insertText: "/goal ",
        descriptionKey: "chat.composer.slash.goalDesc",
        disabled,
      },
    });
  }

  const filtered = all
    .filter(({ aliases }) => aliases.some((name) => name.startsWith(match.query)))
    .map(({ item }) => item);

  if (filtered.length === 0) {
    // Stay quiet for unknown slash commands (e.g. harness-native /compact) instead of claiming they don't exist.
    return { commands: [], disabledNoticeKey: null, noticeKey: null };
  }

  return { commands: filtered, disabledNoticeKey, noticeKey: null };
}

export function applySlashCommand(
  text: string,
  match: SlashMenuMatch,
  command: SlashCommand,
): { text: string; caret: number } {
  const after = text.slice(match.end);
  const insert =
    command.insertText.endsWith(" ") && after.startsWith(" ")
      ? command.insertText.slice(0, -1)
      : command.insertText;
  const next = text.slice(0, match.start) + insert + after;
  return { text: next, caret: match.start + command.insertText.length };
}

/**
 * Computes the draft edit and caret position for "+ -> Commands", or null when
 * opening the slash menu would produce no commands or notice for the current draft
 * (e.g. only /clear is available with existing prose, or a path like /home/user).
 */
export function previewSlashMenuOpen(
  text: string,
  ctx: SlashMenuContext,
): { nextText: string; caret: number } | null {
  const alreadySlashed = text.trimStart().startsWith("/");
  const nextText = alreadySlashed ? text : text ? `/ ${text}` : "/";
  const caret = alreadySlashed ? nextText.length : 1;
  const match = activeSlashQuery(nextText, caret);
  if (!match) return null;
  const result = resolveSlashMenu(match, ctx);
  if (result.commands.length === 0 && result.noticeKey === null) return null;
  // Every command is off (an attachment is waiting), so a slash would only be sent as text.
  if (nextText !== text && result.commands.length > 0 && result.commands.every((command) => command.disabled)) return null;
  return { nextText, caret };
}
