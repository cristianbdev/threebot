import assert from "node:assert/strict";
import { test } from "node:test";
import { publicLookup, publicPushEndpoint, pushAgent } from "./push-endpoint.mts";

test("an endpoint must be an https address on the public internet", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc:def", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/Qx",
    "https://wns2-par02p.notify.windows.com/w/?token=x", "https://ntfy.sh/upAbc?up=1", "https://push.example.com:8443/x", "https://1.1.1.1/x", "https://[2606:4700:4700::1111]/x",
  ]) assert.equal(publicPushEndpoint(endpoint), true, endpoint);
  for (const endpoint of [
    "", "not a url", "http://ntfy.sh/up", "http://127.0.0.1:4317/api", "http://localhost/x", "file:///etc/passwd", "https://user:pass@ntfy.sh/up",
    "https://127.0.0.1/x", "https://2130706433/x", "https://0x7f.1/x", "https://0/x", "https://10.0.0.5/x", "https://192.168.1.10:8123/x", "https://172.16.0.1/x", "https://169.254.169.254/latest/meta-data",
    "https://100.100.100.100/x", "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[fd00::1]/x", "https://[fe80::1]/x",
    "https://localhost/x", "https://localhost./x", "https://router/x", "https://nas.local/x", "https://nas.LAN/x", "https://db.internal/x", "https://box.tail1234.ts.net/x", "https://box.home.arpa/x",
  ]) assert.equal(publicPushEndpoint(endpoint), false, endpoint);
});

test("a name that leads off the public internet is refused when connecting, whatever else it resolves to", async () => {
  const look = (addresses: { address: string; family: number }[], options: object = {}) => new Promise<unknown>((resolve) => {
    publicLookup((_host, _options, callback) => callback(null, addresses))("push.example.com", options, (error, address, family) => resolve(error ? error.code : family === undefined ? address : [address, family]));
  });
  const open = { address: "93.184.215.14", family: 4 }, open6 = { address: "2606:4700:4700::1111", family: 6 };
  assert.deepEqual(await look([open, open6]), ["93.184.215.14", 4]);
  assert.deepEqual(await look([open, open6], { family: 6 }), [open6.address, 6]);
  assert.deepEqual(await look([open, open6], { all: true }), [open, open6]);
  for (const address of ["127.0.0.1", "10.0.0.1", "192.168.0.2", "169.254.169.254", "100.64.0.1"]) {
    assert.equal(await look([{ address, family: 4 }]), "ENOTFOUND", address);
    assert.equal(await look([open, { address, family: 4 }], { all: true }), "ENOTFOUND", `${address} beside a public one`);
  }
  assert.equal(await look([]), "ENOTFOUND");
});

test("only the browsers' own push services skip that check", () => {
  for (const endpoint of ["https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/x", "https://web.push.apple.com/x", "https://wns2.notify.windows.com/x"]) assert.equal(pushAgent(endpoint), undefined, endpoint);
  for (const endpoint of ["https://ntfy.sh/x", "https://fcm.googleapis.com.evil.example/x", "https://evilpush.apple.com/x", "https://notify.windows.com.evil.example/x"]) assert.ok(pushAgent(endpoint), endpoint);
});
