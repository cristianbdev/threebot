import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuestions } from "../src/questions.mts";
import type { AskedQuestion } from "../src/types.mts";

const bot = { slug: "ada", instance: "i", name: "Ada" };
const question = { type: "bot", host: "site.example" } as const;

test("yes, no, no answer, nowhere to ask, and cancelled", async () => {
  const shown: Array<AskedQuestion | null> = [];
  const questions = createQuestions({ timeoutMs: 30 });
  assert.equal(await questions.ask(question, bot, "a"), "cancelled", "no surface");
  questions.setSurface((entry) => shown.push(entry));
  const first = questions.ask(question, bot, "a"), second = questions.ask(question, bot, "b");
  assert.equal(shown.length, 1, "one at a time");
  questions.answer("nope", true);
  questions.answer(shown[0]!.id, true);
  assert.equal(await first, "yes");
  questions.answer(shown[1]!.id, false);
  assert.equal(await second, "no");
  assert.equal(await questions.ask(question, bot, "a"), "timeout");
  const kept = questions.ask(question, bot, "a"), gone = questions.ask(question, bot, "b");
  questions.cancel("b");
  assert.equal(await gone, "cancelled");
  questions.cancel();
  assert.equal(await kept, "cancelled");
  const last = questions.ask(question, bot, "a");
  questions.setSurface(null);
  assert.equal(await last, "cancelled", "the surface went away");
});

test("a queued question keeps its full timeout until it is shown", async () => {
  const shown: Array<AskedQuestion | null> = [];
  const questions = createQuestions({ timeoutMs: 60 });
  questions.setSurface((entry) => shown.push(entry));
  const first = questions.ask(question, bot, "a");
  const second = questions.ask(question, bot, "b");
  await new Promise((r) => setTimeout(r, 45));
  questions.answer(shown[0]!.id, true);
  assert.equal(await first, "yes");
  // Even after 45 ms in the queue, the second question still has its full 60 ms window once shown.
  await new Promise((r) => setTimeout(r, 25));
  const cur = questions.current();
  assert.ok(cur, "second question should still be open after 70 ms total");
  questions.answer(cur.id, true);
  assert.equal(await second, "yes");
});

test("whoever waits is told again each time the question ahead is settled", async () => {
  const questions = createQuestions();
  questions.setSurface(() => {});
  const turns: string[] = [];
  const all = ["a", "b", "c"].map((id) => questions.ask(question, bot, id, () => turns.push(id)));
  assert.deepEqual(turns, ["a", "b", "c"]);
  questions.answer(questions.current()!.id, true);
  assert.deepEqual(turns.slice(3), ["b", "c"]);
  questions.answer(questions.current()!.id, true);
  assert.deepEqual(turns.slice(5), ["c"]);
  questions.cancel();
  await Promise.all(all);
});
