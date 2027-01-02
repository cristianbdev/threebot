// Signs the phone app in through the phone's browser: /auth/app (docs/designs/app-sign-in.md).
//
// The app opens the page with a one-time public key. The person taps Continue there, and the page's POST is answered
// with the browser's session, encrypted to that key, in an address only the Threebot app can receive. The session
// itself is never in an address, a log line or the page.
import { createCipheriv, createECDH, createHash, ECDH, hkdfSync, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { accessTokenFrom } from "./access.mts";
import { tr } from "./i18n.mts";
import { createRouter, type SendFn } from "./routes/router.mts";

export const APP_SIGN_IN_PATH = "/auth/app";
const CURVE = "prime256v1";
/** An uncompressed P-256 point, in base64url. */
const KEY = /^[A-Za-z0-9_-]{87}$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN = 8192;
/** Longer than the app keeps its private key, after which a second answer would be useless anyway. */
const USED_MS = 30 * 60 * 1000;
const MAX_USED = 1000;
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * The apps that may be signed in, and the address that opens each. Never taken from the request: whoever could choose
 * it would receive the answer.
 *
 * Android delivers this one to the named package only. The answer is in the extras and there is no address (data URI),
 * on purpose: an app can open this page in Chrome's Auth Tab and have Chrome return any address with a scheme it
 * names, without a look at the package. With no address there is nothing to return.
 */
const APPS: Readonly<Record<string, (answer: Answer) => string>> = {
  android: ({ k, d }) => `intent:#Intent;action=dev.threebot.mobile.SIGNED_IN;package=dev.threebot.mobile;S.k=${k};S.d=${d};end`,
};
/** Firefox opens no app without an address. It gets told so instead of an answer that goes nowhere. */
const cantReturn = (req: IncomingMessage) => /\b(Firefox|Focus|Klar)\//.test(req.headers["user-agent"] ?? "");

/** The gateway's public key for this answer, and the encrypted session; both in base64url. */
type Answer = { k: string; d: string };
export type AppCookie = { name: "CF_Authorization" | "bot_session"; value: string; expires: number };

/** The raw point, or null when it isn't one on the curve. */
function readKey(text: unknown): Buffer | null {
  if (typeof text !== "string" || !KEY.test(text)) return null;
  const raw = Buffer.from(text, "base64url");
  try {
    ECDH.convertKey(raw, CURVE, undefined, undefined, "uncompressed");
    return raw[0] === 4 && raw.toString("base64url") === text ? raw : null;
  } catch { return null; }
}

/** The short code both sides show. It only depends on the app's key. */
export function appSignInCode(key: Buffer): string {
  const digest = createHash("sha256").update("threebot-app-code-v1").update(key).digest();
  const letters = Array.from(digest.subarray(0, 6), (byte) => CODE_LETTERS[byte & 31]).join("");
  return `${letters.slice(0, 3)}-${letters.slice(3)}`;
}

/** Encrypts to the app's key. The origin and both keys go into the derived key, so nothing opens it elsewhere. */
export function sealForApp(key: Buffer, origin: string, message: unknown): Answer {
  const own = createECDH(CURVE);
  const ownKey = own.generateKeys();
  const info = Buffer.concat([Buffer.from(`threebot-app-sign-in-v1\0${origin}\0`), key, ownKey]);
  const derived = Buffer.from(hkdfSync("sha256", own.computeSecret(key), Buffer.alloc(0), info, 44));
  const cipher = createCipheriv("aes-256-gcm", derived.subarray(0, 32), derived.subarray(32));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(message), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { k: ownKey.toString("base64url"), d: sealed.toString("base64url") };
}

function expiryOf(jwt: string): number {
  try {
    const { exp } = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return Number.isSafeInteger(exp) ? exp : 0;
  } catch { return 0; }
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:light dark;--bg:#f7f7f8;--fg:#111114;--muted:#5c5c66;--card:#fff;--line:#dedee4;--accent:#5b45d6;--on:#fff;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#111114;--fg:#f4f4f6;--muted:#a5a5b0;--card:#1c1c21;--line:#34343c;--accent:#a99bff;--on:#16131f;--bad:#ffb4ab}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:400px;text-align:center}h1{font-size:24px;line-height:1.25;margin:0 0 12px}p{margin:0 0 16px;color:var(--muted);overflow-wrap:anywhere}b{color:var(--fg)}
.code{margin:0 0 20px;padding:14px;border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--fg);font:600 30px/1.2 ui-monospace,monospace;letter-spacing:.08em}
button,a.button,input{display:block;width:100%;min-height:52px;border-radius:14px;font:inherit}button,a.button{border:0;padding:14px;background:var(--accent);color:var(--on);font-weight:600;text-decoration:none}
button:disabled{opacity:.5}input{margin:0 0 12px;padding:12px 16px;border:1px solid var(--line);background:var(--card);color:var(--fg)}label{display:block;margin:0 0 6px;text-align:left;color:var(--muted)}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}.small{margin:20px 0 0;font-size:14px}#error{color:var(--bad)}[hidden]{display:none!important}`;

