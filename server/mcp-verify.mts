// A bounded MCP handshake against a proposed server, before anything is saved: spawn it (stdio) or
// call it (http), send initialize + notifications/initialized + tools/list, then stop. Error messages
// are fixed text that never repeats a value the server was given, a URL's credentials or its stderr.
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

/** A value as the app sends it: plain text, a new secret, or "keep the stored one". */
export type VerifyValue = string | { secret: string } | { stored: true };
export type VerifyServer = {
  command?: string; args?: string[]; env?: Record<string, VerifyValue>;
  url?: string; headers?: Record<string, VerifyValue>;
};
export type VerifyOptions = {
  /** The whole handshake, not one request. */
  timeoutMs?: number;
  /** Values for `{ stored: true }` when the caller holds them. Threebot's T3 secrets are write-only, so it has none. */
  storedSecrets?: Record<string, string>;
  fetchImpl?: typeof fetch;
  spawnImpl?: typeof spawn;
};
export type VerifyReport = {
  status: "ok" | "auth-required";
  transport: "stdio" | "http";
  authenticated: boolean;
  /** Names of stored values that were left out because the caller had no value for them. Never values. */
  withheld: string[];
  toolCount: number;
  protocolVersion: string;
  message?: string;
};

export type VerifyErrorCode = "invalid" | "spawn" | "exit" | "timeout" | "protocol" | "network" | "http" | "rpc";
export class McpVerifyError extends Error {
  declare code: VerifyErrorCode;
  declare status: number;
  constructor(code: VerifyErrorCode, message: string, status = 422) {
    super(message);
    this.name = "McpVerifyError";
    this.code = code;
    this.status = status;
  }
}
const fail = (code: VerifyErrorCode, message: string, status = 422) => new McpVerifyError(code, message, status);

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 1 << 20;
const MAX_STDIO_BUFFER = 1 << 20;
const PROTOCOL_VERSION = "2025-03-26";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT = { name: "threebot-verify", version: "1.0.0" };
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const describeTimeout = (timeoutMs: number) => (timeoutMs >= 1000 ? `${Math.round(timeoutMs / 100) / 10}s` : `${timeoutMs}ms`);

/** `${NAME}` comes from the gateway's environment, like T3 does for a plain value. Missing stays literal. */
function expand(value: string) {
  return value.replace(ENV_REFERENCE, (whole, name: string) => process.env[name] ?? whole);
}

/** Plain values are usable; stored ones only when the caller supplied them. Values never leave this module. */
function resolveValues(values: Record<string, VerifyValue> | undefined, storedSecrets: Record<string, string> | undefined) {
  const resolved: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(values ?? {})) {
    if (typeof value === "string") { resolved[name] = expand(value); continue; }
    if (value && typeof value === "object" && "secret" in value && typeof value.secret === "string") { resolved[name] = value.secret; continue; }
    const stored = storedSecrets?.[name];
    if (stored !== undefined) resolved[name] = stored;
    else withheld.push(name);
  }
  return { resolved, withheld };
}

function checkInput(server: VerifyServer) {
  const command = typeof server.command === "string" ? server.command.trim() : "";
  const url = typeof server.url === "string" ? server.url.trim() : "";
  if (Boolean(command) === Boolean(url)) throw fail("invalid", "Give either a command or a URL.");
  if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== "string"))) throw fail("invalid", "Arguments must be a list of text.");
  if (command && (server.headers !== undefined)) throw fail("invalid", "Headers go with a URL.");
  if (url && (server.args !== undefined || server.env !== undefined)) throw fail("invalid", "Arguments and environment variables go with a command.");
  if (url) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw fail("invalid", "The URL must start with http:// or https://."); }
    if (!/^https?:$/.test(parsed.protocol)) throw fail("invalid", "The URL must start with http:// or https://.");
  }
  return { command, url };
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw fail("protocol", "The server sent an answer that isn't MCP JSON-RPC."); }
}

function rpcFailure(code: unknown) {
  if (code === -32001) return fail("rpc", "The server needs a sign-in before it can list its tools.", 401);
  return fail("rpc", typeof code === "number" ? `The server refused the MCP request (code ${code}).` : "The server refused the MCP request.");
}

