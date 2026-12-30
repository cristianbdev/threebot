// The gateway as a background service, like T3 Code's: a launchd agent on macOS and a systemd user
// unit on Linux (or, for root on a fresh VPS, a system unit). It runs `threebot serve` from the
// `current` runtime link (or a source checkout), so an update only swaps the link and restarts it.
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { createServer } from "node:net";
import { homedir, totalmem, userInfo } from "node:os";
import path from "node:path";
import { run } from "./release.mts";

export const LAUNCHD_LABEL = "tools.threebot.gateway";
export const SYSTEMD_UNIT = "threebot.service";
/** Where a system-wide unit goes: root on a VPS has no user D-Bus for `systemctl --user`. */
export const SYSTEM_UNIT_DIR = "/etc/systemd/system";

/**
 * user: launchd agent, systemd `--user` unit or the Windows Startup folder (the default everywhere).
 * system: /etc/systemd/system/threebot.service, Linux only, for root.
 */
export type ServiceScope = "user" | "system";

/** The heap caps low-memory Linux hosts get unless THREEBOT_MAX_OLD_SPACE_MB or NODE_OPTIONS says otherwise. */
export const LOW_MEMORY_HEAP_MB = 384;
export const SMALL_HOST_HEAP_MB = 512;
const LOW_MEMORY_HOST_BYTES = 2 * 1024 ** 3;
const SMALL_HOST_BYTES = 4 * 1024 ** 3;

/**
 * Node flags for the gateway itself. On a Linux host with 4 GiB of RAM or less, V8 gets a modest old-space
 * cap (384 MiB at 2 GiB or less, 512 MiB up to 4 GiB) so it collects garbage before it grows into memory
 * the Bots' own tools need. It is a flag on the service's command line, not NODE_OPTIONS, so the Node
 * children the gateway starts (a `t3 serve` fallback, managed T3 servers) keep their own defaults.
 * THREEBOT_MAX_OLD_SPACE_MB sets the cap on any host (0 turns it off). The service never sees the
 * installing shell's NODE_OPTIONS, so a --max-old-space-size there is carried onto the command line.
 */
export function gatewayNodeArgs({ platform = process.platform, totalMem = totalmem(), env = process.env }: { platform?: NodeJS.Platform; totalMem?: number; env?: NodeJS.ProcessEnv } = {}): string[] {
  const flag = (mb: number) => [`--max-old-space-size=${mb}`];
  const fromNodeOptions = (env.NODE_OPTIONS ?? "").match(/(?:^|\s)--max-old-space-size=(\d{2,6})(?:\s|$)/);
  if (fromNodeOptions) return flag(Number(fromNodeOptions[1]));
  const raw = (env.THREEBOT_MAX_OLD_SPACE_MB ?? "").trim();
  if (raw) {
    if (!/^\d{1,6}$/.test(raw)) return [];
    const mb = Number(raw);
    return mb >= 64 ? flag(mb) : [];
  }
  if (platform !== "linux" || totalMem <= 0) return [];
  if (totalMem <= LOW_MEMORY_HOST_BYTES) return flag(LOW_MEMORY_HEAP_MB);
  return totalMem <= SMALL_HOST_BYTES ? flag(SMALL_HOST_HEAP_MB) : [];
}

const xml = (value: string) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The node to run: the PATH entry that is this same node (/opt/homebrew/bin/node), not the
 * versioned folder it resolves to, which disappears when Homebrew or nvm upgrades Node.
 */
export function stableNode(execPath: string = process.execPath, pathEnv: string = process.env.PATH ?? ""): string {
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const target = real(execPath);
  if (!target) return execPath;
  const names = process.platform === "win32" ? ["node.exe", "node"] : ["node", "node.exe"];
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const nodeName of names) {
      const candidate = path.join(dir, nodeName);
      if (real(candidate) === target) return candidate;
    }
  }
  return execPath;
}

