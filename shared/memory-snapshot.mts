// The memory snapshot budget, shared by the gateway (which copies a bounded part of both files into
// `AGENTS.md`) and the Memory tab (which warns before a file stops fitting). Both use this module so
// the tab's numbers are exactly what a new session loads.

/** How much of each file goes into `AGENTS.md`. The files themselves can be longer. */
export const MEMORY_LIMITS = Object.freeze({
  // The snapshot is paid for in every session, so it stays bounded.
  snapshotBotLines: 200,
  snapshotBotChars: 8_000,
  snapshotSharedLines: 60,
  snapshotSharedChars: 2_500,
  // A save from the Memory tab larger than this is refused; it is far past what a snapshot carries.
  fileChars: 200_000,
});

export type MemoryLimits = { -readonly [K in keyof typeof MEMORY_LIMITS]: number };
export type MemoryScope = "bot" | "shared";

/** What stops a snapshot: the line count, the character count, both, or one line that won't fit. */
export type MemoryTruncation = "none" | "lines" | "chars" | "both" | "next-line";
/** How close a file that still fits comes to a limit. */
export type MemoryProximity = "none" | "lines" | "chars" | "both";

/** How much of one file a new session loads, and how much of it there is. */
export type MemorySnapshotStats = {
  /** Non-empty lines, past the file's optional `#` title. */
  lines: number;
  /** Lines that actually make it into the snapshot. */
  keptLines: number;
  maxLines: number;
  /** Characters of every counted line, at `line.length + 1` each. */
  chars: number;
  /** Characters of the lines that make it into the snapshot. */
  keptChars: number;
  maxChars: number;
  /** Exactly what `clipSnapshot` reports. */
  truncated: boolean;
  truncatedBy: MemoryTruncation;
  nearLimit: MemoryProximity;
};

const MANAGED_START = "<!-- bot:managed:start -->";
const MANAGED_END = "<!-- bot:managed:end -->";

export function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

// The snapshot is pasted inside AGENTS.md's managed block and a `<memory>` element, so the file
// can't close either of them early.
export function sanitizeMemoryText(value: string): string {
  return normalizeText(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replaceAll(MANAGED_START, "[managed marker removed]")
    .replaceAll(MANAGED_END, "[managed marker removed]")
    .replaceAll("<memory>", "&lt;memory&gt;")
    .replaceAll("</memory>", "&lt;/memory&gt;");
}

/** The lines a snapshot counts, from text `sanitizeMemoryText` has already cleaned. */
function countedLines(sanitized: string): string[] {
  const lines = sanitized
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  // The file's own title is already implied by the snapshot's headings.
  if (lines[0] && /^#\s+/u.test(lines[0])) lines.shift();
  return lines;
}

function limitsFor(scope: MemoryScope, limits: Partial<MemoryLimits>): { maxLines: number; maxChars: number } {
  const merged = { ...MEMORY_LIMITS, ...limits };
  return scope === "shared"
    ? { maxLines: merged.snapshotSharedLines, maxChars: merged.snapshotSharedChars }
    : { maxLines: merged.snapshotBotLines, maxChars: merged.snapshotBotChars };
}

/** The bounded snapshot of one already-sanitized file, plus whether anything was left out. */
export function clipSnapshot(value: string, maxLines: number, maxChars: number, file: string): { text: string; truncated: boolean } {
  const lines = countedLines(value);
  let truncated = false;
  const kept: string[] = [];
  let chars = 0;
  for (const line of lines) {
    if (kept.length >= maxLines || chars + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    chars += line.length + 1;
  }
  if (truncated) kept.push(`(cut short here; read ${file} for the rest, and tidy it so it fits)`);
  return { text: kept.join("\n"), truncated };
}

// 85% of a limit is where a file is worth tidying; reaching the limit while everything still fits counts.
const NEAR_LIMIT = 0.85;

function nearLimitOf(lines: number, chars: number, maxLines: number, maxChars: number): MemoryProximity {
  const nearLines = lines / maxLines >= NEAR_LIMIT;
  const nearChars = chars / maxChars >= NEAR_LIMIT;
  return nearLines && nearChars ? "both" : nearLines ? "lines" : nearChars ? "chars" : "none";
}

/**
 * Measure one memory file the way the gateway clips it. `raw` is the file as saved; the same
 * normalization, sanitizing and counting `clipSnapshot` does applies here, so the Memory tab can
 * show where a snapshot stops without reading the rendered prompt.
 */
export function measureMemorySnapshot(raw: string, scope: MemoryScope, limits: Partial<MemoryLimits> = {}): MemorySnapshotStats {
  const { maxLines, maxChars } = limitsFor(scope, limits);
  const lines = countedLines(sanitizeMemoryText(raw));
  let keptLines = 0;
  let keptChars = 0;
  let truncated = false;
  let truncatedBy: MemoryTruncation = "none";
  for (const line of lines) {
    const hitLines = keptLines >= maxLines;
    const hitChars = keptChars + line.length + 1 > maxChars;
    if (hitLines || hitChars) {
      truncated = true;
      // One long line that doesn't fit inside the limit, without filling it, reads differently from
      // a file that already reached the character limit.
      truncatedBy = hitLines && hitChars ? "both" : hitLines ? "lines" : keptChars < maxChars ? "next-line" : "chars";
      break;
    }
    keptLines += 1;
    keptChars += line.length + 1;
  }
  const chars = lines.reduce((total, line) => total + line.length + 1, 0);
  const nearLimit: MemoryProximity = truncated
    ? "none"
    : nearLimitOf(lines.length, chars, maxLines, maxChars);
  return { lines: lines.length, keptLines, maxLines, chars, keptChars, maxChars, truncated, truncatedBy, nearLimit };
}
