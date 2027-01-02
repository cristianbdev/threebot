// Video-only CDP screencast recording manager for active Bot leases (Phase 3b).
// Zero extra manifest permissions, zero audio, hard duration/FPS caps, TOCTOU-safe start slot,
// and automatic fail-closed stop on human_control, sensitive_domain, user_stop, tab removal, or disconnect.
import type { RecordingPublicState } from "./types.mts";

export const MIN_RECORDING_FPS = 1;
export const MAX_RECORDING_FPS = 6;
export const DEFAULT_RECORDING_FPS = 2;
export const DEFAULT_MAX_DURATION_SEC = 60;
export const HARD_MAX_DURATION_SEC = 120;

export type RecordingStopReason =
  | "user_stop"
  | "human_control"
  | "sensitive_domain"
  | "timeout"
  | "detached"
  | "bridge_offline";

export interface RecordingDeps {
  startScreencast(tabId: number, opts: { maxWidth: number; maxHeight: number; everyNthFrame: number }): Promise<void>;
  stopScreencast(tabId: number): Promise<void>;
  onChange(): void;
}

interface RecordingSlot {
  recordingId: string;
  leaseId: string;
  tabId: number;
  fps: number;
  startedAt: number;
  maxDurationSec: number;
  state: "starting" | "active";
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function createRecordingManager(deps: RecordingDeps) {
  const slots = new Map<string, RecordingSlot>();
  let seq = 0;

  function publicFor(leaseId: string): RecordingPublicState | null {
    const rec = slots.get(leaseId);
    if (!rec || rec.state !== "active" || rec.cancelled) return null;
    return {
      recordingId: rec.recordingId,
      tabId: rec.tabId,
      startedAt: rec.startedAt,
      maxDurationSec: rec.maxDurationSec,
    };
  }

  function hasAny(): boolean {
    for (const rec of slots.values()) {
      if (rec.state === "active" && !rec.cancelled) return true;
    }
    return false;
  }

  function byTab(tabId: number): RecordingSlot | null {
    for (const rec of slots.values()) {
      if (rec.tabId === tabId && !rec.cancelled) return rec;
    }
    return null;
  }

  async function start(
    leaseId: string,
    tabId: number,
    opts: { fps?: number; maxDurationSec?: number } = {},
  ): Promise<{ ok: true; recording: RecordingPublicState } | { ok: false; error: "already_recording" | "start_failed" | "cancelled" }> {
    // ARGUS-03: reserve slot synchronously before awaiting startScreencast so concurrent starts
    // and in-flight stop/stopForTab/stopAll calls cannot race or leak timers.
    if (slots.has(leaseId)) return { ok: false, error: "already_recording" };
    const fps = clamp(opts.fps ?? DEFAULT_RECORDING_FPS, MIN_RECORDING_FPS, MAX_RECORDING_FPS);
    const maxDurationSec = clamp(opts.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC, 5, HARD_MAX_DURATION_SEC);
    const everyNthFrame = Math.max(1, Math.round(12 / fps));
    const slot: RecordingSlot = {
      recordingId: `rec_${Date.now().toString(36)}_${++seq}`,
      leaseId,
      tabId,
      fps,
      startedAt: Date.now(),
      maxDurationSec,
      state: "starting",
      cancelled: false,
      timer: null,
    };
    slots.set(leaseId, slot);
    try {
      await deps.startScreencast(tabId, { maxWidth: 1280, maxHeight: 720, everyNthFrame });
    } catch {
      if (slots.get(leaseId) === slot) slots.delete(leaseId);
      return { ok: false, error: "start_failed" };
    }
    if (slot.cancelled || slots.get(leaseId) !== slot) {
      if (slots.get(leaseId) === slot) slots.delete(leaseId);
      await deps.stopScreencast(tabId).catch(() => {});
      return { ok: false, error: "cancelled" };
    }
    slot.state = "active";
    slot.startedAt = Date.now();
    slot.timer = setTimeout(() => {
      void stop(leaseId, "timeout");
    }, maxDurationSec * 1000);
    deps.onChange();
    return { ok: true, recording: publicFor(leaseId)! };
  }

  async function stop(leaseId: string, _reason: RecordingStopReason = "user_stop"): Promise<boolean> {
    const slot = slots.get(leaseId);
    if (!slot) return false;
    slot.cancelled = true;
    slots.delete(leaseId);
    if (slot.timer !== null) clearTimeout(slot.timer);
    if (slot.state === "active") {
      await deps.stopScreencast(slot.tabId).catch(() => {});
      deps.onChange();
    }
    return true;
  }

  async function stopForTab(tabId: number, reason: RecordingStopReason): Promise<boolean> {
    let stoppedAny = false;
    for (const slot of [...slots.values()]) {
      if (slot.tabId === tabId) {
        if (await stop(slot.leaseId, reason)) stoppedAny = true;
      }
    }
    return stoppedAny;
  }

  async function stopAll(reason: RecordingStopReason = "user_stop"): Promise<void> {
    const ids = [...slots.keys()];
    await Promise.all(ids.map((id) => stop(id, reason)));
  }

  return { start, stop, stopForTab, stopAll, publicFor, hasAny, byTab };
}
