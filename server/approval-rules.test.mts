import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_APPROVAL_RULE_TARGET, approvalCardRefusal, approvalCardRule as rawApprovalCardRule, approvalRuleHoldsSecret, approvalRuleLine,
  approvalRuleRefusal, approvalTarget, commandTexts, isIdentifyingApprovalTarget,
  matchesApprovalRule, parseApprovalRule, readRules, withCommandText, decideApprovalRule as rawDecideApprovalRule,
} from "../shared/approval-rules.mts";

const approvalCardRule = (card: any) => rawApprovalCardRule({ ...card, bot: card.bot ?? "alpha" });
const decideApprovalRule = (args: any) => rawDecideApprovalRule({ ...args, item: { ...(args.item ?? { requestKind: args.requestKind, prompt: args.target }), bot: args.item?.bot ?? "alpha" } });
// The versioned line an approval card saves from "Always", and the only thing the gateway matches against.

test("a card rule carries its exact raw fields and only matches the same card", () => {
  const card = { requestKind: "command", prompt: "MCP Tool browser_navigate" };
  const rule = approvalCardRule(card)!;
  assert.match(rule, /^approval\.v2 \{/);
  assert.equal(parseApprovalRule(rule)?.version, 2);
  assert.equal(matchesApprovalRule(rule, "command", "MCP Tool browser_navigate"), true);
  // The kind is part of the rule: the same text under another kind is another action.
  assert.equal(matchesApprovalRule(rule, "file-read", "MCP Tool browser_navigate"), false);
  // Whitespace is action text, not a wildcard.
  assert.equal(matchesApprovalRule(rule, "command", "MCP Tool  browser_navigate"), false);
  // Case is text: browsenavigate is not browser_navigate.
  assert.equal(matchesApprovalRule(approvalCardRule({ requestKind: "command", prompt: "MCP Tool Browser_Navigate" })!, "command", "MCP Tool browser_navigate"), false);
});

test("only a structured rule is ever matched", () => {
  for (const rule of ["Emails to my team at acme.com", "Ask before spending\nCheck the amount", "command", "command:", "command : npm test", "approval.v2 {not json", ""]) {
    assert.equal(parseApprovalRule(rule), null, `${JSON.stringify(rule)} is not a structured rule`);
    assert.equal(matchesApprovalRule(rule, "command", "npm test"), false);
  }
});

test("details that change the action are part of the rule", () => {
  const base = { requestKind: "command", prompt: "npm install" };
  const sandboxed = approvalCardRule(base)!;
  const unsandboxed = approvalCardRule({ ...base, reason: "Runs outside the sandbox" })!;
  assert.notEqual(sandboxed, unsandboxed);
  assert.equal(decideApprovalRule({ item: { ...base, reason: "Runs outside the sandbox" }, allowWithoutAsking: [sandboxed] }), null);
  const env = approvalCardRule({ requestKind: "permission", prompt: "Share environment", reason: "NODE_ENV" })!;
  const secretEnv = approvalCardRule({ requestKind: "permission", prompt: "Share environment", reason: "AWS_SECRET_ACCESS_KEY" })!;
  assert.notEqual(env, secretEnv);
  const oneServer = approvalCardRule({ requestKind: "command", prompt: "MCP Tool send_message", appName: "chat" })!;
  const otherServer = approvalCardRule({ requestKind: "command", prompt: "MCP Tool send_message", appName: "mail" })!;
  assert.notEqual(oneServer, otherServer);
  const oneUrl = approvalCardRule({ requestKind: "permission", prompt: "Open link", reason: "https://example.com/a" })!;
  const otherUrl = approvalCardRule({ requestKind: "permission", prompt: "Open link", reason: "https://example.com/b" })!;
  assert.notEqual(oneUrl, otherUrl);
});

test("ACP file changes cannot become reusable rules because the card omits edit vs delete", () => {
  for (const kind of ["file-change", "file_change"]) {
    assert.equal(approvalCardRule({ requestKind: kind, prompt: "src/app.ts" }), null, kind);
    assert.equal(approvalCardRefusal({ requestKind: kind, prompt: "src/app.ts" }), "non_identifying", kind);
    assert.equal(decideApprovalRule({ item: { requestKind: kind, prompt: "src/app.ts" }, allowWithoutAsking: ["command: src/app.ts"] }), null);
  }
});

test("generic cards cannot create reusable rules", () => {
  for (const prompt of [
    "GitHub Copilot asks for permission", "Muse requests permission", "Future provider asks for access",
    "Changed files", "Read file", "Searched files", "Terminal", "Bash", "Shell", "MCP Tool", "Ran command",
  ]) {
    assert.equal(approvalTarget({ prompt }), "", prompt);
    assert.equal(approvalCardRule({ requestKind: "command", prompt }), null, prompt);
    assert.equal(approvalCardRule({ requestKind: "command", title: prompt }), null, prompt);
  }
});

test("OpenCode keeps its command without appending the tool title", () => {
  const card = { requestKind: "command", prompt: "npm publish", title: "bash", nativeItemRef: { driver: "opencode" } };
  assert.equal(approvalTarget(card), "npm publish");
  const rule = approvalCardRule(card)!;
  assert.equal(decideApprovalRule({ item: card, allowWithoutAsking: [rule], alwaysAsk: ["command: npm publish"] }), null);
  assert.equal(decideApprovalRule({ item: card, allowWithoutAsking: [rule] })?.rule, rule);
});

test("a prefix, a wider family or another tool never matches", () => {
  const allowed = [approvalCardRule({ requestKind: "command", prompt: "MCP Tool browser_navigate" })!];
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_click", allowWithoutAsking: allowed }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate https://example.com", allowWithoutAsking: allowed }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate", allowWithoutAsking: [approvalCardRule({ requestKind: "command", prompt: "MCP Tool browser" })!] }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate", allowWithoutAsking: allowed })?.rule, allowed[0]);
});

