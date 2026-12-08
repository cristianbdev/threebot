// Which harness a Bot runs on, and what the MCP servers configured in T3 Code mean for it (docs/mcp.md).
// T3 hands its own servers to the providers it drives (Claude, Codex, Grok, OpenCode and ACP agents); Pi reads
// `.pi/mcp.json` instead, and Antigravity can't sign MCP servers in through T3 Code.
//
// Nothing here reads `tools.list`'s `effective.enabled`: T3 reporting a server as enabled says what T3 stored,
// never that a harness received it. A harness this machine can't name is answered as unknown, never as fine.
import type { Bot, ModelSelection, ProjectShell, Provider, ThreadShell } from "./types";

export type HarnessBot = Pick<Bot, "model" | "environmentId" | "activeEnvironmentId"> & Partial<Pick<Bot, "mainThreadId" | "projectId">>;

export type BotHarness =
  /** The provider this machine reports for the Bot's model; its driver is the harness. */
  | { known: true; driver: string }
  /** The harness can't be told from here, and `note` says so in the row's own words. */
  | { known: false; note: string };

/** A Bot the provider list here can't speak for: it runs elsewhere, or its provider isn't reported. */
export const HARNESS_ELSEWHERE_NOTE = "Compatibility can't be determined for this Bot on this machine.";
/** A Bot with no model selected has no harness yet. */
export const HARNESS_NO_MODEL_NOTE = "Compatibility can't be determined until this Bot has a model selected.";

/** Pi reads its own project file, so a server configured in T3 never reaches it. */
export const PI_BOT_NOTE = "This Bot uses Pi. Servers configured here aren't passed to Pi. Configure them in .pi/mcp.json instead.";
/** The same for a Bot with no servers yet: adding one here still doesn't reach Pi. */
export const PI_BOT_EMPTY = "No MCP servers configured in T3. Servers added here won't be passed to Pi.";
/** Under Settings → MCP servers, for the Bots on this machine that run on Pi. */
export const PI_PANE_NOTE = "Bots using Pi don't receive servers configured here. Configure their servers in .pi/mcp.json.";
/** The pane's line under Add, once some of its Bots are on Pi. */
export const PI_PANE_HINT = "Supported Bots get changes when their next session starts. Open a server to choose which Bots get it.";
/** Antigravity can't run T3's MCP OAuth sign-in flow (`docs/mcp.md`). */
export const ANTIGRAVITY_SIGN_IN_NOTE = "This Bot uses Antigravity, which can't sign in to MCP servers through T3 Code.";

/** Whether the Bot's sessions run on this machine: no machine named, `"local"`, or this machine's own T3 id. */
export function botRunsHere(bot: Pick<Bot, "environmentId" | "activeEnvironmentId">, localId?: string | null): boolean {
  const active = bot.activeEnvironmentId || bot.environmentId || "local";
  return active === "local" || (typeof localId === "string" && localId !== "" && active === localId);
}

/** The Bot's effective model, matching `ModelSection` and `chatModelFrom` (thread → project default → Bot profile). */
export function effectiveBotModel(
  bot: Pick<Bot, "model" | "mainThreadId" | "projectId">,
  { threads, projects }: { threads?: Record<string, ThreadShell>; projects?: Record<string, ProjectShell> } = {},
): ModelSelection | null {
  const thread = bot.mainThreadId ? threads?.[bot.mainThreadId] : undefined;
  const project = bot.projectId ? projects?.[bot.projectId] : undefined;
  return thread?.modelSelection ?? project?.defaultModelSelection ?? bot.model ?? null;
}

/**
 * The Bot's harness, from its effective model's provider in `providers` — this machine's T3 only. A Bot on another
 * machine, one with no model, and one whose provider this T3 doesn't report are all answered as unknown.
 */
export function botHarness(
  bot: Pick<Bot, "model" | "environmentId" | "activeEnvironmentId"> & Partial<Pick<Bot, "mainThreadId" | "projectId">>,
  { providers, localId, model, threads, projects }: {
    providers: readonly Provider[];
    localId?: string | null;
    model?: ModelSelection | null;
    threads?: Record<string, ThreadShell>;
    projects?: Record<string, ProjectShell>;
  },
): BotHarness {
  if (!botRunsHere(bot, localId)) return { known: false, note: HARNESS_ELSEWHERE_NOTE };
  const resolved = model !== undefined ? model : effectiveBotModel({ model: bot.model, mainThreadId: bot.mainThreadId ?? null, projectId: bot.projectId ?? null }, { threads, projects });
  const instanceId = resolved?.instanceId;
  if (!instanceId) return { known: false, note: HARNESS_NO_MODEL_NOTE };
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return provider ? { known: true, driver: provider.driver } : { known: false, note: HARNESS_ELSEWHERE_NOTE };
}

/** Pi reads its own project file instead of T3's settings; every other harness here takes T3's servers. */
export function readsOwnMcpFile(driver: string): boolean {
  return driver === "pi";
}

/** Whether T3's agent sign-in can reach a harness at all: Antigravity's ACP session can't. */
export function canSignInThroughT3(driver: string): boolean {
  return driver !== "antigravity";
}

/** The Bots in `targets` that this machine's providers confirm on Pi; a Bot elsewhere can't be counted. */
export function botsOnPi<B extends Pick<Bot, "model" | "environmentId" | "activeEnvironmentId"> & Partial<Pick<Bot, "mainThreadId" | "projectId">>>(
  targets: readonly { bot: B }[],
  providers: readonly Provider[],
  localId?: string | null,
  context: { threads?: Record<string, ThreadShell>; projects?: Record<string, ProjectShell> } = {},
): B[] {
  return targets.flatMap(({ bot }) => {
    const harness = botHarness(bot, { providers, localId, ...context });
    return harness.known && readsOwnMcpFile(harness.driver) ? [bot] : [];
  });
}
