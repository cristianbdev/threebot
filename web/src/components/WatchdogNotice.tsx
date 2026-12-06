import { useEffect, useState } from "react";
import { selectThread } from "../store";
import { threadTarget } from "../lib/t3";
import type { Bot } from "../lib/types";

type Notice = { signal: string; detail: string };
export function WatchdogNotice({ bot, threadId, active }: { bot: Bot; threadId: string; active: boolean }) {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    if (!active || threadTarget(threadId).environmentId) { setNotice(null); return; }
    let live = true;
    const refresh = async () => {
      try {
        const response = await fetch('/api/watchdog', { cache: 'no-store' });
        if (!response.ok) throw new Error('watchdog unavailable');
        const data = await response.json() as Record<string, Notice>;
        if (live) setNotice(data[threadId] ?? null);
      } catch { if (live) setNotice(null); }
    };
    void refresh();
    const timer = window.setInterval(refresh, 20_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [threadId, active]);
  if (!active || !notice) return null;
  return <div className="my-2 rounded-xl border border-line px-3 py-2 text-[13px]" role="status">
    This task may be stuck · {notice.detail}. <a className="underline" href={`?thread=${encodeURIComponent(threadId)}`} onClick={(event) => { if (event.button === 0 && !event.metaKey && !event.ctrlKey) { event.preventDefault(); selectThread(bot, threadId); } }}>Open thread</a>
  </div>;
}
