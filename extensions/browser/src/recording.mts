// Video-only CDP screencast recording manager for active Bot leases (Phase 3b).
// Zero extra manifest permissions, zero audio, hard duration/FPS caps, and automatic fail-closed
// stop on human_control, sensitive_domain, user_stop, tab removal, or disconnect.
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

interface ActiveRecording {
  recordingId: string;
  leaseId: string;
  tabId: number;
  fps: number;
  startedAt: number;
  maxDurationSec: number;
  timer: ReturnType<typeof setTimeout>;
}

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function createRecordingManager(deps: RecordingDeps) {
  const active = new Map<string, ActiveRecording>();
  let seq = 0;

  function publicFor(leaseId: string): RecordingPublicState | null {
    const rec = active.get(leaseId);
    if (!rec) return null;
    return {
      recordingId: rec.recordingId,
      tabId: rec.tabId,
      startedAt: rec.startedAt,
      maxDurationSec: rec.maxDurationSec,
    };
  }

  function hasAny(): boolean {
    return active.size > 0;
  }

  function byTab(tabId: number): ActiveRecording | null {
    for (const rec of active.values()) {
      if (rec.tabId === tabId) return rec;
    }
    return null;
  }

  async function start(
    leaseId: string,
    tabId: number,
    opts: { fps?: number; maxDurationSec?: number } = {},
  ): Promise<{ ok: true; recording: RecordingPublicState } | { ok: false; error: "already_recording" | "start_failed" }> {
    if (active.has(leaseId)) return { ok: false, error: "already_recording" };
    const fps = clamp(opts.fps ?? DEFAULT_RECORDING_FPS, MIN_RECORDING_FPS, MAX_RECORDING_FPS);
    const maxDurationSec = clamp(opts.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC, 5, HARD_MAX_DURATION_SEC);
    const everyNthFrame = Math.max(1, Math.round(12 / fps));
    try {
      await deps.startScreencast(tabId, { maxWidth: 1280, maxHeight: 720, everyNthFrame });
    } catch {
      return { ok: false, error: "start_failed" };
    }
    const recordingId = `rec_${Date.now().toString(36)}_${++seq}`;
    const startedAt = Date.now();
    const timer = setTimeout(() => {
      void stop(leaseId, "timeout");
    }, maxDurationSec * 1000);
    const rec: ActiveRecording = { recordingId, leaseId, tabId, fps, startedAt, maxDurationSec, timer };
    active.set(leaseId, rec);
    deps.onChange();
    return { ok: true, recording: publicFor(leaseId)! };
  }

  async function stop(leaseId: string, _reason: RecordingStopReason = "user_stop"): Promise<boolean> {
    const rec = active.get(leaseId);
    if (!rec) return false;
    active.delete(leaseId);
    clearTimeout(rec.timer);
    await deps.stopScreencast(rec.tabId).catch(() => {});
    deps.onChange();
    return true;
  }

  async function stopForTab(tabId: number, reason: RecordingStopReason): Promise<boolean> {
    const rec = byTab(tabId);
    if (!rec) return false;
    return stop(rec.leaseId, reason);
  }

  async function stopAll(reason: RecordingStopReason = "user_stop"): Promise<void> {
    const ids = [...active.keys()];
    await Promise.all(ids.map((id) => stop(id, reason)));
  }

  return { start, stop, stopForTab, stopAll, publicFor, hasAny, byTab };
}
