import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// Goals in Bot details: read-only, from T3's shell goal, main chat + topics only, hidden when none.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://details-goals.test", width: 1400, height: 900 }));
for (const key of ["window", "document", "navigator", "location", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
let mobile = false;
Object.defineProperty(globalThis, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: mobile, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
  }),
});

const entries: unknown[] = [];
let index = -1;
const history = {
  get state() { return entries[index] ?? null; },
  get length() { return entries.length; },
  pushState(state: unknown) { entries.splice(index + 1, Infinity, structuredClone(state)); index += 1; },
  replaceState(state: unknown) { if (index < 0) index = 0; entries[index] = structuredClone(state); },
  back() { if (index <= 0) return; index -= 1; const state = entries[index]; setTimeout(() => window.dispatchEvent(Object.assign(new window.Event("popstate"), { state }))); },
};
Object.defineProperty(globalThis, "history", { configurable: true, value: history });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "details-goals-test-entry",
    resolveId: (id) => id.endsWith("virtual:details-goals") ? "\0details-goals" : undefined,
    load: (id) => id === "\0details-goals" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { DetailsOverviewTab, GoalsSection, goalRowsFor } from ${JSON.stringify(`${src}components/details/DetailsOverviewTab.tsx`)};
      export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { api } from ${JSON.stringify(`${src}lib/api.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { decodeGoal, goalStatusLabel } from ${JSON.stringify(`${src}lib/goals.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:details-goals", write: false },
});
const dir = await mkdtemp(join(tmpdir(), "details-goals-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, I18nProvider, DetailsOverviewTab, GoalsSection, goalRowsFor, useApp, api, t3, decodeGoal, goalStatusLabel } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

type Patch = Record<string, unknown>;
const at = "2026-12-01T10:00:00.000Z";
const minute = (n: number) => new Date(Date.parse(at) + n * 60_000).toISOString();
const bot = { slug: "roka", name: "Roka", projectId: "project", mainThreadId: "main", workspaceRoot: "/bots/roka", shape: "blob", color: "blue" };
const shell = (id: string, title: string, activity: number, extra: Patch = {}) => ({
  id, projectId: "project", title, status: "idle", activeRunId: null, latestRunId: null, pendingRuntimeRequest: null, archivedAt: null,
  latestUserMessageAt: minute(activity), latestUserAuthoredMessageAt: minute(activity), latestRunCompletedAt: null, createdBy: "user", settledOverride: null, settledAt: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, createdAt: at, updatedAt: minute(activity), lastVisitedAt: minute(activity), ...extra,
});
const closed = { settledOverride: "settled", settledAt: minute(100) };
const goal = (objective: string, status: string, extra: Patch = {}) => ({ objective, status, ...extra });
const topics = {
  main: shell("main", "Roka", 0),
  a: shell("a", "Release planning", 50),
  b: shell("b", "Japan trip", 40),
  c: shell("c", "Solar quotes", 30),
  d: shell("d", "Tax questions", 20, closed),
  e: shell("e", "Birthday ideas", 10, closed),
  f: shell("f", "No goal here", 60),
  g: shell("g", "Old laptop", 25),
};

let roots: { render: (node: unknown) => void; unmount: () => void }[] = [];
const baseState = () => ({
  selected: "roka", selectedThreadId: null, page: null, selectedRoom: null, projectItemId: null, exchangeBotSlug: null,
  detailsOpen: false, dialog: null, connection: "closed", settings: null, machines: null,
  threads: topics, threadData: {}, tasks: [], rooms: {}, routineOrigins: {}, bots: { roka: bot }, historicalBots: {}, projects: {}, providers: [], allProviders: [],
});
beforeEach(() => {
  mobile = false;
  entries.length = 0; index = -1;
  window.localStorage.clear();
  mock.method(t3, "dispatch", async () => ({ sequence: 1 }));
  mock.method(t3, "call", async () => ({}));
  mock.method(api, "threadPreviews", async () => ({}));
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  useApp.setState(baseState());
});
afterEach(async () => {
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  document.body.innerHTML = "";
  mock.restoreAll();
});

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(h(I18nProvider, { initialLocale: "en", persist: false }, node)); });
  return container;
}
const rerender = async (node: unknown) => {
  await act(async () => { roots.at(-1)!.render(h(I18nProvider, { initialLocale: "en", persist: false }, node)); });
};
const click = (element: Element | null | undefined) => act(async () => { assert.ok(element, "the element is there"); (element as HTMLElement).click(); });
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve)); });
const rows = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLButtonElement>(".details-goals ul > li > button"));
const objective = (button: Element) => button.querySelector("span.block")?.textContent;
const objectives = (root: ParentNode) => rows(root).map((button) => objective(button));

