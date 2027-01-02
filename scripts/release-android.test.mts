// The rules that keep the Android signing key safe and a release going out, read from the workflow files:
// the key is only in the "android-signing" environment, which only accepts stable tags, and only one step sees it.
// scripts/android-release.test.sh runs the signing commands themselves.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const workflows = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const read = (name: string) => readFileSync(path.join(workflows, name), "utf8").replaceAll("\r\n", "\n");
const release = read("release.yml");
/** One job's lines, without comments. */
const job = (name: string) => {
  const body = release.split(/^(?=  [\w-]+:\n)/m).find((part) => part.startsWith(`  ${name}:\n`));
  assert.ok(body, `release.yml has a ${name} job`);
  return body.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
};

test("only release.yml's android-sign job can reach the signing key, in one step", () => {
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name) && name !== "release.yml")) {
    assert.doesNotMatch(read(file), /ANDROID_KEYSTORE|environment:\s*android-signing/, file);
  }
  const sign = job("android-sign");
  assert.match(sign, /^ {4}environment: android-signing$/m);
  assert.equal(release.match(/environment: android-signing/g)?.length, 1);
  assert.equal(release.match(/secrets\.ANDROID_/g)?.length, 2);
  const steps = sign.split(/^(?= {6}- )/m).filter((step) => step.includes("secrets.ANDROID_"));
  assert.equal(steps.length, 1, "one step gets the key");
  assert.match(steps[0], /run: scripts\/android-release\.sh sign /);
});

test("the signing job runs no Gradle and only GitHub's own pinned actions", () => {
  const sign = job("android-sign");
  assert.doesNotMatch(sign, /gradle|npm |setup-java/i);
  for (const [, action] of sign.matchAll(/uses: (\S+)/g)) assert.match(action, /^actions\/[\w-]+@[0-9a-f]{40}$/);
  const build = job("android-build");
  assert.doesNotMatch(build, /secrets\.|environment:|contents: write/);
  assert.match(build, /cache-disabled: true/);
});

test("a failed Android job never holds the release back, and is reported", () => {
  const publish = job("publish");
  assert.match(publish, /needs: \[release, release-windows, android-build, android-sign\]/);
  assert.match(publish, /if: \$\{\{ !cancelled\(\) && needs\.release\.result == 'success' && needs\.release-windows\.result == 'success' \}\}/);
  assert.match(publish, /needs\.android-sign\.result != 'success'/);
  assert.match(publish, /::error title=No Android app in this release::/);
});

test("the pinned certificate is one SHA-256 fingerprint", () => {
  const pin = readFileSync(new URL("../mobile/android/signing-cert.sha256", import.meta.url), "utf8");
  assert.equal(pin.trim(), "4e23881bedf212f2ad6358ea2f333bf95f4cb91a1ec7a128f632dce0e9c13629");
});