test("always ask wins over allow for the same action", () => {
  const card = { requestKind: "command", prompt: "npm run lint" };
  const line = approvalCardRule(card)!;
  assert.deepEqual(decideApprovalRule({ item: card, allowWithoutAsking: [line], alwaysAsk: ["command: npm run lint"] }), null);
  assert.deepEqual(decideApprovalRule({ item: card, allowWithoutAsking: [line], alwaysAsk: ["command: npm publish"] }), { rule: line });
});

test("legacy card rules remain guidance and never approve", () => {
  for (const prompt of ["MCP Tool browser_navigate", "x".repeat(160), "rm -rf build /tmp/x"]) {
    assert.equal(decideApprovalRule({ item: { requestKind: "command", prompt }, allowWithoutAsking: [`command: ${prompt}`] }), null);
  }
});

test("a card question, a secret, a link or a move is never answered by a rule", () => {
  for (const kind of ["user_input", "secret", "link", "handoff", "feedback", "auth_refresh", ""]) {
    assert.equal(decideApprovalRule({ requestKind: kind, target: "x", allowWithoutAsking: [`${kind}: x`] }), null, kind);
  }
  for (const kind of ["command", "file-read", "permission", "mcp-elicitation"]) {
    assert.equal(decideApprovalRule({ requestKind: kind, target: "x", allowWithoutAsking: [approvalCardRule({ requestKind: kind, prompt: "x" })!] })?.rule.startsWith("approval.v2 "), true, kind);
  }
});

test("a rule holding a credential is never acted on", () => {
  const target = 'curl -H "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwx" https://api.example.com';
  assert.equal(decideApprovalRule({ requestKind: "command", target, allowWithoutAsking: [approvalCardRule({ requestKind: "command", prompt: target })!] }), null);
});

