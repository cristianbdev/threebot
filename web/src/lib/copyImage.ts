// Copy the picture the viewer is showing, not its URL. Browsers only accept PNG on the clipboard, so
// another format is decoded and drawn onto a canvas once; a browser without that path gets a clear
// message instead of a silent failure.

export type CopyImageReason = "unsupported" | "denied" | "fetch" | "decode" | "failed";

export class CopyImageError extends Error {
  reason: CopyImageReason;
  constructor(message: string, reason: CopyImageReason) {
    super(message);
    this.name = "CopyImageError";
    this.reason = reason;
  }
}

function abortError(signal?: AbortSignal) {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new DOMException("The copy was cancelled.", "AbortError");
}

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

async function pngBytes(blob: Blob, signal?: AbortSignal): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const createBitmap = globalThis.createImageBitmap;
  if (typeof createBitmap !== "function" || typeof document === "undefined") {
    throw new CopyImageError("This browser can't copy this image format.", "unsupported");
  }
  let bitmap: ImageBitmap;
  try { bitmap = await createBitmap(blob); }
  catch { throw new CopyImageError("This image couldn't be prepared for the clipboard.", "decode"); }
  try {
    checkAborted(signal);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new CopyImageError("This image couldn't be prepared for the clipboard.", "decode");
    context.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => value ? resolve(value) : reject(new CopyImageError("This image couldn't be prepared for the clipboard.", "decode")), "image/png");
    });
    checkAborted(signal);
    return png;
  } finally {
    bitmap.close?.();
  }
}

/**
 * Put the picture at `source` on the clipboard. Rejects with a CopyImageError whose message can be
 * shown as-is; aborts reject with AbortError and must be ignored by the caller.
 */
export async function copyImage(source: string, { signal, fetcher = globalThis.fetch }: { signal?: AbortSignal; fetcher?: typeof fetch } = {}): Promise<void> {
  checkAborted(signal);
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  const ClipboardItemConstructor = globalThis.ClipboardItem;
  if (!clipboard?.write || typeof ClipboardItemConstructor !== "function") {
    throw new CopyImageError("Copying images isn't supported in this browser.", "unsupported");
  }
  if (typeof fetcher !== "function") throw new CopyImageError("Couldn't read the image.", "fetch");

  let response: Response;
  try {
    response = await fetcher(source, { credentials: "same-origin", signal });
  } catch (error) {
    if (signal?.aborted || (error as Error)?.name === "AbortError") throw abortError(signal);
    throw new CopyImageError("Couldn't read the image.", "fetch");
  }
  if (!response.ok) throw new CopyImageError("Couldn't read the image.", "fetch");
  let blob: Blob;
  try { blob = await response.blob(); }
  catch (error) {
    if (signal?.aborted || (error as Error)?.name === "AbortError") throw abortError(signal);
    throw new CopyImageError("Couldn't read the image.", "fetch");
  }
  if (!blob.type.startsWith("image/")) throw new CopyImageError("That file isn't an image.", "decode");

  const png = await pngBytes(blob, signal);
  checkAborted(signal);
  try {
    await clipboard.write([new ClipboardItemConstructor({ "image/png": png })]);
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new CopyImageError("Your browser blocked clipboard access.", "denied");
    }
    throw new CopyImageError("Couldn't copy the image.", "failed");
  }
}
