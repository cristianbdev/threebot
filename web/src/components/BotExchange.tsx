import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { DateSep, MessageTime } from "./Cards";
import { botTextColor } from "../lib/character";
import { BotBubble } from "./Chat";
import { IconButton, Spinner } from "./ui";
import { openExchange, retryThread, sendMessage, useApp, watchThread } from "../store";
import { botExchange, observedPeerStreak } from "../lib/botMessages";
import { startsDay, useLocalCalendar } from "../lib/messageTime";
import type { Bot } from "../lib/types";

export function BotExchange({ bot, other }: { bot: Bot; other: Bot }) {
  useLocalCalendar();
  const data = useApp((s) => s.threadData);
  const scroller = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [dismissed, setDismissed] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const offline = useApp((s) => s.offline);
  useEffect(() => {
    const cleanups = [bot.mainThreadId, other.mainThreadId].flatMap((id) => id ? [watchThread(id, false)] : []);
    const previousFocus = document.activeElement;
    close.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !useApp.getState().dialog) openExchange(null); };
    window.addEventListener("keydown", onKey);
    return () => { for (const cleanup of cleanups) cleanup(); window.removeEventListener("keydown", onKey); if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true }); };
  }, [bot.mainThreadId, other.mainThreadId]);
  const left = bot.mainThreadId ? data[bot.mainThreadId] : undefined;
  const right = other.mainThreadId ? data[other.mainThreadId] : undefined;
  const entries = useMemo(() => botExchange([...Object.values(left?.items ?? {}), ...Object.values(right?.items ?? {})], bot.mainThreadId ?? "", other.mainThreadId ?? ""), [left?.items, right?.items, bot.mainThreadId, other.mainThreadId]);
  const streak = useMemo(() => observedPeerStreak([...Object.values(left?.items ?? {}), ...Object.values(right?.items ?? {})], bot.mainThreadId ?? "", other.mainThreadId ?? ""), [left?.items, right?.items, bot.mainThreadId, other.mainThreadId]);
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }, [entries.length]);
  const loaded = left?.loaded && right?.loaded;
  const failed = [bot.mainThreadId && left?.loadError ? bot.mainThreadId : null, other.mainThreadId && right?.loadError ? other.mainThreadId : null].filter((id): id is string => !!id);
  const loading = !loaded && failed.length === 0;
  return <section className="bot-exchange absolute inset-0 z-30 flex flex-col bg-chat" aria-label={`Bot exchange between ${bot.name} and ${other.name}`}>
    <header className="flex min-h-[60px] shrink-0 items-center justify-center px-12">
      <div className="flex min-w-0 items-center gap-2 rounded-full bg-elevated px-3 py-2 text-[13.5px]"><Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} size={22} /><span className="truncate">{bot.name}</span><ArrowLeftRight size={14} className="shrink-0 text-muted" /><Avatar shape={other.shape} color={other.color} picture={other.avatarImage} size={22} /><span className="truncate">{other.name}</span></div>
      <IconButton className="absolute right-3" onClick={() => openExchange(null)} aria-label="Close exchange"><X size={17} /></IconButton>
    </header>
    <div ref={scroller} className="scroll-thin min-h-0 flex-1 overflow-y-auto" aria-label="Bot exchange transcript">
      <div className="mx-auto flex max-w-[960px] flex-col gap-2 px-5 py-6">
        {loading && <div className="flex justify-center py-6 text-muted" role="status"><Spinner /><span className="sr-only">Loading exchange</span></div>}
        {failed.length > 0 && <div className="rounded-xl border border-line p-3 text-[13px]" role="status">Some exchange history could not be loaded. Available messages are shown. <button type="button" className="min-h-11 underline" onClick={() => failed.forEach(retryThread)}>Retry</button></div>}
        {loaded && failed.length === 0 && !entries.length && <p className="py-8 text-center text-[13px] text-muted">No messages between these Bots yet.</p>}
        {streak >= 8 && bot.mainThreadId && !dismissed && <div className="rounded-xl border border-line p-4 text-[13px]">
          <p className="font-medium">8 bot-to-bot messages observed</p>
          <p className="mt-1">This is an observation, not a pause. Continue sends a new user message to {bot.name}; it cannot resume a specific send.</p>
          <div className="mt-2 flex flex-wrap gap-2"><button type="button" disabled={continuing || offline} className="min-h-11 min-w-11 rounded-lg bg-elevated px-4 disabled:opacity-60" onClick={() => { if (!bot.mainThreadId || sending.current) return; sending.current = true; setContinuing(true); setError(""); void sendMessage(bot.slug, "Continue", [], bot.mainThreadId).then(() => setDismissed(true)).catch(() => setError("Could not send. Try again.")).finally(() => { sending.current = false; setContinuing(false); }); }}>{continuing ? "Continuing…" : "Continue"}</button><button type="button" className="min-h-11 min-w-11 px-3 underline" onClick={() => setDismissed(true)}>Dismiss</button></div>
          {error && <p role="status">{error}</p>}
        </div>}
        {entries.map((entry, index) => {
          const sender = entry.senderThreadId === bot.mainThreadId ? bot : other;
          return <Fragment key={entry.id}>
            {startsDay(entry.at, entries[index - 1]?.at) && <DateSep at={entry.at} />}
            <article className="mb-2 flex items-end gap-2">
              <Avatar shape={sender.shape} color={sender.color} picture={sender.avatarImage} size={23} />
              <div className="min-w-0">
                <div className="mb-1.5 ml-3 flex flex-wrap items-baseline gap-x-2 text-[12px]" style={{ color: botTextColor(sender.color) }}>
                  <span>{sender.name}</span>
                  <MessageTime at={entry.at} />
                </div>
                <BotBubble text={entry.text} at={entry.at} />
              </div>
            </article>
          </Fragment>;
        })}
      </div>
    </div>
    <footer className="flex shrink-0 justify-center px-5 py-5"><button ref={close} onClick={() => openExchange(null)} className="rounded-full bg-elevated px-5 py-2.5 text-[14px] hover:bg-hover">Close Chat</button></footer>
  </section>;
}