/** Everything a service needs to know: what to run, with which environment, and where logs go. */
export function serviceSpec({ node = stableNode(), cli, home, pathEnv = process.env.PATH ?? "", label = LAUNCHD_LABEL, unit = SYSTEMD_UNIT, scope = "user", nodeArgs = gatewayNodeArgs(), port = 3780, host = "127.0.0.1", user, uid }: {
  node?: string; cli: string; home: string; pathEnv?: string; label?: string; unit?: string;
  scope?: ServiceScope; nodeArgs?: string[];
  /** Where the gateway listens, to find it on Windows when gateway.pid can't say which process it is. */
  port?: number; host?: string;
  /** For a system unit: the account it runs as and its uid (default: whoever runs this). */
  user?: string; uid?: number;
}) {
  // A service starts with a bare PATH; keep the user's, so `t3`, `tailscale` and `cloudflared` are found.
  const baseDirs = process.platform === "win32" ? [] : ["/usr/local/bin", "/usr/bin", "/bin"];
  const dirs = [...new Set([path.dirname(node), ...pathEnv.split(path.delimiter).filter(Boolean), ...baseDirs])];
  const env: Record<string, string> = { PATH: dirs.join(path.delimiter), THREEBOT_HOME: home, THREEBOT_SERVICE: "1" };
  let account: { user: string; uid: number; home: string } | null = null;
  if (scope === "system") {
    const info = safeUserInfo();
    account = { user: user ?? info.username, uid: uid ?? info.uid, home: info.homedir };
    // A system service gets no login session. HOME keeps ~/.t3 and ~/.gemini where `threebot up` saw them,
    // and XDG_RUNTIME_DIR lets `t3 service` reach this account's user manager, which linger keeps
    // running. The updater runs as root, so it asks the system manager (see startUpdater) and never
    // runs inside this unit's cgroup.
    env.HOME = account.home;
    env.XDG_RUNTIME_DIR = `/run/user/${account.uid}`;
    env.THREEBOT_SERVICE_SCOPE = "system";
  }
  return { node, nodeArgs: [...nodeArgs], cli, home, port, host, label, unit, scope, account, env, log: path.join(home, "logs", "gateway.log") };
}

function safeUserInfo(): { username: string; uid: number; homedir: string } {
  try {
    const info = userInfo();
    return { username: info.username, uid: info.uid, homedir: info.homedir || homedir() };
  } catch {
    return { username: process.env.USER || "root", uid: process.getuid?.() ?? 0, homedir: homedir() };
  }
}

export type ServiceSpec = ReturnType<typeof serviceSpec>;
type ServiceOptions = { platform?: NodeJS.Platform; exec?: typeof run };

