// A checkout under a folder with a space (C:\Users\Some Name\...) must pass the tests (#362).
// `new URL(..., import.meta.url).pathname` percent-encodes the space (`Some%20Name`), which a bundler
// then can't find on disk; fileURLToPath gives the real path.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = fileURLToPath(new URL("../../", import.meta.url));

// Every .ts/.mts file under folder, skipping installed and built code.
async function* sources(folder: string): AsyncGenerator<string> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", ".git"].includes(entry.name)) yield* sources(join(folder, entry.name));
    } else if (/\.m?ts$/.test(entry.name)) {
      yield join(folder, entry.name);
    }
  }
}

test("no test turns its own location into a path with URL.pathname", async () => {
  const offenders: string[] = [];
  for (const folder of ["web/tests", "web/src", "server", "scripts", "shared"]) {
    for await (const file of sources(join(repo, folder))) {
      if (file.endsWith("checkout-paths.test.mts")) continue; // this file names the pattern
      // `new URL("…", import.meta.url).pathname`, the pattern that broke office-files and usage-panel.
      if (/import\.meta\.url\s*\)\s*\.pathname/.test(await readFile(file, "utf8"))) offenders.push(relative(repo, file));
    }
  }
  assert.deepEqual(offenders, [], "use fileURLToPath(new URL(..., import.meta.url)) instead");
});
