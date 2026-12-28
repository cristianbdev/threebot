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

export type SlashMenuContext = {
  freshOn: boolean;
  sideChatsOn: boolean;
  embedded: boolean;
  hasAttachments: boolean;
  /** Driver of the active provider/model (e.g. "codex", "claudeAgent", "opencode", "antigravity", "pi"), or null if unknown. */
  driver: string | null;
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

const GOAL_SUPPORTED_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "opencode",
  "antigravity",
]);

const GOAL_SUBCOMMAND_NAMES = ["pause", "resume", "clear"] as const;

export function isGoalSupportedDriver(driver: string | null | undefined): boolean {
  return typeof driver === "string" && GOAL_SUPPORTED_DRIVERS.has(driver);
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
    // Prose glued to the slash (e.g. "/hola" from + -> Commands) is user text, not the command token.
    if (!["clear", "side", "btw", "goal"].some((name) => name.startsWith(fullWord))) end = caret;
    return {
      start,
      end,
      query: lower,
      explicitGoal: lower === "goal" || fullWord === "goal",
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

  const trimmedRest = rest.trim();
  const matchesSubcommand =
    trimmedRest === "" ||
    GOAL_SUBCOMMAND_NAMES.some((name) => name.startsWith(trimmedRest));

  if (!matchesSubcommand) return null;

  return {
    start,
    end,
    query: `goal ${trimmedRest}`.trimEnd(),
    explicitGoal: true,
    goalSubquery: trimmedRest,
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

  const driverKnown = typeof ctx.driver === "string" && ctx.driver.length > 0;
  const goalSupported = isGoalSupportedDriver(ctx.driver);

  // Explicit "/goal" or "/goal ..." on an unknown or unsupported harness (e.g. Pi): show contextual notice.
  if (match.explicitGoal && !goalSupported) {
    return {
      commands: [],
      disabledNoticeKey: null,
      noticeKey: driverKnown
        ? "chat.composer.slash.goalUnsupported"
        : "chat.composer.slash.goalAvailabilityUnknown",
    };
  }

  // Subcommand mode: "/goal " or "/goal pa" / "/goal cl" / "/goal re"
  if (match.goalSubquery !== null) {
    // Subcommands take no extra arguments, so omit them when trailing text is already present.
    if (match.hasTrailingText) {
      return { commands: [], disabledNoticeKey: null, noticeKey: null };
    }
    const controls = goalControls(ctx.goalDriver ?? ctx.driver ?? "", ctx.goal);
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
