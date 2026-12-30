import type { IncomingHttpHeaders } from "node:http";

// A signed-in browser attaches its Access cookie to requests that other websites start, and
// browsers don't apply the same-origin policy to WebSockets. So being authenticated isn't enough:
// anything that can change state must also have come from this app.
export function allowedOrigins(env = process.env) {
  return new Set(String(env.ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean));
}

export function sameOriginRequest(req: { headers: IncomingHttpHeaders }, { allowed = new Set() }: { allowed?: ReadonlySet<string> } = {}): boolean {
  const origin = req.headers.origin;
  // Scripts, curl and the Bots' tools send no Origin. They still need a valid credential.
  if (origin === undefined) return !["cross-site", "same-site"].includes(String(req.headers["sec-fetch-site"]));
  if (allowed.has(origin)) return true;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  // Another port of this machine is another app: a dev server's page must not act with the owner's session.
  return parsed.host === req.headers.host;
}
