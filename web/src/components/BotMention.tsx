import type { ComponentPropsWithoutRef } from "react";
import { Avatar } from "./Avatar";
import { ChevronRight } from "lucide-react";
import { botTextColor } from "../lib/character";
import { botReferenceKey, openExchange, select, useApp } from "../store";
import type { Bot } from "../lib/types";

export function BotMention({ bot, exchange = false, muted = false }: { bot: Bot; exchange?: boolean; muted?: boolean }) {
  return <button type="button" className="bot-mention inline-flex max-w-full items-baseline gap-1 whitespace-nowrap rounded-md align-baseline font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2" style={muted ? undefined : { color: botTextColor(bot.color) }} onClick={() => exchange ? openExchange(botReferenceKey(bot)) : select(botReferenceKey(bot))} aria-label={exchange ? `Open exchange with ${bot.name}` : `Open ${bot.name}'s chat`}>
    <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} size={14} className="self-center" /><span className="truncate">{bot.name}</span>
  </button>;
}

/**
 * RichMarkdown turns `@Name` into a `bot:<slug>` link. A message that knows the Bots passes this as
 * its `a` component so the link draws as the mention chip (avatar + name) instead of a bare anchor;
 * a room reply used to render `@Max` as plain text for exactly that reason.
 */
export function BotLink({ href, children, node, ...rest }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const bots = useApp((state) => state.bots);
  const slug = href?.startsWith("bot:") ? href.slice(4) : null;
  const bot = slug ? Object.values(bots).find((candidate) => candidate.slug === slug) : null;
  if (bot) return <BotMention bot={bot} />;
  return <a {...rest} href={href}>{children}</a>;
}

export function BotEvent({ bot, count }: { bot: Bot; count: number }) {
  const label = `Open ${count} ${count === 1 ? "message" : "messages"} with ${bot.name}`;
  return <div className="flex justify-center py-2"><button type="button" onClick={() => openExchange(botReferenceKey(bot))} aria-label={label} className="flex min-h-11 items-center gap-2 rounded-full px-3 text-[12.5px] text-muted hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2">
    <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} size={20} /><span>{count} {count === 1 ? "message" : "messages"} with {bot.name}</span><ChevronRight size={15} aria-hidden="true" />
  </button></div>;
}
