import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { catalog as deCatalog } from "../../shared/i18n/locales/de.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://request-receipt.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Event", "PointerEvent", "KeyboardEvent", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "request-receipt-test",
    resolveId: (id) => id.endsWith("virtual:request-receipt") ? "\0request-receipt" : undefined,
    load: (id) => id === "\0request-receipt" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { I18nProvider } from ${JSON.stringify(join(src, "i18n/index.tsx"))};
      export * from ${JSON.stringify(join(src, "components/RequestReceipt.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:request-receipt", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "request-receipt-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  I18nProvider,
  RequestSeal,
  RequestReceipt,
  RuleActionMenu,
  formatReceiptSummary,
  receiptTone,
  approvalReceiptFromItem,
  questionReceiptFromItem,
  secretReceiptFromItem,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("formatReceiptSummary produces concise 1-line summaries for approvals, questions, and secrets", () => {
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "accept", requestKind: "command" }), "Approved bash command");
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "acceptAlways", requestKind: "command" }), "Always allowed bash command");
  assert.equal(formatReceiptSummary({ kind: "approval", decision: "decline", requestKind: "file-change" }), "Denied file change");
  assert.equal(formatReceiptSummary({ kind: "approval", status: "expired", requestKind: "command" }), "Expired bash command");
  assert.equal(formatReceiptSummary({ kind: "question", status: "resolved", answer: "Yes" }), "Answered 'Yes'");
  assert.equal(formatReceiptSummary({ kind: "question", status: "resolved", answer: ["Option A", "Option B"] }), "Answered 'Option A, Option B'");
  assert.equal(formatReceiptSummary({ kind: "question", status: "cancelled" }), "Dismissed question");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "saved", label: "login", host: "github.com" }), "Saved login for github.com");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "saved", label: "login for github.com", host: "github.com" }), "Saved login for github.com");
  assert.equal(formatReceiptSummary({ kind: "secret", status: "declined", label: "API key" }), "Declined API key");
});

test("receiptTone and item extractors map T3 items safely without exposing secret values", () => {
  assert.equal(receiptTone({ kind: "approval", decision: "accept" }), "positive");
  assert.equal(receiptTone({ kind: "approval", decision: "decline" }), "negative");
  assert.equal(receiptTone({ kind: "approval", status: "expired" }), "neutral");

  const approval = approvalReceiptFromItem(
    { id: "a1", threadId: "t1", runId: "r1", ordinal: 1, status: "completed", title: "Run tests", type: "approval_request", requestKind: "command", decision: "accept", startedAt: null, completedAt: null, updatedAt: "", parentItemId: null },
  );
  assert.equal(formatReceiptSummary(approval), "Approved bash command");

  const question = questionReceiptFromItem(
    {
      id: "q1", threadId: "t1", runId: "r1", ordinal: 2, status: "completed", title: null, type: "user_input_request",
      questions: [{ id: "confirm", question: "Proceed?", options: [{ label: "Yes", value: "y" }, { label: "No", value: "n" }] }],
      questionAnswer: { answers: { confirm: "y" } },
      startedAt: null, completedAt: null, updatedAt: "", parentItemId: null,
    },
  );
  assert.equal(formatReceiptSummary(question), "Answered 'Yes'");

  const secret = secretReceiptFromItem(
    {
      id: "s1", threadId: "t1", runId: "r1", ordinal: 3, status: "completed", title: null, type: "secret_request",
      secretStatus: "saved", label: "Login", url: "https://github.com/login",
      startedAt: null, completedAt: null, updatedAt: "", parentItemId: null,
    },
  );
  assert.equal(formatReceiptSummary(secret), "Saved login for github.com");
});

test("RequestSeal renders the verified Threebot request header seal", async () => {
  const view = await render(h(RequestSeal, { kind: "approval", status: "Waiting for you" }));
  try {
    const seal = view.container.querySelector("[data-threebot-seal='verified']");
    assert.ok(seal, "seal element exists with verified marker");
    assert.equal(seal.getAttribute("data-request-kind"), "approval");
    assert.match(seal.textContent ?? "", /Threebot request/);
    assert.match(seal.textContent ?? "", /Approval/);
    assert.match(seal.textContent ?? "", /Waiting for you/);
  } finally {
    await view.unmount();
  }
});

