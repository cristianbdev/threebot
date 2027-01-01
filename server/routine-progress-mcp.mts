// The per-routine progress notes as tools on the Bots' own MCP server ("bot"). T3 starts every
// routine run in a fresh session, so a routine that works in parts keeps one note it replaces
// whole between runs. The note lives in the Bot's own folder, so the tools never name a path.
import { readRoutineProgress, ROUTINE_PROGRESS_MAX_BYTES, saveRoutineProgress } from "./routine-progress.mts";
import type { BotRef } from "./vault-mcp.mts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolArgs = Record<string, unknown>;

const threadIdProp = { type: "string", description: "Your main thread id." };
const routineIdProp = { type: "string", description: "From T3's list_scheduled_tasks." };

/** The progress tools, listed beside the Vault and Projects tools on the same server. */
export const ROUTINE_PROGRESS_TOOLS = [
  {
    name: "routine_progress_read",
    title: "Read a routine's progress note",
    description:
      "The one progress note a routine keeps between runs. Read it at the start of a run.",
    inputSchema: { type: "object", properties: { routineId: routineIdProp, threadId: threadIdProp }, required: ["routineId", "threadId"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "routine_progress_save",
    title: "Replace a routine's progress note",
    description:
      "Replace a routine's whole progress note. Write a position (\"handled up to #60\") and what is left, not a log; never passwords, keys or tokens.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: `At most ${ROUTINE_PROGRESS_MAX_BYTES} bytes; empty clears it.` },
        routineId: routineIdProp,
        threadId: threadIdProp,
      },
      required: ["content", "routineId", "threadId"],
    },
  },
];

const toolJson = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** `context.botFor` comes from the bot MCP server; it is what scopes a note to its own Bot's folder. */
export function createRoutineProgressTools({ log = (_line: string) => {} }: { log?: (line: string) => void } = {}) {
  return async function callRoutineProgressTool(
    name: string,
    args: ToolArgs = {},
    context: { botFor?: (threadId: unknown) => Promise<BotRef> } = {},
  ): Promise<ToolResult> {
    try {
      if (!context.botFor) return toolError("Progress notes need a Bot's threadId.");
      const bot = await context.botFor(args.threadId);
      if (!bot.workspaceRoot) return toolError("This Bot has no folder to keep a progress note in.");
      switch (name) {
        case "routine_progress_read":
          return toolJson(await readRoutineProgress({ botDir: bot.workspaceRoot, routineId: args.routineId }));
        case "routine_progress_save": {
          const saved = await saveRoutineProgress({ botDir: bot.workspaceRoot, routineId: args.routineId, content: args.content });
          log(`routine: ${bot.slug} saved a progress note (${saved.bytes} bytes)`);
          return toolJson(saved);
        }
        default:
          return toolError(`Unknown tool ${name}`);
      }
    } catch (error) {
      return toolError(String((error as { message?: unknown } | null | undefined)?.message ?? error));
    }
  };
}