/** The reply to our request in one JSON value (or batch), ignoring notifications and other ids. */
function replyIn(payload: unknown, id: number): { found: true; value: unknown } | { found: false } {
  const messages = Array.isArray(payload) ? payload : [payload];
  for (const message of messages) {
    if (!object(message) || message.id !== id || "method" in message) continue;
    if (message.jsonrpc !== "2.0" || ("result" in message) === ("error" in message)) throw fail("protocol", "The server sent an answer that isn't MCP JSON-RPC.");
    if ("error" in message) throw rpcFailure(message.error?.code);
    return { found: true, value: message.result };
  }
  return { found: false };
}

function toolCount(result: unknown) {
  if (!object(result) || !Array.isArray(result.tools)) throw fail("protocol", "The server didn't list its tools.");
  let count = 0;
  for (const tool of result.tools) {
    if (!object(tool) || typeof tool.name !== "string" || !tool.name) throw fail("protocol", "The server didn't list its tools.");
    count++;
  }
  return count;
}

/** Only a known protocol version is echoed, never a string a server could fill with a secret. */
function protocolVersion(result: unknown) {
  return object(result) && typeof result.protocolVersion === "string" && PROTOCOL_VERSIONS.has(result.protocolVersion) ? result.protocolVersion : PROTOCOL_VERSION;
}

/** Read a JSON or SSE reply only up to our matching JSON-RPC response. */
async function readReply(response: Response, id: number): Promise<unknown> {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["application/json", "text/event-stream"].includes(type ?? "") || !response.body) {
    await response.body?.cancel();
    throw fail("protocol", "The server sent an answer that isn't MCP JSON-RPC.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", bytes = 0, event: string[] = [];
  function events(final = false): { found: true; value: unknown } | { found: false } {
    for (;;) {
      const index = buffer.search(/[\r\n]/);
      if (index < 0 || (!final && buffer[index] === "\r" && index === buffer.length - 1)) return { found: false };
      const line = buffer.slice(0, index), length = buffer[index] === "\r" && buffer[index + 1] === "\n" ? 2 : 1;
      buffer = buffer.slice(index + length);
      if (!line) {
        if (!event.length) continue;
        const result = replyIn(parseJson(event.join("\n")), id);
        event = [];
        if (result.found) return result;
      } else if (line === "data" || line.startsWith("data:")) event.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        const result = type === "application/json" ? replyIn(parseJson(buffer), id) : events(true);
        if (result.found) return result.value;
        throw fail("protocol", "The server didn't answer the MCP request.");
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw fail("protocol", "The server's answer was too large.");
      buffer += decoder.decode(value, { stream: true });
      if (type === "text/event-stream") { const result = events(); if (result.found) return result.value; }
    }
  } catch (error) {
    if (error instanceof McpVerifyError) throw error;
    throw fail("protocol", "The server's answer wasn't valid UTF-8 or MCP JSON-RPC.");
  } finally { await reader.cancel().catch(() => {}); }
}

async function verifyHttp(server: VerifyServer, headers: Record<string, string>, withheld: string[], timeoutMs: number, fetchImpl: typeof fetch): Promise<VerifyReport> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let session: string | undefined, version: string | undefined, nextId = 0;
  const requestHeaders = () => ({
    ...headers,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  });
  const authRequired = (): VerifyReport => ({
    status: "auth-required", transport: "http", authenticated: false, withheld, toolCount: 0, protocolVersion: version ?? PROTOCOL_VERSION,
    message: "The server needs a sign-in before it can list its tools.",
  });
  async function send(method: string, params: unknown, notification = false): Promise<unknown> {
    const id = notification ? undefined : ++nextId;
    let response: Response;
    try {
      response = await fetchImpl(server.url!, {
        method: "POST", redirect: "error", signal: controller.signal, headers: requestHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, ...(params === undefined ? {} : { params }) }),
      });
    } catch (error) {
      if (timedOut) throw fail("timeout", `The server didn't answer in ${describeTimeout(timeoutMs)}.`);
      if (error instanceof McpVerifyError) throw error;
      throw fail("network", "Couldn't reach the server. Check the URL.");
    }
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw fail("rpc", "The server needs a sign-in before it can list its tools.", 401); }
    if (notification) {
      await response.body?.cancel();
      if (response.status !== 200 && response.status !== 202 && response.status !== 204) throw fail("http", `The server answered HTTP ${response.status}.`);
      return undefined;
    }
    if (response.status !== 200) { await response.body?.cancel(); throw fail("http", `The server answered HTTP ${response.status}.`); }
    let value: unknown;
    try { value = await readReply(response, id!); } catch (error) {
      if (timedOut) throw fail("timeout", `The server didn't answer in ${describeTimeout(timeoutMs)}.`);
      throw error;
    }
    if (method === "initialize") {
      version = protocolVersion(value);
      const assigned = response.headers.get("mcp-session-id");
      if (assigned && /^[\x21-\x7e]{1,4096}$/.test(assigned)) session = assigned;
    }
    return value;
  }
  try {
    await send("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT });
    await send("notifications/initialized", undefined, true);
    const listed = await send("tools/list", {});
    return { status: "ok", transport: "http", authenticated: true, withheld, toolCount: toolCount(listed), protocolVersion: version ?? PROTOCOL_VERSION };
  } catch (error) {
    if (error instanceof McpVerifyError && error.status === 401) return authRequired();
    throw error;
  } finally {
    clearTimeout(timer);
    if (session) {
      await fetchImpl(server.url!, { method: "DELETE", redirect: "error", headers: requestHeaders(), signal: AbortSignal.timeout(Math.min(2000, timeoutMs)) })
        .then((response) => response.body?.cancel()).catch(() => {});
    }
  }
}

