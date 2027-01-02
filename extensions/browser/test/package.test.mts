// What ships: every language says the same things, the manifest's texts exist and the zip is the same every time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SUPPORTED_LOCALES } from "../../../shared/i18n/locales.mts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const source = path.join(root, "extensions", "browser");
const locale = (name: string) => JSON.parse(readFileSync(path.join(source, "_locales", name, "messages.json"), "utf8")) as Record<string, { message: string }>;
const substitutions = (message: string) => [...message.matchAll(/\$\d/g)].map(String).sort().join();

test("the extension speaks the app's languages, with the same texts and substitutions", () => {
  assert.deepEqual(readdirSync(path.join(source, "_locales")).sort(), SUPPORTED_LOCALES.map((name) => name.replace("-", "_")).sort());
  const english = locale("en");
  for (const name of readdirSync(path.join(source, "_locales"))) {
    const messages = locale(name);
    assert.deepEqual(Object.keys(messages), Object.keys(english), name);
    for (const [key, { message }] of Object.entries(messages)) {
      assert.ok(message.trim(), `${name}.${key}`);
      assert.equal(substitutions(message), substitutions(english[key]!.message), `${name}.${key}`);
    }
    assert.ok(messages.description!.message.length <= 132, `${name}: Chrome's limit for a description`);
  }
  // Every text the code or the manifest asks for, and none it doesn't.
  const code = ["manifest.json", "src/panel.tsx", "src/overlay.mts", "src/types.mts"].map((file) => readFileSync(path.join(source, file), "utf8")).join("\n");
  const used = Object.keys(english).filter((key) => code.includes(`__MSG_${key}__`) || code.includes(`"${key}"`));
  assert.deepEqual(used, Object.keys(english));
});

test("the zip is the same for the same build and adds one line to SHA256SUMS", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "threebot-extension-zip-"));
  try {
    const pack = (into: string, zone: string) => {
      const built = spawnSync(process.execPath, [path.join(root, "scripts", "build-extension.mts"), "--out", path.join(dir, "build"), "--zip", into, "--version", "1.2.3-nightly.4"], { encoding: "utf8", env: { ...process.env, TZ: zone } });
      assert.equal(built.status, 0, built.stderr);
      return readFileSync(path.join(into, "threebot-browser-extension.zip"));
    };
    const first = path.join(dir, "a"), second = path.join(dir, "b");
    const zip = pack(first, "UTC");
    writeFileSync(path.join(first, "SHA256SUMS"), "0  threebot-1.2.3.tar.gz\n");
    assert.ok(zip.equals(pack(first, "Asia/Tokyo")) && zip.equals(pack(second, "America/Bogota")));
    const sum = createHash("sha256").update(zip).digest("hex");
    assert.equal(readFileSync(path.join(first, "SHA256SUMS"), "utf8"), `0  threebot-1.2.3.tar.gz\n${sum}  threebot-browser-extension.zip\n`);

    const manifest = JSON.parse(readFileSync(path.join(dir, "build", "manifest.json"), "utf8"));
    assert.deepEqual([manifest.version, manifest.version_name], ["1.2.3", "1.2.3-nightly.4"]);
    for (const file of [manifest.background.service_worker, manifest.side_panel.default_path, ...Object.values<string>(manifest.icons)]) {
      assert.ok(existsSync(path.join(dir, "build", file)), file);
    }
    assert.equal(manifest.key, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both releases attach the zip, after the pack that writes SHA256SUMS", () => {
  for (const name of ["release.yml", "nightly.yml"]) {
    const workflow = readFileSync(path.join(root, ".github", "workflows", name), "utf8");
    assert.ok(workflow.indexOf("build-extension.mts --zip release") > workflow.indexOf("pack-release.mts --out release"), name);
    assert.ok(workflow.includes("threebot-browser-extension.zip"), name);
  }
  assert.ok(createRequire(path.join(root, "server", "package.json"))("yazl"), "the zip writer is a gateway dependency");
});