export function launchdPlist(spec: ServiceSpec): string {
  const env = Object.entries(spec.env).map(([k, v]) => `      <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${xml(spec.label)}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(spec.node)}</string>
${spec.nodeArgs.map((arg) => `      <string>${xml(arg)}</string>\n`).join("")}      <string>${xml(spec.cli)}</string>
      <string>serve</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>WorkingDirectory</key><string>${xml(spec.home)}</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>ProcessType</key><string>Interactive</string>
    <key>StandardOutPath</key><string>${xml(spec.log)}</string>
    <key>StandardErrorPath</key><string>${xml(spec.log)}</string>
  </dict>
</plist>
`;
}

/**
 * A value in a unit file: one line, specifiers (`%`) escaped, quoted when it has spaces, quotes or
 * backslashes. A newline would start a new directive, so it is refused outright.
 */
export function quoteUnit(value: string): string {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) throw new Error(`A service setting can't contain a line break: ${JSON.stringify(text)}`);
  const escaped = text.replace(/%/g, "%%");
  return /[\s"'\\;]/.test(escaped) ? `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : escaped;
}

/** ExecStart also expands $VARIABLES, so a literal `$` is written `$$` there. */
const quoteExec = (value: string) => quoteUnit(value).replace(/\$/g, "$$$$");

/**
 * WorkingDirectory= and `append:` take a bare path: systemd expands specifiers there but never strips
 * quotes, so the path is written as it is, `%` escaped, and refused when it would break the line.
 */
function unitPath(file: string, what = "path"): string {
  if (/[\r\n\0]/.test(file) || /^\s|\s$/.test(file)) throw new Error(`The ${what} can't be used in a systemd unit: ${JSON.stringify(file)}`);
  return file.replace(/%/g, "%%");
}
const unitLogPath = (file: string) => unitPath(file, "log path");

export function systemdUnit(spec: ServiceSpec): string {
  const system = spec.scope === "system";
  // Every directive here also works in an unprivileged `systemctl --user` unit. No negative
  // OOMScoreAdjust and nothing else that needs root, in either scope.
  return `[Unit]
Description=Threebot
After=network-online.target
${system ? "Wants=network-online.target\n" : ""}# Never give up restarting: a boot-time race or a port clash must not leave an unattended server dead.
StartLimitIntervalSec=0

[Service]
Type=simple
${system && spec.account ? `User=${unitUser(spec.account.user)}\n` : ""}ExecStart=${[spec.node, ...spec.nodeArgs, spec.cli, "serve"].map(quoteExec).join(" ")}
WorkingDirectory=${unitPath(spec.home, "working directory")}
${Object.entries(spec.env).map(([k, v]) => `Environment=${quoteUnit(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=5
# SIGTERM the gateway and everything it started (profile gateways, managed T3 servers, cloudflared)
# together, so each closes cleanly; SIGKILL whatever is still running 20 s later. (KillMode=mixed would
# SIGKILL those children the moment the gateway exits, mid-turn.)
KillMode=control-group
TimeoutStopSec=20
StandardOutput=append:${unitLogPath(spec.log)}
StandardError=append:${unitLogPath(spec.log)}

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

export function serviceFile(spec: ServiceSpec, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return path.join(homedir(), "Library", "LaunchAgents", `${spec.label}.plist`);
  if (platform === "linux" && spec.scope === "system") return path.posix.join(SYSTEM_UNIT_DIR, spec.unit);
  if (platform === "linux") return userUnitFile(spec.unit);
  if (platform === "win32") return path.join(spec.home, ".service-installed");
  return null;
}

const userUnitFile = (unit: string) => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "systemd", "user", unit);

export const serviceSupported = (platform = process.platform) => platform === "darwin" || platform === "linux" || platform === "win32";

/** True when systemd runs this machine: a container or WSL without it can't host either kind of unit. */
export const systemdRunning = (marker = "/run/systemd/system") => existsSync(marker);

/**
 * Which kind of service to install or manage. Only Linux has a choice. An explicit --system or --user
 * wins; otherwise root gets a system unit (no user D-Bus on a fresh VPS), and for status, restart and
 * uninstall an existing unit decides, so a root install from before system units keeps working.
 */
export function resolveServiceScope({ platform = process.platform, uid = process.getuid?.() ?? -1, requested, purpose = "manage", systemUnitExists = existsSync(path.posix.join(SYSTEM_UNIT_DIR, SYSTEMD_UNIT)), userUnitExists = existsSync(userUnitFile(SYSTEMD_UNIT)) }: {
  platform?: NodeJS.Platform; uid?: number; requested?: ServiceScope | null; purpose?: "install" | "manage";
  systemUnitExists?: boolean; userUnitExists?: boolean;
} = {}): ServiceScope {
  if (platform !== "linux") return "user";
  if (requested) return requested;
  if (uid !== 0) return "user";
  if (purpose === "install") return "system";
  if (systemUnitExists) return "system";
  return userUnitExists ? "user" : "system";
}

/** Login names loginctl and User= accept; anything else is never passed on. */
const SAFE_USER = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}\$?$/;
function unitUser(user: string): string {
  if (!SAFE_USER.test(user)) throw new Error(`Can't run a system service as ${JSON.stringify(user)}.`);
  return user;
}
export const lingerCommand = (user: string) => `sudo loginctl enable-linger ${SAFE_USER.test(user) ? user : "$USER"}`;

/** systemd's Linger for a user: "yes", "no", or "unknown" when there is no loginctl (containers, WSL). */
export async function lingerState(user: string, exec: typeof run = run): Promise<"yes" | "no" | "unknown"> {
  if (!SAFE_USER.test(user)) return "unknown";
  try {
    const out = (await exec("loginctl", ["show-user", user, "-p", "Linger", "--value"])).trim();
    return out === "yes" ? "yes" : out === "no" ? "no" : "unknown";
  } catch (error) {
    // loginctl answers "User ... is not logged in or lingering" for an account with no session and no
    // linger: that is a plain no. Anything else (no loginctl, no logind) is unknown.
    return /not logged in|no such user|not lingering/i.test(String((error as Error)?.message ?? error)) ? "no" : "unknown";
  }
}

export type LingerResult = { state: "already" | "enabled" | "denied" | "unavailable"; user: string; command: string; error?: string };

/**
 * Keep this user's systemd manager (and so threebot.service and T3's t3.service) running after the
 * last SSH session closes. Best effort: never throws. polkit lets most users enable their own linger;
 * when it doesn't, the caller prints `command`.
 */
export async function ensureLinger(user: string, exec: typeof run = run): Promise<LingerResult> {
  const command = lingerCommand(user);
  const before = await lingerState(user, exec);
  if (before === "yes") return { state: "already", user, command };
  if (before === "unknown") return { state: "unavailable", user, command };
  try {
    await exec("loginctl", ["enable-linger", user]);
  } catch (error) {
    return { state: "denied", user, command, error: String((error as Error)?.message ?? error).trim().split("\n")[0] };
  }
  return (await lingerState(user, exec)) === "yes" ? { state: "enabled", user, command } : { state: "denied", user, command };
}

/** `systemctl` for the spec's scope: `--user` for a user unit, plain for a system one. */
const systemctl = (spec: ServiceSpec, ...args: string[]) => (spec.scope === "system" ? args : ["--user", ...args]);

/** What systemd says about the unit: active, inactive, failed, …, or null where it can't be asked. */
export async function serviceActiveState(spec: ServiceSpec, { platform = process.platform, exec = run }: ServiceOptions = {}): Promise<string | null> {
  if (platform !== "linux") return null;
  try {
    return (await exec("systemctl", systemctl(spec, "is-active", spec.unit))).trim() || null;
  } catch (error) {
    // is-active exits non-zero for inactive and failed units but still prints the state.
    const text = String((error as Error)?.message ?? "");
    const state = text.match(/\b(inactive|failed|activating|deactivating|reloading|unknown)\b/);
    return state ? state[1] : null;
  }
}
const domain = () => `gui/${userInfo().uid}`;

/** The task name older Windows installs used; `up` removes it so the two never fight over the port. */
export const WINDOWS_TASK_NAME = "ThreebotGateway";

/**
 * Windows starts the gateway from the per-user Startup folder, not Task Scheduler: creating a task
 * needs an elevated token on locked-down machines, and a portable app must never ask for that.
 */
export function windowsRunnerPath(spec: ServiceSpec): string {
  return path.join(spec.home, "threebot-serve.cmd");
}

export function windowsRunnerScript(spec: ServiceSpec): string {
  const env = Object.entries(spec.env).map(([k, v]) => `set "${k}=${v}"`);
  return ["@echo off", "setlocal", ...env,
    `"${spec.node}" ${spec.nodeArgs.map((arg) => `${arg} `).join("")}"${spec.cli}" serve >> "${spec.log}" 2>&1`,
    "endlocal", ""].join("\r\n");
}

export const windowsPidPath = (spec: ServiceSpec) => path.join(spec.home, "gateway.pid");
const comspecPath = () => process.env.ComSpec || path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");

/** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`, where Windows runs a shortcut at logon. */
export function windowsStartupDir(env: NodeJS.ProcessEnv = process.env): string {
  const appData = env.APPDATA || path.join(homedir(), "AppData", "Roaming");
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

export const windowsStartupShortcut = (spec: ServiceSpec) => path.join(windowsStartupDir(), "Threebot Gateway.lnk");

/** A .lnk pointing at a command, written through WScript.Shell (no extra dependency, no elevation). */
export async function createWindowsShortcut({ lnk, target, args = "", workdir, icon, description }: { lnk: string; target: string; args?: string; workdir?: string; icon?: string; description?: string }, exec: typeof run = run): Promise<string> {
  const q = (value: string) => `'${String(value).replace(/'/g, "''")}'`;
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${q(lnk)})`,
    `$s.TargetPath = ${q(target)}`,
    `$s.Arguments = ${q(args)}`,
    ...(workdir ? [`$s.WorkingDirectory = ${q(workdir)}`] : []),
    ...(icon ? [`$s.IconLocation = ${q(icon)}`] : []),
    ...(description ? [`$s.Description = ${q(description)}`] : []),
    "$s.WindowStyle = 7",
    "$s.Save()",
  ];
  await fs.mkdir(path.dirname(lnk), { recursive: true });
  const script = path.join(path.dirname(lnk), `.threebot-shortcut-${process.pid}.ps1`);
  await fs.writeFile(script, lines.join("\r\n") + "\r\n");
  try {
    await exec("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]);
  } finally {
    await fs.rm(script, { force: true });
  }
  return lnk;
}

/** The installed runner, or the error a restart or start gives when there is none (no `threebot up` yet). */
function installedWindowsRunner(spec: ServiceSpec): string {
  const runner = windowsRunnerPath(spec);
  if (!existsSync(runner)) throw new Error(`Threebot's runner script is missing: ${runner}`);
  return runner;
}

export type WindowsLaunch = { node: string; args: string[]; env: Record<string, string | undefined>; log: string };

/**
 * What a runner written by windowsRunnerScript starts, read back from it, so a restart runs exactly what
 * the Startup shortcut does (the installed node, flags, CLI and environment), whoever asks for it. Each
 * line is expanded the way cmd.exe expands a batch file, starting from `env`. Null for a runner in any
 * other form.
 */
export function parseWindowsRunner(script: string, env: NodeJS.ProcessEnv = process.env): WindowsLaunch | null {
  const lines = script.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines[0] !== "@echo off" || lines[1] !== "setlocal" || lines[lines.length - 1] !== "endlocal") return null;
  const vars = new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v ?? ""]));
  const set: Record<string, string | undefined> = {};
  for (const line of lines.slice(2, -2)) {
    const expanded = expandBatchLine(line, vars);
    // `set "NAME=VALUE"` takes everything up to the last quote, quotes inside included (a PATH entry such
    // as "C:\Program Files\x"). Every quote toggles cmd.exe's quoting, though, and & | < > ^ outside a
    // quoted stretch would split or change the line: such a line is left to cmd.exe.
    const assignment = expanded !== null && !expanded.split('"').some((part, i) => i % 2 === 0 && /[&|<>^]/.test(part))
      ? expanded.match(/^set "([^="]+)=(.*)"$/) : null;
    if (!assignment) return null;
    const key = assignment[1];
    const value = assignment[2];
    const upper = key.toUpperCase();
    for (const existing of Object.keys(set)) if (existing.toUpperCase() === upper) delete set[existing];
    // In cmd.exe, `set "NAME="` deletes NAME from the environment (re-exposing dynamic vars like %CD%).
    if (value === "") {
      set[key] = undefined;
      vars.delete(upper);
    } else {
      set[key] = value;
      vars.set(upper, value);
    }
  }
  const run = expandBatchLine(lines[lines.length - 2] ?? "", vars)?.match(/^"([^"]+)" ((?:[^\s"&|<>^]+ )*)"([^"]+)" serve >> "([^"]+)" 2>&1$/);
  if (!run) return null;
  return { node: run[1], args: [...run[2].split(" ").filter(Boolean), run[3], "serve"], env: set, log: run[4] };
}

