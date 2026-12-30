import type { ClientRequest, IncomingMessage } from "node:http";
import { isIP } from "node:net";

type Listener = (out: ClientRequest, req: IncomingMessage) => void;
interface Proxy {
  on(event: "proxyReq", listener: Listener): unknown;
  on(event: "proxyReqWs", listener: Listener): unknown;
}

/** A name that another site can't point at this computer. Vite checks this for pages, but not for the WebSockets it passes on. */
function localName(host = "") {
  let name;
  try { name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, ""); } catch { return false; }
  return isIP(name) !== 0 || name === "localhost" || name.endsWith(".localhost");
}

/**
 * The gateway only takes requests from its own pages. A dev server's page is on another port, so its own requests,
 * and nobody else's, carry the gateway's origin.
 */
export function asGatewayPage(gateway: string) {
  const origin = new URL(gateway).origin;
  const rewrite: Listener = (out, req) => {
    if (req.headers.origin === `http://${req.headers.host}` && localName(req.headers.host)) out.setHeader("origin", origin);
  };
  return (proxy: Proxy) => {
    proxy.on("proxyReq", rewrite);
    proxy.on("proxyReqWs", rewrite);
  };
}