test("a rule too long to hold is never matched, not even on its first characters", () => {
  const target = `${"y".repeat(MAX_APPROVAL_RULE_TARGET)}z`;
  const rule = `command: ${target.slice(0, MAX_APPROVAL_RULE_TARGET)}`;
  assert.equal(approvalRuleLine("command", target), null);
  assert.equal(matchesApprovalRule(rule, "command", target), false);
  // A target exactly at the limit still reads and matches.
  const fits = "y".repeat(MAX_APPROVAL_RULE_TARGET);
  assert.equal(matchesApprovalRule(`command: ${fits}`, "command", fits), true);
});

test("a target is refused rather than shortened when it can't be held", () => {
  assert.equal(approvalRuleRefusal("git status"), null);
  assert.equal(approvalRuleRefusal("   "), "non_identifying");
  assert.equal(approvalRuleRefusal("x".repeat(MAX_APPROVAL_RULE_TARGET)), null);
  assert.equal(approvalRuleRefusal(`x${"y".repeat(MAX_APPROVAL_RULE_TARGET)}`), "too_long");
  assert.equal(approvalRuleRefusal('curl -H "x-api-key: abcdef123456" https://api.example.com'), "secret");
  assert.equal(approvalRuleRefusal("open https://user:secretpw@example.com/x"), "secret");
  assert.equal(approvalRuleRefusal("open https://api.example.com/cb?access_token=abcdef1234567890"), "secret");
  // A harmless reference to a password is not a credential.
  assert.equal(approvalRuleRefusal("Ask before changing the password in the router"), null);
});

test("a wildcard or generic fallback title is refused and never matched", () => {
  for (const target of ["*", "  *  ", "???", "Ran command", "ran command", "MCP Tool"]) {
    assert.equal(isIdentifyingApprovalTarget(target), false, target);
    assert.equal(approvalRuleRefusal(target), "non_identifying", target);
    assert.equal(approvalRuleLine("command", target), null, target);
  }
  assert.equal(matchesApprovalRule("command: *", "command", "*"), false);
  assert.equal(decideApprovalRule({ item: { requestKind: "command", prompt: "mcp__files__read" }, allowWithoutAsking: ["command: *"] }), null);
  assert.equal(decideApprovalRule({ item: { requestKind: "command", prompt: "Ran command" }, allowWithoutAsking: ["command: Ran command"] }), null);
});

test("a multiline or control-character target is refused and never matches its flattened form", () => {
  const twoLines = "echo clean\nrm -rf build";
  assert.equal(approvalRuleRefusal(twoLines), "multiline");
  assert.equal(approvalRuleLine("command", twoLines), null);
  assert.equal(matchesApprovalRule("command: echo clean rm -rf build", "command", twoLines), false);
  assert.equal(decideApprovalRule({ item: { requestKind: "command", prompt: twoLines }, allowWithoutAsking: ["command: echo clean rm -rf build"] }), null);
  assert.equal(approvalRuleRefusal("echo clean\trm -rf build"), "multiline");
});

test("approvalRuleHoldsSecret keeps its hands off ordinary text", () => {
  assert.equal(approvalRuleHoldsSecret("npm run lint"), false);
  assert.equal(approvalRuleHoldsSecret(""), false);
  assert.equal(approvalRuleHoldsSecret("https://example.com/docs?page=2"), false);
  assert.equal(approvalRuleHoldsSecret("ghp_abcdefghijklmnopqrstuvwxyz0123"), true);
});

test("common command-line credentials cannot be saved", () => {
  for (const text of ["curl -u user:pass", "mysql -pmypass", "PGPASSWORD=pass psql", "https://token@host"]) {
    assert.equal(approvalRuleHoldsSecret(text), true, text);
  }
});

