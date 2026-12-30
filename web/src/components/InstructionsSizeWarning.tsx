import { TriangleAlert } from "lucide-react";
import type { InstructionPart } from "../lib/instructions";
import { useT, type TranslateFn } from "../i18n";

export const formatKB = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
const roundKB = (bytes: number) => formatKB(bytes).replace(".0 KB", " KB");

const PART_KEYS = {
  instructions: "bots.instructions.sizeWarning.partInstructions",
  rules: "bots.instructions.sizeWarning.partRules",
  guide: "bots.instructions.sizeWarning.partGuide",
  memory: "bots.instructions.sizeWarning.partMemory",
  project: "bots.instructions.sizeWarning.partProject",
} as const;

const partName = (part: InstructionPart, botName: string, t: TranslateFn) => t(PART_KEYS[part], { bot: botName });

const list = (items: string[], t: TranslateFn) => items.length < 2 ? items.join("") : t("bots.instructions.sizeWarning.and", { before: items.slice(0, -1).join(t("bots.instructions.sizeWarning.listSeparator")), last: items[items.length - 1] });

/**
 * The Instructions and Memory tabs' size note. A Bot's instructions file holds its standing
 * instructions, Threebot's rules and a copy of its memory, and some AI providers read only the start
 * of a long one. The gateway says which parts of the file are past that point (`clipped`); the note
 * names them, and turns into an alert when the rules or the owner's instructions are among them.
 */
export function InstructionsSizeWarning({ botName, file, bytes, warnAt, cutAt = 24 * 1024, clipped, fix }: {
  botName: string;
  /** The file new sessions read, like AGENTS.md. */
  file: string;
  bytes: number;
  warnAt: number;
  /** The shortest provider cut, in bytes. */
  cutAt?: number;
  /** The parts of the file past `cutAt`; an older gateway doesn't send them. */
  clipped?: InstructionPart[];
  /** What to trim, in this tab's words. */
  fix: string;
}) {
  const t = useT();
  const cut = clipped ?? [];
  if (!(bytes > warnAt) && !cut.length) return null;
  const serious = cut.includes("rules") || cut.includes("instructions");
  const what = !clipped
    ? t("bots.instructions.sizeWarning.cutMemory", { bot: botName })
    : cut.length
      ? t("bots.instructions.sizeWarning.clipped", { cut: roundKB(cutAt), parts: list(cut.map((part) => partName(part, botName, t)), t) })
      : t("bots.instructions.sizeWarning.notClippedYet", { cut: roundKB(cutAt), bot: botName });
  return <p role={serious ? "alert" : "status"} className={`instructions-size-warning mb-3 rounded-xl border border-line p-3 text-[13px] leading-relaxed ${serious ? "text-danger" : "text-attention"}`}>
    <TriangleAlert size={12} className="mr-1 inline-block align-[-2px]" aria-hidden="true" />
    {t("bots.instructions.sizeWarning.main", { bot: botName, file, size: formatKB(bytes), cut: roundKB(cutAt), what, fix })}
  </p>;
}