/** Stop a child for good, even one that ignores SIGTERM. */
async function stop(child: ChildProcess, viaCmd: boolean) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin?.end();
  // cmd.exe is only a wrapper: kill its tree too, or the command it started keeps running.
  if (process.platform === "win32" && viaCmd && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
  } else child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 250);
    child.once("close", () => { clearTimeout(timer); resolve(); });
  });
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 500);
      child.once("close", () => { clearTimeout(timer); resolve(); });
    });
  }
}

/** Locate a Windows command on PATH/PATHEXT so missing binaries fail as spawn instead of cmd.exe exit 1. */
function resolveWindowsCommand(command: string, env: NodeJS.ProcessEnv): string | null {
  const isFile = (candidate: string) => { try { return statSync(candidate).isFile(); } catch { return false; } };
  const ext = path.extname(command);
  const pathExt = Object.entries(env).find(([k]) => k.toLowerCase() === "pathext")?.[1] ?? ".COM;.EXE;.BAT;.CMD";
  const exts = pathExt.split(";").filter(Boolean);
  const candidates = (base: string) => ext ? [base] : [...exts.map((e) => `${base}${e}`), base];
  if (/[\\/]/.test(command)) return candidates(command).find(isFile) ?? null;
  const pathValue = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const found = candidates(path.join(dir, command)).find(isFile);
    if (found) return found;
  }
  return null;
}

