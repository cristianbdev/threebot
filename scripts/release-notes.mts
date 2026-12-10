#!/usr/bin/env node
// Writes a release's notes the way T3 Code's scripts/generate-release-notes.ts does, with highlights a
// person writes instead of a model's:
//
//   **v0.1.7** · 23 changes from 4 contributors
//
//   - **Label.** One sentence.
//
//   ### Plus 12 more changes.
//
//   <details>
//   <summary>Full changelog</summary>
//
//   (GitHub's "What's Changed" and "New Contributors")
//
//   </details>
//
// Usage (docs/self-hosting.md, "Releases"):
//   node scripts/release-notes.mts <previous tag> <new tag> [--highlights highlights.md] [--require-highlights] [--target <ref>] [--repo owner/name] [--out notes.md]
//   node scripts/release-notes.mts <new tag> --auto-previous [--highlights highlights.md] [--require-highlights] [--target <ref>] [--repo owner/name] [--out notes.md]
//   node scripts/release-notes.mts --check-highlights release-notes/v0.1.41.md
//
// It asks GitHub (through `gh`) for the generated notes between the two tags and for each PR's author,
// so the counts skip bots. The app (web/src/lib/releaseNotes.ts) reads this format.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "swk-tools/threebot";
export const MAX_HIGHLIGHTS = 7;
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export interface Change { title: string; login: string; number: number | null; url: string }
export interface Author { login: string; bot: boolean }
/** `text` is the bullet as written, without its PR references; the notes print it unchanged. */
export interface Highlight { label: string; detail: string; text: string; prs: number[] }

/** Accounts that are apps rather than people, when GitHub's answer doesn't say. */
const KNOWN_BOTS = new Set(["dependabot", "renovate", "github-actions", "copilot", "copilot-swe-agent", "imgbot", "allcontributors", "snyk-bot", "greenkeeper"]);
export const looksLikeBot = (login: string) => /\[bot\]$/i.test(login) || KNOWN_BOTS.has(login.toLowerCase());

