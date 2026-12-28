import { memo } from "react";
import clsx from "clsx";
import { useT } from "../i18n";
import type { MessageKey } from "../../../shared/i18n/types.mts";
import type { SlashCommand } from "../lib/slashCommands";

export interface SlashCommandMenuProps {
  commands: SlashCommand[];
  disabledNoticeKey: MessageKey | null;
  noticeKey: MessageKey | null;
  activeIndex: number;
  onPick: (command: SlashCommand) => void;
  onHover?: (index: number) => void;
  /** The listbox id; each option gets `${id}-opt-${index}` for aria-activedescendant. */
  id?: string;
}

export const SlashCommandMenu = memo(function SlashCommandMenu({
  commands,
  disabledNoticeKey,
  noticeKey,
  activeIndex,
  onPick,
  onHover,
  id,
}: SlashCommandMenuProps) {
  const t = useT();
  if (commands.length === 0) {
    if (!noticeKey) return null;
    return (
      <div
        data-popover=""
        role="status"
        className="pop-in absolute bottom-full left-0 right-0 z-30 mb-2 rounded-xl border border-line bg-elevated px-3 py-2 text-[13px] text-muted shadow-[var(--shadow-pop)] select-none"
      >
        {t(noticeKey)}
      </div>
    );
  }
  return (
    <div
      data-popover=""
      className="pop-in scroll-thin absolute bottom-full left-0 right-0 z-30 mb-2 max-h-[min(240px,40dvh)] overflow-y-auto rounded-xl border border-line bg-elevated p-1 shadow-[var(--shadow-pop)]"
    >
      {disabledNoticeKey && (
        <div
          role="status"
          className="mb-1 border-b border-line px-2.5 py-1.5 text-[12px] leading-snug text-muted select-none"
        >
          {t(disabledNoticeKey)}
        </div>
      )}
      <div id={id} role="listbox" aria-label={t("chat.composer.slash.aria")}>
        {commands.map((cmd, index) => {
          const disabled = Boolean(cmd.disabled);
          const active = !disabled && index === activeIndex;
          return (
            <div
              key={cmd.id}
              id={id ? `${id}-opt-${index}` : undefined}
              role="option"
              aria-selected={active}
              aria-disabled={disabled || undefined}
              onMouseEnter={() => {
                if (!disabled) onHover?.(index);
              }}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => {
                if (!disabled) onPick(cmd);
              }}
              className={clsx(
                "flex min-h-9 [@media(pointer:coarse)]:min-h-11 select-none flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg px-2.5 py-1 text-[13px]",
                disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
                active && "bg-hover",
              )}
            >
              <span className="shrink-0 font-mono text-[12.5px] font-medium text-fg">
                {cmd.command}
              </span>
              <span className="min-w-0 text-[12px] text-muted">
                {t(cmd.descriptionKey)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
