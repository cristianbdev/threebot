// In-page Bot activity overlay (Phase 3a): isolated-world content script with Closed Shadow DOM.
// Dormant (0 DOM nodes) on normal tabs; mounts glowing viewport border + floating glass pill
// with Take over / Hand back and Stop controls ONLY when the service worker activates it for
// a tab in an active Bot group. Zero innerHTML with dynamic values.
import type { OverlayAction, OverlayMessage, OverlayState } from "./overlay-sync.mts";

(() => {
  if ((globalThis as { __tbOverlayLoaded?: boolean }).__tbOverlayLoaded) return;
  (globalThis as { __tbOverlayLoaded?: boolean }).__tbOverlayLoaded = true;

  let host: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let borderEl: HTMLDivElement | null = null;
  let dotEl: HTMLSpanElement | null = null;
  let labelEl: HTMLSpanElement | null = null;
  let primaryBtn: HTMLButtonElement | null = null;
  let stopBtn: HTMLButtonElement | null = null;
  let current: OverlayState | null = null;

  const STYLES = `
    :host { all: initial; }
    .tb-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      z-index: 2147483646;
      box-sizing: border-box;
      border-radius: 0;
      box-shadow: inset 0 0 0 3px var(--tb-accent, #3b82f6), inset 0 0 22px var(--tb-glow, rgba(59, 130, 246, 0.35));
      transition: box-shadow 180ms ease;
    }
    .tb-border.tb-recording {
      box-shadow: inset 0 0 0 3px #ef4444, inset 0 0 24px rgba(239, 68, 68, 0.38);
    }
    .tb-pill {
      position: fixed;
      top: 10px;
      right: 14px;
      z-index: 2147483647;
      pointer-events: auto;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      max-width: calc(100vw - 28px);
      padding: 5px 8px 5px 12px;
      border-radius: 999px;
      background: rgba(12, 12, 15, 0.9);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.42);
      color: #f5f5f7;
      font: 500 12.5px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    }
    .tb-dot {
      flex: none;
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--tb-accent, #3b82f6);
      box-shadow: 0 0 8px var(--tb-accent, #3b82f6);
      animation: tb-pulse 1.8s ease-in-out infinite;
    }
    .tb-dot.tb-human {
      background: #f59e0b;
      box-shadow: 0 0 8px #f59e0b;
      animation: none;
    }
    .tb-dot.tb-rec {
      background: #ef4444;
      box-shadow: 0 0 10px #ef4444;
    }
    .tb-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 240px;
    }
    .tb-btn {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 26px;
      padding: 0 10px;
      border-radius: 999px;
      font: 500 12px/18px inherit;
      cursor: pointer;
      transition: filter 120ms ease, background 120ms ease;
    }
    .tb-btn:focus-visible {
      outline: 2px solid #60a5fa;
      outline-offset: 2px;
    }
    .tb-btn-primary {
      background: #f5f5f7;
      color: #0b0b0d;
    }
    .tb-btn-primary:hover { filter: brightness(0.92); }
    .tb-btn-stop {
      background: rgba(239, 68, 68, 0.22);
      color: #ff8a80;
      border: 1px solid rgba(239, 68, 68, 0.55);
    }
    .tb-btn-stop:hover { background: rgba(239, 68, 68, 0.34); }
    @keyframes tb-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.55; transform: scale(0.86); }
    }
    @media (prefers-reduced-motion: reduce) {
      .tb-dot { animation: none; }
      .tb-border, .tb-btn { transition: none; }
    }
  `;

  function sendAction(action: OverlayAction) {
    if (!current) return;
    try {
      void chrome.runtime.sendMessage({ type: "overlay:action", action, leaseId: current.leaseId }, (reply: unknown) => {
        void (chrome.runtime as { lastError?: unknown }).lastError;
        const ok = reply && typeof reply === "object" && (reply as { ok?: unknown }).ok === true;
        if (!ok || action === "stop") unmount();
      });
    } catch {
      unmount();
    }
  }

  function unmount() {
    current = null;
    host?.remove();
    host = null;
    shadow = null;
    borderEl = null;
    dotEl = null;
    labelEl = null;
    primaryBtn = null;
    stopBtn = null;
  }

  function ensureMounted() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
    host.setAttribute("data-threebot-overlay", "1");
    shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = STYLES;
    shadow.appendChild(style);

    borderEl = document.createElement("div");
    borderEl.className = "tb-border";
    borderEl.setAttribute("aria-hidden", "true");
    shadow.appendChild(borderEl);

    const pill = document.createElement("div");
    pill.className = "tb-pill";

    dotEl = document.createElement("span");
    dotEl.className = "tb-dot";
    dotEl.setAttribute("aria-hidden", "true");
    pill.appendChild(dotEl);

    labelEl = document.createElement("span");
    labelEl.className = "tb-label";
    labelEl.setAttribute("role", "status");
    labelEl.setAttribute("aria-live", "polite");
    pill.appendChild(labelEl);

    primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = "tb-btn tb-btn-primary";
    primaryBtn.addEventListener("click", () => {
      if (!current) return;
      sendAction(current.control === "bot" ? "takeOver" : "handBack");
    });
    pill.appendChild(primaryBtn);

    stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "tb-btn tb-btn-stop";
    stopBtn.textContent = "Stop";
    stopBtn.addEventListener("click", () => sendAction("stop"));
    pill.appendChild(stopBtn);

    shadow.appendChild(pill);
    (document.documentElement || document.body)?.appendChild(host);
  }

  function apply(state: OverlayState | null) {
    if (!state || !state.active) {
      unmount();
      return;
    }
    current = state;
    ensureMounted();
    if (!borderEl || !dotEl || !labelEl || !primaryBtn) return;

    const accent = state.control === "human" ? "#f59e0b" : state.accent;
    host?.style.setProperty("--tb-accent", accent);
    host?.style.setProperty("--tb-glow", `${accent}55`);

    borderEl.className = state.recording ? "tb-border tb-recording" : "tb-border";
    dotEl.className = state.recording
      ? "tb-dot tb-rec"
      : state.control === "human"
        ? "tb-dot tb-human"
        : "tb-dot";

    labelEl.textContent = state.recording
      ? `${state.botName} · Recording`
      : state.control === "human"
        ? "You have control"
        : `${state.botName} has control`;

    primaryBtn.textContent = state.control === "bot" ? "Take over" : "Hand back";
  }

  chrome.runtime.onMessage?.addListener((raw) => {
    const msg = raw as Partial<OverlayMessage> | null;
    if (msg && msg.type === "tb:overlay") {
      apply(msg.state ?? null);
    }
  });

  // Re-attach overlay automatically if the tab reloads while inside an active Bot group.
  try {
    void chrome.runtime.sendMessage({ type: "overlay:query" }, (reply: unknown) => {
      void (chrome.runtime as { lastError?: unknown }).lastError;
      const state = reply && typeof reply === "object" && "active" in reply ? (reply as OverlayState) : null;
      if (state?.active) apply(state);
    });
  } catch { /* ignore */ }
})();