test("RequestReceipt starts collapsed to 1 line and toggles original details with Show/Hide", async () => {
  const view = await render(
    h(
      RequestReceipt,
      { kind: "approval", receipt: { kind: "approval", decision: "accept", requestKind: "command" }, statusLabel: "Allowed" },
      h("pre", { "data-testid": "orig-cmd" }, "npm test"),
    ),
  );
  try {
    const receipt = view.container.querySelector("[data-request-receipt]");
    assert.ok(receipt);
    assert.equal(receipt.getAttribute("data-receipt-expanded"), "false");
    assert.match(receipt.textContent ?? "", /Approved bash command\s*·\s*Show/);
    assert.equal(view.container.querySelector("[data-testid='orig-cmd']"), null, "details hidden while collapsed");

    const toggle = view.container.querySelector<HTMLButtonElement>("button");
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");

    await act(async () => { toggle.click(); });

    assert.equal(receipt.getAttribute("data-receipt-expanded"), "true");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.textContent, "Hide");
    const detailsId = toggle.getAttribute("aria-controls");
    assert.ok(detailsId);
    const details = document.getElementById(detailsId);
    assert.ok(details);
    assert.ok(details.querySelector("[data-threebot-seal='verified']"), "expanded view retains RequestSeal");
    assert.equal(details.querySelector("[data-testid='orig-cmd']")?.textContent, "npm test");

    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(toggle.textContent, "Show");
    assert.equal(view.container.querySelector("[data-testid='orig-cmd']"), null);
  } finally {
    await view.unmount();
  }
});

// A Codex command shows everything a rule compares; T3's other cards don't (server/approval-rules.test.mts).
const codexCard = (command: string, extra: object = {}) => ({ requestKind: "command", title: null, prompt: `${command}\ncwd /work/app`, nativeItemRef: { driver: "codex", nativeId: "call-1" }, ...extra });

async function openMenu(card: object, onSaveRule: (policy: string) => unknown = () => {}) {
  const view = await render(
    h(I18nProvider, { initialLocale: "de", persist: false, syncDocument: false, loaders: { de: async () => ({ default: deCatalog }) } },
      h(RuleActionMenu, { card, onSaveRule })),
  );
  const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-haspopup='menu']")!;
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  await act(async () => { trigger.click(); });
  const choice = (policy: string) => view.container.querySelector<HTMLButtonElement>(`[data-rule-policy='${policy}']`)!;
  return { ...view, trigger, choice, text: () => view.container.textContent ?? "" };
}

test("RuleActionMenu shows what a rule would cover, emits Always or Never, and closes", async () => {
  const saved: string[] = [];
  const view = await openMenu(codexCard("npm run lint", { reason: "Needs  the network" }), (policy) => { saved.push(policy); });
  try {
    assert.match(view.text(), /npm run lint\n\/work\/app\nNeeds  the network/);
    assert.match(view.text(), /auch außerhalb der Sandbox/, "T3 doesn't show how much access Codex asks for, so the menu says that a rule covers any");
    await act(async () => { view.choice("allow").click(); });
    assert.equal(view.trigger.getAttribute("aria-expanded"), "false", "menu closes after save");
    await act(async () => { view.trigger.click(); });
    await act(async () => { view.choice("deny").click(); });
    assert.deepEqual(saved, ["allow", "deny"]);
  } finally {
    await view.unmount();
  }
});

test("RuleActionMenu shows an inline alert and stays open when persistence rejects", async () => {
  const view = await openMenu(codexCard("rm -rf build"), async () => { throw new Error("network down"); });
  try {
    await act(async () => { view.choice("deny").click(); });
    assert.match(view.container.querySelector("[role='alert']")?.textContent ?? "", /Couldn't save rule/);
    assert.equal(view.trigger.getAttribute("aria-expanded"), "true");
  } finally {
    await view.unmount();
  }
});

test("RuleActionMenu says why when the gateway can't make a rule of this request", async () => {
  const view = await openMenu(codexCard("npm test"), async () => { throw Object.assign(new Error("no"), { status: 409 }); });
  try {
    await act(async () => { view.choice("allow").click(); });
    assert.match(view.container.querySelector("[role='alert']")?.textContent ?? "", /Nicht gespeichert/);
  } finally {
    await view.unmount();
  }
});

test("RuleActionMenu offers no Always for a request a rule can't match exactly, and says so in the active locale", async () => {
  const cards = [
    codexCard("npm test", { nativeItemRef: { driver: "claudeAgent", nativeId: "call-1" }, prompt: "npm test" }),
    codexCard("npm test", { requestKind: "file-change", prompt: "src/app.ts" }),
    codexCard("echo clean\nrm -rf build"),
  ];
  for (const card of cards) {
    const saved: string[] = [];
    const view = await openMenu(card, (policy) => { saved.push(policy); });
    try {
      assert.equal(view.choice("allow").disabled, true);
      assert.equal(view.choice("deny").disabled, false, "asking can always be asked for");
      assert.match(view.text(), /wird immer gefragt/);
      await act(async () => { view.choice("allow").click(); });
      assert.deepEqual(saved, []);
    } finally {
      await view.unmount();
    }
  }
});

test("RuleActionMenu saves no rule that would hold a secret", async () => {
  const view = await openMenu(codexCard("open https://api.example.com/cb?access_token=abcdef1234567890"));
  try {
    assert.deepEqual([view.choice("allow").disabled, view.choice("deny").disabled], [true, true]);
    assert.match(view.text(), /Eine Regel darf kein Passwort/);
  } finally {
    await view.unmount();
  }
});
