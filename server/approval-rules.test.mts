import assert from "node:assert/strict";
import { test } from "node:test";
import { alwaysAskLine, alwaysAskStops, approvalRuleHoldsSecret, cardAction, matchingRule, type ApprovalRule } from "../shared/approval-rules.mts";

const codex = (prompt: string, extra: Record<string, unknown> = {}) => ({ requestKind: "command", prompt, nativeItemRef: { driver: "codex", nativeId: "call-1" }, ...extra });
const npmTest = { command: "npm test", cwd: "/work/app", reason: "" };
const rule = (extra: Partial<ApprovalRule> = {}): ApprovalRule => ({ id: "r1", instance: "one", asked: [], ...npmTest, ...extra });

test("a Codex command card with its folder is an action a rule can hold", () => {
  assert.deepEqual(cardAction(codex("npm test\ncwd /work/app")), npmTest);
  assert.deepEqual(cardAction(codex("npm test\ncwd C:\\work", { reason: "Needs the network", title: null })), { command: "npm test", cwd: "C:\\work", reason: "Needs the network" });
});

test("every other card always asks", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["no folder", codex("npm test")],
    ["a relative folder", codex("npm test\ncwd app")],
    ["a second command line", codex("npm test\nrm -rf build\ncwd /work/app")],
    ["a network request", codex("npm test\ncwd /work/app\nnetwork https example.com")],
    ["only a folder", codex("\ncwd /work/app")],
    ["an invisible character", codex("npm test \u202e\ncwd /work/app")],
    ["a carriage return", codex("npm test\rrm -rf build\ncwd /work/app")],
    ["a command too long to show whole", codex(`${"x".repeat(1_001)}\ncwd /work/app`)],
    ["an app's name", codex("npm test\ncwd /work/app", { appName: "mail" })],
    ["a full-access override", codex("npm test\ncwd /work/app", { fullAccessOverride: "ask_rule" })],
    ["choices of its own", codex("npm test\ncwd /work/app", { options: [{ decision: "accept", label: "Allow" }] })],
    ["a field this version doesn't know", codex("npm test\ncwd /work/app", { environment: "production" })],
    ["a reason that isn't text", codex("npm test\ncwd /work/app", { reason: { text: "x" } })],
    ["a file change", codex("npm test\ncwd /work/app", { requestKind: "file-change" })],
    ["a permission", codex("npm test\ncwd /work/app", { requestKind: "permission" })],
    ...["claudeAgent", "opencode", "antigravity", "cursor", "muse", undefined].map((driver): [string, Record<string, unknown>] =>
      [`a ${driver} card`, codex("npm test\ncwd /work/app", { nativeItemRef: { driver, nativeId: "call-1" } })]),
  ];
  for (const [name, card] of cases) assert.equal(cardAction(card), null, name);
});

test("a rule answers only the same command, folder, reason and Bot", () => {
  assert.equal(matchingRule(npmTest, "one", [rule()], [])?.id, "r1");
  const others = [{ command: "npm  test" }, { command: "npm test " }, { command: "NPM test" }, { command: "npm test -- --watch" }, { cwd: "/work/app/" }, { cwd: "/work/other" }, { reason: "command failed; retry without sandbox?" }];
  for (const other of others) assert.equal(matchingRule({ ...npmTest, ...other }, "one", [rule()], []), null, JSON.stringify(other));
  assert.equal(matchingRule(npmTest, "two", [rule()], []), null, "a later Bot with the same name");
});

test("an Always Ask line that names the action wins, however it is written", () => {
  const action = { command: `/bin/bash -lc "npm publish --tag 'next'"`, cwd: "/work/app", reason: "" };
  for (const line of ["npm publish", "command: npm publish", "Command:npm   PUBLISH", "npm publish --tag next", "Ask me before npm publish --tag next, please", "*", `command: ${action.command}`]) {
    assert.equal(matchingRule(action, "one", [rule({ ...action, asked: [line] })], [line]), null, line);
  }
  const url = { command: "curl https://example.com/deploy", cwd: "C:\\work", reason: "" };
  for (const line of ["https://example.com/deploy", "C:\\work"]) assert.equal(matchingRule(url, "one", [rule({ ...url, asked: [line] })], [line]), null, line);
  assert.ok(matchingRule(action, "one", [rule({ ...action, asked: ["Purchases over $50"] })], ["Purchases over $50"]), "an unrelated line that was already there");
});

test("a line added to Always Ask after the rule pauses it, since only the person knows what a sentence covers", () => {
  const deploy = rule({ command: "./deploy.sh", asked: ["Purchases over $50"] });
  assert.equal(alwaysAskStops(deploy, ["Purchases over $50"]), false);
  assert.equal(alwaysAskStops(deploy, ["Purchases over $50", "Anything that goes to production"]), true);
  assert.equal(alwaysAskStops(deploy, []), false, "removing a line pauses nothing");
});

test("'Never' writes the command, or whatever text the card has", () => {
  assert.equal(alwaysAskLine(codex("npm publish\ncwd /work/app")), "command: npm publish");
  assert.equal(alwaysAskLine({ requestKind: "file-change", title: "Edit .env" }), "file-change: Edit .env");
  assert.equal(alwaysAskLine({ requestKind: "command", prompt: "echo a\nrm -rf build" }), "command: echo a rm -rf build");
  assert.equal(alwaysAskLine({ requestKind: "command", prompt: "*" }), null);
});

test("a credential is recognised in the forms commands carry it", () => {
  for (const text of [
    'curl -H "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwx" https://api.example.com', "curl -u me:hunter2 https://example.com", "curl -ume:hunter2 https://example.com",
    "mysqldump -phunter2 db", "docker login -u me -p hunter2", "GITHUB_TOKEN=abc123 gh pr list", "PGPASSWORD=x psql", "git clone https://token@example.com/a.git",
    "open https://example.com/cb?access_token=abcdef1234567890",
  ]) assert.equal(approvalRuleHoldsSecret(text), true, text);
  for (const text of ["npm test", "git push -u origin main", "curl https://example.com/a?page=2", "/bin/bash -lc 'ls -la'"]) assert.equal(approvalRuleHoldsSecret(text), false, text);
});