// The button works only after the page has been in front for a moment, so a tap meant for something else doesn't count.
const SCRIPT = `const $=id=>document.getElementById(id),words=JSON.parse($("words").textContent),form=$("form"),button=$("go");
const fail=text=>{$("error").textContent=text||words.failed;$("error").hidden=false};
let timer;const arm=()=>{clearTimeout(timer);button.disabled=true;if(document.visibilityState==="visible")timer=setTimeout(()=>{button.disabled=false},700)};
document.addEventListener("visibilitychange",arm);addEventListener("focus",arm);addEventListener("pageshow",arm);arm();
form.addEventListener("submit",async event=>{event.preventDefault();if(button.disabled)return;button.disabled=true;$("error").hidden=true;
const password=$("password");try{const response=await fetch(password?"/api/login":location.pathname,{method:"POST",headers:{"content-type":"application/json"},redirect:"error",
body:JSON.stringify(password?{password:password.value}:{app:words.app,key:words.key})});const answer=await response.json();if(!response.ok)throw password&&response.status===401?{error:words.wrongPassword}:answer;
if(password){location.reload();return}form.hidden=true;$("open").href=answer.url;$("done").hidden=false;location.href=answer.url}
catch(problem){fail(problem&&typeof problem.error==="string"?problem.error:"");button.disabled=false}});`;

