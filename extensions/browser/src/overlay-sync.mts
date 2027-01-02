// Pure state builder & tab broadcaster for the in-page Bot activity overlay (Phase 3a).
// Uses chrome.tabs.sendMessage to talk to the static isolated-world content script (overlay.js) —
// ZERO Runtime.evaluate and ZERO chrome.scripting.
import type { LeaseControl } from "../../../shared/browser-protocol.mts";

export type OverlayAction = "takeOver" | "handBack" | "stop";

export interface OverlayState {
  active: true;
  leaseId: string;
  botName: string;
  control: LeaseControl;
  accent: string;
  recording: boolean;
}

export type OverlayMessage = { type: "tb:overlay"; state: OverlayState | null };

const SAFE_HEX_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_ACCENT = "#3b82f6";

const BOT_COLOR_MAP: Record<string, string> = {
  teal: "#14b8a6",
  coral: "#f97316",
  orange: "#f97316",
  amber: "#f59e0b",
  gold: "#eab308",
  blue: "#3b82f6",
  sky: "#0ea5e9",
  indigo: "#6366f1",
  violet: "#8b5cf6",
  purple: "#a855f7",
  plum: "#a855f7",
  rose: "#f43f5e",
  pink: "#ec4899",
  red: "#ef4444",
  emerald: "#10b981",
  green: "#22c55e",
  sage: "#84cc16",
  slate: "#64748b",
};

const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, 64);

export function resolveAccent(color: string | null | undefined): string {
  if (!color) return DEFAULT_ACCENT;
  const trimmed = color.trim().toLowerCase();
  if (BOT_COLOR_MAP[trimmed]) return BOT_COLOR_MAP[trimmed]!;
  if (SAFE_HEX_RE.test(trimmed)) return trimmed;
  return DEFAULT_ACCENT;
}

export function buildOverlayState(params: {
  leaseId: string;
  botName: string;
  control: LeaseControl;
  color?: string | null;
  recording?: boolean;
}): OverlayState {
  return {
    active: true,
    leaseId: params.leaseId,
    botName: plain(params.botName) || "Bot",
    control: params.control,
    accent: resolveAccent(params.color),
    recording: Boolean(params.recording),
  };
}

export function createOverlayBroadcaster(
  sendMessage: (tabId: number, msg: OverlayMessage) => Promise<unknown> = (tabId, msg) =>
    Promise.resolve((globalThis as { chrome?: typeof chrome }).chrome?.tabs?.sendMessage?.(tabId, msg)).catch(() => {}),
) {
  const pushed = new Map<number, string>();

  async function sync(tabStates: Map<number, OverlayState>): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    // Clear tabs that are no longer controlled by any lease.
    for (const tabId of [...pushed.keys()]) {
      if (!tabStates.has(tabId)) {
        pushed.delete(tabId);
        tasks.push(sendMessage(tabId, { type: "tb:overlay", state: null }));
      }
    }
    // Push updates to controlled tabs whose serialized state changed.
    for (const [tabId, state] of tabStates) {
      const key = JSON.stringify(state);
      if (pushed.get(tabId) === key) continue;
      pushed.set(tabId, key);
      tasks.push(sendMessage(tabId, { type: "tb:overlay", state }));
    }
    await Promise.all(tasks);
  }

  function forgetTab(tabId: number): void {
    pushed.delete(tabId);
  }

  return { sync, forgetTab };
}
