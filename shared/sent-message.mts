// Messages a Bot shows the user through a T3 Code tool instead of its reply: `send_to_user` before a turn
// ends, and `message_user`, the only way a captain (a thread that only runs other threads) speaks. The
// app, the previews and push show them as the Bot's own words, as T3 Code does.

const TOOL = "(?:send_to|message)_user(?:\\s+completed?)?$";
/** T3's own server, under every name a harness gives it. Another MCP server's tool of the same name never speaks for the Bot. */
const T3_TOOL = new RegExp(`^(?:mcp__t3[-_]?code(?:[-_]direct)?__${TOOL}|(?!mcp__)(?:(?:mcp[-_])?t3[-_ ]?code(?:[-_]direct)?(?:__|[-_.:/ ]|\\s*·\\s*)(?:\\S*_)?)?${TOOL})`, "i");
/** OpenCode's Code Mode reports the T3 tools a script called as one item. */
const CODE_MODE = "execute";

/** The message in a tool's result, in whatever envelope the harness stored it. A failed call showed nothing. */
function shownText(value: unknown, depth = 0): string | null {
  if (depth > 6) return null;
  if (typeof value === "string") {
    if (!/^\s*[[{]/.test(value)) return null;
    try { return shownText(JSON.parse(value), depth + 1); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const block = entry?.type === "content" ? entry.content : entry;
      const text = shownText(block?.text, depth + 1);
      if (text) return text;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  if (result.isError === true || result.is_error === true || result.error != null || result._tag === "OrchestratorMcpFailure") return null;
  if (typeof result.sentMessage === "string") return result.sentMessage.trim() ? result.sentMessage : null;
  return shownText(result.structuredContent, depth + 1) ?? shownText(result.content, depth + 1);
}

/** What a `send_to_user` or `message_user` call showed the user, or null for any other item. */
export function sentMessage(item: { type?: unknown; status?: unknown; toolName?: unknown; output?: unknown } | null | undefined): string | null {
  if (item?.type !== "dynamic_tool" || item.status !== "completed" || typeof item.toolName !== "string") return null;
  return item.toolName === CODE_MODE || T3_TOOL.test(item.toolName) ? shownText(item.output) : null;
}

/** Whether a reply is a captain's note to itself: from its promotion on, the user reads only what it sends. */
export function isCaptainNote(startedAt: string | null | undefined, captainSince: unknown): boolean {
  return typeof captainSince === "string" && !!startedAt && Date.parse(startedAt) >= Date.parse(captainSince);
}
