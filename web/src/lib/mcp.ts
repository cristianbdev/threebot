// T3 Code's MCP servers through the gateway (/api/mcp, docs/mcp.md). A secret only ever comes back as
// `{ stored }`; the app sends a new one as `{ secret }` and `{ stored: true }` to keep it.
import type { TurnItem } from "./types";

export type McpValue = string | { stored: boolean };
export type McpValueInput = string | { secret: string } | { stored: true };
export type McpServer = {
  enabled: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValue>;
  url?: string; headers?: Record<string, McpValue>; oauth?: { clientId: string; clientSecret?: McpValue };
};
export type McpServerInput = {
  enabled?: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValueInput>;
  url?: string; headers?: Record<string, McpValueInput>; oauth?: { clientId: string; clientSecret?: McpValueInput };
};
export type McpList = { supported: boolean; servers: Record<string, McpServer>; projects: Record<string, Record<string, McpServer>> };
export type McpEffective = { name: string; enabled: boolean };
/** A staged handshake before saving. `auth-required` is reachable but needs its sign-in, not a failure. */
export type McpVerify = {
  supported: boolean; skipped: boolean; status: "ok" | "auth-required" | "skipped";
  transport: "stdio" | "http" | "none"; toolCount: number; protocolVersion?: string; withheld?: string[]; message?: string;
};

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: init.body ? { "content-type": "application/json" } : undefined });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  if (init.method === "PUT" || init.method === "DELETE") changed();
  return body as T;
}

// Every mounted list and sign-in card re-reads after a change made anywhere in the app.
const listeners = new Set<() => void>();
export function onMcpChange(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
/** Also called for the gateway's `mcp` event, so a change on another device shows here too. */
export const notifyMcpChange = () => listeners.forEach((listener) => listener());
const changed = notifyMcpChange;
const name = (value: string) => encodeURIComponent(value);
export const mcpApi = {
  list: () => req<McpList>("/api/mcp"),
  save: (server: string, input: McpServerInput) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/servers/${name(server)}`, { method: "PUT", body: JSON.stringify(input) }),
  /** Initialize + tools/list against the edited copy; nothing is saved. */
  verify: (server: string, input: McpServerInput, projectId?: string) => req<McpVerify>("/api/mcp/verify", { method: "POST", body: JSON.stringify({ name: server, ...(projectId ? { projectId } : {}), input }) }),
  remove: (server: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/servers/${name(server)}`, { method: "DELETE" }),
  saveForBot: (projectId: string, server: string, input: McpServerInput) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/projects/${name(projectId)}/servers/${name(server)}`, { method: "PUT", body: JSON.stringify(input) }),
  inherit: (projectId: string, server: string) => req<{ servers: Record<string, McpServer> }>(`/api/mcp/projects/${name(projectId)}/servers/${name(server)}`, { method: "DELETE" }),
  /** What T3 gives the Bot's sessions (`tools.list`); null on a T3 Code that can't say. */
  effective: (projectId: string) => req<{ servers: McpEffective[] | null }>(`/api/mcp/projects/${name(projectId)}/effective`),
  /** A linked machine's servers, read-only, secrets only as `{ stored }`. */
  machine: (environmentId: string) => req<{ supported: boolean; servers: Record<string, McpServer> }>(`/api/mcp/machines/${name(environmentId)}`),
  signInStart: (notice: McpSignInNotice) => req<{ authorizationUrl: string | null; signedInAt: string | null }>("/api/mcp/sign-in/start", { method: "POST", body: JSON.stringify(signInTarget(notice)) }),
  /** Whether the agent already finished the sign-in on its own page (a browser on the agent's machine). */
  signInCheck: (notice: McpSignInNotice) => req<{ signedIn: boolean }>("/api/mcp/sign-in/check", { method: "POST", body: JSON.stringify(signInTarget(notice)) }),
  signInComplete: (notice: McpSignInNotice, callbackUrl: string) => req<{ signedInAt: string | null }>("/api/mcp/sign-in/complete", { method: "POST", body: JSON.stringify({ ...signInTarget(notice), callbackUrl }) }),
};

/** What a row shows for a server: its command line or URL, never a secret. */
export function serverSummary(server: McpServer) {
  return server.command !== undefined ? [server.command, ...(server.args ?? [])].join(" ") : server.url ?? "";
}

/** A server sent back as it is, its secrets kept, with `enabled` changed (a Bot's own server has no switch-only entry). */
export function asInput(server: McpServer, enabled = server.enabled): McpServerInput {
  const keep = (values: Record<string, McpValue> = {}) => Object.fromEntries(Object.entries(values).flatMap(([key, value]): [string, McpValueInput][] =>
    typeof value === "string" ? [[key, value]] : value.stored ? [[key, { stored: true }]] : []));
  if (server.command !== undefined) return { enabled, command: server.command, args: server.args ?? [], env: keep(server.env) };
  return { enabled, url: server.url, headers: keep(server.headers),
    ...(server.oauth ? { oauth: { clientId: server.oauth.clientId, ...(typeof server.oauth.clientSecret === "object" && server.oauth.clientSecret.stored ? { clientSecret: { stored: true } as const } : {}) } } : {}) };
}

/** A server copied from another machine: its definition, with every secret left for the user to enter here. */
export function withoutSecrets(server: McpServer): McpServer {
  const blank = (values?: Record<string, McpValue>) => values && Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === "string" ? value : { stored: false }]));
  return { ...server, env: blank(server.env), headers: blank(server.headers),
    ...(server.oauth ? { oauth: { clientId: server.oauth.clientId, ...(server.oauth.clientSecret !== undefined ? { clientSecret: { stored: false } } : {}) } } : {}) };
}

/** T3's notice that an agent session needs a server signed in (Claude, Codex): `system_notice` with `mcpSignIn`. */
export type McpSignInNotice = { threadId: string; providerThreadId: string; server: string; at: string; itemId: string };
const signInTarget = ({ threadId, providerThreadId, server }: McpSignInNotice) => ({ threadId, providerThreadId, server });

/** The latest sign-in notice per server in a thread, skipping ones signed in since. */
export function signInNotices(items: TurnItem[]): McpSignInNotice[] {
  const latest = new Map<string, McpSignInNotice>();
  for (const item of items) {
    const server = item.type === "system_notice" ? item.mcpSignIn?.server : undefined;
    if (typeof server !== "string" || !server || typeof item.providerThreadId !== "string") continue;
    const at = item.startedAt ?? item.updatedAt;
    const previous = latest.get(server);
    if (!previous || previous.at < at) latest.set(server, { threadId: item.threadId, providerThreadId: item.providerThreadId, server, at, itemId: item.id });
  }
  return [...latest.values()].filter((notice) => !signedInSince(notice));
}

// Signed in after a notice: kept on this device (as the notice's own time, so clocks don't matter) so a done notice
// doesn't ask again. T3 raises a new, later notice if it needs one.
const SIGNED_IN = "threebot.mcpSignedIn";
function signedInMap(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(SIGNED_IN) ?? "{}") ?? {}; } catch { return {}; }
}
const signInKey = (notice: McpSignInNotice) => `${notice.threadId}\n${notice.server}`;
export function signedInSince(notice: McpSignInNotice) {
  const at = signedInMap()[signInKey(notice)];
  return typeof at === "string" && at >= notice.at;
}
export function markSignedIn(notice: McpSignInNotice) {
  try { localStorage.setItem(SIGNED_IN, JSON.stringify({ ...signedInMap(), [signInKey(notice)]: notice.at })); } catch { /* private mode: it asks again */ }
  changed();
}