test("the prompt a card shows is exact raw text, with Antigravity's hidden command when it has one", () => {
  assert.equal(approvalTarget({ prompt: "  MCP Tool  browser_navigate " }), "  MCP Tool  browser_navigate ");
  // A newline is kept raw and refused by rule validation.
  assert.equal(approvalTarget({ prompt: "echo clean\nrm -rf build" }), "echo clean\nrm -rf build");
  assert.equal(approvalTarget({ title: "Edit .env" }), "Edit .env");
  assert.equal(approvalTarget({ prompt: "", title: "Edit .env" }), "Edit .env");
  // OpenCode sends "*" as the prompt and T3 puts the tool name in the title: the title names the rule.
  assert.equal(approvalTarget({ prompt: "*", title: "mcp__files__read" }), "mcp__files__read");
  // A generic prompt falls back to the identifying title rather than joining the two.
  assert.equal(approvalTarget({ prompt: "Run MCP tool", title: "browser_navigate" }), "browser_navigate");
  const command = { type: "command_execution", runId: "r1", title: "Ran command", input: "git status --short", nativeItemRef: { driver: "antigravity", nativeId: "c1" } };
  const approval = { requestKind: "command", prompt: "Ran command", runId: "r1", nativeItemRef: { driver: "antigravity", nativeId: "c1" } };
  const commands = commandTexts([command]);
  assert.equal(approvalTarget(withCommandText(approval, commands)), "git status --short");
  // Another run, another native id, or two commands for one call: the card keeps its own text.
  assert.equal(approvalTarget(withCommandText({ ...approval, runId: "r2" }, commands)), "");
  assert.equal(approvalTarget(withCommandText(approval, commandTexts([command, { ...command }]))), "");
});

test("saved rules are read defensively, whatever the settings file holds", () => {
  assert.deepEqual(readRules({ alwaysAsk: ["a"], allowWithoutAsking: ["b"] }), { alwaysAsk: ["a"], allowWithoutAsking: ["b"] });
  assert.deepEqual(readRules({ allowWithoutAsking: "command: rm -rf /" }), { alwaysAsk: [], allowWithoutAsking: [] });
  assert.deepEqual(readRules({ alwaysAsk: ["a", 3, null] }), { alwaysAsk: ["a"], allowWithoutAsking: [] });
  assert.deepEqual(readRules(null), { alwaysAsk: [], allowWithoutAsking: [] });
  assert.deepEqual(readRules("nonsense"), { alwaysAsk: [], allowWithoutAsking: [] });
});

test("rules are scoped to their Bot", () => {
  const alpha = approvalCardRule({ bot: "alpha", requestKind: "command", prompt: "./deploy.sh" })!;
  assert.equal(decideApprovalRule({ item: { bot: "beta", requestKind: "command", prompt: "./deploy.sh" }, allowWithoutAsking: [alpha] }), null);
  assert.equal(decideApprovalRule({ item: { bot: "alpha", requestKind: "command", prompt: "./deploy.sh" }, allowWithoutAsking: [alpha] })?.rule, alpha);
  assert.equal(rawApprovalCardRule({ requestKind: "command", prompt: "./deploy.sh" }), null);
});

test("Always Ask compares the action alone, ignoring formatting and card details", () => {
  const card = { bot: "alpha", requestKind: "command", prompt: "npm publish", reason: "outside sandbox", nativeItemRef: { driver: "opencode" } };
  for (const ask of ["command: npm publish", "Command:npm publish", "command: NPM   publish", "npm publish", approvalCardRule({ bot: "alpha", requestKind: "permission", prompt: "NPM publish" })!]) {
    assert.equal(decideApprovalRule({ item: card, allowWithoutAsking: [approvalCardRule(card)!], alwaysAsk: [ask] }), null, ask);
  }
});

test("command-line secrets and JSON-escaped secret fields are refused", () => {
  for (const text of ["docker login -u me -p secret", "MYSQL_PWD=secret cargo test", "GITHUB_TOKEN=secret gh pr list", "curl -uuser:pass https://example.com", "mysqldump -psecret db"]) {
    assert.equal(approvalRuleHoldsSecret(text), true, text);
  }
  const escaped = `approval.v2 ${JSON.stringify({ kind: "command", bot: "alpha", prompt: 'echo sk-proj-abcdefghijklmnopqrstuvwx "quoted" \\ path' })}`;
  assert.equal(approvalRuleHoldsSecret(escaped), true);
});
