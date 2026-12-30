import { useCallback, useEffect, useRef, useState } from "react";
import { promptly } from "./assetCopies";
import { isIOSWebKit } from "./browserDictation";
import { workspaceFileKind } from "./workspaceLinks";

/** The file is held in memory until it is saved, and iOS ends a page that holds too much. */
export const MAX_SAVE_BYTES = 100 * 1024 * 1024;
/** A download that brings nothing for this long has stalled. */
const STALL_MS = 30_000;

/** This browser can't save this file: trying again won't help. */
class UnsavableFileError extends Error {}

/**
 * Whether files are saved with the share sheet: only in the iPhone or iPad Home Screen app. Its one window has no
 * back button: a download link replaces Threebot with the file, and other links to a file may open a blank page. Safari
 * tabs, other browsers and the native apps (whose web views don't set `standalone`) keep the ordinary download.
 */
export const savesByShare = () => (navigator as Navigator & { standalone?: boolean }).standalone === true && isIOSWebKit();

async function fetchFile(url: string, name: string, kind: string, signal: AbortSignal): Promise<File> {
  const response = await promptly(() => fetch(url, { signal, redirect: "error" }), STALL_MS);
  // 206 is only part of the file.
  if (response.status !== 200 || !response.body) throw new Error(`Asset HTTP ${response.status}`);
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type === "text/html" && kind !== "html") throw new Error("A page, such as a sign-in, in the file's place");
  if (Number(response.headers.get("content-length")) > MAX_SAVE_BYTES) throw new UnsavableFileError();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const reader = response.body.getReader();
  for (let bytes = 0; ;) {
    const { done, value } = await promptly(() => reader.read(), STALL_MS);
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_SAVE_BYTES) throw new UnsavableFileError();
    chunks.push(value);
  }
  const file = new File(chunks, name, { type: type || "application/octet-stream" });
  if (!navigator.canShare({ files: [file] })) throw new UnsavableFileError();
  return file;
}

export type SaveState = "idle" | "saving" | "ready" | "failed" | "unsupported";

/** What to tell the user once `useSaveFile` stops, if anything. */
export const saveFileNote = (state: SaveState) => state === "idle" || state === "saving" ? null : `chat.saveFile.${state}` as const;

/**
 * Saves a file with the share sheet. iOS only opens it for a recent tap, so a slow download stops at `ready` and
 * the next `save` opens it. `key` names the file and `version` is what is on screen: a change of either, or closing
 * the view, drops the save in progress.
 */
export function useSaveFile(key: string, version?: unknown) {
  const [state, setState] = useState<SaveState>("idle");
  const running = useRef<AbortController | null>(null);
  const ready = useRef<File | null>(null);
  useEffect(() => () => {
    running.current?.abort();
    running.current = ready.current = null;
    setState("idle");
  }, [key, version]);
  /**
   * `path` ends in the file's name. `sign` answers with a URL signed now: the one on screen may have expired. Answers
   * whether this call finished: not when one was already running, or when it was dropped.
   */
  const save = useCallback(async (path: string, sign: (signal: AbortSignal) => Promise<string>, kind: string = workspaceFileKind(path)) => {
    if (running.current) return false;
    const controller = running.current = new AbortController();
    const { signal } = controller;
    const kept = ready.current;
    let sharing = false;
    let next: SaveState = "idle";
    setState("saving");
    try {
      if (!navigator.canShare) throw new UnsavableFileError();
      const file = kept ?? await fetchFile(await promptly(() => sign(signal)), path.split(/[\\/]/).pop() || "file", kind, signal);
      if (signal.aborted) return false;
      ready.current = file;
      sharing = true;
      await navigator.share({ files: [file] });
    } catch (error) {
      const reason = (error as Error | null)?.name;
      // AbortError: the share sheet was closed without saving. NotAllowedError: the tap is too long ago.
      if (sharing && reason === "NotAllowedError" && !kept) next = "ready";
      else if (!sharing || reason !== "AbortError") next = error instanceof UnsavableFileError ? "unsupported" : "failed";
    }
    if (signal.aborted) return false;
    // Stops whatever a failure left running: a stalled or oversized transfer, or a late signature.
    controller.abort();
    if (next !== "ready") ready.current = null;
    running.current = null;
    setState(next);
    return true;
  }, []);
  return { state, save };
}
