import { withReply } from "./reply";
import { questionAnswers, requestQuestions, requestStatus, type Question, type QuestionAnswers } from "./runtimeRequests";
import type { RuntimeRequest, TurnItem } from "./types";

/** An expired question whose options can still become a new message in the same conversation. */
export function canFollowUpExpired(item: TurnItem, request?: RuntimeRequest) {
  return requestStatus(item, request) === "expired"
    && Object.keys(questionAnswers(item, request)).length === 0
    && requestQuestions(item.questions).some((question) => question.options.length > 0);
}

function label(question: Question, value: string) {
  return question.options.find((option) => (option.value ?? option.label) === value)?.label ?? value;
}

/**
 * What an expired card posts: the chosen labels, quoted to the questions it could not answer.
 * Sending it is a normal message, never an answer to the old request.
 */
export function expiredQuestionMessage(questions: Question[], answers: QuestionAnswers) {
  const lines = questions.flatMap((question) => {
    const answer = answers[question.id];
    const values = Array.isArray(answer) ? answer : typeof answer === "string" && answer ? [answer] : [];
    if (!values.length) return [];
    const chosen = values.map((value) => label(question, value)).join(", ");
    return [questions.length === 1 ? chosen : `${question.question} ${chosen}`];
  });
  if (!lines.length) return null;
  return withReply(lines.join("\n"), questions.map((question) => question.question).join("\n"));
}
