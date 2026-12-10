// One Bot's skills as its own workspace holds them, plus the canonical copy of them and their copies in the
// harness folders. Reading is free and writes nothing; syncing and sharing are explicit actions.
import type { IncomingMessage } from "node:http";
import type { Bot } from "../main-bot.mts";
import { scanBotSkills } from "../bot-skills.mts";
import { adoptSkillToCanonical, inspectBotSkillsSync, syncBotSkills, type BotSkillsSyncState } from "../bot-skills-sync.mts";
import type { AdoptedBot } from "../adopted-bots.mts";
import { createRouter, type SendFn } from "./router.mts";

const SLUG = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills$/;
const SYNC = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/sync$/;
const ADOPT = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/adopt$/;

export function createBotSkillsRoutes({ getBot, runsHere, adoptedEntry, send, readBody, requireJson }: {
  getBot: (slug: string) => Promise<Bot | null>;
  /** Whether this gateway can read that Bot's folder: it is the machine that hosts it. */
  runsHere: (bot: Bot) => Promise<boolean>;
  /** The adoption record of a Bot made from a project, which is also what its git repo is read from. */
  adoptedEntry: (slug: string) => Promise<AdoptedBot | null>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  /** The workspace skills plus the canonical state, or why this machine can't read them. */
  const readState = async (bot: Bot) => {
    const adopted = await adoptedEntry(bot.slug);
    const [scan, canonical] = await Promise.all([
      scanBotSkills(bot.workspaceRoot),
      inspectBotSkillsSync({ workspaceRoot: bot.workspaceRoot, adopted }),
    ]);
    return { skills: scan.skills, incomplete: scan.incomplete || canonical.incomplete, canonical: canonical.canonical, manifestError: canonical.manifestError };
  };

  /** The answer both write routes share: what the Bot's folder holds now, after the change. */
  const stateAfter = async (bot: Bot, state: BotSkillsSyncState) => {
    const scanned = await scanBotSkills(bot.workspaceRoot);
    return {
      available: true,
      skills: scanned.skills,
      incomplete: scanned.incomplete || state.incomplete,
      canonical: state.canonical,
      manifestError: state.manifestError,
    };
  };

  router.get(SLUG, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // Another machine's Bot keeps its files there; a scan from here would describe this disk instead.
    if (!(await runsHere(bot))) return send(res, 200, { available: false, reason: "remote" }, { "cache-control": "no-store" });
    const state = await readState(bot);
    return send(res, 200, { available: true, ...state }, { "cache-control": "no-store" });
  });

  router.post(SYNC, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // The copies belong to the disk the Bot lives on: another machine's Bot is not this machine's to write.
    if (!(await runsHere(bot))) return send(res, 409, { error: "Sync this Bot's skills on the machine that hosts it." });
    const adopted = await adoptedEntry(bot.slug);
    const result = await syncBotSkills({ workspaceRoot: bot.workspaceRoot, adopted });
    return send(res, 200, { ...(await stateAfter(bot, result)), summary: result.summary }, { "cache-control": "no-store" });
  });

  router.post(ADOPT, async ({ req, res, match }) => {
    requireJson(req);
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    if (!(await runsHere(bot))) return send(res, 409, { error: "Share this Bot's skills on the machine that hosts it." });
    const body = await readBody(req);
    const sourceFolder = typeof body?.sourceFolder === "string" ? body.sourceFolder : "";
    const slug = typeof body?.slug === "string" ? body.slug : "";
    const adopted = await adoptedEntry(bot.slug);
    const result = await adoptSkillToCanonical({ workspaceRoot: bot.workspaceRoot, sourceFolder, slug, adopted });
    return send(res, 200, { ...(await stateAfter(bot, result)), adopted: result.adopted }, { "cache-control": "no-store" });
  });

  return router;
}
