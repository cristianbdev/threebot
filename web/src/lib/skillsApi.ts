import { isRecord, providerRecords } from "./providerData";
import { workspaceClient } from "./workspaceTransport";
export type ProviderSkill = { key: string; instanceId: string; provider: string; name: string; title: string; description: string; enabled: boolean; invocable: boolean; scope: string; cwd: string | null };
/** Use only an exact workspace snapshot when present; never another Bot's snapshot. */
export function parseSkills(value: unknown, cwd: string | null): ProviderSkill[] {
  return providerRecords(value).flatMap((provider) => {
    if (typeof provider.instanceId !== "string" || typeof provider.displayName !== "string") return [];
    const instanceId = provider.instanceId;
    const providerName = provider.displayName;
    const snapshot = cwd && Array.isArray(provider.workspaceSnapshots) ? provider.workspaceSnapshots.find((snapshot) => isRecord(snapshot) && snapshot.cwd === cwd) : null;
    const skills = isRecord(snapshot) ? snapshot.skills : provider.skills;
    if (!Array.isArray(skills)) return [];
    return skills.flatMap((skill): ProviderSkill[] => {
      if (!isRecord(skill) || typeof skill.name !== "string" || typeof skill.enabled !== "boolean") return [];
      return [{ key: `${instanceId}:${skill.name}`, instanceId, provider: providerName, name: skill.name, title: typeof skill.displayName === "string" ? skill.displayName : skill.name, description: typeof skill.description === "string" ? skill.description : typeof skill.shortDescription === "string" ? skill.shortDescription : "", enabled: skill.enabled, invocable: skill.userInvocable !== false, scope: typeof skill.scope === "string" ? skill.scope : "Provider", cwd: isRecord(snapshot) ? cwd : null }];
    });
  });
}

/** Refreshes discovery only; model rediscovery is explicitly disabled. */
export async function refreshWorkspaceSkills(instanceId: string, cwd: string, threadId: string | null = null) {
  return workspaceClient(threadId).call<unknown>("server.refreshProviders", { instanceId, cwd, refreshModels: false, workspaceSnapshotsOnDemand: true });
}

/** The folders a harness reads skills from. A Bot's provider never reads the other harnesses' folders. */
export type SkillFolder = ".agents/skills" | ".claude/skills" | ".codex/skills" | ".pi/skills";
export const SKILL_FOLDERS: readonly SkillFolder[] = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/skills"];
export type BotSkill = { name: string; title: string; description: string; folder: SkillFolder; path: string };

/** What one canonical skill's copy in one harness folder looks like, as the gateway last read it. */
export type SkillSyncStatus = "synced" | "pending" | "unmanaged" | "modified" | "git-tracked" | "symlink";
export type SkillTargetState = { root: SkillFolder; destination: string; status: SkillSyncStatus };
/** A skill in the Bot's own `.bot/skills/`, which the gateway copies into the harness folders. */
export type CanonicalSkill = { slug: string; title: string; description: string; targets: SkillTargetState[] };
export type SkillSyncSummary = { written: number; unchanged: number; deleted: number; conflicts: number };
/** What came back from sharing one harness skill: the canonical skill and where its copies stand. */
export type SharedSkill = { slug: string; sourceFolder: SkillFolder; targets: SkillTargetState[] };
/** What one Bot's workspace holds. `available: false` says why nothing was read; never that there are none. */
export type BotSkills = { available: boolean; reason?: "remote" | "unsupported"; skills: BotSkill[]; incomplete: boolean; canonical: CanonicalSkill[]; manifestError: boolean };
export type BotSkillsResult = BotSkills & { summary?: SkillSyncSummary; adopted?: SharedSkill };

