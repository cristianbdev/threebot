import { isIP } from "node:net";

/** A locally assigned address, with Tailscale identified by the caller, not guessed from its range. */
export type ServerInterface = { address: string; kind: "lan" | "tailscale" };
export type ServerUrl = { kind: "localhost" | "lan" | "tailscale"; url: string };

/** Resolve only addresses covered by the observed TCP bind. IPv6 wildcard is not assumed dual-stack. */
export function resolveServerUrls(port: number, bind: string, interfaces: ServerInterface[]): ServerUrl[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  const family = isIP(bind);
  if (!family) return [];
  const wildcard = bind === "0.0.0.0" || bind === "::";
  const loopback = bind === "::1" || (family === 4 && bind.startsWith("127."));
  const urls: ServerUrl[] = [];
  const add = (kind: ServerUrl["kind"], address: string) => {
    const host = isIP(address) === 6 ? `[${address}]` : address;
    const url = `http://${host}:${port}`;
    if (!urls.some((item) => item.url === url)) urls.push({ kind, url });
  };
  // Use the actual loopback address: localhost may resolve to a different address family.
  if (wildcard || loopback) add("localhost", family === 4 ? (loopback ? bind : "127.0.0.1") : "::1");
  if (!loopback) for (const entry of interfaces) {
    if (isIP(entry.address) !== family) continue;
    if (entry.address === "0.0.0.0" || entry.address === "::" || entry.address === "::1" || entry.address.startsWith("127.")) continue;
    if (wildcard || entry.address === bind) add(entry.kind, entry.address);
  }
  return urls;
}

import { readdir, readFile, readlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { networkInterfaces } from "node:os";
import path from "node:path";

export type Listener = { pid: number; port: number; bind: string; cwd: string };
export type Workspace = { slug: string; name: string; workspaceRoot: string; environmentId?: string };
export type DiscoveredServer = { id: string; bot: string; project: string; machine: string; port: number; status: "running"; urls: ServerUrl[]; logs: string | null };

export function parseLinuxTcp(text: string, ipv6 = false): Map<string, { bind: string; port: number }> {
  const sockets = new Map<string, { bind: string; port: number }>();
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[3] !== "0A" || !fields[9]) continue;
    const [hex, portHex] = (fields[1] ?? "").split(":");
    if (!hex || !portHex || !/^[0-9A-F]+$/i.test(hex) || hex.length !== (ipv6 ? 32 : 8)) continue;
    const bytes = hex.match(/../g)!.map((s) => parseInt(s, 16));
    const ordered = ipv6 ? Array.from({ length: 4 }, (_, i) => bytes.slice(i * 4, i * 4 + 4).reverse()).flat() : bytes.reverse();
    const bind = ipv6 ? Array.from({ length: 8 }, (_, i) => ((ordered[i * 2] << 8) | ordered[i * 2 + 1]).toString(16)).join(":").replace(/^0:0:0:0:0:0:0:0$/, "::").replace(/^0:0:0:0:0:0:0:1$/, "::1") : ordered.join(".");
    const port = parseInt(portHex, 16);
    if (port > 0 && port <= 65535) sockets.set(fields[9], { bind, port });
  }
  return sockets;
}

/** Skip processes that exit or cannot be inspected; table failures are reported to callers. */
export async function linuxListeners(proc = "/proc"): Promise<Listener[]> {
  const [tcp, tcp6, processes] = await Promise.all([readFile(path.join(proc, "net/tcp"), "utf8"), readFile(path.join(proc, "net/tcp6"), "utf8").catch(() => ""), readdir(proc)]);
  const sockets = new Map([...parseLinuxTcp(tcp), ...parseLinuxTcp(tcp6, true)]);
  const result: Listener[] = [];
  await Promise.all(processes.filter((name) => /^\d+$/.test(name)).map(async (name) => {
    try {
      const cwd = await readlink(path.join(proc, name, "cwd"));
      const fdDir = path.join(proc, name, "fd");
      const fds = await readdir(fdDir);
      await Promise.all(fds.map(async (fd) => {
        const target = await readlink(path.join(fdDir, fd)).catch(() => "");
        const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
        const socket = inode && sockets.get(inode);
        if (socket) result.push({ pid: Number(name), cwd, ...socket });
      }));
    } catch { /* Process exited or is inaccessible. */ }
  }));
  return result;
}

const execFileAsync = promisify(execFile);
/** macOS lsof identifies listener PIDs and their cwd in two bounded, shell-free calls. */
export async function macListeners(run = async (args: string[]) => (await execFileAsync("lsof", args, { timeout: 3000, maxBuffer: 2_000_000 })).stdout): Promise<Listener[]> {
  const raw = await run(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fptn"]);
  const rows: Omit<Listener, "cwd">[] = [];
  let pid = 0; let family = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("t")) family = line.slice(1);
    else if (line.startsWith("n") && pid) {
      const match = /^(.*):(\d+)$/.exec(line.slice(1));
      if (!match) continue;
      const host = match[1].replace(/^\[|\]$/g, "");
      const bind = host === "*" ? (family === "IPv6" ? "::" : "0.0.0.0") : host;
      if (isIP(bind)) rows.push({ pid, bind, port: Number(match[2]) });
    }
  }
  if (!rows.length) return [];
  const cwdRows = await run(["-nP", "-a", "-p", [...new Set(rows.map((row) => row.pid))].join(","), "-d", "cwd", "-Fpn"]);
  const cwds = new Map<number, string>(); pid = 0;
  for (const line of cwdRows.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
  }
  return rows.flatMap((row) => { const cwd = cwds.get(row.pid); return cwd ? [{ ...row, cwd }] : []; });
}

export function systemInterfaces(): ServerInterface[] {
  return Object.entries(networkInterfaces()).flatMap(([name, entries]) => (entries ?? []).filter((entry) => !entry.internal && !entry.address.includes("%") && !/^fe80:/i.test(entry.address) && !/^utun/i.test(name))
    .map((entry) => ({ address: entry.address, kind: /^tailscale/i.test(name) ? "tailscale" as const : "lan" as const })));
}

export async function discoverDevServers(workspaces: Workspace[], options: { platform?: NodeJS.Platform; scan?: () => Promise<Listener[]>; interfaces?: ServerInterface[] } = {}) {
  const platform = options.platform ?? process.platform;
  if (!options.scan && platform !== "linux" && platform !== "darwin") return { status: "unavailable" as const, servers: [] as DiscoveredServer[] };
  try {
    const listeners = await (options.scan ?? (platform === "darwin" ? macListeners : linuxListeners))();
    const interfaces = options.interfaces ?? systemInterfaces();
    const servers: DiscoveredServer[] = [];
    for (const listener of listeners) for (const bot of workspaces) {
      if (bot.environmentId && bot.environmentId !== "local") continue;
      const relative = path.relative(path.resolve(bot.workspaceRoot), path.resolve(listener.cwd));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      const id = `${bot.slug}:${listener.pid}:${listener.port}:${listener.bind}`;
      if (!servers.some((s) => s.id === id)) servers.push({ id, bot: bot.slug, project: bot.name, machine: "This machine", port: listener.port, status: "running", urls: resolveServerUrls(listener.port, listener.bind, interfaces), logs: null });
    }
    return { status: "available" as const, servers: servers.sort((a, b) => a.port - b.port) };
  } catch { return { status: "unavailable" as const, servers: [] as DiscoveredServer[] }; }
}
