// My Browser (Labs): the Settings routes and the extension's WebSocket.
//   GET    /api/browser-bridge               paired browsers and the pairing code's expiry
//   POST   /api/browser-bridge/pairing-code  a new single-use code
//   DELETE /api/browser-bridge/devices/:id   remove a browser
//   WS     /api/browser-bridge/ws            the extension; it signs in with its device token, not a session
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { BROWSER_WS_PATH, MAX_FRAME_BYTES, isExtensionOrigin } from "../../shared/browser-protocol.mts";
import type { BrowserBridge } from "../browser-bridge.mts";
import { createRouter, type SendFn } from "./router.mts";

const BASE = "/api/browser-bridge";
const NO_STORE = { "cache-control": "no-store" };

export function createBrowserBridgeRoutes({ bridge, labOn, canLogin, send, requireJson }: {
  bridge: BrowserBridge;
  labOn: () => Promise<boolean>;
  canLogin: (req: IncomingMessage) => boolean;
  send: SendFn;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  router.get(BASE, ({ res }) => send(res, 200, bridge.overview(), NO_STORE));
  router.post(`${BASE}/pairing-code`, ({ req, res }) => {
    requireJson(req);
    return send(res, 201, bridge.createPairingCode(), NO_STORE);
  });
  router.delete(/^\/api\/browser-bridge\/devices\/([A-Za-z0-9_-]{1,64})$/, async ({ res, match }) =>
    (await bridge.revokeDevice(match![1]!))
      ? send(res, 200, { ok: true }, NO_STORE)
      : send(res, 404, { error: "not found" }, NO_STORE));

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
    if (!(await labOn())) {
      send(res, 404, { error: "My Browser is a Labs feature that is turned off." }, NO_STORE);
      return true;
    }
    return router.handle(req, res, url);
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => {});
    const stop = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!(await labOn())) return stop("404 Not Found");
    // No query string at all, so no token ever lands in a proxy's log.
    if (req.url !== BROWSER_WS_PATH) return stop("400 Bad Request");
    // The Origin only keeps web pages out; the device token is what authenticates.
    const { origin, host = "" } = req.headers;
    if (!isExtensionOrigin(origin) || !canLogin(req)) return stop("403 Forbidden");
    if (bridge.unavailable()) return stop("503 Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => bridge.accept(ws, { origin, host }));
  }

  return { handle, upgrade };
}
