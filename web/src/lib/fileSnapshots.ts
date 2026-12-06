// Immutable snapshots of workspace files, as the gateway keeps them.
//
// The gateway copies a shared file once per workspace path and serves the bytes by SHA-256. The app
// asks before it draws a card, thumbnail, player or viewer, so editing or deleting the original can
// never change what an older message shows. "missing" and "unavailable" are outcomes the UI must
// show; only "unsupported" (an older gateway, a linked machine) falls back to live signing.

export type WorkspaceSnapshot = { id: string; name: string; size: number; mimeType: string; sha256: string; url: string };

export type SnapshotResult =
  | { kind: "ready"; snapshot: WorkspaceSnapshot }
  | { kind: "missing" }
  | { kind: "unavailable" }
  | { kind: "unsupported" };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const SHA256 = /^[a-f0-9]{64}$/;
const SNAPSHOT_ROOT = "/api/file-snapshots";
const SNAPSHOT_PATH = `${SNAPSHOT_ROOT}/`;

/** Ready snapshots, and requests in flight, per workspace path. Failed outcomes are asked again. */
const cache = new Map<string, Promise<SnapshotResult>>();

function validSnapshot(value: unknown): value is WorkspaceSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Record<string, unknown>;
  return typeof snapshot.id === "string" && SHA256.test(snapshot.id)
    && typeof snapshot.name === "string" && snapshot.name.length > 0
    && Number.isSafeInteger(snapshot.size) && Number(snapshot.size) >= 0
    && typeof snapshot.mimeType === "string"
    && typeof snapshot.sha256 === "string" && SHA256.test(snapshot.sha256)
    && typeof snapshot.url === "string" && snapshot.url.startsWith(SNAPSHOT_PATH) && !snapshot.url.includes("..");
}

async function request(workspaceRoot: string, path: string, fetcher: FetchLike, signal?: AbortSignal): Promise<SnapshotResult> {
  let response: Response;
  try {
    response = await fetcher(SNAPSHOT_ROOT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceRoot, path }),
      credentials: "same-origin",
      signal,
    });
  } catch {
    // The route may not exist (a previous gateway) or the machine may be offline: the caller can sign live.
    return { kind: "unsupported" };
  }
  if (response.status === 404) return { kind: "missing" };
  if (response.status === 410) return { kind: "unavailable" };
  if (!response.ok) return { kind: "unsupported" };
  let body: unknown;
  try { body = await response.json(); } catch { return { kind: "unsupported" }; }
  const snapshot = body && typeof body === "object" ? (body as Record<string, unknown>).snapshot : null;
  return validSnapshot(snapshot) ? { kind: "ready", snapshot } : { kind: "unsupported" };
}

/** The immutable snapshot for one workspace path. `unsupported` means "use the live signed file". */
export async function workspaceFileSnapshot(
  workspaceRoot: string,
  path: string,
  { fetch: fetcher = globalThis.fetch, signal }: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<SnapshotResult> {
  if (!workspaceRoot || !path) return { kind: "unsupported" };
  const key = `${workspaceRoot}\0${path}`;
  // An abortable ask must not share a request it cannot cancel.
  if (signal) return request(workspaceRoot, path, fetcher, signal);
  const cached = cache.get(key);
  if (cached) return cached;
  const work = request(workspaceRoot, path, fetcher);
  cache.set(key, work);
  const result = await work;
  if (result.kind !== "ready") cache.delete(key);
  return result;
}

/** Forget this session's snapshots (a test, a sign-out, or a fresh page). */
export function resetFileSnapshots() {
  cache.clear();
}
