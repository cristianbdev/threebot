import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Real React DOM and the real modules, bundled so the avatar config arrives as the app imports it.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://bot-templates.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Event", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "bot-templates-test-entry",
    resolveId: (id) => id.endsWith("virtual:bot-templates") ? "\0bot-templates" : undefined,
    load: (id) => id === "\0bot-templates" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { NewBotDialog } from ${JSON.stringify(join(src, "components/NewBotDialog.tsx"))};
      export { BOT_TEMPLATES } from ${JSON.stringify(join(src, "lib/botTemplates.ts"))};
      export { BOT_INSTRUCTIONS_MAX, composeBotInstructions } from ${JSON.stringify(join(src, "lib/botInstructions.ts"))};
      export { avatarShape, PICKER_SHAPES, SHAPE_NAMES } from ${JSON.stringify(join(src, "lib/character.ts"))};
      export { NAMED_COLORS } from ${JSON.stringify(fileURLToPath(new URL("../../shared/avatar-color.mts", import.meta.url)))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:bot-templates", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-templates-"));
const bundleFile = join(directory, "bundle.mjs");
await writeFile(bundleFile, entryChunk(bundle).code);
const { createElement: h, act, createRoot, NewBotDialog, BOT_TEMPLATES, BOT_INSTRUCTIONS_MAX, composeBotInstructions, avatarShape, PICKER_SHAPES, SHAPE_NAMES, NAMED_COLORS } = await import(pathToFileURL(bundleFile).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5 }); });

const buttons = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>("button")];
const button = (name: string, scope: ParentNode = document) => buttons(scope).find((el) => el.textContent?.trim() === name);
const labeled = <T extends Element = HTMLElement,>(label: string) => document.querySelector<T>(`[aria-label="${label}"]`);
const click = async (el: HTMLElement | undefined) => { assert.ok(el, "control exists"); await act(async () => el.click()); };

const coordinator = BOT_TEMPLATES.find((template) => template.id === "coordinator");
const fields = ["id", "name", "label", "shape", "color", "does", "doesNot", "style"] as const;

test("every starter template is complete, distinct, and drawable in the app's own vocabulary", () => {
  assert.ok(BOT_TEMPLATES.length >= 5, "the four starters plus the Project Coordinator");
  assert.equal(new Set(BOT_TEMPLATES.map((template) => template.id)).size, BOT_TEMPLATES.length, "ids are unique");
  for (const template of BOT_TEMPLATES) {
    for (const field of fields) assert.ok(template[field].trim() !== "", `${template.id}: ${field} is filled in`);
    // The dialog hands shape and colour straight to the avatar, so both must be recognised as given.
    assert.ok(SHAPE_NAMES.includes(template.shape) || PICKER_SHAPES.includes(template.shape), `${template.id}: ${template.shape} is a known shape`);
    assert.equal(avatarShape(template.shape), template.shape, `${template.id}: ${template.shape} is not an alias that falls back`);
    assert.ok(Object.hasOwn(NAMED_COLORS, template.color), `${template.id}: ${template.color} is a palette colour`);
    assert.ok(composeBotInstructions(template).length <= BOT_INSTRUCTIONS_MAX, `${template.id}: its instructions fit the limit`);
  }
  assert.equal(new Set(BOT_TEMPLATES.map((template) => template.shape)).size, BOT_TEMPLATES.length, "no two starters share a shape");
  assert.equal(new Set(BOT_TEMPLATES.map((template) => template.color)).size, BOT_TEMPLATES.length, "no two starters share a colour");
});

test("Project Coordinator keeps state, delegates to threads, and verifies before reporting", () => {
  assert.ok(coordinator, "the Project Coordinator starter exists");
  assert.equal(coordinator.name, "Project Coordinator");
  assert.match(coordinator.label, /^(?:\S+\s*){4,7}$/, "the role line is four to seven words");
  assert.match(coordinator.does, /threads?/, "it delegates repository work to T3 threads");
  assert.match(coordinator.does, /brief/i, "the brief is concrete");
  assert.match(coordinator.does, /evidence|verify/i, "results are checked before closing");
  assert.match(coordinator.does, /one true picture|follow-ups/i, "the tracked picture stays accurate");
  assert.doesNotMatch(coordinator.does, /projects?\s+board/i, "does not assume the opt-in Beta Projects board");
  assert.match(coordinator.doesNot, /verify/i, "it does not report unverified work");
  assert.match(coordinator.doesNot, /push, merge/i, "irreversible repository actions wait for a person");
  assert.match(coordinator.style, /brief/i);
});

test("New Bot uses unified Browse Templates picker + Import JSON template without duplicate 5 hardcoded starter pills", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => String(url) === "/api/bots" ? Response.json({ bots: [] }) : Response.json({})) as typeof fetch;
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(h(NewBotDialog)));
    assert.ok(button("Browse Templates"), "unified Browse Templates trigger is shown");
    const toggle = document.querySelector<HTMLButtonElement>(".new-bot-more-toggle");
    assert.equal(document.querySelectorAll(".new-bot-templates").length, 0, "import row stays behind More options");
    await click(toggle);
    assert.equal(toggle?.getAttribute("aria-expanded"), "true");

    // None of the 5 hardcoded starter pills are duplicated in New Bot.
    for (const template of BOT_TEMPLATES) {
      assert.equal(button(template.name), undefined, `hardcoded ${template.name} pill should not be duplicated in New Bot`);
    }

    // Import JSON template… inside More options still parses .threebot.json bundles and fills every field.
    const picker = labeled<HTMLInputElement>("Import a JSON template");
    assert.ok(picker, "Import JSON template input exists under More options");
    const bundle = {
      format: "threebot-bot-v1",
      name: coordinator.name,
      label: coordinator.label,
      shape: coordinator.shape,
      color: coordinator.color,
      does: coordinator.does,
      doesNot: coordinator.doesNot,
      style: coordinator.style,
    };
    const file = new window.File([JSON.stringify(bundle)], "coordinator.threebot.json", { type: "application/json" });
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [file], configurable: true });
      picker.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(labeled<HTMLInputElement>("Name your Bot")?.value, coordinator.name);
    assert.equal(labeled<HTMLInputElement>("What is it for?")?.value, coordinator.label);
    const [does, doesNot] = [...document.querySelectorAll<HTMLTextAreaElement>(".new-bot-sheet textarea")];
    assert.deepEqual([does.value, doesNot.value], [coordinator.does, coordinator.doesNot]);
    assert.equal(document.querySelector<HTMLInputElement>('.new-bot-sheet input[placeholder="Spanish, direct, technical."]')?.value, coordinator.style);
    assert.equal(document.querySelector(`.new-bot-sheet .avatar-shapes button[data-shape="${coordinator.shape}"]`)?.getAttribute("aria-pressed"), "true");
    const pressedColor = document.querySelector('.new-bot-sheet .avatar-colors button[aria-pressed="true"]');
    assert.equal(pressedColor?.getAttribute("aria-label"), coordinator.color);
    assert.equal(button("Create")?.disabled, false, "an imported Bot can be created");

    // Opening Browse Templates opens the unified TemplateStore with Import JSON template… integrated.
    await click(button("Browse Templates"));
    const templateModal = document.querySelector(".template-store-modal");
    assert.ok(templateModal, "TemplateStore modal opens");
    assert.ok(templateModal.querySelector(".template-store"), "unified TemplateStore renders");
    assert.ok(templateModal.querySelector('input[type="file"][accept=".json,.threebot.json"]'), "Import JSON template is integrated in TemplateStore");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
    document.body.replaceChildren();
  }
});
