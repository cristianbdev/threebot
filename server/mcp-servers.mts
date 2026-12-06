// T3 Code's MCP servers (settings `mcpServers` and each project's `projectSettingsOverrides[id].mcpServers`),
// read and written for the app. Secrets are write-only: the browser sends one as `{ secret }`, it goes to T3
// as a `sensitive` value (T3 moves it to its secret store), and every answer shows it only as `{ stored }`.
// See docs/mcp.md for the T3 contract this follows.

import { McpVerifyError, verifyMcpServer as probeMcpServer, type VerifyServer, type VerifyValue } from "./mcp-verify.mts";

/** A value as the app sees it: plain text, or a secret it can only know is there. */
export type McpValue = string | { stored: boolean };
/** A value the app sends: plain text, a new secret, or "keep the stored one". */
export type McpValueInput = string | { secret: string } | { stored: true };

export type McpServerView = {
  enabled: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValue>;
  url?: string; headers?: Record<string, McpValue>; oauth?: { clientId: string; clientSecret?: McpValue };
};
export type McpServerInput = {
  enabled?: boolean;
  command?: string; args?: string[]; env?: Record<string, McpValueInput>;
  url?: string; headers?: Record<string, McpValueInput>; oauth?: { clientId: string; clientSecret?: McpValueInput };
};

// T3's settings shapes (packages/contracts/src/agentTools.ts).
type T3Variable = { name: string; value: string; sensitive?: boolean; valueRedacted?: boolean };
type T3Transport =
  | { type: "stdio"; command: string; args?: string[]; env?: T3Variable[] }
  | { type: "http"; url: string; headers?: T3Variable[]; oauth?: { clientId: string; clientSecret?: Omit<T3Variable, "name"> } };
type T3Entry = { enabled?: boolean; transport?: T3Transport };
type T3Servers = Record<string, T3Entry>;

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** T3's rule for a server name: every provider accepts it as a key and tool prefix. */
export function validServerName(name: string) {
  return /^[a-z][a-z0-9_-]{0,47}$/.test(name) && name !== "t3-code" && name !== "t3-code-direct";
}
function checkName(name: string) {
  if (name === "t3-code" || name === "t3-code-direct") throw failure(`"${name}" is reserved for T3 Code.`);
  if (!validServerName(name)) throw failure("Use lowercase letters, digits, - and _, starting with a letter (up to 48).");
}
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isSecret = (variable: Omit<T3Variable, "name">) => variable.sensitive === true || variable.valueRedacted === true;
const viewValue = (variable: Omit<T3Variable, "name">): McpValue =>
  isSecret(variable) ? { stored: variable.valueRedacted === true || variable.value !== "" } : variable.value;
const viewValues = (variables: T3Variable[] = []) => Object.fromEntries(variables.map((variable) => [variable.name, viewValue(variable)]));

/** One server as the app shows it, the same shape T3's `t3_mcp_servers_read` gives. Never carries a secret. */
export function viewServer({ enabled = true, transport }: T3Entry): McpServerView {
  if (!transport) return { enabled };
  if (transport.type === "stdio") return { enabled, command: transport.command, args: [...(transport.args ?? [])], env: viewValues(transport.env) };
  return {
    enabled, url: transport.url, headers: viewValues(transport.headers),
    // A client secret is a secret even when it was typed into settings.json as plain text.
    ...(transport.oauth ? { oauth: { clientId: transport.oauth.clientId, ...(transport.oauth.clientSecret ? { clientSecret: { stored: transport.oauth.clientSecret.valueRedacted === true || transport.oauth.clientSecret.value !== "" } } : {}) } } : {}),
  };
}
export const viewServers = (servers: T3Servers = {}) => Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, viewServer(entry)]));

// A value typed into another machine's settings.json in plain text can still be a key. One whose name says it's a
// credential is shown as stored, unless it only names an environment variable (`${GITHUB_TOKEN}`).
const CREDENTIAL_NAME = /auth|token|key|secret|passw|cookie|session|credential|bearer/i;