/** `env` with `overrides` on top. Windows compares names without case, so a `Path` and a `PATH` never both survive. */
export function windowsEnv(env: NodeJS.ProcessEnv, overrides: Record<string, string | undefined>): Record<string, string> {
  const names = new Set(Object.keys(overrides).map((name) => name.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && !names.has(name.toUpperCase())) out[name] = value;
  for (const [name, value] of Object.entries(overrides)) if (value !== undefined) out[name] = value;
  return out;
}

/** Variables cmd.exe makes up as it reads a line, unless one of that name is set. */
const CMD_DYNAMIC_VARS = new Set(["CD", "DATE", "TIME", "RANDOM", "ERRORLEVEL", "CMDEXTVERSION", "CMDCMDLINE", "HIGHESTNUMANODENUMBER"]);
/** Variables cmd.exe resolves dynamically even when an environment variable of the same name is set. */
const CMD_ALWAYS_DYNAMIC_VARS = new Set(["__CD__", "__APPDIR__"]);

/**
 * One batch-file line as cmd.exe reads it: `%NAME%` becomes the variable (empty when it is unset) and
 * `%%` a single `%`. Null for what this doesn't follow: script arguments, `%NAME:...%` edits, a lone `%`,
 * and cmd.exe's own dynamic variables (`%CD%`, `%RANDOM%`, ...).
 * (A PATH often holds an unexpanded entry such as `%LOCALAPPDATA%\Programs\x`, which cmd.exe expands.)
 */
function expandBatchLine(line: string, vars: Map<string, string>): string | null {
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== "%") { out += line[i]; continue; }
    if (line[i + 1] === "%") { out += "%"; i += 1; continue; }
    const end = line.indexOf("%", i + 1);
    const name = end < 0 ? "" : line.slice(i + 1, end);
    if (!name || /^[0-9*~]|:/.test(name)) return null;
    const upper = name.toUpperCase();
    if (CMD_ALWAYS_DYNAMIC_VARS.has(upper)) return null;
    const value = vars.get(upper);
    if (value === undefined && CMD_DYNAMIC_VARS.has(upper)) return null;
    out += value ?? "";
    i = end;
  }
  return out;
}

