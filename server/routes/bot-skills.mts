// One Bot's skills as its own workspace holds them. Read-only: nothing is written, nothing is run.
import type { Bot } from "../main-bot.mts";
import { scanBotSkills } from "../bot-skills.mts";
import { createRouter, type SendFn } from "./router.mts";

export function createBotSkillsRoutes({ getBot, runsHere, send }: {
  getBot: (slug: string) => Promise<Bot | null>;
  /** Whether this gateway can read that Bot's folder: it is the machine that hosts it. */
  runsHere: (bot: Bot) => Promise<boolean>;
  send: SendFn;
}) {
  const router = createRouter();
  router.get(/^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills$/, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // Another machine's Bot keeps its files there; a scan from here would describe this disk instead.
    if (!(await runsHere(bot))) return send(res, 200, { available: false, reason: "remote" }, { "cache-control": "no-store" });
    const scan = await scanBotSkills(bot.workspaceRoot);
    return send(res, 200, { available: true, skills: scan.skills, incomplete: scan.incomplete }, { "cache-control": "no-store" });
  });
  return router;
}
