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