/**
 * Start the installed runner's gateway detached, with no console window, so `up` can return and the app
 * keeps running. Node opens gateway.log itself instead of going through cmd.exe: a console-less cmd.exe
 * opens its `>>` file shared for reading only and hands it to the gateway as extra inheritable handles,
 * so every process the gateway starts (the updater) kept the log locked and the next start failed.
 */
export async function startWindowsGateway(spec: ServiceSpec): Promise<void> {
  const runner = installedWindowsRunner(spec);
  // The same environment cmd.exe gave the runner before, so its lines expand the same way.
  const base = windowsEnv(process.env, spec.env);
  const launch = parseWindowsRunner(await fs.readFile(runner, "utf8"), base);
  const { spawn } = await import("node:child_process");
  if (!launch) {
    // A runner edited by hand, or with batch syntax parseWindowsRunner doesn't follow: run it as it is.
    return started(spawn(comspecPath(), ["/d", "/s", "/c", `""${runner}""`], {
      cwd: spec.home, detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true,
      env: base,
    }));
  }
  // cmd.exe ran the runner in the home folder, so a relative log path is relative to it.
  const out = await openWindowsLog(path.resolve(spec.home, launch.log));
  try {
    await started(spawn(launch.node, launch.args, {
      cwd: spec.home, detached: true, stdio: ["ignore", out, out], windowsHide: true,
      env: windowsEnv(base, launch.env),
    }));
  } finally {
    if (typeof out === "number") closeSync(out);
  }
}

