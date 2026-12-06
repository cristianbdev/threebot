import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveServerUrls } from "./dev-servers.mts";

const interfaces = [
  { address: "192.168.1.20", kind: "lan" as const },
  { address: "100.64.0.5", kind: "tailscale" as const },
  { address: "2001:db8::1", kind: "lan" as const },
];

test("loopback never invents remote URLs", () => {
  assert.deepEqual(resolveServerUrls(3000, "127.0.0.1", interfaces), [{ kind: "localhost", url: "http://127.0.0.1:3000" }]);
});

test("wildcard only includes assigned addresses of the observed family", () => {
  assert.deepEqual(resolveServerUrls(5173, "0.0.0.0", interfaces), [
    { kind: "localhost", url: "http://127.0.0.1:5173" },
    { kind: "lan", url: "http://192.168.1.20:5173" },
    { kind: "tailscale", url: "http://100.64.0.5:5173" },
  ]);
  assert.deepEqual(resolveServerUrls(5173, "::", interfaces), [
    { kind: "localhost", url: "http://[::1]:5173" },
    { kind: "lan", url: "http://[2001:db8::1]:5173" },
  ]);
});

test("specific binds must match an assigned interface", () => {
  assert.deepEqual(resolveServerUrls(3000, "192.168.1.20", interfaces), [{ kind: "lan", url: "http://192.168.1.20:3000" }]);
  assert.deepEqual(resolveServerUrls(3000, "192.168.1.21", interfaces), []);
  assert.deepEqual(resolveServerUrls(0, "0.0.0.0", interfaces), []);
  assert.deepEqual(resolveServerUrls(3000, "localhost", interfaces), []);
});

import { discoverDevServers, macListeners, parseLinuxTcp } from "./dev-servers.mts";
import path from "node:path";

test("Linux TCP table finds only listening sockets and decodes bind address", () => {
  const table = `header\n  0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123 1\n  1: 00000000:1234 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000 0 456 1`;
  assert.deepEqual([...parseLinuxTcp(table)], [["123", { bind: "127.0.0.1", port: 3000 }]]);
});

test("discovery associates only workspace descendants and handles errors and unsupported systems", async () => {
  const root = path.resolve("project");
  const bots = [{ slug: "a", name: "Project", workspaceRoot: root }, { slug: "remote", name: "Remote", workspaceRoot: root, environmentId: "remote" }];
  const scan = async () => [{ pid: 1, cwd: path.join(root, "web"), port: 3000, bind: "127.0.0.1" }, { pid: 2, cwd: root + "-other", port: 3001, bind: "0.0.0.0" }];
  const found = await discoverDevServers(bots, { scan, interfaces });
  assert.equal(found.status, "available");
  assert.equal(found.servers.length, 1);
  assert.equal(found.servers[0].bot, "a");
  assert.deepEqual(found.servers[0].urls, [{ kind: "localhost", url: "http://127.0.0.1:3000" }]);
  assert.equal((await discoverDevServers(bots, { scan: async () => { throw new Error("denied"); } })).status, "unavailable");
  assert.equal((await discoverDevServers(bots, { platform: "win32" })).status, "unavailable");
});

test("macOS scanner correlates lsof listeners with working directories", async () => {
  const calls: string[][] = [];
  const scan = await macListeners(async (args) => {
    calls.push(args);
    return calls.length === 1 ? "p42\ntIPv4\nn127.0.0.1:3000\np43\ntIPv6\nn*:5173\n" : "p42\nn/work/app\np43\nn/work/other\n";
  });
  assert.deepEqual(scan, [{ pid: 42, port: 3000, bind: "127.0.0.1", cwd: "/work/app" }, { pid: 43, port: 5173, bind: "::", cwd: "/work/other" }]);
  assert.equal(calls.length, 2);
});

test("Linux discovers an actual listening socket owned by the workspace process", { skip: process.platform !== "linux" }, async () => {
  const { createServer } = await import("node:net");
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", resolve); });
  try {
    const address = socket.address();
    assert.ok(address && typeof address !== "string");
    const result = await discoverDevServers([{ slug: "test", name: "Test", workspaceRoot: process.cwd() }]);
    assert.equal(result.status, "available");
    assert.ok(result.servers.some((server) => server.port === address.port && server.urls.some((url) => url.url === `http://127.0.0.1:${address.port}`)));
  } finally { await new Promise<void>((resolve) => socket.close(() => resolve())); }
});