/** Not a URL even with `http://` in front, so T3 refuses it before an agent sees it. */
const UNPARSEABLE_ADDRESS = "http://[";

/** A linked machine's answer from `t3_mcp_servers_read`, re-checked so nothing but `{ stored }` passes for a secret. */
export function sanitizeView(servers: unknown): Record<string, McpServerView> {
  const values = (record: unknown) => Object.fromEntries(Object.entries(record && typeof record === "object" ? record : {})
    .map(([name, value]) => [name, typeof value === "string" && (!CREDENTIAL_NAME.test(name) || !value || /^\$\{[^}]+\}$/.test(value.trim()))
      ? value
      : { stored: typeof value === "string" ? true : Boolean((value as { stored?: unknown })?.stored) }]));
  return Object.fromEntries(Object.entries(servers && typeof servers === "object" ? servers : {}).filter(([name]) => validServerName(name)).map(([name, raw]) => {
    const server = (raw ?? {}) as Record<string, any>;
    const view: McpServerView = { enabled: server.enabled !== false };
    if (typeof server.command === "string") Object.assign(view, { command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], env: values(server.env) });
    else if (typeof server.url === "string") {
      Object.assign(view, { url: server.url, headers: values(server.headers) });
      if (typeof server.oauth?.clientId === "string") view.oauth = { clientId: server.oauth.clientId, ...(server.oauth.clientSecret !== undefined ? { clientSecret: { stored: typeof server.oauth.clientSecret === "string" ? server.oauth.clientSecret !== "" : Boolean(server.oauth.clientSecret?.stored) } } : {}) };
    }
    return [name, view];
  }));
}

/** Every secret an input carries, so an error that echoes one can be cleaned. */
export function secretsIn(input: McpServerInput | null | undefined): string[] {
  const all = [...Object.values(input?.env ?? {}), ...Object.values(input?.headers ?? {}), ...(input?.oauth?.clientSecret !== undefined ? [input.oauth.clientSecret] : [])];
  return all.flatMap((value) => (typeof value === "string" ? (value && value === input?.oauth?.clientSecret ? [value] : []) : value && typeof value === "object" && "secret" in value && value.secret ? [value.secret] : []));
}

function toVariable(name: string, value: McpValueInput, stored: Set<string>): T3Variable {
  if (typeof value === "string") return { name, value, sensitive: false };
  if (value && typeof value === "object" && "secret" in value && typeof value.secret === "string" && value.secret) return { name, value: value.secret, sensitive: true };
  if (value && typeof value === "object" && "stored" in value && value.stored === true) {
    if (!stored.has(name)) throw failure(`No secret is stored for ${name}. Enter it again.`);
    return { name, value: "", sensitive: true, valueRedacted: true };
  }
  throw failure(`${name} needs a value.`);
}

