import { useEffect, useState } from "react";
import { selectThread } from "../store";
import { threadTarget } from "../lib/t3";
import type { Bot } from "../lib/types";

type Signal = { signal: string; detail: string };
type Notice = Signal & { threadId: string };

/**
 * A stuck task the gateway noticed. `threadId` is the conversation the notice is about;
 * `currentThreadId` is the one on screen. Inside its own thread the "Open thread" link would go
 * nowhere, so it offers a dismiss instead; elsewhere the link takes the user to that conversation.
 */
export function WatchdogNotice({ bot, threadId, active, currentThreadId = threadId }: { bot: Bot; threadId: string; active: boolean; currentThreadId?: string | null }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (!active || threadTarget(threadId).environmentId) { setNotice(null); return; }
    let live = true;
    const refresh = async () => {
      try {
        const response = await fetch('/api/watchdog', { cache: 'no-store' });
        if (!response.ok) throw new Error('watchdog unavailable');
        const data = await response.json() as Record<string, Signal>;
        if (!live) return;
        const next = data[threadId] ? { ...data[threadId], threadId } : null;
        setNotice(next);
        // A notice that cleared may be announced again if the same signal comes back.
        if (!next) setDismissed(null);
      } catch { if (live) setNotice(null); }
    };
    void refresh();
    const timer = window.setInterval(refresh, 20_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [threadId, active]);
  if (!active) return null;
  const key = notice ? `${notice.signal}:${notice.detail}` : null;
  const shown = notice && dismissed !== key ? notice : null;
  const here = !!notice && notice.threadId === currentThreadId;
  // The live region stays mounted while the thread runs: a notice that arrives later is announced,
  // where a region rendered already holding the text would not be.
  return <div className="my-2" role="status" aria-atomic="true">
    {shown && <div className="rounded-xl border border-line px-3 py-2 text-[13px]">
      <p className="font-medium">This task may be stuck</p>
      <p className="mt-0.5">{shown.detail}.</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {here ? (
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-lg px-2 underline hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            onClick={() => setDismissed(key)}
          >
            Dismiss
          </button>
        ) : (
          <a
            className="inline-flex min-h-11 items-center rounded-lg px-1 underline hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            href={`?thread=${encodeURIComponent(threadId)}`}
            onClick={(event) => { if (event.button === 0 && !event.metaKey && !event.ctrlKey) { event.preventDefault(); selectThread(bot, threadId); } }}
          >
            Open thread
          </a>
        )}
      </div>
    </div>}
  </div>;
}