export type SkillHarness = { id: "claude" | "codex" | "pi" | "antigravity" | "unknown"; name: string };
const HARNESSES: Record<Exclude<SkillHarness["id"], "unknown">, { name: string; folders: SkillFolder[]; unknown: SkillFolder[] }> = {
  claude: { name: "Claude", folders: [".claude/skills"], unknown: [] },
  codex: { name: "Codex", folders: [".agents/skills", ".codex/skills"], unknown: [] },
  pi: { name: "Pi", folders: [".agents/skills", ".pi/skills"], unknown: [] },
  // Antigravity is known to read .agents/skills; the rest is not observed, so it is not claimed either way.
  antigravity: { name: "Antigravity", folders: [".agents/skills"], unknown: [".claude/skills", ".codex/skills", ".pi/skills"] },
};
const HARNESS_IDS: Record<string, Exclude<SkillHarness["id"], "unknown">> = { claudeagent: "claude", claude: "claude", codex: "codex", pi: "pi", antigravity: "antigravity" };

export const UNKNOWN_HARNESS: SkillHarness = { id: "unknown", name: "This provider" };

/** Which harness the Bot's own model comes from, checking the provider's driver for custom instance ids. */
export function skillHarness(
  model: { instanceId?: unknown; driverKind?: unknown; driver?: unknown } | null | undefined,
  providers: readonly { instanceId: string; driver?: unknown; driverKind?: unknown }[] = [],
): SkillHarness {
  const provider = typeof model?.instanceId === "string"
    ? providers.find((entry) => entry.instanceId === model.instanceId)
    : undefined;
  for (const value of [provider?.driver, provider?.driverKind, model?.driver, model?.driverKind, model?.instanceId]) {
    if (typeof value !== "string") continue;
    const id = HARNESS_IDS[value.trim().toLowerCase()];
    if (id) return { id, name: HARNESSES[id].name };
  }
  return UNKNOWN_HARNESS;
}

export type FolderCompatibility = "discovered" | "unknown" | "mismatch";
/** Whether the Bot's own harness reads a folder: known, known-not-to, or not something to claim. */
export function folderCompatibility(harness: SkillHarness, folder: SkillFolder): FolderCompatibility {
  if (harness.id === "unknown") return "unknown";
  const { folders, unknown } = HARNESSES[harness.id];
  if (folders.includes(folder)) return "discovered";
  return unknown.includes(folder) ? "unknown" : "mismatch";
}

const describeSkill = (value: unknown): BotSkill | null => {
  if (!isRecord(value)) return null;
  const { name, title, description, folder, path: file } = value;
  if (typeof name !== "string" || !name || typeof folder !== "string" || typeof file !== "string") return null;
  if (!SKILL_FOLDERS.includes(folder as SkillFolder)) return null;
  return { name, title: typeof title === "string" && title ? title : name, description: typeof description === "string" ? description : "", folder: folder as SkillFolder, path: file };
};

const TARGET_STATUSES: readonly SkillSyncStatus[] = ["synced", "pending", "unmanaged", "modified", "git-tracked", "symlink"];

const describeTarget = (value: unknown): SkillTargetState | null => {
  if (!isRecord(value)) return null;
  const { root, destination, status } = value;
  if (typeof root !== "string" || !SKILL_FOLDERS.includes(root as SkillFolder)) return null;
  if (typeof destination !== "string" || !destination) return null;
  if (typeof status !== "string" || !TARGET_STATUSES.includes(status as SkillSyncStatus)) return null;
  return { root: root as SkillFolder, destination, status: status as SkillSyncStatus };
};

const describeCanonical = (value: unknown): CanonicalSkill | null => {
  if (!isRecord(value) || typeof value.slug !== "string" || !value.slug) return null;
  return {
    slug: value.slug,
    title: typeof value.title === "string" && value.title ? value.title : value.slug,
    description: typeof value.description === "string" ? value.description : "",
    targets: Array.isArray(value.targets) ? value.targets.flatMap((target) => describeTarget(target) ?? []) : [],
  };
};

