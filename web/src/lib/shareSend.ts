import { sendMessage, threadTarget, uploadAttachment, type Attachment } from "../store";
import { shareMessage, type SharePayload } from "./shareTarget";
import type { Bot } from "./types";

/**
 * Uploads done by an earlier attempt of the same share. A retry resumes here instead of sending
 * a big file again; a new share gets a new state object.
 */
export type ShareProgress = { files: File[]; uploaded: Attachment[]; next: number };

/**
 * Send a share straight to a Bot's conversation. The Bot's own composer draft is not read,
 * changed or cleared: this is a separate message, with the share's id as its command nonce so a
 * retry after a lost reply cannot deliver it twice.
 */
export async function sendShare({ bot, payload, note, messageId, progress }: {
  bot: Bot;
  payload: SharePayload;
  note: string;
  messageId: string;
  progress: ShareProgress;
}): Promise<void> {
  const threadId = bot.mainThreadId;
  if (!threadId) throw new Error("This Bot has no conversation yet");
  const environmentId = threadTarget(threadId).environmentId;
  if (progress.next > progress.files.length) progress.next = progress.files.length;
  while (progress.next < progress.files.length) {
    const file = progress.files[progress.next];
    progress.uploaded.push(await uploadAttachment(file, environmentId));
    progress.next++;
  }
  await sendMessage(bot.slug, shareMessage(payload, note), progress.uploaded, threadId, messageId);
}
