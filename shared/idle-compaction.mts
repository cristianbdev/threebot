// A `/compact` that Threebot or T3 Code sends to an idle conversation. Nobody typed it and it has no answer
// to read, so the app, the previews and push keep quiet about it.

/** T3's message and its `user_message` item both carry these. */
type Message = { text?: unknown; idleCompaction?: unknown; creationSource?: unknown; [other: string]: unknown };

/** T3 Code marks its own. Threebot's comes from a server: what a person types comes from "web" or "mobile", and T3 sets `createdBy` to "user" on both. */
export function isIdleCompaction(message: Message | null | undefined): boolean {
  if (typeof message?.idleCompaction === "string") return true;
  return typeof message?.text === "string" && message.text.trim().toLowerCase() === "/compact" && message.creationSource === "server";
}