test("no goals: the section, title, card and empty state are all absent", async () => {
  useApp.setState({ threads: { main: shell("main", "Roka", 0), a: shell("a", "Release planning", 50, { goal: null }) } });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.equal(container.innerHTML, "");
  assert.ok(!container.querySelector("section, h3, ul, li, button, .details-goals"));
});

test("a main-chat goal alone renders one row with origin and status, and none of GoalCard's extras", async () => {
  const full = goal("Preparar el informe de resultados", "active", {
    tokensUsed: 1200, tokenBudget: 5000, timeUsedSeconds: 3600, checks: 3, lastCheck: "All green",
  });
  useApp.setState({ threads: { main: shell("main", "Roka", 0, { goal: full }) } });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.equal(container.querySelector(".details-goals h3")?.textContent, "Goals");
  assert.equal(container.querySelector(".details-goals .bg-card")?.className.includes("rounded-2xl"), true);
  const buttons = rows(container);
  assert.equal(buttons.length, 1);
  const [button] = buttons;
  assert.equal(button.getAttribute("type"), "button");
  assert.equal(button.getAttribute("aria-current"), "true");
  assert.equal(objective(button), "Preparar el informe de resultados");
  assert.match(button.textContent ?? "", /Main chat/);
  assert.match(button.textContent ?? "", /Active/);
  assert.ok(button.className.includes("w-full"));
  assert.ok(button.className.includes("min-h-11"));
  assert.ok(button.className.includes("px-3.5"));
  assert.ok(button.className.includes("py-2.5"));
  assert.ok(button.className.includes("hover:bg-hover"));
  assert.ok(button.className.includes("focus-visible:ring-inset"));
  assert.ok(button.className.includes("bg-active"));
  assert.ok(!button.querySelector(".lucide-hash"), "main chat has no topic hash");
  assert.equal(container.querySelectorAll("button").length, 1, "no pause, resume or clear controls");
  assert.doesNotMatch(container.textContent ?? "", /1,200|5,000|3 checks|All green|Pause|Resume|Clear|tokens/i);
});

