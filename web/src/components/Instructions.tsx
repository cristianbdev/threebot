import { useCallback, useEffect, useRef, useState } from "react";
import { Pencil, RefreshCw } from "lucide-react";
import { Pill, Spinner } from "./ui";
import { RichMarkdown } from "./RichMarkdown";
import { InstructionsEditor } from "./InstructionsEditor";
import { InstructionsSizeWarning } from "./InstructionsSizeWarning";
import { openDialog, toast, useApp } from "../store";
import { registerBackGuard } from "../lib/backGuard";
import { draftSize, instructionsApi, type InstructionFile } from "../lib/instructions";
import type { Bot } from "../lib/types";
import { useFormat, useT } from "../i18n";

// While no one is editing, the tab picks up the Bot's own edits on this beat.
const REFRESH_MS = 5_000;

const PERM_TOKEN = "\u0000PERMS\u0000";

function renderWithClear(text: string) {
  const parts = text.split("/clear");
  if (parts.length === 1) return text;
  return parts.flatMap((part, i) => (i === 0 ? [part] : [<span key={i} className="font-mono">/clear</span>, part]));
}

const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

const words = (text: string) => {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
};

/** Details › Instructions: the owner's part of AGENTS.md, as Markdown that both of you edit. */
export function InstructionsTab({ bot }: { bot: Bot }) {
  const t = useT();
  const format = useFormat();
  const [file, setFile] = useState<InstructionFile | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // A reply for a Bot that is no longer shown must not land under the one that is.
  const shownSlug = useRef(bot.slug);
  shownSlug.current = bot.slug;
  const requestId = useRef(0);
  // A slow poll must not overwrite the file the save just reloaded.
  const loadId = useRef(0);
  const [draft, setDraft] = useState("");
  const [base, setBase] = useState("");
  const [conflict, setConflict] = useState<{ revision: string; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const requestCloseRef = useRef<() => void>(() => {});
  const tRef = useRef(t);
  tRef.current = t;

  const load = useCallback(async (quiet = false) => {
    const slug = bot.slug;
    const id = ++loadId.current;
    try {
      const next = await instructionsApi.get(slug);
      if (shownSlug.current !== slug || id !== loadId.current) return;
      setFile(next);
      setError("");
      if (!editingRef.current) {
        setDraft(next.text);
        setBase(next.revision);
      }
    } catch (cause) {
      if (!quiet && shownSlug.current === slug) setError(cause instanceof Error ? cause.message : tRef.current("bots.instructions.loadError"));
    }
  }, [bot.slug]);

  useEffect(() => {
    requestId.current++;
    loadId.current++;
    setFile(null);
    setEditing(false);
    setError("");
    setConflict(null);
    setSaved(false);
    setSaving(false);
    setConfirmDiscard(false);
    void load();
    const timer = setInterval(() => { if (!editingRef.current && document.visibilityState === "visible") void load(true); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const start = () => {
    if (!file) return;
    setDraft(file.text);
    setBase(file.revision);
    setConflict(null);
    setConfirmDiscard(false);
    setSaved(false);
    setEditing(true);
  };

  const cancel = () => {
    setConflict(null);
    setConfirmDiscard(false);
    setEditing(false);
    if (file) {
      setDraft(file.text);
      setBase(file.revision);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (!file || draft !== file.text || conflict) {
      setConfirmDiscard(true);
      return;
    }
    cancel();
  };
  requestCloseRef.current = requestClose;

  // Browser/Android Back closes this surface before it pops the Details sheet underneath.
  useEffect(() => {
    if (!editing) return;
    return registerBackGuard(() => {
      requestCloseRef.current();
      return true;
    });
  }, [editing]);

  const save = async (revision = base) => {
    if (saving || !file || (conflict && revision === base)) return;
    const id = ++requestId.current;
    const slug = bot.slug;
    setSaving(true);
    try {
      const result = await instructionsApi.save({ slug, text: draft, expectedRevision: revision });
      if (shownSlug.current !== slug || id !== requestId.current) return;
      if (result.ok) {
        setConflict(null);
        setConfirmDiscard(false);
        setEditing(false);
        setBase(result.revision);
        setSaved(true);
        await load(true);
        return;
      }
      if (result.code === "conflict") {
        setConflict({ revision: result.revision, text: result.text });
        return;
      }
      toast(result.message);
    } catch (cause) {
      if (shownSlug.current === slug && id === requestId.current) toast(cause instanceof Error ? cause.message : t("bots.instructions.saveError"));
    } finally {
      if (id === requestId.current) setSaving(false);
    }
  };

  const useTheirs = () => {
    if (saving || !conflict) return;
    setDraft(conflict.text);
    setBase(conflict.revision);
    setConflict(null);
    setConfirmDiscard(false);
  };

  if (!file && !error) return <div className="grid h-32 place-items-center text-muted"><Spinner /></div>;
  if (!file) return <div role="alert" className="rounded-xl border border-line p-3 text-[13px] text-danger">{t("bots.instructions.loadErrorInline", { error })} <button className="ml-2 underline" onClick={() => void load()}>{t("common.retry")}</button></div>;

  // The same arithmetic the gateway uses when it saves, separator and section heading included.
  const { totalBytes, overBy, rulesOverBy } = draftSize(file, draft);
  const { maxTotalBytes, projectDocWarning } = file;
  const cutAt = formatBytes(file.cutAt ?? 24 * 1024);
  const tooManyChars = draft.length > file.maxChars;
  const tooManyBytes = maxTotalBytes !== null && totalBytes > maxTotalBytes;
  const tooLong = tooManyChars || tooManyBytes || rulesOverBy > 0;
  const overWarn = totalBytes > file.warnAt;
  const unchanged = draft === file.text && !conflict;
  const lengthError = tooManyChars
    ? t("bots.instructions.tooLongChars", { max: format.formatNumber(file.maxChars) })
    : rulesOverBy > 0
      ? t("bots.instructions.tooLongRules", { cut: cutAt, file: file.totalFile ?? t("bots.instructions.theFile"), bytes: format.formatNumber(rulesOverBy) })
      : tooManyBytes
        ? t("bots.instructions.tooLongBytes", { size: formatBytes(totalBytes), limit: formatBytes(maxTotalBytes!) })
        : "";
  // An older, longer text may still be saved shorter; it goes after the rules, where a cut reaches it.
  const sizeNote = overBy > 0
    ? t("bots.instructions.rulesAfterNote", { cut: cutAt, bytes: format.formatNumber(overBy) })
    : overWarn
      ? t("bots.instructions.overWarnNote", { size: formatBytes(totalBytes), bot: bot.name })
      : "";
  const hasInstructions = file.text.trim().length > 0;
  const [beforePerms, afterPerms = ""] = t("bots.instructions.boundaryNoteFull", { permissions: PERM_TOKEN }).split(PERM_TOKEN);

  return (
    <>
      <div className="instructions-pane">
        <div className="mb-1 flex items-center gap-2">
          <h2 className="pane-title instructions-title text-[18px] font-medium">{t("bots.instructions.title")}</h2>
          <Pill variant="soft" className="instructions-edit-button ml-auto" onClick={start}>
            <Pencil size={13} /> {hasInstructions ? t("common.edit") : t("bots.instructions.write")}
          </Pill>
          <Pill variant="soft" className="instructions-refresh h-8" onClick={() => void load()} aria-label={t("bots.instructions.refreshAria")} title={t("common.refresh")}><RefreshCw size={13} /></Pill>
        </div>
        <p className="instructions-intro mb-4 text-[12.5px] leading-relaxed text-muted">{t("bots.instructions.intro", { bot: bot.name })}</p>

        <section className="instructions-section" aria-label={t("bots.instructions.sectionAria")}>

          {error && <div role="alert" className="mb-3 rounded-xl border border-line p-3 text-[13px] text-danger">{t("bots.instructions.refreshErrorInline", { error })} <button className="ml-2 underline" onClick={() => void load()}>{t("common.retry")}</button></div>}
          {projectDocWarning && <p role="alert" className="mb-3 rounded-xl border border-line p-3 text-[13px] text-attention">
            {t("bots.instructions.codexWarning", { file: projectDocWarning.file, bytes: format.formatNumber(projectDocWarning.bytes), limit: format.formatNumber(projectDocWarning.limitBytes) })}
          </p>}
          <InstructionsSizeWarning botName={bot.name} file={file.totalFile ?? "AGENTS.md"} bytes={file.totalBytes} warnAt={file.warnAt} cutAt={file.cutAt} clipped={file.clipped} fix={t("bots.instructions.sizeWarning.fixInstructions", { bot: bot.name })} />

          {hasInstructions ? (
            <div className="instructions-preview memory-view md rounded-xl border border-line bg-card px-3.5 py-3 text-[13.5px] leading-[21px] break-words"><RichMarkdown>{file.text}</RichMarkdown></div>
          ) : (
            <div className="instructions-empty rounded-xl border border-dashed border-line px-4 py-4 text-[13px] leading-relaxed text-muted">
              <p className="text-fg">{t("bots.instructions.emptyTitle")}</p>
              <p className="mt-1 mb-3">{t("bots.instructions.emptyBody", { bot: bot.name })}{t("bots.instructions.emptyExampleSuffix")}</p>
              <pre className="instructions-example whitespace-pre-wrap font-mono text-[12.5px] leading-[19px] text-muted">{t("bots.instructions.emptyExample")}</pre>
            </div>
          )}

          <p className="instructions-section-meta mt-2">{file.path} · {t("bots.instructions.wordCount", { count: words(file.text) })}</p>
          {saved && <p role="status" className="instructions-saved mt-2 text-[12px] text-muted">{projectDocWarning ? t("bots.instructions.savedShort") : t("bots.instructions.saved")}</p>}
        </section>

        <p className="instructions-how text-[12px] leading-relaxed text-muted">
          {renderWithClear(beforePerms)}<button type="button" className="text-fg underline underline-offset-2" onClick={() => { useApp.setState({ settingsPane: "permissions" }); openDialog("settings"); }}>{t("bots.instructions.permissionsLink")}</button>{renderWithClear(afterPerms)}
        </p>
      </div>

      {editing && <InstructionsEditor
        bot={bot}
        file={file}
        draft={draft}
        onDraft={setDraft}
        totalBytes={totalBytes}
        tooLong={tooLong}
        overWarn={overWarn}
        sizeNote={sizeNote}
        lengthError={lengthError}
        unchanged={unchanged}
        saving={saving}
        conflict={conflict}
        error={error}
        confirmDiscard={confirmDiscard}
        onSave={() => void save()}
        onOverwrite={() => { if (conflict) void save(conflict.revision); }}
        onUseTheirs={useTheirs}
        onRequestClose={requestClose}
        onCancel={cancel}
        onKeepEditing={() => setConfirmDiscard(false)}
      />}
    </>
  );
}
