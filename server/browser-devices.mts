// Paired-browser device credentials for the My Browser Side Panel embed (Phase 2a):
// DNR-injected `X-Threebot-Device` header, never seen by page JS; only SHA-256 hashes
// are stored, mode 0600, in a file excluded from node-sync.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";

export const DEVICE_HEADER = "x-threebot-device";
export const DEVICE_ERROR_LOG_INTERVAL_MS = 60_000;

export interface BrowserDeviceRecord {
  id: string;
  label: string;
  extensionOrigin: string;
  secretHash: string;
  createdAt: string;
  lastUsedAt: string | null;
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

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "hex");
  const b = Buffer.from(bHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function publicDevice(record: BrowserDeviceRecord): PublicBrowserDevice {
  return {
    id: record.id,
    label: record.label,
    extensionOrigin: record.extensionOrigin,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

export function createBrowserDevices({
  file,
  log = (line: string) => console.warn(line),
}: {
  file: string;
  log?: (line: string) => void;
}) {
  let records: BrowserDeviceRecord[] = [];
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) {
        records = parsed.filter(
          (r): r is BrowserDeviceRecord =>
            typeof r === "object" && r !== null && typeof (r as BrowserDeviceRecord).id === "string"
            && typeof (r as BrowserDeviceRecord).secretHash === "string"
            && typeof (r as BrowserDeviceRecord).extensionOrigin === "string",
        );
      }
    } catch { records = []; }
  }

  let onRevoke: ((deviceId: string) => void) | null = null;
  let persistChain: Promise<void> = Promise.resolve();
  let lastInvalidLogAt = 0;

  // Fail-closed: callers that must not report success await this and let errors propagate.
  // Only the best-effort lastUsedAt stamp in verifyHeader swallows write failures.
  function persist(): Promise<void> {
    const run = persistChain.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      await fs.writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(tmp, file);
      await fs.chmod(file, 0o600).catch(() => {});
    });
    persistChain = run.catch(() => {});
    return run;
  }

  function noteInvalid() {
    const now = Date.now();
    if (now - lastInvalidLogAt < DEVICE_ERROR_LOG_INTERVAL_MS) return;
    lastInvalidLogAt = now;
    log("browser devices: invalid X-Threebot-Device header (treated as absent)");
  }

  /** Issue a credential. Every pairing gets its own record so two browsers with the same
   * extension origin coexist and re-approving never silently unpairs another browser. */
  async function issue({ label, extensionOrigin }: { label: string; extensionOrigin: string }) {
    const secret = randomBytes(32).toString("base64url");
    const record: BrowserDeviceRecord = {
      id: randomBytes(8).toString("hex"),
      label,
      extensionOrigin,
      secretHash: sha256Hex(secret),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    records.push(record);
    await persist();
    return { device: publicDevice(record), credential: `tbd1.${record.id}.${secret}` };
  }

  function verifyHeader(header: string | string[] | undefined): DeviceVerifyResult {
    const value = Array.isArray(header) ? header[0] : header;
    if (value === undefined || value === "") return { status: "absent", device: null };
    const match = CREDENTIAL_RE.exec(value);
    if (!match) { noteInvalid(); return { status: "invalid", device: null }; }
    const record = records.find((r) => r.id === match[1]);
    if (!record || record.revokedAt || !hashEqual(record.secretHash, sha256Hex(match[2]!))) {
      noteInvalid();
      return { status: "invalid", device: null };
    }
    const now = Date.now();
    if (!record.lastUsedAt || now - Date.parse(record.lastUsedAt) > LAST_USED_UPDATE_MS) {
      record.lastUsedAt = new Date(now).toISOString();
      // Best-effort only: a failed stamp write must not fail authentication.
      void persist().catch((error) => log(`browser devices: could not save lastUsedAt (${(error as Error).message})`));
    }
    return { status: "valid", device: record };
  }

  async function revoke(deviceId: string): Promise<boolean> {
    const record = records.find((r) => r.id === deviceId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date().toISOString();
    await persist();
    onRevoke?.(deviceId);
    return true;
  }

  async function revokeAll(): Promise<number> {
    const now = new Date().toISOString();
    const revokedIds: string[] = [];
    for (const record of records) {
      if (!record.revokedAt) {
        record.revokedAt = now;
        revokedIds.push(record.id);
      }
    }
    if (revokedIds.length) {
      await persist();
      for (const id of revokedIds) onRevoke?.(id);
    }
    return revokedIds.length;
  }

  return {
    file,
    issue,
    verifyHeader,
    revoke,
    revokeAll,
    setOnRevoke: (fn: (deviceId: string) => void) => { onRevoke = fn; },
    list: (): PublicBrowserDevice[] => records.filter((r) => !r.revokedAt).map(publicDevice),
    get: (deviceId: string) => records.find((r) => r.id === deviceId) ?? null,
    flush: () => persistChain,
  };
}

export type BrowserDevices = ReturnType<typeof createBrowserDevices>;