/** One answer from the skills routes, whether it was a read or a write. */
function parseBotSkills(value: unknown): BotSkills {
  if (!isRecord(value) || typeof value.available !== "boolean") throw new Error("Couldn't check this Bot's workspace.");
  if (!value.available) return { available: false, reason: value.reason === "remote" ? "remote" : "unsupported", skills: [], incomplete: false, canonical: [], manifestError: false };
  return {
    available: true,
    skills: Array.isArray(value.skills) ? value.skills.flatMap((entry) => describeSkill(entry) ?? []) : [],
    incomplete: value.incomplete === true,
    canonical: Array.isArray(value.canonical) ? value.canonical.flatMap((entry) => describeCanonical(entry) ?? []) : [],
    manifestError: value.manifestError === true,
  };
}

/** The skills in this Bot's own workspace. A gateway from before this route answers 404. */
export async function readBotSkills(slug: string, signal?: AbortSignal): Promise<BotSkills> {
  const response = await fetch(`/api/bots/${encodeURIComponent(slug)}/skills`, { signal, cache: "no-store", headers: { accept: "application/json" } });
  if (response.status === 404) return { available: false, reason: "unsupported", skills: [], incomplete: false, canonical: [], manifestError: false };
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error("Couldn't check this Bot's workspace.");
  return parseBotSkills(value);
}

const describeShared = (value: unknown): SharedSkill | undefined => {
  if (!isRecord(value) || typeof value.slug !== "string" || typeof value.sourceFolder !== "string") return undefined;
  if (!SKILL_FOLDERS.includes(value.sourceFolder as SkillFolder)) return undefined;
  return { slug: value.slug, sourceFolder: value.sourceFolder as SkillFolder, targets: Array.isArray(value.targets) ? value.targets.flatMap((target) => describeTarget(target) ?? []) : [] };
};

/** One explicit write against a Bot's skills; the whole state comes back, so the page never guesses. */
async function writeBotSkills(path: string, body: unknown, signal?: AbortSignal): Promise<BotSkillsResult> {
  const response = await fetch(path, {
    method: "POST",
    signal,
    cache: "no-store",
    headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : "Couldn't update this Bot's skills.");
  return {
    ...parseBotSkills(value),
    summary: isRecord(value) && isRecord(value.summary) ? (value.summary as SkillSyncSummary) : undefined,
    adopted: isRecord(value) ? describeShared(value.adopted) : undefined,
  };
}

/** Copies the Bot's canonical skills into the harness folders, and removes the copies it still owns. */
export async function requestSkillsSync(slug: string, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(slug)}/skills/sync`, undefined, signal);
}

/** Copies one harness skill into the Bot's canonical folder, so every harness reads it. */
export async function shareBotSkill(slug: string, skill: { sourceFolder: SkillFolder; slug: string }, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(slug)}/skills/adopt`, { sourceFolder: skill.sourceFolder, slug: skill.slug }, signal);
}

/**
 * Whether a provider reports an exact snapshot for this workspace, even one holding no skills: without
 * it, a list of skills cannot be told apart into what this workspace has and what the provider has everywhere.
 */
export function hasWorkspaceSnapshot(value: unknown, cwd: string | null, instanceId: string | null = null): boolean {
  if (!cwd) return false;
  return providerRecords(value).some((provider) => (!instanceId || provider.instanceId === instanceId)
    && Array.isArray(provider.workspaceSnapshots)
    && provider.workspaceSnapshots.some((snapshot) => isRecord(snapshot) && snapshot.cwd === cwd));
}

/** Where a reported skill lives: in the workspace this Bot shares, or for the provider everywhere. */
export type SkillScopeGroup = "workspace" | "global" | "unknown";
const WORKSPACE_SCOPE = /^(?:workspace|project|repo|repository)(?:$|-)/;
const GLOBAL_SCOPE = /^(?:global|user|system|plugin|plugins|machine|personal)(?:$|-)/;

/** The two scope families a provider may name, or `unknown` when it says something this view can't place. */
export function skillScopeGroup(scope: string): SkillScopeGroup {
  const normalized = scope.trim().toLowerCase().replaceAll(/[\s_]+/g, "-");
  if (WORKSPACE_SCOPE.test(normalized)) return "workspace";
  if (GLOBAL_SCOPE.test(normalized)) return "global";
  return "unknown";
}
