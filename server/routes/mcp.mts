// MCP server routes: /api/mcp*. Bodies can carry secrets, so failures are answered here and never logged.
import type { IncomingMessage } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import type { EventStream } from "./events.mts";
import type { McpServers } from "../mcp-servers.mts";

const NAME = "([a-z][a-z0-9_-]{0,47})";
const PROJECT = "([\\w:.-]{1,256})";

export function createMcpRoutes({ mcp, events, send, readBody, requireJson }: {
  mcp: McpServers;
  events: EventStream;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      return send(ctx.res, status, { error: status === 500 ? "Something went wrong saving the MCP server." : String((error as Error).message) });
    }
  };
  // A PUT always carries an object: `null` never deletes (that's DELETE).
  const body = async (req: IncomingMessage) => {
    requireJson(req);
    const value = await readBody(req, 64 * 1024);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Object.assign(new Error("Send the server as a JSON object."), { status: 400 });
    return value;
  };
  const changed = (scope: string) => events.emit("mcp", { action: "changed", scope });

  router.get("/api/mcp", safe(() => mcp.list()));
  // Stage a proposed server without saving it: initialize + tools/list against the edited copy.
  router.post("/api/mcp/verify", safe(async ({ req }) => {
    const value = await body(req);
    const name = String(value.name ?? "");
    const projectId = value.projectId === undefined ? undefined : String(value.projectId);
    if (!value.input || typeof value.input !== "object" || Array.isArray(value.input)) throw Object.assign(new Error("Send the proposed server as input."), { status: 400 });
    return mcp.verify(name, value.input, projectId);
  }));
  router.put(new RegExp(`^/api/mcp/servers/${NAME}$`), safe(async ({ req, match }) => {
    const result = await mcp.save(match![1], await body(req));
    changed("environment");
    return result;
  }));
  router.delete(new RegExp(`^/api/mcp/servers/${NAME}$`), safe(async ({ match }) => {
    const result = await mcp.save(match![1], null);
    changed("environment");
    return result;
  }));
  router.put(new RegExp(`^/api/mcp/projects/${PROJECT}/servers/${NAME}$`), safe(async ({ req, match }) => {
    const result = await mcp.saveProject(match![1], match![2], await body(req));
    changed(match![1]);
    return result;
  }));
  router.delete(new RegExp(`^/api/mcp/projects/${PROJECT}/servers/${NAME}$`), safe(async ({ match }) => {
    const result = await mcp.saveProject(match![1], match![2], null);
    changed(match![1]);
    return result;
  }));
  router.get(new RegExp(`^/api/mcp/projects/${PROJECT}/effective$`), safe(async ({ match }) => ({ servers: await mcp.effective({ projectId: match![1] }) })));
  router.get(/^\/api\/mcp\/machines\/([a-zA-Z0-9_-]{1,128})$/, safe(async ({ url, match }) => mcp.linked(match![1], url.searchParams.get("projectId") || undefined)));
  router.post(/^\/api\/mcp\/sign-in\/(start|complete|check)$/, safe(async ({ req, match }) => mcp.signIn(match![1] as "start" | "complete" | "check", await body(req))));

  return { handle: router.handle };
}
