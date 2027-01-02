/**
 * Saving a file the page made itself, in the Android app.
 *
 * Android's downloader can't read a `blob:` address, so the app asks for it over WebView.postWebMessage:
 * `{ type: "threebot.save", url }` with one MessagePort. The page answers with a header,
 * `{ name, mimeType, size }`, then one base64 piece for every "next", then "end"; or "error".
 * nativeShare.ts checks that the message really is the app's.
 */
export const NATIVE_SAVE_TYPE = "threebot.save";
/** A multiple of 3, so every piece but the last is unpadded base64. */
export const NATIVE_SAVE_PIECE = 384 * 1024;
/** How long a file stays ready for the app to ask, which it does as soon as the link is clicked. */
const KEEP_MS = 30_000;

const made = new Map<string, { blob: Blob; name: string }>();

/** Keep a file the page is about to download under its blob address: the app needs its name, and the address may be gone by then. */
export function rememberForNativeSave(url: string, blob: Blob, name: string): void {
  made.set(url, { blob, name });
  setTimeout(() => made.delete(url), KEEP_MS);
}

export function isNativeSave(data: unknown): data is string {
  return typeof data === "string" && data.length < 4_096 && data.startsWith(`{"type":"${NATIVE_SAVE_TYPE}"`);
}

type SavePort = Pick<MessagePort, "postMessage"> & { onmessage: ((event: MessageEvent) => void) | null };

export async function answerNativeSave(data: string, port: Pick<MessagePort, "postMessage">, win: Window): Promise<void> {
  const reply = (value: string) => { try { port.postMessage(value); } catch { /* the app closed the port */ } };
  try {
    const url: unknown = JSON.parse(data).url;
    if (typeof url !== "string" || !url.startsWith(`blob:${win.location.origin}/`)) { reply("error"); return; }
    const kept = made.get(url);
    const blob = kept?.blob ?? await (await fetch(url)).blob();
    let at = 0, busy = false;
    (port as SavePort).onmessage = async (event) => {
      if (event.data !== "next" || busy) return;
      busy = true;
      try {
        if (at >= blob.size) { reply("end"); return; }
        const piece = new Uint8Array(await blob.slice(at, at + NATIVE_SAVE_PIECE).arrayBuffer());
        at += piece.length;
        let binary = "";
        for (let i = 0; i < piece.length; i += 0x8000) binary += String.fromCharCode(...piece.subarray(i, i + 0x8000));
        reply(btoa(binary));
      } catch { reply("error"); } finally { busy = false; }
    };
    reply(JSON.stringify({ name: kept?.name ?? "download", mimeType: blob.type, size: blob.size }));
  } catch { reply("error"); }
}
