import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";

// The sheet's quick picks are pure text ranges: no DOM, so a plain bundle is enough.
const directory = await mkdtemp(join(tmpdir(), "bot-reply-selection-"));
after(() => rm(directory, { recursive: true }));
const bundle = await buildOnce({ configFile: false, logLevel: "silent", build: { ssr: fileURLToPath(new URL("../src/lib/reply.ts", import.meta.url)), write: false }, ssr: { noExternal: true } });
const filename = join(directory, "reply.mjs");
await writeFile(filename, entryChunk(bundle).code);
const { findSelection, paragraphSelection, sentenceSelection } = await import(pathToFileURL(filename).href);

test("findSelection finds a rendered part in the message, tolerating collapsed whitespace", () => {
  const text = "First paragraph.\n\nSecond paragraph continues here.";
  assert.deepEqual(findSelection(text, "Second paragraph"), [18, 34]);
  // A selection that spans blocks keeps its rendered line breaks, which may be one newline or two.
  assert.deepEqual(findSelection(text, "First paragraph.\nSecond paragraph"), [0, 34]);
  assert.deepEqual(findSelection(text, "  paragraph continues  "), [25, 44]);
  assert.equal(findSelection(text, "missing part"), null);
  assert.equal(findSelection(text, "   "), null);
});

test("sentenceSelection picks the sentence around the caret and trims its edges", () => {
  const text = "First sentence. Second sentence. Third.";
  assert.deepEqual(sentenceSelection(text, 0), [0, 15]);
  assert.deepEqual(sentenceSelection(text, 20), [16, 32]);
  assert.deepEqual(sentenceSelection(text, text.length), [33, 39], "a caret at the end names the last sentence");
  assert.deepEqual(sentenceSelection("   \n\n ", 2), null);
});

test("paragraphSelection picks the blank-line block around the caret", () => {
  const text = "First paragraph.\n\nSecond paragraph continues here.\n\nThird.";
  assert.deepEqual(paragraphSelection(text, 0), [0, 16]);
  assert.deepEqual(paragraphSelection(text, 20), [18, 50]);
  assert.deepEqual(paragraphSelection(text, 17), [0, 16], "a caret in the gap stays with the paragraph above it");
  assert.deepEqual(paragraphSelection(text, text.length), [52, 58]);
  assert.deepEqual(paragraphSelection("  \n\n  ", 0), null);
});
