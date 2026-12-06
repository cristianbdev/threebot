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
