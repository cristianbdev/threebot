import assert from "node:assert/strict";
import { test } from "node:test";
import { isSilentRoutinePass } from "../shared/routine-pass.mts";

test("a routine reply that is (pass) alone, wrapped or in any case, is silent", () => {
  for (const text of ["(pass)", " (pass) \n", "(PASS)", "\"(pass)\"", "**(pass)**", "(pass)。", "**(PASS)**\n"]) {
    assert.equal(isSilentRoutinePass(text), true, JSON.stringify(text));
  }
});

test("a parting (pass) after a sentence is silent, so a quiet run may say why", () => {
  for (const text of [
    "Product newsletter, doesn't qualify. (pass)",
    "Nothing new in the inbox.\n\n(pass)",
    "All quiet.\n  (pass)  \n",
    "Shipped.\n(pass).",
    "產品電子報，不符合條件。(pass)",
    "沒有新郵件。(pass)。",
    "Done? (pass)",
  ]) {
    assert.equal(isSilentRoutinePass(text), true, JSON.stringify(text));
  }
});

test("a marker inside a sentence, a status line or a list is a report, not a pass", () => {
  for (const text of [
    "",
    "   \n\t ",
    "I'll pass this to Bob",
    "Nothing to pass.",
    "pass",
    "Pass.",
    "All checks (pass)",
    "The (pass) line was empty.\nso nothing ran",
    "Nightly checks:\n- build (fail)\n- lint (pass)",
    "- (pass)",
    "1. all good (pass)",
    "條件(pass)",
    "(pass) but keep going",
    "Done. (pass) and more",
    "Something to report.",
    "Build failed.\n***",
  ]) {
    assert.equal(isSilentRoutinePass(text), false, JSON.stringify(text));
  }
});

test("a non-string never reads as a pass", () => {
  assert.equal(isSilentRoutinePass(undefined as unknown as string), false);
  assert.equal(isSilentRoutinePass(null as unknown as string), false);
});
