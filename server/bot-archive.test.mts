import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as yazl from "yazl";
import { SKILL_ROOTS, archivePath, excludedArchivePath, exportBotArchive, isSkillArchivePath, readBotArchive, redactArchiveText, validateBotArchive, writeBotArchive } from "./bot-archive.mts";
import type { Bot } from "./main-bot.mts";

const botFor = (workspaceRoot: string): Bot => ({ slug: "alpha", workspaceRoot, name: "Alpha", label: "Reviews", shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false, projectId: null, mainThreadId: null, createdAt: "2026-01-01", adopted: false, environmentId: "local", dataDir: workspaceRoot });

test("archive paths reject traversal on Unix and Windows", () => {
  for (const name of ["../secret", "a/../secret", "a\\..\\secret", "/etc/passwd", "C:\\secret", "a//b"]) assert.equal(archivePath(name), null);
  assert.equal(archivePath("skills\\example\\SKILL.md"), "skills/example/SKILL.md");
});

test("sensitive paths are excluded at every depth", () => {
  for (const name of ["skills/x/.env.local", "skills/x/private-ssh-key.txt", "skills/x/id.key", "skills/x/token.json", "skills/.git/config", "skills/node_modules/x"]) assert.equal(excludedArchivePath(name), true, name);
  for (const name of ["skills/x/credentials.json", "skills/x/.npmrc", "skills/x/id_ed25519", "skills/x/client_secret.txt", "skills/x/cert.p12"]) assert.equal(excludedArchivePath(name), true, name);
  assert.equal(excludedArchivePath("skills/x/SKILL.md"), false);
});

test("redaction reports high confidence secrets without claiming complete coverage", () => {
  const result = redactArchiveText(`hello ghp_${"a".repeat(36)} end`);
  assert.equal(result.redacted, true);
  assert.equal(result.text, "hello [REDACTED] end");
  assert.equal(redactArchiveText("nothing detected").redacted, false);
  for (const secret of [`xoxb-${"1".repeat(12)}`, `Bearer ${"a".repeat(24)}`, `AIza${"b".repeat(35)}`, `sk_live_${"c".repeat(20)}`, "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK"]) {
    const cleaned = redactArchiveText(`key ${secret} end`);
    assert.equal(cleaned.redacted, true, secret);
    assert.doesNotMatch(cleaned.text, new RegExp(secret.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  const assigned = redactArchiveText('password: hunter2pass\nAPI_KEY="abcdef123456"\nNo password here.');
  assert.equal(assigned.text, 'password: [REDACTED]\nAPI_KEY="[REDACTED]"\nNo password here.');
  // Structured config, as a skill's JSON file would hold it.
  assert.equal(redactArchiveText('{"api_key": "abcdef123456", "name": "demo"}').text, '{"api_key": "[REDACTED]", "name": "demo"}');
});

test('export keeps every harness skill folder, so .pi/skills survives export and import', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'bot-archive-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of SKILL_ROOTS) {
    await mkdir(path.join(root, ...folder.split('/'), 'demo'), { recursive: true });
    await writeFile(path.join(root, ...folder.split('/'), 'demo', 'SKILL.md'), `---\nname: Demo for ${folder}\n---\n`);
  }
  // A linked skill is not exported; it could point outside the Bot.
  const outside = await mkdtemp(path.join(tmpdir(), 'bot-archive-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(outside, 'linked'), { recursive: true });
  await writeFile(path.join(outside, 'linked', 'SKILL.md'), '---\nname: Outside\n---\n');
  await symlink(path.join(outside, 'linked'), path.join(root, '.pi', 'skills', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  const { bytes, report } = await exportBotArchive(botFor(root));
  const files = [...(await readBotArchive(bytes)).keys()].sort();
  for (const folder of SKILL_ROOTS) assert.ok(files.includes(`${folder}/demo/SKILL.md`), `${folder} is exported`);
  assert.equal(isSkillArchivePath('.pi/skills/demo/SKILL.md'), true);
  assert.equal(isSkillArchivePath('pi/skills/demo/SKILL.md'), false, 'only the leading dot form is a skill folder');
  assert.equal(isSkillArchivePath('.pi/skills'), false, 'a bare folder is not a file to restore');
  assert.ok(report.excluded.some((name) => name.startsWith('.pi/skills/linked')), 'the linked skill is reported as excluded');

  const { preview } = await validateBotArchive(bytes);
  for (const folder of SKILL_ROOTS) assert.ok(preview.skills.includes(`${folder}/demo`), `${folder} is previewed as a skill`);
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
