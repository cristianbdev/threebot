import { Modal } from "./ui";
import { SkillsView } from "./SkillsView";

/**
 * Settings → Skills and Connect apps → Skills: every provider's list, and a pointer to where a
 * Bot's own workspace skills live. It never reads a Bot's folder, so it never shows one Bot's disk
 * next to another's provider list.
 */
export function SkillsDialog({ onClose, initialQuery = "" }: { onClose: () => void; initialQuery?: string }) {
  return <Modal title="Skills" onClose={onClose} className="skills-sheet h-[680px] w-[600px]"><div className="dialog-body p-4">
    <SkillsView mode="overview" initialQuery={initialQuery} />
  </div></Modal>;
}