export function createAppSignIn({ authed, canLogin, passwordRequired, cookies, verifyAccess, appSession, checkOrigin, readBody, requireJson, send, getLocale, now = () => Date.now() }: {
  authed: (req: IncomingMessage) => Promise<boolean>;
  canLogin: (req: IncomingMessage) => boolean;
  passwordRequired: () => Promise<boolean>;
  cookies: (req: IncomingMessage) => Record<string, string>;
  verifyAccess: ((token: unknown) => Promise<string | null>) | null;
  /** A new, separately revocable session that ends with the browser's own, or null when the browser has none. */
  appSession: (req: IncomingMessage) => { value: string; expires: number } | null;
  checkOrigin: (req: IncomingMessage) => boolean;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  send: SendFn;
  getLocale: (req?: IncomingMessage) => string | Promise<string>;
  now?: () => number;
}) {
  const used = new Map<string, number>();

  /** True the first time only. */
  function claim(key: string): boolean {
    const time = now();
    for (const [old, at] of used) if (time - at > USED_MS || used.size >= MAX_USED) used.delete(old); else break;
    if (used.has(key)) return false;
    used.set(key, time);
    return true;
  }

  async function accessSession(req: IncomingMessage): Promise<{ token: string; email: string | null } | null> {
    const token = accessTokenFrom(req, cookies(req));
    if (typeof token !== "string" || token.length > MAX_TOKEN || !JWT.test(token)) return null;
    if (!verifyAccess) return { token, email: null };
    const email = await verifyAccess(token);
    return email ? { token, email } : null;
  }

  /** Only what this browser's own requests carry, and no more than the app needs. */
  async function handOver(req: IncomingMessage): Promise<AppCookie[]> {
    const access = await accessSession(req);
    const out: AppCookie[] = [];
    if (access) out.push({ name: "CF_Authorization", value: access.token, expires: expiryOf(access.token) });
    const session = access?.email ? null : appSession(req);
    if (session) out.push({ name: "bot_session", ...session });
    return out;
  }

  function page(res: ServerResponse, status: number, locale: string, body: string, words: Record<string, string> | null) {
    const nonce = randomBytes(16).toString("base64");
    const title = escape(tr(locale, "gateway.appSignIn.title"));
    const html = `<!doctype html><html lang="${escape(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${title}</h1>${body}</main>${
      words ? `<script type="application/json" id="words" nonce="${nonce}">${JSON.stringify(words).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${SCRIPT}</script>` : ""}</body></html>`;
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "cross-origin-opener-policy": "same-origin",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    });
    res.end(html);
  }

  const router = createRouter();

  router.get(APP_SIGN_IN_PATH, async ({ req, res, url }) => {
    const locale = await getLocale(req);
    const say = (key: Parameters<typeof tr>[1], params?: Parameters<typeof tr>[2]) => escape(tr(locale, key, params));
    const key = readKey(url.searchParams.get("key")), app = url.searchParams.get("app") ?? "";
    if (!key || !Object.hasOwn(APPS, app)) return page(res, 400, locale, `<p>${say("gateway.appSignIn.badLink")}</p>`, null);
    if (cantReturn(req)) return page(res, 200, locale, `<p>${say("gateway.appSignIn.otherBrowser")}</p>`, null);
    const signedIn = await authed(req);
    const words = { app, key: key.toString("base64url"), failed: tr(locale, "gateway.appSignIn.failed"), wrongPassword: tr(locale, "gateway.error.loginWrongPassword") };
    const error = `<p id="error" role="alert" hidden></p>`;
    if (!signedIn) {
      if (!canLogin(req) || !(await passwordRequired())) return page(res, 401, locale, `<p>${say("gateway.appSignIn.noAccess")}</p>`, null);
      return page(res, 200, locale, `<p>${say("gateway.appSignIn.passwordFirst")}</p><form id="form"><label for="password">${say("gateway.appSignIn.password")}</label><input id="password" type="password" autocomplete="current-password" required>${error}<button id="go" disabled>${say("gateway.appSignIn.signIn")}</button></form>`, words);
    }
    const email = (await accessSession(req))?.email;
    const host = String(req.headers.host ?? "");
    return page(res, 200, locale, `<form id="form"><p>${say("gateway.appSignIn.body", { host })}${email ? `<br><b><!--email_off-->${escape(email)}<!--/email_off--></b>` : ""}</p><p>${say("gateway.appSignIn.codeLabel")}</p><p class="code">${appSignInCode(key)}</p>${error}<button id="go" disabled>${say("gateway.appSignIn.continue")}</button><p class="small">${say("gateway.appSignIn.warning")}</p></form><div id="done" hidden><p>${say("gateway.appSignIn.done")}</p><a class="button" id="open">${say("gateway.appSignIn.open")}</a></div>`, words);
  });

  router.post(APP_SIGN_IN_PATH, async ({ req, res }) => {
    const locale = await getLocale(req);
    const noStore = { "cache-control": "no-store" };
    const refuse = (status: number, key: Parameters<typeof tr>[1]) => send(res, status, { error: tr(locale, key) }, noStore);
    // Only the page above may ask, and the answer is bound to the address the browser itself says it is on.
    const origin = req.headers.origin;
    if (!origin || !checkOrigin(req) || !["same-origin", undefined].includes(req.headers["sec-fetch-site"] as string | undefined)) return refuse(403, "gateway.error.forbidden");
    requireJson(req);
    const body = await readBody(req, 4096);
    const key = readKey(body?.key), app = body?.app;
    if (!key || typeof app !== "string" || !Object.hasOwn(APPS, app)) return refuse(400, "gateway.appSignIn.badLink");
    if (!(await authed(req))) return refuse(401, "gateway.error.unauthorized");
    if (!claim(key.toString("base64url"))) return refuse(409, "gateway.appSignIn.used");
    return send(res, 200, { url: APPS[app](sealForApp(key, origin, { v: 1, cookies: await handOver(req) })) }, noStore);
  });

  return { handle: router.handle };
}
