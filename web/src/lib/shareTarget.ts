// A share from another app, as web/src/sw.ts leaves it for this page. The worker cannot import
// this module (it is a classic script), so the cache keys and the payload shape below are the
// contract between the two; tests drive the produced worker and read it back through these helpers.

export const SHARE_CACHE = "bot-share-target";
/** A share nobody sent within a day is stale: it was never going to be sent. */
export const SHARE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_SHARE_FILES = 10;
export const MAX_SHARE_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_SHARE_TEXT = 40_000;

/** The cache keys live under the app's own scope, never fetched as a page. */
const SHARE_PREFIX = "__threebot-share__/";
const SHARE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASONS = new Set(["too-large", "too-many", "unreadable"]);

export type ShareFileReason = "too-large" | "too-many" | "unreadable";
export type ShareFileMeta = {
  name: string;
  mimeType: string;
  size: number;
  /** False when the worker could not keep the bytes: the row says why and the file is not sent. */
  stored: boolean;
  reason?: ShareFileReason;
};
export type SharePayload = {
  v: 1;
  /** Also this share's stable send nonce: a retry after a lost reply is the same message. */
  id: string;
  receivedAt: string;
  title: string;
  text: string;
  url: string;
  files: ShareFileMeta[];
};

/** The Cache API surface the worker and this page share. */
export type ShareCache = {
  put(request: RequestInfo | URL, response: Response): Promise<void>;
  match(request: RequestInfo | URL): Promise<Response | undefined>;
  delete(request: RequestInfo | URL): Promise<boolean>;
  keys(): Promise<readonly Request[]>;
};
export type ShareStorage = { open(name: string): Promise<ShareCache> };
export type ShareRead =
  | { state: "ready"; payload: SharePayload; files: (File | null)[] }
  | { state: "unavailable" };

export function isShareId(value: unknown): value is string {
  return typeof value === "string" && SHARE_ID.test(value);
}

/** The page's own directory, which is also the service worker's scope. */
export function shareBase(href: string): string {
  return new URL(".", href).href;
}

export function shareKey(base: string, id: string, fileIndex?: number): string {
  const scope = base.endsWith("/") ? base : `${base}/`;
  return `${scope}${SHARE_PREFIX}${id}${fileIndex === undefined ? "" : `/${fileIndex}`}`;
}

/** `?share=<id>`, only for a well-formed id from this worker. */
export function shareIdFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get("share");
  return isShareId(value) ? value : null;
}

/** The same query string without the share: a reload must not reopen a finished share. */
export function withoutShareParam(search: string): string {
  const params = new URLSearchParams(search);
  params.delete("share");
  return params.toString();
}

export function browserShareStorage(): ShareStorage | null {
  try {
    return typeof caches === "undefined" ? null : caches;
  } catch {
    return null;
  }
}

export async function readShare(storage: ShareStorage | null, base: string, id: string): Promise<ShareRead> {
  if (!storage || !isShareId(id)) return { state: "unavailable" };
  const cache = await storage.open(SHARE_CACHE);
  const response = await cache.match(shareKey(base, id));
  if (!response) return { state: "unavailable" };
  const payload = payloadFrom(await response.json().catch(() => null), id);
  if (!payload) return { state: "unavailable" };
  if (Date.now() - Date.parse(payload.receivedAt) > SHARE_TTL_MS) {
    await discardShare(storage, base, id).catch(() => {});
    return { state: "unavailable" };
  }
  const files = await Promise.all(payload.files.map(async (file, index) => {
    if (!file.stored) return null;
    const stored = await cache.match(shareKey(base, id, index)).catch(() => undefined);
    if (!stored) return null;
    const blob = await stored.blob().catch(() => null);
    return blob ? new File([blob], file.name, { type: file.mimeType }) : null;
  }));
  return { state: "ready", payload, files };
}

/** A fresh UUID v4 for a share handoff, matching the service worker's id format. */
export function newShareId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Store a text-only share in the same Cache API slot as the service worker's Web Share Target so
 * ShareDialog previews, sends and discards it identically. Rejects empty or oversize text instead
 * of silently clipping, and replaces any prior stale handoff in SHARE_CACHE.
 */
export async function storeTextShare(storage: ShareStorage | null, base: string, rawText: string): Promise<SharePayload | null> {
  if (!storage || typeof rawText !== "string" || rawText.length > MAX_SHARE_TEXT) return null;
  const text = rawText.trim();
  if (!text) return null;
  const id = newShareId();
  if (!isShareId(id)) return null;
  const cache = await storage.open(SHARE_CACHE);
  // Only this cache holds shares, and only the newest handoff is kept (matching sw.ts).
  for (const request of await cache.keys()) await cache.delete(request);
  const payload: SharePayload = {
    v: 1,
    id,
    receivedAt: new Date().toISOString(),
    title: "",
    text,
    url: "",
    files: [],
  };
  await cache.put(shareKey(base, id), new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } }));
  return payload;
}

/** A file the Android app holds for this share: its bytes come from `path` when asked, or it says why there are none. */
export type NativeSharedFile = { name: string; mimeType: string; size: number; path: string | null; reason?: ShareFileReason };

/** Marks an answer as the app's own. Without it the gateway answered, which would hand over its start page as the file. */
export const NATIVE_FILE_HEADER = "x-threebot-native-share";

