import { memo } from "react";
import { useFormat, useT, type MessageKey, type TranslateFn } from "../i18n";
import {
  activeWork,
  currentGoal,
  goalControls,
  messageCommand,
  useWorkCommand,
  type GoalControl,
  type WorkState,
} from "../lib/runtimeApi";
import { Pill } from "./ui";
import { WorkFeedback } from "./QueuedWork";

const GOAL_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  active: "chat.goal.status.active",
  paused: "chat.goal.status.paused",
  blocked: "chat.goal.status.blocked",
  usage_limited: "chat.goal.status.usageLimited",
  budget_limited: "chat.goal.status.budgetLimited",
  complete: "chat.goal.status.complete",
};

const GOAL_CONTROL_KEYS: Readonly<Record<GoalControl, MessageKey>> = {
  resume: "chat.goal.resume",
  pause: "chat.goal.pause",
  clear: "chat.goal.clear",
};

function goalStatusLabel(status: string, t: TranslateFn): string {
  const key = GOAL_STATUS_KEYS[status];
  return key ? t(key) : status.replaceAll("_", " ");
}

export const GoalCard = memo(function GoalCard({
  threadId,
  state,
  readOnly = false,
}: {
  threadId: string;
  state: WorkState;
  readOnly?: boolean;
}) {
  const t = useT();
  const format = useFormat();
  const source = currentGoal(state),
    goal = source?.goal;
  const action = useWorkCommand(JSON.stringify(source));
  if (!source || !goal) return null;
  const controls = goalControls(source.driver, goal);
  const metaParts: string[] = [];
  if (goal.tokensUsed !== null) {
    metaParts.push(
      goal.tokenBudget !== null
        ? t("chat.goal.tokensWithBudget", {
            used: format.formatNumber(goal.tokensUsed),
            budget: format.formatNumber(goal.tokenBudget),
          })
        : t("chat.goal.tokens", {
            used: format.formatNumber(goal.tokensUsed),
          }),
    );
  }
  if (goal.timeUsedSeconds !== null) {
    metaParts.push(
      t("chat.goal.duration", {
        minutes: Math.floor(goal.timeUsedSeconds / 60),
        seconds: Math.floor(goal.timeUsedSeconds % 60),
      }),
    );
  }
  if (goal.checks !== null && goal.checks > 0) {
    metaParts.push(t("chat.goal.checks", { count: goal.checks }));
  }
  return (
    <section
      aria-label={t("chat.goal.aria")}
      className="my-2 w-full max-w-[560px] rounded-[18px] border border-line bg-card p-3.5"
    >
      <div className="mb-2 flex items-center justify-between text-[13px]">
        <span>{t("chat.goal.title")}</span>
        <span className="text-[12px] text-muted">
          {goalStatusLabel(goal.status, t)}
        </span>
      </div>
      <p className="text-[14px] leading-5 [overflow-wrap:anywhere]">
        {goal.objective}
      </p>
      {metaParts.length > 0 && (
        <p className="mt-2 text-[12px] text-muted">{metaParts.join(" · ")}</p>
      )}
      {goal.lastCheck && (
        <p className="mt-1.5 line-clamp-2 text-[12px] text-muted [overflow-wrap:anywhere]">
          {t("chat.goal.lastCheck", { summary: goal.lastCheck })}
        </p>
      )}
      {!readOnly && controls.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {controls.map((control) => (
            <Pill
              key={control}
              disabled={action.disabled}
              onClick={() =>
                void action.send(
                  messageCommand(
                    threadId,
                    `/goal ${control}`,
                    !!activeWork(state),
                  ),
                )
              }
            >
              {t(GOAL_CONTROL_KEYS[control])}
            </Pill>
          ))}
        </div>
      )}
      <WorkFeedback action={action} />
    </section>
  );
});
