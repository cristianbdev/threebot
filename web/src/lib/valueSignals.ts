// What a user has gotten out of Threebot so far, kept in this browser: how many Bot turns finished with a
// reply, and whether a routine of their own exists. The growth nudges wait on these, so nothing asks for a
// star or suggests a habit before the user has seen Threebot work.
import { useSyncExternalStore } from "react";
import { MEMORY_TIDY_TITLE } from "./memoryTidy";
import type { Bot, ScheduledTask, ThreadPreview, ThreadShell } from "./types";

export const VALUE_SIGNALS_KEY = "bot.valueSignals";
/** Finished Bot turns before the Star card may show (a routine of the user's own counts at once). */
export const STAR_MIN_TURNS = 3;
export const HABIT_HINT_DISMISSED_KEY = "bot.habitHint.dismissed";

type Stored = { turns: number; routine: boolean; last: Record<string, string> };
const EMPTY: Stored = { turns: 0, routine: false, last: {} };
const CHANGE_EVENT = "threebot:value-signals";

function read(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(VALUE_SIGNALS_KEY) ?? "null");
    if (!raw || typeof raw !== "object") return EMPTY;
    const last = raw.last && typeof raw.last === "object" ? Object.fromEntries(Object.entries(raw.last).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    return { turns: Number.isFinite(raw.turns) && raw.turns > 0 ? Math.floor(raw.turns) : 0, routine: raw.routine === true, last };
  } catch {
    return EMPTY;
  }
}

function write(next: Stored) {
  try { localStorage.setItem(VALUE_SIGNALS_KEY, JSON.stringify(next)); } catch { /* Storage may be unavailable; the nudges just wait. */ }
  try { window.dispatchEvent(new Event(CHANGE_EVENT)); } catch { /* No window in tests without one. */ }
}

/**
 * Each Bot conversation whose latest turn finished with the Bot's reply, with when it finished. The same
 * test as the Star card always used: "sent" lines (a Bot messaging another Bot) and running turns don't count.
 */
export function completedReplies(bots: Record<string, Bot>, threads: Record<string, ThreadShell>, previews: Record<string, ThreadPreview>): Record<string, string> {
  const done: Record<string, string> = {};
  for (const bot of Object.values(bots)) {
    const id = bot.mainThreadId;
    const at = id ? threads[id]?.latestRunCompletedAt : null;
    const preview = id ? previews[id] : undefined;
    if (id && at && preview?.role === "assistant" && (preview.kind === "text" || preview.kind === "attachment")) done[id] = at;
  }
  return done;
}

/** A routine the user made for one of their Bots; the automatic memory tidy-up isn't one. */
export function hasOwnRoutine(bots: Record<string, Bot>, tasks: readonly ScheduledTask[]): boolean {
  const list = Object.values(bots);
  const projects = new Set(list.map((bot) => bot.projectId).filter(Boolean));
  const tidy = new Set(list.map((bot) => bot.memoryTidyRoutineId).filter((id): id is string => typeof id === "string"));
  return tasks.some((task) => projects.has(task.projectId) && !tidy.has(task.id) && task.title !== MEMORY_TIDY_TITLE);
}

/**
 * Count newly finished turns (one per new completion time in a conversation) and remember a routine. A
 * turn is counted once, however often the app reloads or repaints from its saved copy.
 */
export function recordValueSignals(completions: Record<string, string>, routine: boolean) {
  const current = read();
  let turns = current.turns;
  const last = { ...current.last };
  for (const [threadId, at] of Object.entries(completions)) {
    // The same turn again, or an older one from a stale saved copy painted after a newer one.
    const seen = last[threadId];
    if (seen && (seen === at || !(Date.parse(at) > Date.parse(seen)))) continue;
    last[threadId] = at;
    turns += 1;
  }
  const next = { turns, routine: current.routine || routine, last };
  if (next.turns !== current.turns || next.routine !== current.routine) write(next);
}

export function completedTurns(): number { return read().turns; }

/** Enough value for the Star card: three finished Bot turns, or a routine of the user's own. */
export function starValueReached(): boolean {
  const signals = read();
  return signals.turns >= STAR_MIN_TURNS || signals.routine;
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === VALUE_SIGNALS_KEY) onChange(); };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useStarValueReached(): boolean {
  return useSyncExternalStore(subscribe, starValueReached, () => false);
}

export function useCompletedTurns(): number {
  return useSyncExternalStore(subscribe, completedTurns, () => 0);
}

// ---------- the post-first-reply habit hint ----------

export function habitHintDismissed(): boolean {
  try { return localStorage.getItem(HABIT_HINT_DISMISSED_KEY) === "1"; } catch { return false; }
}

export function dismissHabitHint() {
  try { localStorage.setItem(HABIT_HINT_DISMISSED_KEY, "1"); } catch { /* It only shows after a first reply anyway. */ }
}

/** A phone, or the app installed on one: suggesting "use on your phone" there makes no sense. */
export function onPhone(win: Window | undefined = typeof window !== "undefined" ? window : undefined): boolean {
  if (!win) return false;
  try {
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(win.navigator?.userAgent ?? "")) return true;
    return typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}
