// A routine run can end quietly: its reply is "(pass)", alone or after a short reason. T3 still
// records the run and its trace; Threebot only keeps the run out of notifications and reports it
// as a quiet pass.
//
// The marker parts the reply instead of sitting inside a sentence: "(pass)" alone, or at the end
// of the last line after a sentence end ("Doesn't qualify. (pass)"). A status line such as
// "- lint (pass)" is a report, not a pass: what comes before the marker must be empty or a whole
// sentence, never a word or a list marker.

const PASS = "(pass)";
/** What may close or wrap a pass: quotes, Markdown emphasis, a full stop ("**(pass)**", "(pass)。"). */
const TRAILING_WRAP = /[\s"'*_`.\u3002\uff01\uff1f!?]+$/u;
const LEADING_WRAP = /^[\s"'*_`]+/u;
/** What may precede a parting pass: the end of a sentence, never a word or a list marker. */
const SENTENCE_END = /[.!?\u2026\u3002\uff01\uff1f]$/u;

function lastNonBlankLine(text: string): string | null {
  const lines = text.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim()) return lines[index];
  }
  return null;
}

/**
 * Whether a routine run's final reply is a silent pass. Case-insensitive, trailing whitespace and
 * Markdown wrapping ignored, and only at the end of the reply's last non-blank line.
 * Empty text is not a pass: an unreported run stays visible unless it says it is one.
 */
export function isSilentRoutinePass(text: string): boolean {
  if (typeof text !== "string") return false;
  const line = lastNonBlankLine(text);
  if (!line) return false;
  // "(pass)" alone, however it is quoted or emphasised.
  if (line.trim().replace(LEADING_WRAP, "").replace(TRAILING_WRAP, "").toLowerCase() === PASS) return true;
  const ending = line.trimEnd().replace(TRAILING_WRAP, "").toLowerCase();
  if (!ending.endsWith(PASS)) return false;
  const before = ending.slice(0, -PASS.length).replace(/[\s"'*_`]+$/u, "");
  return before === "" || SENTENCE_END.test(before);
}
