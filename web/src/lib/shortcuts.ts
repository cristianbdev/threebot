import { useSyncExternalStore } from "react";

export type KeyboardShortcutsMode = "auto" | "always" | "off";

export const KEYBOARD_SHORTCUTS_STORAGE_KEY = "bot.keyboardShortcuts";
export const KEYBOARD_SHORTCUTS_CHANGE_EVENT = "threebot:keyboard-shortcuts-changed";
export const DEFAULT_KEYBOARD_SHORTCUTS_MODE: KeyboardShortcutsMode = "auto";

const STANDALONE_DISPLAY_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: window-controls-overlay)",
] as const;

type StandaloneWindow = Window & {
  chrome?: { webview?: unknown };
  __threebotDesktop?: boolean;
};

type StandaloneNavigator = Navigator & {
  standalone?: boolean;
};

export function parseKeyboardShortcutsMode(value: unknown): KeyboardShortcutsMode {
  return value === "always" || value === "off" || value === "auto"
    ? value
    : DEFAULT_KEYBOARD_SHORTCUTS_MODE;
}

/**
 * True when Threebot runs in a dedicated app window (installed PWA, iOS Home Screen app,
 * Chromium `--app` window, or the Windows WebView2 launcher) rather than a regular browser tab.
 */
export function isStandaloneAppWindow(
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
  nav: Navigator | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  if (win && typeof win.matchMedia === "function") {
    for (const query of STANDALONE_DISPLAY_QUERIES) {
      try {
        if (win.matchMedia(query).matches) return true;
      } catch {
        // Ignore unsupported media queries.
      }
    }
  }
  if (nav && (nav as StandaloneNavigator).standalone === true) {
    return true;
  }
  if (win) {
    const desktopWin = win as StandaloneWindow;
    if (desktopWin.__threebotDesktop === true) return true;
    if (desktopWin.chrome?.webview != null) return true;
  }
  return false;
}

export function readKeyboardShortcutsMode(): KeyboardShortcutsMode {
  try {
    return parseKeyboardShortcutsMode(localStorage.getItem(KEYBOARD_SHORTCUTS_STORAGE_KEY));
  } catch {
    return DEFAULT_KEYBOARD_SHORTCUTS_MODE;
  }
}

export function setKeyboardShortcutsMode(mode: KeyboardShortcutsMode): void {
  const next = parseKeyboardShortcutsMode(mode);
  try {
    if (next === DEFAULT_KEYBOARD_SHORTCUTS_MODE) {
      localStorage.removeItem(KEYBOARD_SHORTCUTS_STORAGE_KEY);
    } else {
      localStorage.setItem(KEYBOARD_SHORTCUTS_STORAGE_KEY, next);
    }
  } catch {
    // Storage may be unavailable.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(KEYBOARD_SHORTCUTS_CHANGE_EVENT));
  }
}

export function globalShortcutsActive(
  mode: KeyboardShortcutsMode = readKeyboardShortcutsMode(),
  standalone: boolean = isStandaloneAppWindow(),
): boolean {
  if (mode === "always") return true;
  if (mode === "off") return false;
  return standalone;
}

function subscribeKeyboardShortcuts(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === KEYBOARD_SHORTCUTS_STORAGE_KEY) {
      onChange();
    }
  };
  window.addEventListener(KEYBOARD_SHORTCUTS_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  const queries: MediaQueryList[] = [];
  if (typeof window.matchMedia === "function") {
    for (const query of STANDALONE_DISPLAY_QUERIES) {
      try {
        const mq = window.matchMedia(query);
        mq.addEventListener("change", onChange);
        queries.push(mq);
      } catch {
        // Ignore unsupported media queries.
      }
    }
  }
  return () => {
    window.removeEventListener(KEYBOARD_SHORTCUTS_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
    for (const mq of queries) {
      mq.removeEventListener("change", onChange);
    }
  };
}

export function useKeyboardShortcutsMode(): KeyboardShortcutsMode {
  return useSyncExternalStore(
    subscribeKeyboardShortcuts,
    readKeyboardShortcutsMode,
    () => DEFAULT_KEYBOARD_SHORTCUTS_MODE,
  );
}

export function useGlobalShortcutsActive(): boolean {
  return useSyncExternalStore(
    subscribeKeyboardShortcuts,
    () => globalShortcutsActive(),
    () => false,
  );
}
