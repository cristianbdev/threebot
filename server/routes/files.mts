// Immutable workspace-file snapshots: /api/file-snapshots.
//
// POST asks for one snapshot of a workspace path (created once, then reused); GET serves the stored
// bytes from a content-addressed URL. Only authenticated app requests reach these routes.
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { pipeline } from "node:stream/promises";
import { createRouter, type SendFn } from "./router.mts";
import { snapshotMimeType, snapshotStream, type FileSnapshots } from "../file-snapshots.mts";

const SHA256 = /^[a-f0-9]{64}$/;

export function createFileSnapshotRoutes({ snapshots, send, readBody, requireJson }: {
  snapshots: FileSnapshots;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.post(/^\/api\/file-snapshots\/?$/, async ({ req, res }) => {
    try {
      requireJson(req);
      const body = await readBody(req, 16 * 1024);
      const result = await snapshots.snapshot({ workspaceRoot: body?.workspaceRoot, path: body?.path });
      if (result.kind === "ready") return send(res, 200, { snapshot: result.snapshot }, { "cache-control": "no-store" });
      if (result.kind === "missing") return send(res, 404, { error: "The file is no longer in the Bot's workspace." }, { "cache-control": "no-store" });
      return send(res, 410, { error: "The saved snapshot is no longer available." }, { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Couldn't save a snapshot of that file." : String((error as Error).message);
      return send(res, status, { error: message }, { "cache-control": "no-store" });
    }
  });

  router.any(/^\/api\/file-snapshots\/([a-f0-9]{64})(?:\/([^/]+))?$/, async ({ req, res, match }) => {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed" });
    const id = match![1];
    if (!SHA256.test(id)) return send(res, 404, { error: "Snapshot not found" });
    const found = await snapshots.read(id);
    if (!found) return send(res, 404, { error: "The saved snapshot is no longer available." }, { "cache-control": "no-store" });
    let name = found.file.split(/[\\/]/).at(-1) ?? "file";
    if (match![2]) {
      try { name = decodeURIComponent(match![2]); } catch { /* keep the id as the name */ }
    }
    const stream = snapshotStream(found.file, req.headers.range, found.size);
    const headers: OutgoingHttpHeaders = {
      "content-type": snapshotMimeType(name),
      // Content-addressed bytes never change; a year in the browser is safe.
      "cache-control": "public, max-age=31536000, immutable",
      etag: `"${id}"`,
      "x-content-type-options": "nosniff",
      // An SVG opened directly must not run as this app's origin.
      "content-security-policy": "default-src 'none'; sandbox",
      ...stream.headers,
    };
    res.writeHead(stream.status, headers);
    if (req.method === "HEAD" || stream.status === 416) return res.end();
    await pipeline(stream.body, res);
  });

  return { handle: router.handle };
}
