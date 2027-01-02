// Where a Web Push may be sent. A subscription's endpoint comes from a device: a browser names its own
// push service, and the Android app on a phone without Google services names whatever server its
// UnifiedPush app uses. So the gateway only ever posts to the public internet: an endpoint can't be
// used to reach this machine, the home network, a tailnet or a cloud metadata service.
import { lookup as dnsLookup } from "node:dns";
import https from "node:https";
import net from "node:net";
import { isPublicAddress } from "./ip-address.mts";

/**
 * The browsers' own push services. Their names are fixed and TLS proves them, so they connect as they
 * always did, also behind a proxy that answers every name from a private range.
 */
const BROWSER_SERVICES = /^(?:fcm\.googleapis\.com|(?:.+\.)?push\.services\.mozilla\.com|(?:.+\.)?push\.apple\.com|(?:.+\.)?notify\.windows\.com)$/u;
/** Names that can only mean this machine or the local network, whatever DNS says. */
const LOCAL_NAME = /(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa|ts\.net)$/u;

const hostOf = (url: URL) => url.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");

/** Whether an endpoint may be stored at all. What its name resolves to is checked on every send (pushAgent). */
export function publicPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = hostOf(url);
  if (net.isIP(host)) return isPublicAddress(host);
  return host.includes(".") && !LOCAL_NAME.test(host);
}

type Resolve = (hostname: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void) => void;

/** A name lookup that refuses a name with any address off the public internet. The caller connects to what it returns. */
export function publicLookup(resolve: Resolve = dnsLookup as Resolve): net.LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true }, (error, addresses) => {
      if (!error && addresses.length && addresses.every(({ address }) => isPublicAddress(address))) {
        const matches = addresses.filter(({ family }) => !options.family || options.family === family);
        if (options.all) return (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, matches);
        if (matches[0]) return callback(null, matches[0].address, matches[0].family);
      }
      callback(error ?? Object.assign(new Error("The push service's address is not on the public internet"), { code: "ENOTFOUND" }), "", 0);
    });
  };
}

const guarded = new https.Agent({ lookup: publicLookup() });

/** The agent to send with: none for a browser's own push service, otherwise one that connects only to public addresses. */
export function pushAgent(endpoint: string): https.Agent | undefined {
  return BROWSER_SERVICES.test(hostOf(new URL(endpoint))) ? undefined : guarded;
}