/** The T3 settings entry for an input, checked as T3 checks it. `existing` says which secrets are stored. */
export function toT3Entry(input: McpServerInput, existing?: T3Entry): T3Entry {
  if (!isRecord(input)) throw failure("Give the server's command or URL.");
  if (input.args !== undefined && (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== "string"))) throw failure("Arguments must be a list of text.");
  for (const field of ["env", "headers"] as const) if (input[field] !== undefined && !isRecord(input[field])) throw failure(`${field === "env" ? "Environment variables" : "Headers"} must be name and value pairs.`);
  const command = typeof input.command === "string" ? input.command.trim() : "";
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (Boolean(command) === Boolean(url)) throw failure("Give either a command or a URL.");
  if (command && (input.headers || input.oauth)) throw failure("Headers and OAuth go with a URL.");
  if (url && (input.args || input.env)) throw failure("Arguments and environment variables go with a command.");
  if (url && !/^https?:\/\//i.test(url)) throw failure("The URL must start with http:// or https://.");
  const old = existing?.transport;
  const sameKind = old && (old.type === "stdio") === Boolean(command);
  const oldVariables = !sameKind ? [] : old.type === "stdio" ? old.env ?? [] : old.headers ?? [];
  const stored = new Set(oldVariables.filter((variable) => isSecret(variable) && (variable.valueRedacted || variable.value)).map((variable) => variable.name));
  const variables = Object.entries((command ? input.env : input.headers) ?? {}).map(([name, value]) => {
    if (!name.trim()) throw failure("A variable or header needs a name.");
    return toVariable(name.trim(), value, stored);
  });
  const enabled = input.enabled !== false;
  if (command) return { enabled, transport: { type: "stdio", command, args: [...(input.args ?? [])], env: variables } };
  let oauth;
  if (input.oauth) {
    const clientId = String(input.oauth.clientId ?? "").trim();
    if (!clientId) throw failure("The OAuth client needs its client ID.");
    const oldSecret = sameKind && old.type === "http" ? old.oauth?.clientSecret : undefined;
    // Typed plain, a client secret still goes to the secret store.
    const given = typeof input.oauth.clientSecret === "string" ? (input.oauth.clientSecret ? { secret: input.oauth.clientSecret } : undefined) : input.oauth.clientSecret;
    const secret = given === undefined ? undefined
      : toVariable("clientSecret", given, new Set(oldSecret && isSecret(oldSecret) && (oldSecret.valueRedacted || oldSecret.value) ? ["clientSecret"] : []));
    oauth = { clientId, ...(secret ? { clientSecret: { value: secret.value, sensitive: secret.sensitive, ...(secret.valueRedacted ? { valueRedacted: true } : {}) } } : {}) };
  }
  return { enabled, transport: { type: "http", url, headers: variables, ...(oauth ? { oauth } : {}) } };
}

type Rpc = (tag: string, payload: object) => Promise<any>;
type McpTool = (tool: string, args: Record<string, unknown>) => Promise<any>;

/** A T3 failure as the app may show it: T3's own message, with any secret the request carried taken out. */
function cleanError(error: unknown, secrets: string[], fallback: string) {
  // With a secret in the request, nothing T3 said is shown: it could repeat the secret in some other encoding.
  if (secrets.length) return failure(`${fallback}.`, 502);
  let message = String((error as Error)?.message ?? "");
  if (message.startsWith("defect:")) return failure(`${fallback}.`, 502);
  try { const parsed = JSON.parse(message); message = String(parsed?.message ?? parsed?.detail ?? ""); } catch { /* T3's text as it came */ }
  return failure(message && message.length < 400 ? `${fallback}: ${message}` : `${fallback}.`, 502);
}

/** A T3 transport as the verifier takes it. A redacted secret stays `{ stored }`, never a value. */
function verifyTransport(transport: T3Transport): VerifyServer {
  const values = (variables: T3Variable[] = []) => Object.fromEntries(variables.map((variable): [string, VerifyValue] => [variable.name,
    isSecret(variable) ? (variable.valueRedacted || !variable.value ? { stored: true } : { secret: variable.value }) : variable.value]));
  if (transport.type === "stdio") return { command: transport.command, args: [...(transport.args ?? [])], env: values(transport.env) };
  return { url: transport.url, headers: values(transport.headers) };
}

