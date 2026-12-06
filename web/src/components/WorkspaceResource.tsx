import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { ArrowUp, Download, ZoomIn, ZoomOut } from "lucide-react";
import { workspaceAssetUrl } from "../lib/workspaceAssets";
import { assetKey, assetSource, dropAsset, isAssetSource } from "../lib/assetCopies";
import { workspaceFileKind, workspaceLinkPath, type LibraryResource } from "../lib/workspaceLinks";
import { workspaceClient } from "../lib/workspaceTransport";
import { themedWorkspacePage } from "../lib/workspacePage";
import { parseCsv } from "../lib/vaultCsv";
import { useVisualViewport } from "../lib/useVisualViewport";
import { useApp } from "../store";
import { IconButton, Modal } from "./ui";
import { ImageViewer, useOpenImage, type ViewerImage } from "./ImageViewer";
import PdfDocument from "./PdfDocument";
import OfficeDocument from "./OfficeDocument";
import "./PageCard.css";

export const WorkspaceFileContext = createContext<{ workspaceRoot: string; threadId: string | null; fromPath?: string; openFile: (path: string) => void } | null>(null);

export function WorkspaceMessageImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const workspace = useContext(WorkspaceFileContext);
  const path = typeof src === "string" && workspace ? workspaceLinkPath(src, workspace.workspaceRoot, workspace.fromPath) : null;
  const threadId = workspace?.threadId;
  const remote = !path && typeof src === "string" && /^(https?:)?\/\//i.test(src) ? src : null;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const viewerImage: ViewerImage | null = path && threadId ? { key: `workspace:${path}`, alt: alt ?? "", name: path.split("/").at(-1), resource: { _tag: "workspace-file", threadId, path } }
    : remote ? { key: `remote:${remote}`, alt: alt ?? "", src: remote } : null;
  const { ref, open, viewer } = useOpenImage(viewerImage);
  useEffect(() => {
    setUrl(null); setError(false);
    if (!path) return;
    if (!threadId) { setError(true); return; }
    let live = true;
    Promise.resolve().then(() => {
      workspaceClient(threadId);
      // An inline picture is kept on sight: one request, and it is there on the next cold start.
      const resource = { _tag: "workspace-file" as const, threadId, path };
      return assetSource(() => workspaceAssetUrl(resource), assetKey(resource, threadId), { owner: `view:${threadId}` });
    }).then((source) => {
      if (!isAssetSource(source)) throw new Error("Invalid asset response");
      if (live) setUrl(source);
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [path, threadId, attempt]);
  if (!path || !workspace) {
    if (!remote) return <span>{alt ?? "Image unavailable"}</span>;
    return <InlineImage buttonRef={ref} src={remote} alt={alt} onOpen={open} viewer={viewer} />;
  }
  if (error) return <span role="status">Couldn't load image. <button className="underline" onClick={() => setAttempt((value) => value + 1)}>Retry</button></span>;
  if (!url) return <span role="status">Loading image…</span>;
  return <InlineImage buttonRef={ref} src={url} alt={alt} onOpen={open} viewer={viewer} onError={() => { const key = assetKey({ _tag: "workspace-file", threadId, path }, threadId ?? undefined); if (key) void dropAsset(key); setError(true); }} />;
}

/** The tappable thumbnail of a chat image. Enter and Space open it, as on any button. */
function InlineImage({ buttonRef, src, alt, onOpen, onError, viewer }: { buttonRef: (element: HTMLElement | null) => void; src: string; alt?: string; onOpen: () => void; onError?: () => void; viewer: ReactNode }) {
  return <>
    <button type="button" ref={buttonRef} className="chat-inline-image" onClick={onOpen} aria-label={alt ? `Open image: ${alt}` : "Open image"} title={alt || undefined}>
      <img src={src} alt={alt ?? ""} onError={onError} draggable={false} />
    </button>
    {viewer}
  </>;
}

type ResourceState = { kind: "loading" } | { kind: "error"; url?: string } | { kind: "ready"; url: string; content: string | null; bytes?: ArrayBuffer };

/** Diagnose the failing boundary without logging signed URLs or file contents. */
function reportResourceFailure(stage: string, resource: LibraryResource | null, fileKind: string, error: unknown) {
  const message = error instanceof Error ? error.message.replace(/\?[^\s]*/g, "?[redacted]") : "Unknown resource error";
  console.error("[workspace-resource]", { stage, resourceType: resource?._tag, fileKind, message });
}

type ResourceViewerProps = { scopeThreadId?: string | null; resource: LibraryResource | null; title: string; fileKind?: ReturnType<typeof workspaceFileKind>; onClose: () => void; renderText?: (text: string) => ReactNode; onAsk?: (text: string) => Promise<void> };

const PDF_ZOOM_PERCENT = { min: 50, max: 200, step: 25 };

/** Use T3's signed resource endpoint for reads and previews, retaining the mounted conversation. Images open full screen. */
export function WorkspaceResourceViewer(props: ResourceViewerProps) {
  const workspaceContext = useContext(WorkspaceFileContext);
  const { resource, title, fileKind, onClose, scopeThreadId } = props;
  const kind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  if (kind !== "image" || !resource) return <ResourceSheet {...props} />;
  return <ImageViewer images={[{ key: JSON.stringify(resource), alt: title, name: title, resource }]} initialIndex={0} onClose={onClose} scopeThreadId={scopeThreadId ?? workspaceContext?.threadId ?? null} />;
}

function ResourceSheet({ resource, title, fileKind, onClose, renderText, scopeThreadId, onAsk }: ResourceViewerProps) {
  const sidebarWidth = useApp(s => s.sidebarCompact ? 72 : s.sidebarWidth);
  const workspaceContext = useContext(WorkspaceFileContext);
  const ownerThreadId = scopeThreadId ?? workspaceContext?.threadId ?? null;
  const viewport = useVisualViewport();
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => { const observer = new window.MutationObserver(() => setDark(document.documentElement.classList.contains("dark"))); observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] }); return () => observer.disconnect(); }, []);
  const [state, setState] = useState<ResourceState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [rowCount, setRowCount] = useState<{ count: number; truncated: boolean } | null>(null);
  const reportRows = useCallback((count: number, truncated: boolean) => setRowCount({ count, truncated }), []);
  const resolvedFileKind = fileKind ?? workspaceFileKind(resource?._tag === "workspace-file" ? resource.path : title);
  const resourceKey = JSON.stringify(resource);
  useEffect(() => {
    if (!resource) { setState({ kind: "error" }); return; }
    let live = true;
    const controller = new AbortController();
    let stage = "sign";
    setState({ kind: "loading" });
    setRowCount(null);
    setZoomPercent(100);
    (async () => {
      if (resource._tag === "workspace-file") workspaceClient(resource.threadId);
      const url = await workspaceAssetUrl(resource, ownerThreadId);
      if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
      // Media elements report HTTP/decode failures themselves and support
      // streaming/range requests. Do not prefetch or buffer the complete file.
      if (["image", "video", "audio"].includes(resolvedFileKind)) {
        if (live) setState({ kind: "ready", url, content: null });
        return;
      }
      // An iframe load event also fires for HTTP error pages; verify documents.
      stage = "fetch";
      const response = await fetch(url, { signal: controller.signal, redirect: "error" });
      if (!response.ok) throw new Error(`Asset HTTP ${response.status}`);
      if (["pdf", "sheet", "doc"].includes(resolvedFileKind)) {
        const bytes = await response.arrayBuffer();
        if (live) setState({ kind: "ready", url, content: null, bytes });
        return;
      }
      const content = (resolvedFileKind === "text" || resolvedFileKind === "html") ? await response.text() : null;
      if (content === null) await response.body?.cancel();
      if (live) setState({ kind: "ready", url, content });
    })().catch((error: unknown) => {
      if (!live) return;
      reportResourceFailure(stage, resource, resolvedFileKind, error);
      setState({ kind: "error" });
    });
    return () => { live = false; controller.abort(); };
  // Resource identity is stable even when callers construct a fresh object on render.
  }, [resourceKey, resolvedFileKind, attempt, ownerThreadId]);
  const failed = (error: unknown) => { reportResourceFailure("render", resource, resolvedFileKind, error); setState((current) => ({ kind: "error", url: current.kind === "ready" ? current.url : undefined })); };
  const original = state.kind === "ready" ? state.url : state.kind === "error" ? state.url : undefined;
  const rowsLabel = rowCount && (rowCount.truncated ? "1,000+ rows" : `${rowCount.count.toLocaleString("en-US")} ${rowCount.count === 1 ? "row" : "rows"}`);
  const headerActions = <div className="workspace-file-actions">
    {resolvedFileKind === "pdf" && state.kind === "ready" && (
      <div role="group" aria-label="Zoom" className="workspace-zoom-pill">
        <IconButton className="size-7" aria-label="Zoom out" disabled={zoomPercent <= PDF_ZOOM_PERCENT.min} onClick={() => setZoomPercent((value) => Math.max(PDF_ZOOM_PERCENT.min, value - PDF_ZOOM_PERCENT.step))}><ZoomOut size={15} /></IconButton>
        <span aria-live="polite">{zoomPercent}%</span>
        <IconButton className="size-7" aria-label="Zoom in" disabled={zoomPercent >= PDF_ZOOM_PERCENT.max} onClick={() => setZoomPercent((value) => Math.min(PDF_ZOOM_PERCENT.max, value + PDF_ZOOM_PERCENT.step))}><ZoomIn size={15} /></IconButton>
      </div>
    )}
    {resolvedFileKind === "sheet" && rowsLabel && <span className="workspace-file-rows">{rowsLabel}</span>}
    {original && <a href={original} target="_blank" rel="noreferrer" aria-label="Download original file" title="Download original file" className="grid size-8 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"><Download size={16} /></a>}
  </div>;
  return <Modal backdropClassName="workspace-page-backdrop" backdropStyle={{ left: sidebarWidth, ...(viewport ? { top: viewport.top, bottom: "auto", height: viewport.height } : {}) }} title={<span className="workspace-file-chip" title={title}>{title}</span>} onClose={onClose} headerActions={headerActions} className={`workspace-resource-sheet workspace-page-sheet ${resolvedFileKind === "html" || /\.csv$/i.test(title) ? "workspace-document-sheet" : ""}`}>
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Room under the floating composer, so the end of a file (and a sheet's row note) can scroll clear of it. */}
      <div className="scroll-thin min-h-0 flex-1 overflow-auto">
      {state.kind === "loading" && <p role="status" className="p-6 text-center text-[14px] text-muted">Loading file…</p>}
      {state.kind === "error" && <div role="alert" className="p-6 text-center text-[14px] text-muted"><p>{navigator.onLine === false ? "You're offline. Reload to open this file once you're back online." : "Couldn't open this file. It may be unavailable or access may have expired."}</p><button className="mt-3 rounded-full bg-active px-4 py-2 text-fg" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
      {state.kind === "ready" && <>
        {resolvedFileKind === "audio" && <audio src={state.url} preload="metadata" controls aria-label={title} className="mx-auto my-6 max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "video" && <video src={state.url} preload="metadata" controls className="mx-auto max-h-full max-w-full" onError={(event) => failed(new Error(`Media error ${event.currentTarget.error?.code ?? "unknown"}`))} />}
        {resolvedFileKind === "pdf" && state.bytes && <PdfDocument data={state.bytes} title={title} zoomPercent={zoomPercent} onError={failed} />}
        {(resolvedFileKind === "sheet" || resolvedFileKind === "doc") && state.bytes && <OfficeDocument data={state.bytes} kind={resolvedFileKind} onError={failed} onRows={reportRows} />}
        {resolvedFileKind === "html" && <iframe src={state.url} srcDoc={state.content !== null ? themedWorkspacePage(state.content, dark) : undefined} title={title} sandbox="allow-scripts" className="size-full border-0 bg-white" onError={failed} />}
        {resolvedFileKind === "text" && state.content !== null && <div className="chat-file-content md mx-auto max-w-[760px] px-6 py-6 text-[14.5px] leading-[1.6]">{renderText ? renderText(state.content) : /\.csv$/i.test(title) ? <CsvPreview text={state.content} /> : <pre className="whitespace-pre-wrap break-words">{state.content}</pre>}</div>}
        {resolvedFileKind === "file" && <p className="p-6 text-center text-[14px] text-muted">Preview isn't available for this file.</p>}
      </>}
      </div>
      {onAsk && <ResourceComposer title={title} draftKey={JSON.stringify([ownerThreadId, resource?._tag === "workspace-file" ? resource.path : resourceKey])} onAsk={onAsk} />}
    </div>
  </Modal>;
}

const resourceDrafts = new Map<string, string>();

export function ResourceComposer({ title, draftKey, onAsk }: { title: string; draftKey: string; onAsk: (text: string) => Promise<void> }) {
  const [text, setText] = useState(() => resourceDrafts.get(draftKey) ?? "");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(0);
  const [error, setError] = useState("");
  const placeholder = `Message about “${title}”`;
  // A send keeps the viewer open, so say so briefly instead of leaving the composer silent.
  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setSent(0), 2500);
    return () => window.clearTimeout(timer);
  }, [sent]);
  const send = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true); setError(""); setSent(0);
    try {
      await onAsk(value);
      const current = resourceDrafts.get(draftKey) ?? "";
      if (current.trim() === value) { resourceDrafts.set(draftKey, ""); setText(""); }
      setSent((count) => count + 1);
    } catch { setError(navigator.onLine === false ? "You're offline. Try again when connected." : "Couldn't send your message. Try again."); }
    finally { setSending(false); }
  };
  return <footer className="resource-composer">
    <div className="resource-composer-input">
      <textarea rows={1} value={text} placeholder={placeholder} aria-label={placeholder}
        onChange={(event) => { setText(event.target.value); setSent(0); resourceDrafts.set(draftKey, event.target.value); }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
          else if (event.key === "Escape" && text) event.stopPropagation();
        }}
        className="max-h-40 min-w-0 flex-1 resize-none bg-transparent py-1 text-[15px] leading-5 outline-none placeholder:text-muted" />
      <IconButton aria-label="Send" title="Send" disabled={!text.trim() || sending} onClick={() => void send()} className="size-11 shrink-0 rounded-full bg-active text-fg hover:opacity-90 disabled:opacity-40"><ArrowUp size={16} aria-hidden="true" /></IconButton>
    </div>
    <div className="resource-composer-status">
      <span role="status" className="resource-composer-note">{sending ? "Sending…" : sent ? "Sent" : null}</span>
      {error && <span role="alert" className="resource-composer-note text-danger">{error}</span>}
    </div>
  </footer>;
}

function CsvPreview({ text }: { text: string }) {
  const rows = parseCsv(text);
  const [header = [], ...body] = rows;
  return <div className="csv-preview"><table><thead><tr>{header.map((value, i) => <th key={i}>{value}</th>)}</tr></thead><tbody>{body.slice(0, 500).map((row, i) => <tr key={i}>{row.map((value, j) => <td key={j}>{value}</td>)}</tr>)}</tbody></table>{body.length > 500 && <p role="status">Preview shows the first 500 rows. Open the original for all rows.</p>}</div>;
}
