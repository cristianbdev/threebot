import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const window = domWindow(new Window({ url: "https://updates-ui.test", width: 1200, height: 800 }));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event",
  "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame",
  "ResizeObserver", "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "windows-source-updates-test-entry",
    resolveId: (id) => id.endsWith("virtual:windows-source-updates") ? "\0windows-source-updates" : undefined,
    load: (id) => id === "\0windows-source-updates" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { UpdatesPane, safeWindowsInstallerUrl } from ${JSON.stringify(`${src}components/RemoteAccess.tsx`)};
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:windows-source-updates", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "bot-win-updates-ui-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);
const { h, act, createRoot, UpdatesPane, safeWindowsInstallerUrl, Sidebar, useApp } = await import(pathToFileURL(entryFile).href);

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  localStorage.clear();
  useApp.setState({
    dialog: null,
    settingsPane: "general",
    settings: {
      userName: "Roka",
      theme: "system",
      accent: "bot",
      timezone: "",
      autoReview: true,
      rules: { alwaysAsk: [], allowWithoutAsking: [] },
      sections: [],
      defaultModel: null,
      beta: { projects: false },
    },
    bots: {},
    projects: {},
    threads: {},
    previews: {},
    rooms: {},
    sidebarCompact: false,
    sidebarWidth: 260,
    connection: "open",
  });
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
});

const settle = () => act(async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
});

const latestRelease = {
  version: "0.1.44",
  url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.44",
  notes: "**v0.1.44** · 2 changes from 1 contributor\n\n- **Windows in-app updater.** One-click verified upgrades.\n",
  publishedAt: "2026-12-10T12:00:00Z",
  windowsInstallerUrl: "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
};

test("safeWindowsInstallerUrl enforces canonical HTTPS GitHub release URLs", () => {
  assert.equal(
    safeWindowsInstallerUrl(latestRelease),
    "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
  );
  // Untrusted URL falls back to canonical GitHub release URL for the validated semver.
  assert.equal(
    safeWindowsInstallerUrl({ ...latestRelease, windowsInstallerUrl: "https://evil.example/payload.exe" }),
    "https://github.com/swk-tools/threebot/releases/download/v0.1.44/Threebot-Setup-0.1.44.exe",
  );
  assert.equal(safeWindowsInstallerUrl({ ...latestRelease, version: "../bad" }), null);
});

test("Windows installer UpdatesPane shows one-click Update to vX.Y.Z button, fallback link, and launches verified update", async () => {
  const requests: { url: string; method: string }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    if (url.startsWith("/api/system/update")) {
      return Response.json({
        started: true,
        version: "0.1.44",
        method: "windows-installer",
        message: "Launching Threebot v0.1.44 installer… Threebot will restart shortly.",
      }, { status: 202 });
    }
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: true,
        installKind: "windows-installer",
        canUpdate: true,
        canAutoUpdate: false,
        latest: latestRelease,
        current: null,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    if (url.startsWith("/api/updates/channel")) {
      return Response.json({ channel: "stable" });
    }
    if (url.startsWith("/api/health")) {
      return Response.json({ ok: true, version: "0.1.43" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  const updateBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Update to v0.1.44");
  assert.ok(updateBtn, "Windows installer should render one-click 'Update to v0.1.44' button");

  const fallbackLink = [...host.querySelectorAll("a")].find((a) => a.textContent?.trim() === "Threebot-Setup-0.1.44.exe");
  assert.ok(fallbackLink, "Windows installer should show fallback download link");
  assert.equal(fallbackLink.getAttribute("href"), latestRelease.windowsInstallerUrl);

  const autoSwitch = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Automatic updates"]');
  assert.ok(autoSwitch, "Automatic updates switch should render");
  assert.equal(autoSwitch.disabled, true, "Automatic updates switch stays off/disabled for Windows installer");

  // Clicking Update triggers POST /api/system/update and displays the installer launch status.
  await act(async () => updateBtn.click());
  await settle();
  assert.ok(requests.some((r) => r.url === "/api/system/update" && r.method === "POST"));
  assert.match(host.textContent ?? "", /Launching Threebot v0\.1\.44 installer… Threebot will restart shortly\./);
});

test("Source checkout UpdatesPane shows copyable git pull && npm run setup command", async () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text); } },
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: false,
        installKind: "source",
        canUpdate: false,
        canAutoUpdate: false,
        latest: latestRelease,
        current: null,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    if (url.startsWith("/api/updates/channel")) {
      return Response.json({ channel: "stable" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await act(async () => root.render(h(UpdatesPane, { t3: null })));
  await settle();

  const code = host.querySelector("code");
  assert.equal(code?.textContent?.trim(), "git pull && npm run setup");
  const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy update command"]');
  assert.ok(copyBtn, "Source checkout should provide 1-click Copy button");

  await act(async () => copyBtn.click());
  await settle();
  assert.deepEqual(copied, ["git pull && npm run setup"]);
  assert.match(copyBtn.textContent ?? "", /Copied/);
});

test("Sidebar footer shows quiet update pill for Windows installer and source checkouts linking to Settings -> Updates", async () => {
  // 1. Windows installer footer pill
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: true,
        installKind: "windows-installer",
        canUpdate: true,
        canAutoUpdate: false,
        latest: latestRelease,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    return Response.json({});
  }) as typeof fetch;

  await act(async () => root.render(h(Sidebar, {})));
  await settle();

  const winPill = host.querySelector<HTMLButtonElement>('button[data-update-kind="windows-installer"]');
  assert.ok(winPill, "Sidebar footer should show subtle Windows update pill");
  assert.equal(winPill.getAttribute("aria-label"), "Update to v0.1.44");
  await act(async () => winPill.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");

  // 2. Source checkout footer dot ("v0.1.44 available")
  await act(async () => root.unmount());
  host.replaceChildren();
  root = createRoot(host);
  useApp.setState({ dialog: null, settingsPane: "general" });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/system")) {
      return Response.json({
        version: "0.1.43",
        installed: false,
        service: false,
        installKind: "source",
        canUpdate: false,
        canAutoUpdate: false,
        latest: latestRelease,
        updateAvailable: true,
        error: null,
        checkedAt: new Date().toISOString(),
        auto: false,
        waiting: null,
        notice: null,
      });
    }
    return Response.json({});
  }) as typeof fetch;

  await act(async () => root.render(h(Sidebar, {})));
  await settle();

  const srcPill = host.querySelector<HTMLButtonElement>('button[data-update-kind="source"]');
  assert.ok(srcPill, "Sidebar footer should show subtle source checkout update dot");
  assert.match(srcPill.textContent ?? "", /v0\.1\.44 available/);
  await act(async () => srcPill.click());
  assert.equal(useApp.getState().dialog, "settings");
  assert.equal(useApp.getState().settingsPane, "updates");
});
