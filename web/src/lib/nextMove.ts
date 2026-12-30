import { botMainThreadKey, botThreadRows, type BotThreadGroups } from "./botThreads";
import { routineThreadKey } from "./routineReports";
import { isFrequentContinueRoutine, routineDestination } from "./routineBasics";
import type { Bot, ScheduledTask, Subagent, ThreadShell, TurnItem } from "./types";
import { workState } from "./workOverview";

/** Who acts next on a Bot's open tasks, from what T3 reports now. Never from what the Bot wrote in the task. */
export type NextMove =
  | { by: "bot" }
  | { by: "user" }
  /** A thread the Bot started, or another of its topics, is still running. */
  | { by: "thread"; title: string }
  /** A one-time or short-interval routine writes in the Bot's main chat at `at`. A daily brief is not a sign of this work. */
  | { by: "routine"; title: string; at: string }
  | { by: "nobody" };

/** For the Bot's main chat, the only one with the card. */
export function nextMove({ bot, asked, askedElsewhere, working, background, topics, threads, items, subagents, groups, tasks, now = Date.now() }: {
  bot: Bot;
  /** A request waits on the user in this chat. */
  asked: boolean;
  /** One waits in a topic. This chat comes first while it is going. */
  askedElsewhere: boolean;
  /** The Bot has a run going in this chat. */
  working: boolean;
  /** Work T3 still tracks for this chat after its run ended, threads included. */
  background: boolean;
  topics: ReadonlySet<string>;
  threads: Record<string, ThreadShell>; items: TurnItem[]; subagents?: Record<string, Subagent>; groups?: BotThreadGroups; tasks: ScheduledTask[]; now?: number;
}): NextMove {
  const rows = botThreadRows(bot, threads, items, subagents, groups);
  if (asked || rows.some((row) => row.status === "waiting")) return { by: "user" };
  const main = botMainThreadKey(bot);
  const going = (key: string | null) => !!key && workState(threads[key], undefined, now)?.group === "working";
  // The shell knows about a queued run, which the chat doesn't show as one yet.
  if (working || going(main)) return { by: "bot" };
  if (askedElsewhere) return { by: "user" };
  const topic = [...topics].find(going);
  const title = rows.find((row) => row.status === "running")?.title ?? (topic && threads[topic]!.title);
  if (title) return { by: "thread", title };
  if (background || topic) return { by: "bot" };
  const next = tasks
    .filter((task) => task.enabled && !task.blockedByPolicy && routineDestination(task, bot) === "chat" && routineThreadKey(task) === main && (task.schedule.type === "once" || isFrequentContinueRoutine(task)) && Date.parse(task.nextRunAt ?? "") > now)
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];
  return next ? { by: "routine", title: next.title, at: next.nextRunAt! } : { by: "nobody" };
}
