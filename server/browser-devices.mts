// Paired-browser device credentials for the My Browser Side Panel embed (Phase 2a):
// DNR-injected `X-Threebot-Device` header, never seen by page JS; only keyed hashes
// are stored, mode 0600, in a file excluded from node-sync.
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeviceT3Path } from "./device-rpc.mts";
import { environmentPath } from "./environment-routes.mts";
import { writeTextAtomic } from "./memory.mts";
import { safeEqual } from "./safe-equal.mts";

export const DEVICE_HEADER = "x-threebot-device";
export const DEVICE_ERROR_LOG_INTERVAL_MS = 60_000;
export const MAX_BROWSER_DEVICES = 32;

export interface BrowserDeviceRecord {
  id: string;
  label: string;
  extensionOrigin: string;
  /** HMAC of the secret with the gateway's sign-in secret: a new password ends this browser whoever set it. */
  secretHash: string;
  /** Which sign-in secret that was, so a browser that can't get in any more isn't listed or allowed to frame. */
  keyId: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Only in memory, and only until the file is written without this browser. */
  revokedAt?: string;
}

export interface PublicBrowserDevice {
  id: string;
  label: string;
  extensionOrigin: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type DeviceVerifyStatus = "valid" | "invalid" | "absent";
export interface DeviceVerifyResult {
  status: DeviceVerifyStatus;
  device: BrowserDeviceRecord | null;
}

const CREDENTIAL_RE = /^tbd1\.([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const LAST_USED_UPDATE_MS = 60_000;

export function publicDevice(record: BrowserDeviceRecord): PublicBrowserDevice {
  return {
    id: record.id,
    label: record.label,
    extensionOrigin: record.extensionOrigin,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * Fail-closed path allowlist for requests authenticated ONLY via `X-Threebot-Device`.
 * Administrative, secret, vault, settings, machine/cluster, profile, update, executor,
 * OAuth, approval-rule, and untracked SSE routes require a real cookie session.
 */
export function isDeviceAllowedPath(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  // T3 chat/orchestration proxy (X-Threebot-Device is stripped by proxyT3 before forwarding).
  if (pathname.startsWith("/t3/")) {
    try { return isDeviceT3Path(m, environmentPath(pathname).path); } catch { return false; }
  }
  if (m === "GET" || m === "HEAD") {
    if (
      pathname === "/api/events"
      || pathname === "/api/browser-devices/self"
      || pathname === "/api/settings"
      || pathname === "/api/machines"
      || pathname === "/api/mcp"
      || pathname === "/api/browser-bridge"
      || pathname === "/api/projects"
      || pathname === "/api/t3/models"
      || pathname === "/api/t3/providers"
    ) return true;
    // Read-only bot/room/theme/catalog/docs/draft/meta/usage/file/voice/read-aloud data used by the chat UI.
    if (/^\/api\/(bots|rooms|open-tasks|themes|catalog|docs|thread-meta|drafts|usage|routines|skills|files|snapshots|voice|read-aloud)(\/|$)/.test(pathname)) {
      return true;
    }
    return false;
  }
  // Unpairing in the extension ends the browser's own key.
  if (m === "DELETE") return pathname === "/api/browser-devices/self";
  // Interactive chat-only mutations allowed from inside the embedded Side Panel.
  if (
    pathname === "/api/voice/cloud/transcribe"
    || pathname === "/api/voice/custom-transcription/transcribe"
    || pathname === "/api/voice/read-aloud"
    || pathname === "/api/read-aloud"
    || pathname.startsWith("/api/read-aloud/")
    || pathname.startsWith("/api/drafts/")
    || pathname.startsWith("/api/thread-meta/")
    || /^\/api\/rooms\/[^/]+\/(messages|turns)(\/|$)/.test(pathname)
  ) return true;
  return false;
}

export function createBrowserDevices({
  file,
  key,
  log = (line: string) => console.warn(line),
}: {
  file: string;
  /** The gateway's sign-in secret as it is now. */
  key: () => string;
  log?: (line: string) => void;
}) {
  const keyed = (purpose: string, value = "") => createHmac("sha256", key()).update(`browser-device:${purpose}:${value}`).digest("hex");
  const keyId = () => keyed("key").slice(0, 16);

  let records: BrowserDeviceRecord[] = [];
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("not a list");
      records = parsed.filter(
        (r): r is BrowserDeviceRecord =>
          typeof r === "object" && r !== null && typeof (r as BrowserDeviceRecord).id === "string"
          && typeof (r as BrowserDeviceRecord).secretHash === "string"
          && typeof (r as BrowserDeviceRecord).keyId === "string"
          && typeof (r as BrowserDeviceRecord).extensionOrigin === "string"
          && !(r as BrowserDeviceRecord).revokedAt,
      );
    } catch (error) {
      log(`browser devices: couldn't read ${file}, so every paired browser has to pair again (${(error as Error).message})`);
    }
  }

  let onRevoke: ((deviceId: string) => void) | null = null;
  let mutationChain: Promise<unknown> = Promise.resolve();
  let lastInvalidLogAt = 0;

  /** Serialize every read-modify-write so concurrent issue()/revoke() calls never clobber each other (ARGUS-09). */
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(fn, fn);
    mutationChain = run.catch(() => {});
    return run;
  }

  const works = (record: BrowserDeviceRecord) => !record.revokedAt && record.keyId === keyId();

  /** Writes the browsers that still work. The others are forgotten once the file no longer has them, not before. */
  async function save(next: BrowserDeviceRecord[] = records): Promise<void> {
    const kept = next.filter(works);
    await writeTextAtomic(file, `${JSON.stringify(kept, null, 2)}\n`, 0o600);
    // One revoked while this was being written is in the file still: its own save takes it out.
    records = next.filter((record) => kept.includes(record));
  }

  function noteInvalid() {
    const now = Date.now();
    if (now - lastInvalidLogAt < DEVICE_ERROR_LOG_INTERVAL_MS) return;
    lastInvalidLogAt = now;
    log("browser devices: invalid X-Threebot-Device header (treated as absent)");
  }

  /**
   * Issue a credential. Serialized and persisted before updating memory so disk failure never leaks into CSP.
   * `allowed` is asked last, after any wait for the request's body or for another change: a sign-in that ended
   * meanwhile pairs nothing. A password changed after that makes the new credential useless by itself.
   */
  async function issue({ label, extensionOrigin, allowed }: { label: string; extensionOrigin: string; allowed?: () => Promise<boolean> }) {
    return serialized(async () => {
      if (records.filter(works).length >= MAX_BROWSER_DEVICES) {
        throw Object.assign(new Error(`Too many paired browsers (max ${MAX_BROWSER_DEVICES})`), { status: 409 });
      }
      const secret = randomBytes(32).toString("base64url");
      const id = randomBytes(8).toString("hex");
      const record: BrowserDeviceRecord = {
        id,
        label,
        extensionOrigin,
        secretHash: keyed(id, secret),
        keyId: keyId(),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      if (allowed && !(await allowed())) throw Object.assign(new Error("login required"), { status: 401 });
      await save([...records, record]);
      return { device: publicDevice(record), credential: `tbd1.${record.id}.${secret}` };
    });
  }

  function verifyHeader(header: string | string[] | undefined): DeviceVerifyResult {
    const value = Array.isArray(header) ? header[0] : header;
    if (value === undefined || value === "") return { status: "absent", device: null };
    const match = CREDENTIAL_RE.exec(value);
    const record = match && records.find((r) => r.id === match[1]);
    if (!match || !record || !works(record) || !safeEqual(record.secretHash, keyed(record.id, match[2]!))) {
      noteInvalid();
      return { status: "invalid", device: null };
    }
    const now = Date.now();
    if (!record.lastUsedAt || now - Date.parse(record.lastUsedAt) > LAST_USED_UPDATE_MS) {
      record.lastUsedAt = new Date(now).toISOString();
      // Best-effort only: a failed stamp write must not fail authentication.
      void serialized(() => save())
        .catch((error) => log(`browser devices: could not save lastUsedAt (${(error as Error).message})`));
    }
    return { status: "valid", device: record };
  }

  /**
   * Revoke one device. Always cuts live connections in finally even if disk persistence fails (fail-closed). Then it
   * stays listed, locked out, so the person can try again: after a restart the file would let it back in.
   */
  async function revoke(deviceId: string): Promise<boolean> {
    return serialized(async () => {
      const record = records.find((r) => r.id === deviceId);
      if (!record) return false;
      record.revokedAt ??= new Date().toISOString();
      try {
        await save();
      } finally {
        onRevoke?.(deviceId);
      }
      return true;
    });
  }

  /** Revoke every device. Always cuts live connections in finally even if disk persistence fails. */
  async function revokeAll(): Promise<number> {
    return serialized(async () => {
      const all = [...records];
      if (!all.length) return 0;
      const now = new Date().toISOString();
      for (const record of all) record.revokedAt ??= now;
      try {
        await save();
      } finally {
        for (const { id } of all) onRevoke?.(id);
      }
      return all.length;
    });
  }

  return {
    file,
    issue,
    verifyHeader,
    revoke,
    revokeAll,
    setOnRevoke: (fn: (deviceId: string) => void) => { onRevoke = fn; },
    /** What Settings shows: the browsers that work, and any whose removal isn't saved yet. */
    list: (): PublicBrowserDevice[] => records.filter((r) => works(r) || r.revokedAt).map(publicDevice),
    /** The extensions that may frame the app. */
    origins: (): string[] => records.filter(works).map((r) => r.extensionOrigin),
    flush: async () => { await mutationChain; },
  };
}

export type BrowserDevices = ReturnType<typeof createBrowserDevices>;
