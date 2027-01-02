// What a paired browser (X-Threebot-Device) may ask T3 Code for. The gateway's own T3 token can open terminals, write
// files and issue sign-ins, so a browser key gets a list of its own: the calls the chat makes, and nothing else.
// It limits the key, not the Bots: a Bot told to do something still does it, in a chat the owner can see.

/** HTTP under /t3/, as T3 Code sees the path (without /t3 or /t3/environments/<id>). */
export function isDeviceT3Path(method: string, path: string): boolean {
  // Nothing the chat asks for has these, and T3 may read them as another path than this check does.
  if (/%2f|%5c|%2e|\\|\/\/|\/\.\.?(\/|$)/i.test(path)) return false;
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") {
    return path === "/.well-known/t3/environment" || path === "/api/voice/status"
      || path.startsWith("/api/orchestration/") || path.startsWith("/api/assets/");
  }
  if (m === "POST" && path === "/api/voice/transcribe") return true;
  return (m === "POST" || m === "PUT") && path.startsWith("/api/attachments/upload/");
}

/** WebSockets: the chat and live dictation. Not the Bots' screen, which takes clicks and keys. */
export function isDeviceUpgradePath(pathname: string): boolean {
  return pathname === "/t3/ws" || /^\/t3\/environments\/[a-zA-Z0-9_-]{1,128}\/ws$/.test(pathname)
    || pathname === "/api/voice/cloud/live";
}

const CALLS = new Set([
  "agentFeedback.answerRequest",
  "assets.createUrl",
  "attachments.createUploadUrl",
  "orchestration.dispatchCommand",
  "orchestration.forceStopThread",
  "orchestration.getArchivedShellSnapshot",
  "orchestration.getOlderSettledThreads",
  "orchestration.getThreadFamily",
  "orchestration.getThreadHistoryPage",
  "orchestration.getThreadProjection",
  "orchestration.getTurnDiff",
  "orchestration.searchThread",
  "orchestration.searchThreads",
  "orchestration.subscribePromptSuggestion",
  "orchestration.subscribeShell",
  "orchestration.subscribeThread",
  "peerLinks.subscribeThread",
  "preview.list",
  "pullRequests.checks",
  "pullRequests.detail",
  "server.getConfig",
  "server.getSettings",
  "server.refreshProviders",
  "server.setHtmlPreviewTheme",
  "subscribeDeviceState",
  "subscribePreviewEvents",
  "subscribeServerConfig",
]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Choosing a Bot's model from the chat is a project change; its folder, scripts and the rest are not the chat's. */
const MODEL_CHANGE = new Set(["type", "commandId", "projectId", "defaultModelSelection"]);

export function isDeviceCall(tag: unknown, payload: unknown): boolean {
  if (tag === "projects.mutate") {
    return isRecord(payload) && payload.type === "project.update" && "defaultModelSelection" in payload
      && Object.keys(payload).every((key) => MODEL_CHANGE.has(key));
  }
  if (typeof tag !== "string" || !CALLS.has(tag)) return false;
  if (tag !== "orchestration.dispatchCommand") return true;
  // A project command can set what runs when a worktree is made.
  return isRecord(payload) && typeof payload.type === "string" && !payload.type.startsWith("project.");
}

const REFUSED = "A paired browser can't do this. Open Threebot in a normal tab.";
const refusal = (requestId: string) => ({
  _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "PairedBrowserRefused", message: REFUSED } }] },
});

/**
 * One message from a paired browser: what to pass on and what to answer here. Null when it isn't T3's protocol, and
 * the connection ends. What passes is written anew, so T3 reads exactly what was checked.
 */
export function filterDeviceMessage(text: string): { forward: string | null; refused: string[] } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  const refused: string[] = [];
  const allowed: unknown[] = [];
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isRecord(message)) return null;
    switch (message._tag) {
      case "Ping": case "Ack": case "Interrupt": case "Eof":
        allowed.push(message);
        break;
      case "Request":
        if (typeof message.id !== "string") return null;
        if (isDeviceCall(message.tag, message.payload)) allowed.push(message);
        else refused.push(JSON.stringify(refusal(message.id)));
        break;
      default:
        return null;
    }
  }
  return { forward: allowed.length ? JSON.stringify(Array.isArray(parsed) ? allowed : allowed[0]) : null, refused };
}