/**
 * Store files the Android app is sharing in the service worker's share slot, each streamed from the
 * app to disk one after another, so a 100 MB video is never held in memory. A file that can't be read
 * in full says so in the sheet instead of arriving cut short.
 */
export async function storeNativeFileShare(
  storage: ShareStorage, base: string, share: { text: string; files: NativeSharedFile[] }, signal?: AbortSignal,
): Promise<SharePayload | null> {
  const id = newShareId();
  const ask = (path: string, method: "GET" | "HEAD") => fetch(path, { method, cache: "no-store", credentials: "omit", redirect: "error", signal });
  const over = async (path: string) => Boolean(signal?.aborted) || (await ask(path, "HEAD").catch(() => null))?.status === 410;
  const cache = await storage.open(SHARE_CACHE);
  for (const request of await cache.keys()) await cache.delete(request);
  const files: ShareFileMeta[] = [];
  for (const [index, file] of share.files.entries()) {
    const meta: ShareFileMeta = { name: file.name, mimeType: file.mimeType, size: file.size, stored: false };
    if (!file.path) meta.reason = file.reason ?? "unreadable";
    else {
      const key = shareKey(base, id, index);
      try {
        const response = await ask(file.path, "GET");
        if (!response.ok || !response.headers.has(NATIVE_FILE_HEADER)) throw new Error("Not a shared file");
        await cache.put(key, new Response(response.body, { headers: { "content-type": meta.mimeType } }));
        // The sharing app's own size is only a claim.
        const size = (await (await cache.match(key))?.blob())?.size;
        if (size === undefined) throw new Error("Not stored");
        if (size > MAX_SHARE_FILE_BYTES) { await cache.delete(key); meta.reason = "too-large"; }
        else { meta.size = size; meta.stored = true; }
      } catch {
        await cache.delete(key).catch(() => false);
        if (await over(file.path)) { await discardShare(storage, base, id).catch(() => {}); return null; }
        meta.reason = "unreadable";
      }
    }
    files.push(meta);
  }
  if (!share.text && files.every((file) => file.reason === "unreadable")) return null;
  const payload: SharePayload = { v: 1, id, receivedAt: new Date().toISOString(), title: "", text: share.text, url: "", files };
  await cache.put(shareKey(base, id), new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } }));
  return payload;
}

/** Forget every stored share, such as one left behind when the phone closed the app. */
export async function clearShares(storage: ShareStorage | null): Promise<void> {
  if (!storage) return;
  const cache = await storage.open(SHARE_CACHE);
  for (const request of await cache.keys()) await cache.delete(request);
}

/** Remove this share's payload and file bytes; a missing cache is already clean. */
export async function discardShare(storage: ShareStorage | null, base: string, id: string): Promise<void> {
  if (!storage || !isShareId(id)) return;
  const cache = await storage.open(SHARE_CACHE);
  const key = shareKey(base, id);
  for (const request of await cache.keys()) {
    if (request.url === key || request.url.startsWith(`${key}/`)) await cache.delete(request);
  }
}

/** What the message says: the user's note, then the parts of the share, each said once. */
export function shareMessage(payload: Pick<SharePayload, "title" | "text" | "url">, note = ""): string {
  const body: string[] = [];
  const add = (value: string) => {
    const text = value.trim();
    if (!text) return;
    const lower = text.toLowerCase();
    // A longer field that already holds an earlier one (a title at the start of the text) replaces it.
    const contained = body.findIndex((part) => lower.includes(part.trim().toLowerCase()));
    if (contained >= 0) body.splice(contained, 1);
    else if (body.some((part) => part.toLowerCase().includes(lower))) return;
    body.push(text);
  };
  add(payload.title);
  add(payload.text);
  add(payload.url);
  return [note.trim(), ...body].filter(Boolean).join("\n\n");
}

/** Only a web address becomes a link in the preview. */
export function safeShareLink(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Why a shared file stays behind, in the row's own words; null when it will be sent. */
export function shareFileIssue(file: ShareFileMeta): string | null {
  if (file.stored) return null;
  if (file.reason === "too-large") return `Larger than ${formatShareSize(MAX_SHARE_FILE_BYTES)}`;
  if (file.reason === "too-many") return `Only ${MAX_SHARE_FILES} files at a time`;
  return "Couldn't read this file";
}

export function formatShareSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function payloadFrom(value: unknown, id: string): SharePayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.v !== 1 || record.id !== id || typeof record.receivedAt !== "string" || !Number.isFinite(Date.parse(record.receivedAt))) return null;
  if (!Array.isArray(record.files) || record.files.length > 20) return null;
  const files = record.files.map(fileFrom);
  if (files.some((file) => !file)) return null;
  return {
    v: 1,
    id,
    receivedAt: record.receivedAt,
    title: clip(record.title),
    text: clip(record.text),
    url: clip(record.url),
    files: files as ShareFileMeta[],
  };
}

function fileFrom(value: unknown): ShareFileMeta | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.mimeType !== "string" || !Number.isFinite(record.size)) return null;
  const reason = typeof record.reason === "string" && REASONS.has(record.reason) ? record.reason as ShareFileReason : undefined;
  return {
    name: record.name.slice(0, 200) || "file",
    mimeType: record.mimeType.slice(0, 120) || "application/octet-stream",
    size: Math.max(0, record.size as number),
    stored: record.stored === true,
    ...(reason ? { reason } : {}),
  };
}

function clip(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_SHARE_TEXT) : "";
}
