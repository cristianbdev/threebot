import { test } from "node:test";
import assert from "node:assert/strict";
import * as yazl from "yazl";
import { archivePath, excludedArchivePath, readBotArchive, redactArchiveText, writeBotArchive } from "./bot-archive.mts";

test("archive paths reject traversal on Unix and Windows", () => {
  for (const name of ["../secret", "a/../secret", "a\\..\\secret", "/etc/passwd", "C:\\secret", "a//b"]) assert.equal(archivePath(name), null);
  assert.equal(archivePath("skills\\example\\SKILL.md"), "skills/example/SKILL.md");
});

test("sensitive paths are excluded at every depth", () => {
  for (const name of ["skills/x/.env.local", "skills/x/private-ssh-key.txt", "skills/x/id.key", "skills/x/token.json", "skills/.git/config", "skills/node_modules/x"]) assert.equal(excludedArchivePath(name), true, name);
  assert.equal(excludedArchivePath("skills/x/SKILL.md"), false);
});

test("redaction reports high confidence secrets without claiming complete coverage", () => {
  const result = redactArchiveText(`hello ghp_${"a".repeat(36)} end`);
  assert.equal(result.redacted, true);
  assert.equal(result.text, "hello [REDACTED] end");
  assert.equal(redactArchiveText("nothing detected").redacted, false);
});

test("archive round trips allowed files and rejects unsupported entries", async () => {
  const input = new Map([["threebot-export.json", Buffer.from('{}')], ["skills/example/SKILL.md", Buffer.from('hello')]]);
  assert.deepEqual(await readBotArchive(await writeBotArchive(input)), input);
  await assert.rejects(writeBotArchive(new Map([["skills/.env", Buffer.from('secret')]])), /Unsupported/);
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("secret"), "skills/.env");
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
  await assert.rejects(readBotArchive(Buffer.concat(chunks)), /Unsupported/);
});

test('ZIP reader rejects real traversal names, duplicate names and symlinks', async () => {
  const unsafeZip = async (name: string, duplicate = false) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from('one'), name);
    if (duplicate) zip.addBuffer(Buffer.from('two'), name);
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  const traversal = await unsafeZip('xx/secret');
  for (let index = traversal.indexOf('xx/secret'); index >= 0; index = traversal.indexOf('xx/secret', index + 1)) traversal.write('../secret', index);
  await assert.rejects(readBotArchive(traversal));
  await assert.rejects(readBotArchive(await unsafeZip('same', true)), /Duplicate/);
  const symlink = await unsafeZip('link');
  const central = symlink.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central >= 0);
  symlink.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  await assert.rejects(readBotArchive(symlink), /Unsupported/);
  for (const name of ['CON', 'file:secret', 'folder/name.']) assert.equal(archivePath(name), null);
});
