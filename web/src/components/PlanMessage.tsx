import { memo } from "react";
import { decodePlan, isPlanComplete, isPlanStepDone, latestPlanSnapshot, useRuntimePlan, type WorkPlan } from "../lib/runtimeApi";
import { RichMarkdown } from "./RichMarkdown";

// Plans from T3 are conversation content, without a separate planning UI.
export const PlanMessage = memo(function PlanMessage({ plan }: { plan: WorkPlan }) {
  const text = plan.kind === "proposed_plan"
    ? plan.markdown
    : [...plan.steps.map(step => `- [${isPlanStepDone(step.status) ? "x" : " "}] ${step.text}`), plan.explanation].filter(Boolean).join("\n\n");
  if (plan.kind === "todo_list" && isPlanComplete(plan)) return null;
  return text ? <div className="my-2 flex max-w-[92%] flex-col items-start"><div className="md bubble rounded-[18px] bg-bubble-bot px-3.5 py-[7px] text-[14px] leading-[22px] break-words"><RichMarkdown>{text}</RichMarkdown></div></div> : null;
});

export const PlanItemMessage = memo(function PlanItemMessage({ item, threadId }: { item: unknown; threadId: string }) {
  const plan = decodePlan(item);
  const artifact = useRuntimePlan(threadId, plan?.id ?? "");
  const current = latestPlanSnapshot(plan, artifact);
  return current ? <PlanMessage plan={current} /> : null;
});