export function createMcpServers({ rpc, mcpTool }: { rpc: Rpc; mcpTool: McpTool }) {
  async function settings() {
    const value = await rpc("server.getSettings", {}).catch(() => null) ?? (await rpc("server.getConfig", {}).catch(() => null))?.settings;
    if (!value) throw failure("T3 Code didn't answer. Try again in a moment.", 503);
    return value;
  }
  // T3 Code before MCP server settings (late 2026) has no `mcpServers`; the app then shows nothing to manage.
  const supported = (value: any) => Boolean(value && typeof value.mcpServers === "object" && value.mcpServers);

  async function list() {
    const value = await settings();
    if (!supported(value)) return { supported: false, servers: {}, projects: {} };
    const projects = Object.fromEntries(Object.entries(value.projectSettingsOverrides ?? {})
      .flatMap(([id, entry]: [string, any]) => (entry?.mcpServers && Object.keys(entry.mcpServers).length ? [[id, viewServers(entry.mcpServers)]] : [])));
    return { supported: true, servers: viewServers(value.mcpServers), projects };
  }

  // Writes read, change and send back whole entries, so one at a time keeps two saves from undoing each other.
  let writing: Promise<unknown> = Promise.resolve();
  const serial = <T,>(work: () => Promise<T>): Promise<T> => { const next = writing.then(work, work); writing = next.catch(() => {}); return next; };
  const own = (record: any, name: string): any => (isRecord(record) && Object.hasOwn(record, name) ? record[name] : undefined);

  const save = (name: string, input: McpServerInput | null) => serial(async () => {
    checkName(name);
    const value = await settings();
    if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
    const entry = input === null ? null : toT3Entry(input, own(value.mcpServers, name));
    let saved;
    try { saved = await rpc("server.updateSettings", { patch: { mcpServers: { [name]: entry } } }); }
    catch (error) { throw cleanError(error, secretsIn(input), `T3 Code didn't save ${name}`); }
    return { supported: true, servers: viewServers(saved?.mcpServers ?? {}) };
  });

  /**
   * Check a proposed entry without saving it. A disabled server needs no handshake. The answer
   * never carries a secret; `auth-required` is a reachable HTTP server that needs its sign-in.
   */
  const verify = async (name: string, input: McpServerInput, projectId?: string) => {
    checkName(name);
    if (!isRecord(input)) throw failure("Give the server's command or URL.");
    if (projectId !== undefined && !/^[\w:.-]{1,256}$/.test(projectId)) throw failure("Invalid project.");
    const value = await settings();
    if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
    // Switching a server off is not a connection change: nothing to start.
    if (input.enabled === false && input.command === undefined && input.url === undefined) return { supported: true, skipped: true, status: "skipped" as const, transport: "none" as const, toolCount: 0 };
    const current = projectId ? own(value.projectSettingsOverrides, projectId)?.mcpServers : value.mcpServers;
    const entry = toT3Entry(input, own(current, name));
    if (entry.enabled === false) return { supported: true, skipped: true, status: "skipped" as const, transport: "none" as const, toolCount: 0 };
    try {
      const report = await probeMcpServer(verifyTransport(entry.transport!));
      return { supported: true, skipped: false, ...report };
    } catch (error) {
      if (error instanceof McpVerifyError) throw failure(error.message, error.status);
      throw failure("Couldn't verify the server.", 502);
    }
  };

  /** A project's entry: its own server (`command`/`url`), only `{ enabled }` to switch the environment's, or null to inherit. */
  const saveProject = (projectId: string, name: string, input: McpServerInput | null) => serial(async () => {
    checkName(name);
    if (!/^[\w:.-]{1,256}$/.test(projectId)) throw failure("Invalid project.");
    const value = await settings();
    if (!supported(value)) throw failure("This T3 Code can't manage MCP servers. Update T3 Code first.", 409);
    const current = own(value.projectSettingsOverrides, projectId) ?? {};
    let entry: T3Entry | null = null;
    if (input && (input.command !== undefined || input.url !== undefined)) entry = toT3Entry(input, own(current.mcpServers, name));
    else if (input) {
      if (input.args !== undefined || input.env !== undefined || input.headers !== undefined || input.oauth !== undefined) throw failure("Give a command or URL, or only enabled to switch the global server.");
      if (!own(value.mcpServers, name)) throw failure("There's no server by that name to switch.");
      entry = { enabled: input.enabled !== false };
    }
    const servers = { ...(current.mcpServers ?? {}) };
    if (entry) servers[name] = entry; else delete servers[name];
    // T3 replaces a project's whole entry, so the rest of it goes back as read (secrets stay redacted, which keeps them).
    let saved;
    try { saved = await rpc("server.updateSettings", { patch: { projectSettingsOverrides: { [projectId]: { ...current, mcpServers: servers } } } }); }
    catch (error) { throw cleanError(error, secretsIn(input), `T3 Code didn't save ${name}`); }
    return { supported: true, servers: viewServers(saved?.projectSettingsOverrides?.[projectId]?.mcpServers ?? {}) };
  });

  /** What a project's (or thread's) sessions get. Null when this T3 Code can't say (`tools.list` is newer). */
  async function effective(target: { projectId?: string; threadId?: string }) {
    try {
      const value = await rpc("tools.list", target);
      return Array.isArray(value?.mcpServers) ? value.mcpServers.map((server: any) => ({
        name: String(server.name), summary: String(server.summary ?? ""), definedBy: server.definedBy === "project" ? "project" : "settings",
        settingsEnabled: server.settingsEnabled !== false, enabled: server.enabled !== false,
      })) : null;
    } catch { return null; }
  }

  /** A linked machine's servers, read through T3's forwarded tool. Read-only: T3 refuses linked writes. */
  async function linked(environmentId: string, projectId?: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(environmentId)) throw failure("Invalid machine.");
    try {
      const value = await mcpTool("t3_mcp_servers_read", { environmentId, ...(projectId ? { projectId } : {}) });
      return { supported: true, servers: sanitizeView(value?.servers) };
    } catch (error) {
      const message = String((error as Error)?.message ?? "");
      if (/unknown tool|unavailable in local fixture/i.test(message)) return { supported: false, servers: {} };
      throw failure(message || "That machine didn't answer.", 502);
    }
  }

  /**
   * T3's sign-in for an MCP server one of a thread's agent sessions asked about (Claude and Codex).
   * `check` asks whether the agent already finished it on its own callback page (a browser on the
   * agent's machine): T3's complete returns at once when it has, and otherwise refuses an address
   * that doesn't parse before it reaches the agent, so the check never disturbs a sign-in.
   */
  async function signIn(step: "start" | "complete" | "check", input: { threadId?: unknown; providerThreadId?: unknown; server?: unknown; callbackUrl?: unknown }) {
    const threadId = String(input?.threadId ?? ""), providerThreadId = String(input?.providerThreadId ?? ""), server = String(input?.server ?? "");
    if (!/^[\w:.-]{1,256}$/.test(threadId) || !/^[\w:.-]{1,256}$/.test(providerThreadId) || !server || server.length > 256) throw failure("Invalid sign-in.");
    const payload: Record<string, string> = { threadId, providerThreadId, server };
    if (step === "complete") {
      const callbackUrl = String(input?.callbackUrl ?? "").trim();
      if (!callbackUrl || callbackUrl.length > 16_384) throw failure("Paste the address the sign-in page ended on.");
      payload.callbackUrl = callbackUrl;
    }
    if (step === "check") {
      try {
        const result = await rpc("provider.mcpSignIn.complete", { ...payload, callbackUrl: UNPARSEABLE_ADDRESS });
        return { signedIn: true, signedInAt: result?.signedInAt ?? null };
      } catch { return { signedIn: false, signedInAt: null }; }
    }
    try {
      const result = await rpc(`provider.mcpSignIn.${step}`, payload);
      return step === "start" ? { authorizationUrl: typeof result?.authorizationUrl === "string" ? result.authorizationUrl : null, signedInAt: result?.signedInAt ?? null } : { signedInAt: result?.signedInAt ?? null };
    } catch (error) {
      // T3's own message never carries the callback URL, codes or tokens; anything else stays generic.
      let detail = "";
      try { const parsed = JSON.parse(String((error as Error)?.message ?? "")); if (parsed?._tag === "ProviderMcpSignInError") detail = String(parsed.detail ?? ""); } catch { /* not T3's sign-in error */ }
      throw failure(detail || (step === "start" ? `Couldn't start the sign-in to ${server}.` : `Couldn't finish the sign-in to ${server}.`), 502);
    }
  }

  return { list, save, saveProject, verify, effective, linked, signIn };
}
export type McpServers = ReturnType<typeof createMcpServers>;