/** The `* title by @login in <url>` lines of GitHub's generated notes, in order. */
export function readChanges(generated: string): Change[] {
  const changes: Change[] = [];
  let inChanges = true;
  for (const raw of generated.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^#{1,6}\s+New Contributors/i.test(line)) { inChanges = false; continue; }
    if (/^#{1,6}\s/.test(line)) { inChanges = true; continue; }
    const m = /^[*-]\s+(.*\S)\s+by\s+@(\S+)\s+in\s+(\S+)$/.exec(line);
    if (!inChanges || !m) continue;
    const number = /\/pull\/(\d+)\b/.exec(m[3]);
    changes.push({ title: m[1], login: m[2], number: number ? Number(number[1]) : null, url: m[3] });
  }
  return changes;
}

/** People who authored a change: one each, bots left out. `authors` is GitHub's answer per PR number. */
export function countContributors(changes: Change[], authors: ReadonlyMap<number, Author> = new Map()): number {
  const people = new Set<string>();
  for (const change of changes) {
    const author = change.number === null ? undefined : authors.get(change.number);
    const login = author?.login ?? change.login;
    if (author?.bot || looksLikeBot(login) || looksLikeBot(change.login)) continue;
    people.add(login.toLowerCase());
  }
  return people.size;
}

/**
 * The highlights file: one `- **Label.** One sentence.` bullet each, at most seven. A bullet can end with
 * the PRs it covers, `(#12, #14)`; they're left out of the notes and those PRs out of "Plus N more".
 * Anything that isn't a bullet (a title, a comment) is ignored.
 */
export function readHighlights(text: string, options: { required?: boolean } = {}): Highlight[] {
  const highlights: Highlight[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!/^[-*]\s+/.test(line)) continue;
    let body = line.replace(/^[-*]\s+/, "");
    const refs = /\s*\(((?:#\d+(?:,\s*)?)+)\)\.?$/.exec(body);
    const prs = refs ? [...refs[1].matchAll(/#(\d+)/g)].map((m) => Number(m[1])) : [];
    if (refs) body = body.slice(0, refs.index).trimEnd();
    const m = /^\*\*(.+?)\*\*\s*(.*)$/.exec(body);
    if (!m) throw new Error(`A highlight needs a bold label: "- **Label.** One sentence." Got: ${line}`);
    const label = m[1].trim().replace(/\.$/, ""), detail = m[2].trim();
    if (!label || !detail) throw new Error(`A highlight needs a label and a sentence: ${line}`);
    highlights.push({ label, detail, text: body, prs });
  }
  if (options.required && highlights.length === 0) {
    throw new Error(`Highlights file must contain 1 to ${MAX_HIGHLIGHTS} "- **Label.** One sentence." bullets.`);
  }
  if (highlights.length > MAX_HIGHLIGHTS) throw new Error(`Up to ${MAX_HIGHLIGHTS} highlights, like T3 Code; the file has ${highlights.length}.`);
  return highlights;
}

/** Reads and validates a highlights file on disk. Throws a clear error when missing or invalid. */
export function readHighlightsFile(filePath: string, options: { required?: boolean } = {}): Highlight[] {
  if (!existsSync(filePath)) {
    throw new Error(`Missing release highlights file: ${filePath}. Add 1 to ${MAX_HIGHLIGHTS} "- **Label.** One sentence." bullets (see docs/self-hosting.md).`);
  }
  return readHighlights(readFileSync(filePath, "utf8"), options);
}

/**
 * "### Plus N more …" for the changes no highlight covers. Highlights that name their PRs cover those;
 * otherwise each highlight counts as one change. The kind follows T3 Code's wording when every
 * remaining title is a conventional `fix:` or `perf:`, and is "changes" otherwise.
 */
export function formatFooter(changes: Change[], highlights: Highlight[]): string | null {
  const named = new Set(highlights.flatMap((h) => h.prs));
  const remaining = named.size ? changes.filter((c) => c.number === null || !named.has(c.number)) : changes.slice(Math.min(highlights.length, changes.length));
  const unnamed = named.size ? highlights.filter((h) => !h.prs.length).length : 0;
  const count = Math.max(0, remaining.length - unnamed);
  if (!count) return null;
  const kinds = new Set(remaining.map((c) => /^(fix|perf)(?:\([^)]*\))?!?:/i.exec(c.title)?.[1]?.toLowerCase() ?? "other"));
  let kind = count === 1 ? "change" : "changes";
  if (!kinds.has("other")) {
    if (kinds.has("fix") && kinds.has("perf")) kind = "bug fixes and performance improvements";
    else if (kinds.has("fix")) kind = count === 1 ? "bug fix" : "bug fixes";
    else kind = count === 1 ? "performance improvement" : "performance improvements";
  }
  return highlights.length ? `### Plus ${count} more ${kind}.` : `**${count} ${kind}.**`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
export const formatHeader = (version: string, changes: number, contributors: number) =>
  `**v${version.replace(/^v/, "")}** · ${plural(changes, "change")} from ${plural(contributors, "contributor")}`;

/** The whole release body. */
export function buildReleaseNotes({ version, generated, highlights = [], authors = new Map() }: { version: string; generated: string; highlights?: Highlight[]; authors?: ReadonlyMap<number, Author> }): string {
  const changes = readChanges(generated);
  const header = formatHeader(version, changes.length, countContributors(changes, authors));
  // As written: rebuilding `**Label.**` mangles a bold span that ends in a comma or stops mid-sentence.
  const bullets = highlights.map((h) => `- ${h.text}`).join("\n");
  const footer = formatFooter(changes, highlights);
  const folded = `<details>\n<summary>Full changelog</summary>\n\n${generated.trim()}\n\n</details>\n`;
  return [header, bullets, footer, folded].filter(Boolean).join("\n\n");
}

type Gh = (args: string[]) => string;
const gh: Gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

function parseStableTag(tag: string): [number, number, number] | null {
  const m = STABLE_TAG.exec(tag.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareStableTags(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Finds the highest published non-draft stable release tag strictly older than `tag`, or null if none exists. */
export function findPreviousStableTag({ repo, tag, run = gh }: { repo: string; tag: string; run?: Gh }): string | null {
  const current = parseStableTag(tag);
  const raw = run(["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]);
  const pages: unknown = JSON.parse(raw);
  const releases = (Array.isArray(pages) ? pages.flat() : []) as Array<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown }>;
  const candidates: Array<{ tag: string; parts: [number, number, number] }> = [];
  for (const r of releases) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== "string") continue;
    if (r.tag_name === tag) continue;
    const parts = parseStableTag(r.tag_name);
    if (!parts) continue;
    if (current && compareStableTags(parts, current) >= 0) continue;
    candidates.push({ tag: r.tag_name, parts });
  }
  candidates.sort((a, b) => compareStableTags(b.parts, a.parts));
  return candidates[0]?.tag ?? null;
}

/** GitHub's generated notes between two tags, the same text `gh release create --generate-notes` writes. */
export function generatedNotes({ repo, tag, previousTag, target, run = gh }: { repo: string; tag: string; previousTag?: string | null; target?: string; run?: Gh }): string {
  const args = [
    "api",
    `repos/${repo}/releases/generate-notes`,
    "-f",
    `tag_name=${tag}`,
    ...(previousTag ? ["-f", `previous_tag_name=${previousTag}`] : []),
    ...(target ? ["-f", `target_commitish=${target}`] : []),
    "--jq",
    ".body",
  ];
  return run(args);
}

/** Each PR's author, asked 50 PRs at a time, so a bot account says it's one. */
export function pullRequestAuthors({ repo, numbers, run = gh }: { repo: string; numbers: number[]; run?: Gh }): Map<number, Author> {
  const [owner, name] = repo.split("/");
  const authors = new Map<number, Author>();
  const unique = [...new Set(numbers)];
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    const fields = batch.map((n) => `pr${n}: pullRequest(number: ${n}) { author { __typename login } }`).join(" ");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const reply = JSON.parse(run(["api", "graphql", "-f", `query=${query}`, "-F", `owner=${owner}`, "-F", `name=${name}`]));
    for (const n of batch) {
      const author = reply?.data?.repository?.[`pr${n}`]?.author;
      if (author?.login) authors.set(n, { login: author.login, bot: author.__typename === "Bot" });
    }
  }
  return authors;
}

function usage(message?: string): never {
  if (message) console.error(message);
  console.error("Usage:\n  node scripts/release-notes.mts <previous tag> <new tag> [--highlights highlights.md] [--require-highlights] [--target <ref>] [--repo owner/name] [--out notes.md]\n  node scripts/release-notes.mts <new tag> --auto-previous [--highlights highlights.md] [--require-highlights] [--target <ref>] [--repo owner/name] [--out notes.md]\n  node scripts/release-notes.mts --check-highlights <highlights.md>");
  process.exit(2);
}

export function main(argv: string[], run: Gh = gh): string {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const boolFlags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (["require-highlights", "auto-previous"].includes(key)) {
        boolFlags.add(key);
        continue;
      }
      if (!["highlights", "check-highlights", "target", "repo", "out"].includes(key) || argv[i + 1] === undefined) usage(`Unknown or incomplete option: ${arg}`);
      flags[key] = argv[++i];
    } else positional.push(arg);
  }
  if (flags["check-highlights"]) {
    if (positional.length > 0) usage("--check-highlights does not accept positional tag arguments.");
    const checked = readHighlightsFile(flags["check-highlights"], { required: true });
    const summary = `Validated ${checked.length} release ${checked.length === 1 ? "highlight" : "highlights"} in ${flags["check-highlights"]}.\n`;
    process.stdout.write(summary);
    return summary;
  }
  const autoPrevious = boolFlags.has("auto-previous");
  const requireHighlights = boolFlags.has("require-highlights");
  if (autoPrevious ? positional.length !== 1 : positional.length !== 2) usage();
  const repo = flags.repo ?? DEFAULT_REPO;
  const tag = autoPrevious ? positional[0] : positional[1];
  const previousTag = autoPrevious ? findPreviousStableTag({ repo, tag, run }) : positional[0];
  if (requireHighlights && !flags.highlights) {
    throw new Error("--require-highlights requires --highlights <file>.");
  }
  const highlights = flags.highlights ? readHighlightsFile(flags.highlights, { required: requireHighlights }) : [];
  const generated = generatedNotes({ repo, tag, previousTag, target: flags.target, run });
  const changes = readChanges(generated);
  const authors = pullRequestAuthors({ repo, numbers: changes.flatMap((c) => c.number ?? []), run });
  const body = buildReleaseNotes({ version: tag, generated, highlights, authors });
  if (flags.out) {
    // Write next to it, then rename: `gh release edit --notes-file` never reads half a file.
    writeFileSync(`${flags.out}.tmp`, body);
    renameSync(`${flags.out}.tmp`, flags.out);
  } else process.stdout.write(body);
  return body;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exit(1); }
}
