// Settings → Machines: library files that were deleted on another computer and are still here. Nothing happens to them
// until somebody chooses. See docs/remote-connections.md#files-you-delete.
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api";
import { REMOTE_DOCS } from "../lib/helpTopics";
import type { ClusterState } from "../lib/remoteSetup";
import { useApp } from "../store";
import { useT } from "../i18n";
import { Pill, Spinner } from "./ui";

type Question = NonNullable<ClusterState["deletionQuestions"]>[number];
type Answer = "delete" | "keep";
type Shared = { busy: boolean; setBusy: (busy: boolean) => void; reload: () => void };

export function DeletionQuestions({ questions, ...shared }: Shared & { questions: readonly Question[] }) {
  const t = useT();
  const bots = useApp((s) => s.bots);
  const [result, setResult] = useState("");
  const resultLine = useRef<HTMLParagraphElement>(null);
  const titled = questions.map((question) => ({
    question, title: t("settings.machines.deletionTitle", { count: question.count, bot: bots[question.bot]?.name ?? question.bot, machine: question.by, here: question.here }),
  }));
  // The button that had the focus is gone with its question.
  useEffect(() => { if (result) resultLine.current?.focus(); }, [result]);
  return <>
    <p role="status" className="sr-only">{titled.map(({ title }) => title).join(" ")}</p>
    {titled.map(({ question, title }) => <QuestionNotice key={`${question.bot} ${question.by}`} {...shared} question={question} title={title} onAnswered={setResult} />)}
    {result && <p ref={resultLine} tabIndex={-1} data-deletion-result className="border-t border-line px-5 py-3 text-[12.5px] leading-5 text-fg outline-none">{result}</p>}
  </>;
}

function QuestionNotice({ question: { bot, by, here, count }, title, busy, setBusy, reload, onAnswered }: Shared & { question: Question; title: string; onAnswered: (result: string) => void }) {
  const t = useT();
  const titleId = useId(), listId = useId();
  const [files, setFiles] = useState<Array<{ path: string; sha256: string }> | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [doing, setDoing] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isRunning = useRef(false);

  // An answer is about exactly the files listed here.
  const load = () => api.clusterDeletionFiles(bot, by).then((loaded) => setFiles(loaded.files));
  const showError = (failed: unknown) => setError(failed instanceof Error ? failed.message : String(failed));
  useEffect(() => { void load().then(() => setError(null), showError); }, [bot, by, count]);

  const answer = async (choice: Answer) => {
    if (isRunning.current || !files) return;
    isRunning.current = true;
    setBusy(true);
    setDoing(choice);
    setError(null);
    onAnswered("");
    try {
      const { done, left } = await api.clusterAnswerDeletions(bot, choice, files);
      onAnswered([
        done > 0 && t(choice === "delete" ? "settings.machines.deletionDeleted" : "settings.machines.deletionKept", { count: done, here }),
        left > 0 && t("settings.machines.deletionLeft", { count: left }),
      ].filter(Boolean).join(" "));
    } catch (failed) { showError(failed); }
    await load().catch(() => {});
    reload();
    isRunning.current = false;
    setDoing(null);
    setBusy(false);
  };

  // While this answer runs the buttons only say so: a disabled one would lose the focus.
  const state = { disabled: !files?.length || (busy && !doing), "aria-disabled": doing !== null };
  return <div className="border-t border-line px-5 py-3.5" data-deletion-question={bot}>
    <div role="group" aria-labelledby={titleId} aria-busy={doing !== null} className="rounded-xl border border-attention/40 px-3.5 py-3 text-[12.5px] leading-5 text-fg [overflow-wrap:anywhere]">
      <div id={titleId} className="text-[13px] font-medium">{title}</div>
      <p className="mt-0.5 text-muted">{t("settings.machines.deletionDesc", { here })} <a href={REMOTE_DOCS.deletedFiles} target="_blank" rel="noopener noreferrer" className="text-fg underline underline-offset-2">{t("settings.machines.deletionRestore")}</a></p>
      {isOpen && files && <ul id={listId} tabIndex={0} aria-labelledby={titleId} data-deletion-files className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-line px-2.5 py-1.5 font-mono text-[11.5px] leading-[18px]">
        {files.map((file) => <li key={file.path}>{file.path.slice(`${bot}/library/`.length)}</li>)}
      </ul>}
      {error && <div role="alert" className="mt-2 text-danger">{t("settings.machines.deletionFailed", { error })}</div>}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Pill variant="soft" className="h-auto! min-h-[34px] py-1" {...state} onClick={() => void answer("delete")}>{doing === "delete" && <Spinner />}{t("settings.machines.deletionDelete", { here })}</Pill>
        <Pill variant="soft" {...state} onClick={() => void answer("keep")}>{doing === "keep" && <Spinner />}{t("settings.machines.deletionKeep")}</Pill>
        <Pill variant="ghost" disabled={!files?.length} aria-expanded={isOpen} aria-controls={isOpen ? listId : undefined} onClick={() => setIsOpen(!isOpen)}>{t(isOpen ? "settings.machines.deletionHideFiles" : "settings.machines.deletionShowFiles")}</Pill>
      </div>
    </div>
  </div>;
}