test("a topic goal alone uses the same anatomy with Hash and a localized Topic sr-only label", async () => {
  useApp.setState({
    threads: {
      main: shell("main", "Roka", 0),
      a: shell("a", "Release planning", 50, { goal: goal("Revisar las incidencias pendientes", "blocked") }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: "a" }));
  const buttons = rows(container);
  assert.equal(buttons.length, 1);
  const [button] = buttons;
  assert.equal(objective(button), "Revisar las incidencias pendientes");
  assert.equal(button.querySelector(".sr-only")?.textContent, "Topic: Release planning");
  const visibleTitle = button.querySelector("span.truncate");
  assert.ok(visibleTitle, "the visible Topic title is there");
  assert.equal(visibleTitle.textContent, "Release planning");
  assert.equal(visibleTitle.getAttribute("aria-hidden"), "true", "the sr-only label replaces the visible title for AT");
  assert.ok(button.querySelector(".lucide-hash"), "topic origin has its Hash icon");
  assert.ok(button.querySelector(".lucide-hash")?.getAttribute("aria-hidden") === "true");
  assert.equal(button.querySelector(".sr-only")?.getAttribute("aria-hidden"), null);
  assert.ok(button.querySelector("svg[aria-hidden='true']:not(.lucide-hash)"), "chevron is decorative");
  assert.match(button.textContent ?? "", /Blocked/);
  assert.equal(button.querySelector(".text-attention")?.textContent, "Blocked");
  assert.doesNotMatch(button.textContent ?? "", /Main chat/);
  assert.equal(button.getAttribute("aria-current"), "true");
});

test("goals keep a stable order: main then topics including closed, unknown as open, complete last", async () => {
  useApp.setState({
    threads: {
      main: shell("main", "Roka", 0, { goal: goal("Main complete", "complete") }),
      a: shell("a", "Release planning", 50, { goal: goal("A active", "active") }),
      b: shell("b", "Japan trip", 40, { goal: goal("B blocked", "blocked") }),
      c: shell("c", "Solar quotes", 30, { goal: goal("C complete", "complete") }),
      d: shell("d", "Tax questions", 20, { ...closed, goal: goal("D unknown", "custom_waiting") }),
      e: shell("e", "Birthday ideas", 10, { ...closed, goal: goal("E usage", "usage_limited") }),
      f: shell("f", "No goal here", 60),
      g: shell("g", "Old laptop", 25, { goal: goal("G budget", "budget_limited") }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(objectives(container), [
    "A active", "B blocked", "G budget", "D unknown", "E usage", "Main complete", "C complete",
  ]);
  const buttons = rows(container);
  assert.match(buttons[3].textContent ?? "", /custom waiting/, "unknown status keeps the underscore fallback");
  assert.equal(buttons[3].querySelector(".text-attention"), null, "unknown status is not treated as attention");
  assert.equal(buttons[2].querySelector(".text-attention")?.textContent, "Budget limited");
  assert.equal(buttons[4].querySelector(".text-attention")?.textContent, "Usage limited");
  const statusSpan = (button: Element) => button.querySelector('span[class*="overflow-wrap:anywhere"]:not(.block)');
  assert.equal(statusSpan(buttons[5])?.textContent, "Complete");
  assert.ok(statusSpan(buttons[5])?.className.includes("text-muted"));
  assert.equal(statusSpan(buttons[6])?.textContent, "Complete");
  assert.ok(statusSpan(buttons[6])?.className.includes("text-muted"));
  assert.equal(statusSpan(buttons[0])?.textContent, "Active");
  assert.ok(statusSpan(buttons[0])?.className.includes("text-fg"), "active is neutral fg");
});

test("rows link to their conversation, mark the open one, and close Details on mobile only for the current one", async () => {
  useApp.setState({
    detailsOpen: true,
    threads: {
      main: shell("main", "Roka", 0, { goal: goal("Main goal", "active") }),
      a: shell("a", "Release planning", 50, { goal: goal("Topic A goal", "active") }),
      b: shell("b", "Japan trip", 40, { goal: goal("Topic B goal", "active") }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  let buttons = rows(container);
  assert.deepEqual(objectives(container), ["Main goal", "Topic A goal", "Topic B goal"]);
  assert.equal(buttons[0].getAttribute("aria-current"), "true");
  assert.equal(buttons[1].getAttribute("aria-current"), null);
  assert.equal(buttons[2].getAttribute("aria-current"), null);

  await click(buttons[1]);
  assert.equal(useApp.getState().selectedThreadId, "a", "clicking a topic switches to it");
  assert.equal(useApp.getState().detailsOpen, true, "desktop keeps Details open");

  await rerender(h(GoalsSection, { bot, threadId: "a" }));
  buttons = rows(container);
  assert.equal(buttons[0].getAttribute("aria-current"), null);
  assert.equal(buttons[1].getAttribute("aria-current"), "true");
  assert.equal(buttons[2].getAttribute("aria-current"), null);
  await click(buttons[1]);
  assert.equal(useApp.getState().detailsOpen, true, "desktop clicking the open conversation keeps Details");

  mobile = true;
  useApp.setState({ detailsOpen: true });
  await click(rows(container)[1]);
  assert.equal(useApp.getState().detailsOpen, false, "mobile clicking the open conversation closes Details");
  assert.equal(useApp.getState().selectedThreadId, "a");

  await click(rows(container)[0]);
  assert.equal(useApp.getState().selectedThreadId, null, "clicking the main row returns to the main chat");
});

test("routines, subagents and side chats never leak in as topics with goals", async () => {
  const brief = { id: "brief", title: "Morning brief", projectId: "project", threadId: null };
  const asked: Record<string, string>[] = [];
  let resolvePreviews!: (value: Record<string, { routineOrigin?: boolean }>) => void;
  const previews = new Promise<Record<string, { routineOrigin?: boolean }>>((resolve) => { resolvePreviews = resolve; });
  mock.method(api, "threadPreviews", (stamps: Record<string, string>) => { asked.push(stamps); return previews; });
  useApp.setState({
    connection: "open",
    tasks: [brief],
    threads: {
      main: shell("main", "Roka", 0),
      a: shell("a", "Release planning", 50, { goal: goal("Real topic goal", "active") }),
      sub: shell("sub", "Subagent", 45, {
        goal: goal("Subagent goal", "active"),
        lineage: { parentThreadId: "main", relationshipToParent: "subagent", rootThreadId: "main" },
      }),
      side: shell("side", "Side chat", 44, {
        goal: goal("Side chat goal", "active"),
        lineage: { parentThreadId: "main", relationshipToParent: "fork", rootThreadId: "main", sideChat: true },
      }),
      "threebot-routine:daily": shell("threebot-routine:daily", "Daily routine", 43, { goal: goal("Routine thread goal", "active") }),
      run: shell("run", "Morning brief", 42, { latestRunId: "r1", goal: goal("Routine run goal", "active") }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(asked.map((stamps) => Object.keys(stamps)), [["run"]], "the doubtful routine run is asked about, not listed");
  assert.equal(useApp.getState().routineOrigins.run, undefined);
  assert.deepEqual(objectives(container), ["Real topic goal"], "no routine flicker while its origin is still unresolved");
  await act(async () => { resolvePreviews({ run: { routineOrigin: true } }); });
  await settle();
  assert.equal(useApp.getState().routineOrigins.run, true);
  assert.deepEqual(objectives(container), ["Real topic goal"], "a routine's run stays out after the gateway answers");
  await rerender(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(objectives(container), ["Real topic goal"]);
});

test("decodeGoal and the section tolerate old shells, nulls, malformed goals and unknown states", async () => {
  assert.equal(decodeGoal(null), null);
  assert.equal(decodeGoal(undefined), null);
  assert.equal(decodeGoal("active"), null);
  assert.equal(decodeGoal([]), null);
  assert.equal(decodeGoal({ objective: "No status" }), null);
  assert.equal(decodeGoal({ objective: "", status: "active" }), null);
  assert.equal(decodeGoal({ objective: "Empty status", status: "  " }), null);
  assert.equal(decodeGoal({ objective: 42, status: "active" }), null);
  assert.deepEqual(decodeGoal({ objective: "Explore", status: "custom_waiting", tokensUsed: "bad", lastCheck: 5 }), {
    objective: "Explore", status: "custom_waiting",
  });
  assert.deepEqual(decodeGoal({
    objective: "Explore", status: "active", startedAt: at, resumeOnWake: false,
    tokensUsed: 10, tokenBudget: null, timeUsedSeconds: 5, checks: 2, lastCheck: "ok",
  }), {
    objective: "Explore", status: "active", startedAt: at, resumeOnWake: false,
    tokensUsed: 10, tokenBudget: null, timeUsedSeconds: 5, checks: 2, lastCheck: "ok",
  });
  assert.equal(goalStatusLabel("custom_waiting", ((key: string) => key) as never), "custom waiting");

  useApp.setState({
    threads: {
      main: shell("main", "Roka", 0),
      a: shell("a", "Null goal", 50, { goal: null }),
      b: shell("b", "Malformed goal", 40, { goal: "active" }),
      c: shell("c", "Valid goal", 30, { goal: goal("Valid objective", "future_state") }),
      d: shell("d", "Bad objective", 20, { goal: { objective: 123, status: "active" } }),
      e: shell("e", "Missing status", 10, { goal: { objective: "No status" } }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(objectives(container), ["Valid objective"]);
  assert.match(rows(container)[0].textContent ?? "", /future state/);
});

test("an archived Bot shows its main-chat goal when topicsOf is empty by design", async () => {
  const archivedBot = { ...bot, slug: "roka", mainThreadId: "main" };
  useApp.setState({
    bots: {},
    historicalBots: { "archived:main": archivedBot },
    threads: {
      main: shell("main", "Roka", 0, { goal: goal("Archived goal", "active") }),
      a: shell("a", "Release planning", 50, { goal: goal("Topic goal", "active") }),
    },
  });
  const container = await render(h(GoalsSection, { bot: archivedBot, threadId: null }));
  assert.deepEqual(objectives(container), ["Archived goal"]);
  assert.match(rows(container)[0].textContent ?? "", /Main chat/);
});

test("a linkedOnly Bot shows its main-chat goal even though topicsOf returns none", async () => {
  for (const route of ["linked", "none"]) {
    const desk = { ...bot, slug: "desk-bot", environmentId: "desk", activeEnvironmentId: "desk" };
    const key = (id: string) => `environment:desk:${id}`;
    useApp.setState({
      bots: { "desk-bot": desk },
      historicalBots: {},
      machines: [{ environmentId: "desk", route, status: "online" }],
      threads: {
        [key("main")]: shell("main", "Desk", 0, { goal: goal("Desk main goal", "paused") }),
        [key("a")]: shell("a", "Desk topic", 50, { goal: goal("Desk topic goal", "active") }),
      },
    });
    const container = await render(h(GoalsSection, { bot: desk, threadId: null }));
    assert.deepEqual(objectives(container), ["Desk main goal"], route);
    assert.match(rows(container)[0].textContent ?? "", /Paused/);
    await act(async () => { roots.at(-1)!.unmount(); });
    roots.pop();
    document.body.innerHTML = "";
  }
});

test("a remote Bot reads only its own main-thread key, never a local thread with the same raw id", async () => {
  const desk = { ...bot, slug: "desk-bot", environmentId: "desk", activeEnvironmentId: "desk" };
  useApp.setState({
    bots: { "desk-bot": desk },
    machines: [{ environmentId: "desk", route: "direct", status: "online" }],
    threads: { main: shell("main", "Local", 0, { goal: goal("Local goal", "active") }) },
  });
  const container = await render(h(GoalsSection, { bot: desk, threadId: null }));
  assert.equal(container.innerHTML, "", "the unloaded remote shell does not fall back to the local raw id");
  assert.ok(!container.textContent?.includes("Local goal"));
});

test("a Topic with an empty, blank or missing title falls back to a clean localized Topic label", async () => {
  useApp.setState({
    threads: {
      main: shell("main", "Roka", 0),
      a: shell("a", "", 50, { goal: goal("Empty title goal", "active") }),
      b: shell("b", "   ", 40, { goal: goal("Blank title goal", "active") }),
      c: shell("c", "Named", 30, { title: null, goal: goal("Missing title goal", "active") }),
    },
  });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(objectives(container), ["Empty title goal", "Blank title goal", "Missing title goal"]);
  const buttons = rows(container);
  for (const button of buttons) {
    assert.ok(button.querySelector(".lucide-hash"), "the untitled Topic keeps its Hash icon");
    const visible = button.querySelector("span.truncate");
    assert.ok(visible, "a visible label accompanies the Hash icon");
    assert.equal(visible.textContent, "Topic");
    assert.equal(visible.getAttribute("aria-hidden"), null, "the fallback label itself is the accessible origin");
    assert.ok(!button.querySelector(".sr-only"), "no dangling 'Topic: ' label");
    assert.doesNotMatch(button.textContent ?? "", /Topic:/);
    assert.match(button.textContent ?? "", /Topic/);
  }
});

test("a Bot without a main thread id renders without crashing and still lists any topic rows it is given", async () => {
  const noMain = { ...bot, mainThreadId: null };
  const topicThread = shell("a", "Release planning", 50, { goal: goal("Topic goal", "active") });
  const directRows = goalRowsFor(noMain, undefined, [{ key: "a", thread: topicThread, closed: false, at: at }]);
  assert.deepEqual(directRows.map((row: { kind: string; goal: { objective: string } }) => [row.kind, row.goal.objective]), [["topic", "Topic goal"]]);

  useApp.setState({
    bots: { roka: noMain },
    threads: {
      main: shell("main", "Roka", 0, { goal: goal("Orphan main goal", "active") }),
      a: topicThread,
    },
  });
  const container = await render(h(GoalsSection, { bot: noMain, threadId: null }));
  assert.equal(container.innerHTML, "", "topicsOf recognizes no Topics without a main chat, and no main shell is read");
});

test("live store updates reorder a completed goal and unmount the section when every goal clears", async () => {
  const initial = {
    main: shell("main", "Roka", 0, { goal: goal("Main goal", "active") }),
    a: shell("a", "Release planning", 50, { goal: goal("Topic goal", "active") }),
  };
  useApp.setState({ threads: initial });
  const container = await render(h(GoalsSection, { bot, threadId: null }));
  assert.deepEqual(objectives(container), ["Main goal", "Topic goal"]);

  await act(async () => {
    useApp.setState({ threads: { ...initial, main: { ...initial.main, goal: goal("Main goal", "complete") } } });
  });
  assert.deepEqual(objectives(container), ["Topic goal", "Main goal"], "complete moves to the end");

  await act(async () => {
    useApp.setState({
      threads: {
        ...initial,
        main: { ...initial.main, goal: null },
        a: { ...initial.a, goal: null },
      },
    });
  });
  assert.equal(container.innerHTML, "", "clearing every goal unmounts the section");
});

test("DetailsOverviewTab places Goals right after Topics and before profile actions and Model, and hides it on the routines page", async () => {
  useApp.setState({
    threads: {
      main: shell("main", "Roka", 0, { goal: goal("Main goal", "active") }),
      a: shell("a", "Release planning", 50, { goal: goal("Topic goal", "active") }),
    },
  });
  const props = {
    bot, threadId: null, archived: false, tasks: [], desktopSkillsRef: null, mobileSkillsRef: null,
    onOpenSkills() {}, onOpenRoutines() {}, onOpenRoutine() {}, onCreateRoutine() {},
  };
  const container = await render(h(DetailsOverviewTab, { ...props, showRoutines: false }));
  const order = Array.from(container.querySelectorAll(".topic-list, .details-goals, .profile-actions, .details-model"))
    .map((element) => element.className);
  assert.equal(order.length, 4);
  assert.ok(order[0].includes("topic-list"));
  assert.ok(order[1].includes("details-goals"));
  assert.ok(order[2].includes("profile-actions"));
  assert.ok(order[3].includes("details-model"));
  assert.equal(container.querySelector(".details-goals h3")?.textContent, "Goals");

  await rerender(h(DetailsOverviewTab, { ...props, showRoutines: true }));
  assert.ok(!container.querySelector(".details-goals"), "the routines page does not duplicate Goals");
  assert.ok(!Array.from(container.querySelectorAll("h3")).some((heading) => heading.textContent === "Goals"));
});
