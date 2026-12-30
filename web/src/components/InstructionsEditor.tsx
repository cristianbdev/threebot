import { useEffect, useRef, useState } from "react";
import { ShieldCheck, TriangleAlert } from "lucide-react";
import { Modal, Pill } from "./ui";
import { RichMarkdown } from "./RichMarkdown";
import type { Bot } from "../lib/types";
import type { InstructionFile } from "../lib/instructions";
import { useFormat, useT } from "../i18n";

type View = "write" | "preview";

/**
 * The focused editor for a Bot's standing instructions. It lives outside the narrow Details panel
 * on desktop and takes the whole sheet on a phone, so a long document is not edited through a
 * 280px keyhole. The tab owns loading, revisions and conflicts; this component only collects the
 * draft and makes the save/discard decisions visible.
 */
export function InstructionsEditor({
  bot, file, draft, onDraft, totalBytes, tooLong, overWarn, sizeNote, lengthError,
  unchanged, saving, conflict, error, confirmDiscard, onSave, onOverwrite, onUseTheirs,
  onRequestClose, onCancel, onKeepEditing,
}: {
  bot: Bot;
  file: InstructionFile;
  draft: string;
  onDraft: (text: string) => void;
  totalBytes: number;
  tooLong: boolean;
  overWarn: boolean;
  /** What a provider's cut would do to the file at this size, or "". */
  sizeNote: string;
  lengthError: string;
  unchanged: boolean;
  saving: boolean;
  conflict: { revision: string; text: string } | null;
  error: string;
  confirmDiscard: boolean;
  onSave: () => void;
  onOverwrite: () => void;
  onUseTheirs: () => void;
  onRequestClose: () => void;
  onCancel: () => void;
  onKeepEditing: () => void;
}) {
  const t = useT();
  const format = useFormat();
  const [view, setView] = useState<View>("write");
  const editor = useRef<HTMLTextAreaElement>(null);
  // Open with the cursor after the existing text, where an addition usually goes.
  useEffect(() => {
    const field = editor.current;
    if (field) field.setSelectionRange(field.value.length, field.value.length);
  }, []);

  return <Modal
    onClose={onRequestClose}
    title={<span className="flex min-w-0 items-baseline gap-1.5"><span className="truncate">{t("bots.instructions.editorTitle")}</span><span className="truncate text-[12px] font-normal text-muted">· {bot.name}</span></span>}
    className="instructions-editor"
  >
    <div className="instructions-editor-shell" data-view={view}>
      <div className="instructions-editor-toolbar">
        <span className="instructions-editor-toolbar-title">{file.path}</span>
        <div className="instructions-editor-view" role="group" aria-label={t("bots.instructions.editorViewAria")}>
          <button type="button" aria-pressed={view === "write"} onClick={() => { setView("write"); editor.current?.focus(); }}>{t("bots.instructions.write")}</button>
          <button type="button" aria-pressed={view === "preview"} onClick={() => setView("preview")}>{t("bots.instructions.preview")}</button>
        </div>
        <span className="instructions-editor-shortcut">{t("bots.instructions.shortcutHint")}</span>
      </div>

      <div className="instructions-editor-grid">
        <section className="instructions-editor-pane instructions-editor-write" aria-label={t("bots.instructions.markdownEditorAria")}>
          <div className="instructions-editor-pane-head">
            <span>Markdown</span>
            <span>{format.formatNumber(draft.length)} / {format.formatNumber(file.maxChars)}</span>
          </div>
          <textarea
            ref={editor}
            aria-label={t("bots.instructions.editAria")}
            aria-describedby="instructions-editor-hint"
            className="instructions-editor-textarea"
            value={draft}
            readOnly={saving}
            autoFocus
            spellCheck
            placeholder={t("bots.instructions.editorPlaceholder")}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && (event.key === "s" || event.key === "Enter")) {
                event.preventDefault();
                if (!tooLong && !saving && !conflict) onSave();
              }
            }}
          />
        </section>

        <section className="instructions-editor-pane instructions-editor-preview" aria-label={t("bots.instructions.preview")}>
          <div className="instructions-editor-pane-head">
            <span>{t("bots.instructions.preview")}</span>
            <span>{t("bots.instructions.previewSubtitle", { bot: bot.name })}</span>
          </div>
          <div className="instructions-editor-preview-body memory-view md">
            {draft.trim()
              ? <RichMarkdown>{draft}</RichMarkdown>
              : <p className="text-[13px] text-muted">{t("bots.instructions.previewEmpty")}</p>}
          </div>
        </section>
      </div>

      <p id="instructions-editor-hint" className="instructions-editor-hint">
        <ShieldCheck size={12} aria-hidden="true" /> {t("bots.instructions.vaultHint")}
      </p>

      {error && <p role="alert" className="instructions-editor-alert text-danger">{t("bots.instructions.refreshErrorInline", { error })}</p>}
      {lengthError && <p role="alert" className="instructions-editor-alert text-danger">{lengthError}</p>}
      {sizeNote && !tooLong && <p className="instructions-editor-alert instructions-editor-size text-attention"><TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />{sizeNote}</p>}

      {conflict && <div role="alert" className="instructions-editor-conflict">
        {t("bots.instructions.conflictNotice", { bot: bot.name })}
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" className="h-9 px-3 text-[12.5px]" disabled={saving} onClick={onOverwrite}>{t("bots.instructions.saveMine")}</Pill>
          <Pill variant="soft" className="h-9 px-3 text-[12.5px]" disabled={saving} onClick={onUseTheirs}>{t("bots.instructions.loadTheirs")}</Pill>
        </div>
      </div>}

      {confirmDiscard && <div role="alertdialog" aria-label={t("common.discardChanges")} className="instructions-editor-confirm">
        <span>{t("bots.instructions.discardUnsaved")}</span>
        <div className="ml-auto flex shrink-0 gap-2">
          <Pill variant="soft" className="h-9 px-3 text-[12.5px]" autoFocus onClick={onKeepEditing}>{t("common.keepEditing")}</Pill>
          <Pill variant="danger" className="h-9 px-3 text-[12.5px]" onClick={onCancel}>{t("common.discard")}</Pill>
        </div>
      </div>}

      <div className="instructions-editor-footer">
        <div className="instructions-editor-meta">
          <span>{t("bots.instructions.charCount", { count: format.formatNumber(draft.length), max: format.formatNumber(file.maxChars) })}</span>
          <span aria-hidden="true">·</span>
          <span className={overWarn ? "text-attention" : undefined}>{file.maxTotalBytes !== null ? t("bots.instructions.byteCount", { total: formatBytes(totalBytes), max: formatBytes(file.maxTotalBytes) }) : t("bots.instructions.byteCountNoMax", { total: formatBytes(totalBytes) })}</span>
        </div>
        <div className="instructions-editor-actions">
          <Pill variant="soft" className="instructions-editor-cancel" onClick={onRequestClose}>{t("common.cancel")}</Pill>
          <Pill className="instructions-editor-save" disabled={saving || tooLong || unchanged || Boolean(conflict)} onClick={onSave}>{saving ? t("common.saving") : t("common.save")}</Pill>
        </div>
      </div>
    </div>
  </Modal>;
}

const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
