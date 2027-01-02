// In-page Bot activity overlay (Phase 3a): isolated-world content script with Closed Shadow DOM.
// Dormant (0 DOM nodes) on normal tabs; mounts glowing viewport border + floating pill
// with Take over / Hand back and Stop controls ONLY when the service worker activates it for
// a tab in an active Bot group. Zero innerHTML with dynamic values.
import { OVERLAY_ATTR, type Aside, type OverlayAction, type OverlayMessage, type OverlayState } from "./overlay-sync.mts";

(() => {
  if ((globalThis as { __tbOverlayLoaded?: boolean }).__tbOverlayLoaded) return;
  (globalThis as { __tbOverlayLoaded?: boolean }).__tbOverlayLoaded = true;

  let host: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let borderEl: HTMLDivElement | null = null;
  let pillEl: HTMLDivElement | null = null;
  let dotEl: HTMLSpanElement | null = null;
  let labelEl: HTMLSpanElement | null = null;
  let primaryBtn: HTMLButtonElement | null = null;
  let stopBtn: HTMLButtonElement | null = null;
  let current: OverlayState | null = null;
  let asideTimer: ReturnType<typeof setTimeout> | undefined;
  /** Back by themselves if the worker stopped before saying so. Longer than a picture may take. */
  const ASIDE_MS = 10_000;
  /** Whether the person can see the first button: nothing over it, not see-through, not stretched. Any CSS filter on it, also on hover, counts as not seen. */
  let seen = false;
  let sight: IntersectionObserver | undefined;
  let mountedAt = 0;
  let remount: ReturnType<typeof setTimeout> | undefined;
  /** At most this often, so a page that keeps removing the controls only keeps itself busy. */
  const REMOUNT_MS = 500;

  // The page shares the document: it may drop the controls with the rest of it, or remove them on purpose.
  const guard = new MutationObserver(() => {
    if (!current || host?.isConnected || remount !== undefined) return;
    remount = setTimeout(() => {
      remount = undefined;
      apply(current);
    }, Math.max(0, mountedAt + REMOUNT_MS - Date.now()));
  });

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
      background: rgba(12, 12, 15, 0.95);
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
      transition: background 120ms ease;
    }
    .tb-btn:focus-visible {
      outline: 2px solid #60a5fa;
      outline-offset: 2px;
    }
    .tb-btn-primary {
      background: #f5f5f7;
      color: #0b0b0d;
    }
    .tb-btn-primary:hover { background: #dedee3; }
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

  function unwatch() {
    guard.disconnect();
    sight?.disconnect();
    seen = false;
  }

  function unmount() {
    current = null;
    clearTimeout(remount);
    remount = undefined;
    unwatch();
    host?.remove();
    host = null;
    shadow = null;
    borderEl = null;
    pillEl = null;
    dotEl = null;
    labelEl = null;
    primaryBtn = null;
    stopBtn = null;
  }

  function stepAside(how: Aside) {
    clearTimeout(asideTimer);
    if (!host || !shadow || !pillEl) return;
    if (how === "through") (shadow.activeElement as HTMLElement | null)?.blur();
    pillEl.inert = how === "through";
    host.style.setProperty("opacity", how === "unseen" ? "0" : "1", "important");
    if (how) asideTimer = setTimeout(() => stepAside(null), ASIDE_MS);
  }

  function ensureMounted() {
    if (host && host.isConnected) return;
    unwatch();
    mountedAt = Date.now();
    host = document.createElement("div");
    host.setAttribute(OVERLAY_ATTR, "1");
    // The page's own rules for its elements stop here; `:host` alone would lose to them.
    host.style.setProperty("all", "initial", "important");
    shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = STYLES;
    shadow.appendChild(style);

    borderEl = document.createElement("div");
    borderEl.className = "tb-border";
    borderEl.setAttribute("aria-hidden", "true");
    shadow.appendChild(borderEl);

    const pill = pillEl = document.createElement("div");
    pill.className = "tb-pill";
    // A click here leaves the page's focus where it was, and only a person's click counts.
    pill.addEventListener("mousedown", (event) => event.preventDefault());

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
    primaryBtn.addEventListener("click", (event) => {
      if (!current || !event.isTrusted) return;
      if (current.control === "bot") return sendAction("takeOver");
      // Giving the Bot control needs a person who saw what they pressed. The side panel always can.
      if (seen) sendAction("handBack");
    });
    pill.appendChild(primaryBtn);

    stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "tb-btn tb-btn-stop";
    stopBtn.textContent = chrome.i18n.getMessage("stop");
    stopBtn.addEventListener("click", (event) => { if (event.isTrusted) sendAction("stop"); });
    pill.appendChild(stopBtn);

    shadow.appendChild(pill);
    document.documentElement.appendChild(host);
    guard.observe(document, { childList: true });
    guard.observe(document.documentElement, { childList: true });
    sight = new IntersectionObserver((entries) => { seen = (entries.at(-1) as { isVisible?: boolean } | undefined)?.isVisible === true; },
      { threshold: 1, trackVisibility: true, delay: 100 } as IntersectionObserverInit);
    sight.observe(primaryBtn);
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

    labelEl.textContent = state.control === "human" ? chrome.i18n.getMessage("youControl") : chrome.i18n.getMessage("botControls", [state.botName]);
    primaryBtn.textContent = chrome.i18n.getMessage(state.control === "bot" ? "takeOver" : "handBack");
  }

  chrome.runtime.onMessage?.addListener((raw, _sender, sendResponse) => {
    const msg = raw as OverlayMessage | null;
    if (msg?.type === "tb:overlay") apply(msg.state ?? null);
    else if (msg?.type === "tb:aside") {
      stepAside(msg.how);
      // Answered once it is so: the Bot's command waits for it.
      sendResponse(true);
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