/** Resolves once the process runs; a failure to start it (a missing node) is thrown, never left unhandled. */
async function started(child: ChildProcess): Promise<void> {
  try {
    await once(child, "spawn");
  } catch (error) {
    throw new Error(`Couldn't start the Threebot gateway: ${error instanceof Error ? error.message : String(error)}`);
  }
  child.unref();
}

/**
 * gateway.log for appending. The runner's cmd.exe (logon) lets go a moment after its gateway stops, and a
 * process that inherited the log from a gateway started the old way may hold it longer, so a busy log is
 * waited on for a moment. A log that stays busy or can't be opened at all (read-only, say) never keeps
 * the gateway from starting: it starts without one.
 */
async function openWindowsLog(file: string): Promise<number | "ignore"> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      return openSync(file, "a");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 10) return "ignore";
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** A process as Windows reports it. `command` is empty for one Windows won't describe to this account, `started` is in milliseconds. */
type WindowsProcess = { pid: number; name: string; command: string; started: number | null };

/** What runs as `pid` (when there is one), and what listens on `port`, on any address. Throws when Windows can't say. */
async function windowsProcesses(pid: number | null, port: number, exec: typeof run): Promise<{ recorded: WindowsProcess | null; listeners: WindowsProcess[] }> {
  // Base64, because PowerShell writes its output in the console's code page, which loses characters in a path.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // Not -LocalPort: that fails when nothing listens there, which would look like any other failure.
    `$listening = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -eq ${port} } | ForEach-Object { [int]$_.OwningProcess })`,
    `$found = @(@($listening) + @(${pid ?? ""}) | Sort-Object -Unique | ForEach-Object { Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_) } | ForEach-Object { @{ pid = [int]$_.ProcessId; name = [string]$_.Name; command = [string]$_.CommandLine; started = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }) } })`,
    "$json = ConvertTo-Json -Compress -Depth 4 -InputObject @{ listening = $listening; found = $found }",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))",
  ].join("; ");
  const out = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 30_000 });
  const { listening, found } = JSON.parse(Buffer.from(out.trim(), "base64").toString("utf8")) as { listening: number[]; found: WindowsProcess[] };
  return {
    recorded: found.find((p) => p.pid === pid) ?? null,
    listeners: [...new Set(listening)].map((id) => found.find((p) => p.pid === id) ?? { pid: id, name: "", command: "", started: null }),
  };
}

/** What runs a Threebot gateway (`cli.mjs serve` or `gateway.mjs`), not another command of the CLI. */
const GATEWAY_COMMAND = String.raw`(?:cli\.m[jt]s"?\s+serve|gateway\.m[jt]s)(?=["\s]|$)`;
const runsGateway = (command: string) => new RegExp(String.raw`(?:^|[\\/\s"])${GATEWAY_COMMAND}`, "i").test(command);

/**
 * Tells this installation's gateway by its command line: it runs from the folder of the CLI this service or
 * its installed runner starts, or from an installed version. Not from just anywhere in the home folder,
 * where a Bot can have a gateway.mjs of its own.
 */