async function verifyStdio(server: VerifyServer, env: Record<string, string>, withheld: string[], timeoutMs: number, spawnImpl: typeof spawn): Promise<VerifyReport> {
  const fullEnv = { ...process.env, ...env };
  // Windows starts npm's .cmd shims only through cmd.exe; resolve via PATH/PATHEXT first so missing
  // commands fail as spawn (not cmd.exe exit 1) and .exe binaries avoid an unnecessary shell wrapper.
  let command = server.command!, args = [...(server.args ?? [])], viaCmd = false;
  if (process.platform === "win32" && spawnImpl === spawn) {
    const resolved = resolveWindowsCommand(command, fullEnv);
    if (!resolved) throw fail("spawn", "Couldn't start the command. Check its name.");
    if (/\.(exe|com)$/i.test(resolved)) {
      command = resolved;
    } else {
      const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
      command = process.env.ComSpec || "cmd.exe";
      args = ["/d", "/s", "/c", `"${[resolved, ...args].map(quote).join(" ")}"`];
      viaCmd = true;
    }
  }
  const child = spawnImpl(command, args, {
    env: fullEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(viaCmd ? { windowsVerbatimArguments: true } : {}),
  });
  let buffer = "", version = PROTOCOL_VERSION;
  const decoder = new TextDecoder();
  const waiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let terminate: (error: Error) => void = () => {};
  // A later close (after a successful handshake) must not become an unhandled rejection.
  const terminal = new Promise<never>((_, reject) => { terminate = reject; });
  terminal.catch(() => {});
  const failAll = (error: Error) => {
    for (const waiter of waiters.values()) waiter.reject(error);
    waiters.clear();
    terminate(error);
  };

  child.once("error", (error: NodeJS.ErrnoException) => {
    failAll(fail("spawn", error.code === "ENOENT" ? "Couldn't start the command. Check its name." : "Couldn't start the command. Check it and its arguments."));
  });
  child.once("close", (code, signal) => {
    // cmd.exe exits 9009 when the wrapped command does not exist (no ENOENT error event).
    if (viaCmd && code === 9009) {
      failAll(fail("spawn", "Couldn't start the command. Check its name."));
      return;
    }
    const reason = signal ? "The server stopped before it answered." : code === 0 ? "The server closed before it answered." : `The server stopped before it answered (exit code ${code}).`;
    failAll(fail("exit", reason));
  });
  // Drain stderr without keeping or showing it: it can carry a secret.
  child.stderr?.resume();
  // A server that exits mid-write must not turn EPIPE into an uncaught stream error.
  child.stdin?.on("error", () => {});
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > MAX_STDIO_BUFFER) return failAll(fail("protocol", "The server's answer was too large."));
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message: any;
      try { message = JSON.parse(line); } catch { return failAll(fail("protocol", "The server sent an answer that isn't MCP JSON-RPC.")); }
      if (!object(message) || message.jsonrpc !== "2.0") return failAll(fail("protocol", "The server sent an answer that isn't MCP JSON-RPC."));
      if (message.id === undefined || message.id === null) continue;
      const waiter = waiters.get(Number(message.id));
      if (!waiter) continue;
      waiters.delete(Number(message.id));
      if ("error" in message) { waiter.reject(rpcFailure(message.error?.code)); continue; }
      if (!("result" in message)) { waiter.reject(fail("protocol", "The server sent an answer that isn't MCP JSON-RPC.")); continue; }
      waiter.resolve(message.result);
    }
  });

  const send = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  const request = (id: number, method: string, params: unknown) => new Promise<unknown>((resolve, reject) => {
    waiters.set(id, { resolve, reject });
    try { send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }); }
    catch { waiters.delete(id); reject(fail("spawn", "Couldn't talk to the command.")); }
  });
  const timer = setTimeout(() => { failAll(fail("timeout", `The server didn't answer in ${describeTimeout(timeoutMs)}.`)); }, timeoutMs);

  try {
    const initialized = await Promise.race([request(1, "initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT }), terminal]);
    version = protocolVersion(initialized);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = await Promise.race([request(2, "tools/list", {}), terminal]);
    return { status: "ok", transport: "stdio", authenticated: true, withheld, toolCount: toolCount(listed), protocolVersion: version };
  } catch (error) {
    if (error instanceof McpVerifyError) throw error;
    throw fail("exit", "The server stopped before it answered.");
  } finally {
    clearTimeout(timer);
    child.stdout?.removeAllListeners("data");
    await stop(child, viaCmd);
  }
}

/**
 * Verify a proposed server with a real, bounded MCP handshake. It never saves anything.
 * Throws `McpVerifyError` for anything but a completed handshake or a server that asked for a sign-in.
 */
export async function verifyMcpServer(server: VerifyServer, options: VerifyOptions = {}): Promise<VerifyReport> {
  const { command, url } = checkInput(server);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw fail("invalid", "The verification timeout is invalid.");
  const { resolved, withheld } = resolveValues(command ? server.env : server.headers, options.storedSecrets);
  try {
    if (command) return await verifyStdio(server, resolved, withheld, timeoutMs, options.spawnImpl ?? spawn);
    return await verifyHttp(server, resolved, withheld, timeoutMs, options.fetchImpl ?? fetch);
  } catch (error) {
    // T3's stored secrets are write-only: say so when that could be why a server didn't answer.
    if (error instanceof McpVerifyError && withheld.length) error.message += " Some stored values weren't available to the test.";
    throw error;
  }
}
