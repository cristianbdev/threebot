// One question for the person at a time, in order. No answer, nowhere to ask or a lost connection mean no.
import { CONFIRM_MS } from "../../../shared/browser-protocol.mts";
import type { AskedQuestion, Bot, Question } from "./types.mts";

/** `cancelled`: nobody answered because nothing could: no surface, a lost connection, a change of control. */
export type Answer = "yes" | "no" | "timeout" | "cancelled";
/** Where a question shows: the side panel. Null shows nothing. */
export type Surface = (question: AskedQuestion | null) => void;

export function createQuestions({ timeoutMs = CONFIRM_MS, now = Date.now }: { timeoutMs?: number; now?: () => number } = {}) {
  type Entry = { question: AskedQuestion; timer: ReturnType<typeof setTimeout> | null; settle: (answer: Answer) => void; onTurn: () => void };
  const queue: Entry[] = [];
  let surface: Surface | null = null;
  let shown: string | null = null;

  function show() {
    const head = queue[0] ?? null;
    if ((head?.question.id ?? null) === shown) return;
    shown = head?.question.id ?? null;
    // Start the timeout only when the question actually reaches the screen, so queued questions keep their full 45 s.
    if (head && !head.timer) {
      head.question.expiresAt = now() + timeoutMs;
      head.timer = setTimeout(() => head.settle("timeout"), timeoutMs);
    }
    surface?.(head?.question ?? null);
    for (const entry of [...queue]) entry.onTurn();
  }

  return {
    setSurface(to: Surface | null) {
      surface = to;
      shown = null;
      if (to) return show();
      for (const entry of [...queue]) entry.settle("cancelled");
    },
    /** `onTurn`: the wait for an answer starts, or goes on because the question ahead was settled. */
    ask(question: Question, bot: Bot, leaseId: string, onTurn: () => void = () => {}): Promise<Answer> {
      if (!surface) return Promise.resolve("cancelled");
      return new Promise((resolve) => {
        const asked: AskedQuestion = { ...question, id: crypto.randomUUID(), bot, leaseId, expiresAt: now() + timeoutMs };
        const entry: Entry = {
          question: asked,
          timer: null,
          onTurn,
          settle(answer) {
            const at = queue.indexOf(entry);
            if (at < 0) return;
            queue.splice(at, 1);
            if (entry.timer) clearTimeout(entry.timer);
            show();
            resolve(answer);
          },
        };
        queue.push(entry);
        if (queue[0] !== entry) onTurn();
        show();
      });
    },
    /** Only the question on screen can be answered. */
    answer(id: string, yes: boolean) {
      if (queue[0]?.question.id === id) queue[0].settle(yes ? "yes" : "no");
    },
    cancel(leaseId?: string) {
      for (const entry of [...queue].reverse()) if (leaseId === undefined || entry.question.leaseId === leaseId) entry.settle("cancelled");
    },
    current: (): AskedQuestion | null => queue[0]?.question ?? null,
  };
}
export type Questions = ReturnType<typeof createQuestions>;