async function ownGateway(spec: ServiceSpec): Promise<(command: string) => boolean> {
  const plain = (value: string) => value.replace(/\//g, "\\");
  const exactly = (value: string) => plain(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const runner = await fs.readFile(windowsRunnerPath(spec), "utf8").then((text) => parseWindowsRunner(text, windowsEnv(process.env, spec.env)), () => null);
  const folders = [spec.cli, runner?.args.at(-2)].flatMap((cli) => (cli ? [exactly(path.dirname(cli))] : []));
  folders.push(String.raw`${exactly(path.join(spec.home, "runtime"))}\\(?:current|previous|versions\\[^\\"]+)\\server`);
  const own = new RegExp(String.raw`(?:^|[\s"])(?:${folders.join("|")})\\${GATEWAY_COMMAND}`, "i");
  return (command) => own.test(plain(command));
}

const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * Stops the running gateway and resolves once it has exited. gateway.pid says which process it is, but the
 * file can be missing, or left behind by a gateway that crashed and name a process that is something else
 * by now. So the process has to be a gateway that can have written the file, and without a usable file it is
 * whatever holds the port, as long as that is this installation's. Throws when the gateway can't be stopped:
 * a new one couldn't take its port. Resolves to the other processes that listen on the port, on any address.
 */
export async function stopWindowsGateway(spec: ServiceSpec, exec: typeof run = run): Promise<WindowsProcess[]> {
  const pidFile = windowsPidPath(spec);
  const readPidFile = () => fs.readFile(pidFile, "utf8").then((text) => text.trim(), () => null);
  const written = await readPidFile();
  const writtenAt = await fs.stat(pidFile).then((stat) => stat.mtimeMs, () => 0);
  const recorded = written && /^[1-9]\d*$/.test(written) ? Number(written) : null;

  let pid: number | null = null;
  let others: WindowsProcess[] = [];
  try {
    const { recorded: named, listeners } = await windowsProcesses(recorded, spec.port, exec);
    const isOwn = await ownGateway(spec);
    // One that runs from another folder (the Windows bundle, a checkout) can be this home's gateway too, unless
    // it started after the file was written: then it only got the number of the gateway that wrote it. One that
    // someone wrapped in a script of their own has another command line, but it does hold the port.
    const canHaveWritten = !!named && (named.started ?? 0) <= writtenAt;
    if (named && (isOwn(named.command) || (canHaveWritten && (runsGateway(named.command) || listeners.some((p) => p.pid === recorded))))) pid = recorded;
    else pid = listeners.find((p) => isOwn(p.command))?.pid ?? null;
    others = listeners.filter((p) => p.pid !== pid);
  } catch (error) {
    // Where Windows can't be asked, the file is all there is to go on. Without a gateway there, a free port
    // means there is nothing to stop: a failed update has to be able to start the old version again.
    if (recorded && running(recorded)) pid = recorded;
    else if (await portTaken(spec)) throw new Error(`Port ${spec.port} is in use, and Windows couldn't say by what: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (pid) {
    let failure = "";
    await exec("taskkill", ["/PID", String(pid), "/F"]).catch((error) => { failure = error instanceof Error ? error.message : String(error); });
    const end = Date.now() + (failure ? 1_000 : 10_000);
    while (running(pid)) {
      if (Date.now() > end) throw new Error(`Couldn't stop the running Threebot gateway (process ${pid}): ${failure || "it is still running"}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  // Only the file read above: a gateway that started meanwhile has written its own.
  if (written !== null && await readPidFile() === written) await fs.rm(pidFile, { force: true });
  return others;
}

/**
 * Why the gateway couldn't listen now, or null when it could. Tried rather than read from the list of
 * listeners: Windows lets it have 127.0.0.1 while another program listens on every address. It tries for a
 * moment, as the port of a process that has just exited can take a little longer to come free.
 */
export async function portTaken({ port, host }: Pick<ServiceSpec, "port" | "host">): Promise<NodeJS.ErrnoException | null> {
  for (const end = Date.now() + 2_000; ; await new Promise((r) => setTimeout(r, 100))) {
    const server = createServer();
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      server.once("error", resolve);
      server.listen(port, host, () => server.close(() => resolve(null)));
    });
    // Anything else (a HOST this machine doesn't have) is for the gateway itself to report.
    if (!error || !["EADDRINUSE", "EACCES"].includes(error.code ?? "")) return null;
    if (Date.now() > end) return error;
  }
}

/** Stops the gateway so that another can start, or throws when something else keeps its port. */
async function replaceWindowsGateway(spec: ServiceSpec, exec: typeof run): Promise<void> {
  const others = await stopWindowsGateway(spec, exec);
  const taken = await portTaken(spec);
  if (taken) {
    // Names only: a command line can hold secrets, and this message ends up in update.log.
    const by = others.map((p) => `process ${p.pid}${p.name ? ` (${p.name})` : ""}`).join(" and ");
    throw new Error(by ? `Port ${spec.port} is in use by ${by}. Stop it, then try again.` : `Threebot can't use port ${spec.port}: ${taken.message}`);
  }
  await startWindowsGateway(spec);
}

export async function installService(spec: ServiceSpec, { platform = process.platform, exec = run }: ServiceOptions = {}): Promise<string> {
  if (!serviceSupported(platform)) throw new Error("Background services are supported on macOS and Linux.");
  const file = serviceFile(spec, platform)!;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(path.dirname(spec.log), { recursive: true });
  if (platform === "darwin") {
    await exec("launchctl", ["bootout", `${domain()}/${spec.label}`]).catch(() => {});
    await fs.writeFile(file, launchdPlist(spec));
    await exec("launchctl", ["enable", `${domain()}/${spec.label}`]).catch(() => {});
    await exec("launchctl", ["bootstrap", domain(), file]);
  } else if (platform === "linux") {
    const unit = systemdUnit(spec);
    if (spec.scope === "system") {
      if ((process.getuid?.() ?? -1) !== 0) throw new Error("A system service needs root: run this as root (or with sudo), or leave out --system for a user service.");
      // A root install from before system units: retire its user unit so the two never fight over the port.
      const legacy = userUnitFile(spec.unit);
      if (existsSync(legacy)) {
        await exec("systemctl", ["--user", "disable", "--now", spec.unit]).catch(() => {});
        await fs.rm(legacy, { force: true });
        await exec("systemctl", ["--user", "daemon-reload"]).catch(() => {});
      }
      await fs.writeFile(file, unit, { mode: 0o644 });
    } else {
      // Root moving back to a user unit: retire the system one so the two never fight over the port.
      const systemFile = path.posix.join(SYSTEM_UNIT_DIR, spec.unit);
      if ((process.getuid?.() ?? -1) === 0 && existsSync(systemFile)) {
        await exec("systemctl", ["disable", "--now", spec.unit]).catch(() => {});
        await fs.rm(systemFile, { force: true });
        await exec("systemctl", ["daemon-reload"]).catch(() => {});
      }
      await fs.writeFile(file, unit);
    }
    await exec("systemctl", systemctl(spec, "daemon-reload"));
    await exec("systemctl", systemctl(spec, "enable", spec.unit));
    // restart rather than start: it also starts a stopped unit, and a reinstall picks up a changed unit.
    await exec("systemctl", systemctl(spec, "restart", spec.unit));
  } else if (platform === "win32") {
    await fs.writeFile(windowsRunnerPath(spec), windowsRunnerScript(spec));
    await exec("schtasks", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]).catch(() => {});
    await createWindowsShortcut({
      lnk: windowsStartupShortcut(spec),
      target: comspecPath(),
      args: `/d /s /c ""${windowsRunnerPath(spec)}""`,
      workdir: spec.home,
      description: "Threebot gateway",
    }, exec);
    await fs.writeFile(file, "");
    await replaceWindowsGateway(spec, exec);
  }
  return file;
}

export async function uninstallService(spec: ServiceSpec, { platform = process.platform, exec = run }: ServiceOptions = {}): Promise<void> {
  const file = serviceFile(spec, platform);
  if (platform === "darwin") await exec("launchctl", ["bootout", `${domain()}/${spec.label}`]).catch(() => {});
  if (platform === "linux") await exec("systemctl", systemctl(spec, "disable", "--now", spec.unit)).catch(() => {});
  // A gateway that won't stop is reported once the rest is gone, so it at least doesn't start again.
  let stuck: { error: unknown } | null = null;
  if (platform === "win32") {
    stuck = await stopWindowsGateway(spec, exec).then(() => null, (error: unknown) => ({ error }));
    await exec("schtasks", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]).catch(() => {});
    await fs.rm(windowsStartupShortcut(spec), { force: true });
    await fs.rm(windowsRunnerPath(spec), { force: true });
  }
  if (file) await fs.rm(file, { force: true });
  if (stuck) throw stuck.error;
  if (platform === "linux") await exec("systemctl", systemctl(spec, "daemon-reload")).catch(() => {});
}

export async function restartService(spec: ServiceSpec, { platform = process.platform, exec = run }: ServiceOptions = {}): Promise<string> {
  if (platform === "darwin") return exec("launchctl", ["kickstart", "-k", `${domain()}/${spec.label}`]);
  if (platform === "linux") return exec("systemctl", systemctl(spec, "restart", spec.unit));
  if (platform === "win32") {
    installedWindowsRunner(spec);
    await replaceWindowsGateway(spec, exec);
    return "Restarted";
  }
  throw new Error("Background services are not supported on this platform.");
}

export function serviceInstalled(spec: ServiceSpec, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return existsSync(windowsStartupShortcut(spec));
  const file = serviceFile(spec, platform);
  return Boolean(file && existsSync(file));
}
