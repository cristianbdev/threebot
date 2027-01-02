import { useState } from "react";
import { botMainThreadKey, leaveCaptain, toast, useApp } from "../store";
import type { Bot } from "../lib/types";
import { useT } from "../i18n";
import { Pill } from "./ui";

/**
 * A Bot whose chat became a T3 Code captain, or that a captain runs, behaves differently here for no visible
 * reason: it stops using its own tools, or its status and pushes go quiet. Say so, with the way out.
 */
export function CaptainNotice({ bot }: { bot: Bot }) {
  const t = useT();
  const key = botMainThreadKey(bot);
  const state = useApp((s) => {
    const thread = key ? s.threads?.[key] : undefined;
    if (!thread || thread.archivedAt) return null;
    if (thread.captain) return "captain";
    if (thread.delegatedFrom?.claimId) return "linked";
    const parent = thread.lineage?.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    return parent && (thread.takenOver || s.threads[parent]?.captain) ? "under" : null;
  });
  const [busy, setBusy] = useState(false);
  if (!key || !state) return null;
  const leave = async () => {
    setBusy(true);
    try { await leaveCaptain(key, state === "captain" ? "captain" : "under"); }
    catch (error) { toast(error instanceof Error ? error.message : t("chat.captain.error")); }
    finally { setBusy(false); }
  };
  return (
    <div className="notice my-2 justify-between" data-tone="attention" role="status">
      <span className="min-w-0 flex-1 basis-60">{t(state === "captain" ? "chat.captain.is" : state === "linked" ? "chat.captain.linked" : "chat.captain.under", { bot: bot.name })}</span>
      <Pill variant="soft" disabled={busy} onClick={() => void leave()}>{t(state === "captain" ? "chat.captain.stop" : "chat.captain.takeBack")}</Pill>
    </div>
  );
}
