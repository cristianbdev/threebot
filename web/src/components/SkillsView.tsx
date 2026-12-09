import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { copyText } from "../lib/t3";
import { watchProviderData } from "../lib/providerData";
import { folderCompatibility, hasWorkspaceSnapshot, parseSkills, readBotSkills, refreshWorkspaceSkills, requestSkillsSync, shareBotSkill, skillHarness, skillScopeGroup, type BotSkill, type BotSkills, type CanonicalSkill, type ProviderSkill, type SkillHarness, type SkillTargetState } from "../lib/skillsApi";
import { botMainThreadKey, botProject, toast, useApp } from "../store";
import { Pill, Spinner } from "./ui";
import type { Bot } from "../lib/types";

const PROVIDER_ERROR = "Couldn't load provider skills. Workspace skills are still shown.";
const WORKSPACE_ERROR = "Couldn't check this Bot's workspace. Provider skills are still shown.";
const REMOTE_NOTE = "This Bot's workspace can't be checked from this device. Provider-reported skills are shown when available.";
const INCOMPLETE_NOTE = "Some skill folders couldn't be checked. This list may be incomplete.";
const NO_PROVIDER_NOTE = "No provider is selected for this Bot. Workspace skills are shown when available.";
const NO_MODEL_NOTICE = "Pick a model for this Bot to refresh its provider skills.";
const NO_MODEL_SHARE = "Pick a model to refresh provider skills.";
/** Both copies are right, so there is nothing to explain and nothing to do. */
const BOTH_FOLDERS = "Available in both skill folders.";
const MANIFEST_PAUSED = "Sync paused until the skill manifest is fixed.";
const MANIFEST_NOTE = "Threebot can't read this Bot's skill manifest, so it won't change the copies in the skill folders. Fix or remove .bot/skills/.manifest.json.";
const SYNC_FAILED = "Couldn't sync this Bot's skills.";
const SHARE_FAILED = "Couldn't share this skill.";

/** One line per folder that is not up to date, in the words the folder itself explains. */
function targetNote(target: SkillTargetState): string {
  switch (target.status) {
    case "unmanaged": return `${target.destination} already contains a skill that Threebot doesn’t manage. It was left unchanged.`;
    case "modified": return `The copy in ${target.destination} was changed manually. It was left unchanged.`;
    case "git-tracked": return `${target.destination} is tracked by Git. It was left unchanged.`;
    case "symlink": return `${target.destination} is a symbolic link. It was left unchanged.`;
    case "pending": return `${target.destination} isn't up to date yet.`;
    default: return "";
  }
}

/** Why a skill found on disk is not in the provider's own list. One sentence, no controls. */
function sourceNote(skill: BotSkill, harness: SkillHarness) {
  const compatibility = folderCompatibility(harness, skill.folder);
  if (compatibility === "mismatch") return `In ${skill.folder} · ${harness.name} doesn't discover skills from this folder.`;
  if (compatibility === "unknown") return `In ${skill.folder} · Availability for this provider is unknown.`;
  return `In ${skill.folder} · Not reported by the current provider.`;
}

/**
 * The one folder a row's skill is in, named, so two folders holding the same name are told apart; a folder
 * this provider doesn't read says so, because sharing is what makes the skill available there.
 */
function shareNote(skill: BotSkill, harness: SkillHarness) {
  if (folderCompatibility(harness, skill.folder) === "mismatch") return `In ${skill.folder} · ${harness.name} doesn't discover skills from this folder. Share it to make it available in both skill folders.`;
  return `In ${skill.folder} · Not shared with the other skill folders yet.`;
}

const skillKey = (skill: BotSkill) => `${skill.folder}/${skill.name}`;

/** A skill the provider reported: the only rows that can copy a command. */
function ReportedRows({ skills }: { skills: ProviderSkill[] }) {
  return <ul className="skills-list">{skills.map((skill) => <li className="skill-row" key={skill.key}>
    <div>
      <strong>{skill.title}</strong>
      <small>{skill.provider} · {skill.scope}</small>
      {skill.description && <p>{skill.description}</p>}
    </div>
    <Pill variant="soft" className="max-sm:min-h-11 shrink-0"
      aria-label={skill.enabled && skill.invocable ? `Copy command for ${skill.title}` : undefined}
      disabled={!skill.enabled || !skill.invocable}
      onClick={() => void copyText(`/${skill.name}`).then(() => toast("Skill command copied")).catch(() => toast("Couldn't copy skill command"))}>{!skill.enabled ? "Disabled" : !skill.invocable ? "Agent only" : "Copy command"}</Pill>
  </li>)}</ul>;
}

export type ShareOffer = {
  /** Whether this Bot's folder can be written from here: a local Bot without a manifest Threebot can't read. */
  enabled: boolean;
  shareable: (skill: BotSkill) => boolean;
  busyKey: string | null;
  /** Another write (a retry) is running: this one waits instead of being silently ignored. */
  blocked: boolean;
  failure: { key: string; message: string } | null;
  onShare: (skill: BotSkill) => void;
};

/** A skill only this Bot's folder holds: it can say where it is and, when it may, offer to share it. */
function FoundRows({ skills, harness, share }: { skills: BotSkill[]; harness: SkillHarness; share?: ShareOffer }) {
  return <ul className="skills-list">{skills.map((skill) => {
    const key = skillKey(skill);
    const canShare = Boolean(share?.enabled) && Boolean(share?.shareable(skill));
    const busy = canShare && share?.busyKey === key;
    return <li className="skill-row" key={key}>
      <div>
        <strong>{skill.title}</strong>
        {skill.description && <p>{skill.description}</p>}
        <small className="skills-source">{canShare ? shareNote(skill, harness) : sourceNote(skill, harness)}</small>
        {share?.failure?.key === key && <small role="alert" className="skills-row-error">{share.failure.message}</small>}
      </div>
      {canShare && <div className="skill-actions max-sm:ml-0 max-sm:w-full">
        <Pill variant="soft" className="max-sm:min-h-11 max-sm:w-full" aria-label={`Share ${skill.title} from ${skill.folder} across harnesses`} disabled={busy || Boolean(share?.busyKey) || Boolean(share?.blocked)} onClick={() => share?.onShare(skill)}>
          {busy ? `Sharing ${skill.title}…` : "Share across harnesses"}
        </Pill>
      </div>}
    </li>;
  })}</ul>;
}

/** The Bot's own skills: one row each, honest about the copies in the harness folders. */
function BotSkillRows({ skills, manifestError, busy: busySlug, blocked, failure, onRetry }: {
  skills: CanonicalSkill[];
  manifestError: boolean;
  busy: string | null;
  /** A share is running: it and a retry both write this Bot's skills, so they take turns. */
  blocked: boolean;
  failure: { key: string; message: string } | null;
  onRetry: (skill: CanonicalSkill) => void;
}) {
  return <ul className="skills-list">{skills.map((skill) => {
    const behind = skill.targets.filter((target) => target.status !== "synced");
    const pending = behind.some((target) => target.status === "pending");
    const settled = skill.targets.length > 0 && behind.length === 0;
    const busy = busySlug === skill.slug;
    return <li className="skill-row" key={skill.slug}>
      <div>
        <strong>{skill.title}</strong>
        {skill.description && <p>{skill.description}</p>}
        <small className="skills-source">
          {manifestError
            ? MANIFEST_PAUSED
            : settled
              ? BOTH_FOLDERS
              : behind.map((target) => <span key={target.root} className="skills-destination [overflow-wrap:anywhere]">{targetNote(target)}</span>)}
        </small>
        {failure?.key === skill.slug && <small role="alert" className="skills-row-error">{failure.message}</small>}
      </div>
      {/* Only a folder that is behind (with a readable manifest) has anything to retry; the rest is a statement. */}
      {pending && !manifestError && <div className="skill-actions max-sm:ml-0 max-sm:w-full">
        <Pill variant="soft" className="max-sm:min-h-11 max-sm:w-full" aria-label={`Retry sync for ${skill.title}`} disabled={Boolean(busySlug) || blocked} onClick={() => onRetry(skill)}>
          {busy ? <Spinner /> : null}Retry sync
        </Pill>
      </div>}
    </li>;
  })}</ul>;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <section className="skills-section">
    <h3>{title}</h3>
    {note && <p className="skills-note">{note}</p>}
    {children}
  </section>;
}

export type SkillsViewProps =
  | { mode: "bot"; bot: Bot; onBack?: () => void; headingRef?: RefObject<HTMLHeadingElement | null> }
  | { mode: "overview"; initialQuery?: string };

/**
 * The skills a provider reports, plus what a Bot's own workspace holds on disk. Each source reads,
 * fails and retries on its own, and nothing is fetched until this view is mounted: opening a Bot's
 * Details costs nothing until its Skills page is opened.
 *
 * `Refresh skills` only reads. Copying a canonical skill into the harness folders, or one harness
 * skill into the canonical folder, are two explicit actions with their own buttons.
 */
export function SkillsView(props: SkillsViewProps) {
  const bot = props.mode === "bot" ? props.bot : null;
  const providers = useApp((s) => s.providers);
  const mainThreadKey = bot ? botMainThreadKey(bot) : null;
  const envKey = bot ? (bot.activeEnvironmentId ?? bot.environmentId ?? "") : "";
  // The model the Bot actually answers with, not the one stored on it.
  const threadModel = useApp((s) => (mainThreadKey ? s.threads[mainThreadKey]?.modelSelection : undefined) ?? (bot?.mainThreadId ? s.threads[bot.mainThreadId]?.modelSelection : undefined));
  const projectModel = useApp((s) => (bot ? botProject(bot, s)?.defaultModelSelection : undefined));
  const [query, setQuery] = useState(props.mode === "overview" ? props.initialQuery ?? "" : "");
  const [skills, setSkills] = useState<ProviderSkill[] | null>(null);
  const [snapshot, setSnapshot] = useState(false);
  const [local, setLocal] = useState<BotSkills | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [providerAttempt, setProviderAttempt] = useState(0);
  const [workspaceAttempt, setWorkspaceAttempt] = useState(0);
  /** What the last explicit action did; it outranks the counter until the next action or Bot. */
  const [announcement, setAnnouncement] = useState("");
  const [hint, setHint] = useState("");
  const [syncing, setSyncing] = useState<{ key: string } | null>(null);
  const [sharing, setSharing] = useState<{ key: string } | null>(null);
  const [rowFailure, setRowFailure] = useState<{ key: string; message: string } | null>(null);
  // A refresh or a write that started for one Bot must never land in the next Bot's view. `botRevision` moves
  // only when the Bot itself changes, or when the view goes away; each action also carries a token of its own, so
  // two actions in flight can never leave one another's busy state behind.
  const botRevision = useRef(0);
  const refreshOp = useRef(0);
  const syncOp = useRef(0);
  const shareOp = useRef(0);
  const effectiveModel = bot ? threadModel ?? projectModel ?? bot.model ?? null : null;
  const harness = skillHarness(effectiveModel, providers);
  const botKey = bot ? [bot.slug, bot.workspaceRoot ?? "", envKey, mainThreadKey ?? "", effectiveModel?.instanceId ?? "", effectiveModel?.model ?? ""].join("\u0000") : "";

  useEffect(() => {
    setSkills(null);
    setSnapshot(false);
    setProviderError("");
    setRefreshing(false);
    setHint("");
    setAnnouncement("");
    setSyncing(null);
    setSharing(null);
    setRowFailure(null);
    const cwd = bot?.workspaceRoot ?? null;
    const instanceId = effectiveModel?.instanceId ?? null;
    const stop = watchProviderData((value) => {
      try {
        setSkills(parseSkills(value, cwd));
        setSnapshot(hasWorkspaceSnapshot(value, cwd, instanceId));
        setProviderError("");
      } catch { setProviderError(PROVIDER_ERROR); }
    }, () => setProviderError(PROVIDER_ERROR), mainThreadKey);
    return stop;
  }, [botKey, providerAttempt]);

  // Leaving this Bot drops everything it started: a different Bot's view never inherits an answer, a busy
  // button or a decision made for the Bot before it.
  useEffect(() => () => {
    botRevision.current++;
    refreshOp.current++;
    syncOp.current++;
    shareOp.current++;
  }, [botKey]);

  useEffect(() => {
    setLocal(null);
    setWorkspaceError("");
    const slug = bot?.slug;
    if (!slug) return;
    // Aborting on switch drops the old Bot's answer; the response is never shown for another Bot.
    const controller = new AbortController();
    void readBotSkills(slug, controller.signal).then((result) => {
      if (!controller.signal.aborted) setLocal(result);
    }, () => {
      if (!controller.signal.aborted) setWorkspaceError(WORKSPACE_ERROR);
    });
    return () => controller.abort();
  }, [botKey, workspaceAttempt]);

  const reported = skills ?? [];
  const currentInstance = effectiveModel?.instanceId ?? null;
  // Only the Bot's own provider can confirm a skill; another provider's list is about another Bot.
  const visible = bot ? (currentInstance ? reported.filter((skill) => skill.instanceId === currentInstance) : []) : reported;
  const providerName = providers.find((provider) => provider.instanceId === currentInstance)?.displayName ?? visible[0]?.provider ?? harness.name;
  const found = local?.available ? local.skills : [];
  const canonical = local?.available ? local.canonical : [];
  const manifestError = local?.available === true && local.manifestError;
  const reportedNames = new Set(visible.flatMap((skill) => [skill.name, skill.title]));
  // A skill already shared with the Bot's own folder is shown once in Bot skills (with every projection target's
  // status); one that isn't may still be shared, even when the provider already reports it.
  const canonicalSlugs = new Set(canonical.map((skill) => skill.slug));
  const coveredTargets = new Set(canonical.flatMap((skill) => skill.targets.map((target) => `${target.root}/${skill.slug}`)));
  const shareable = (skill: BotSkill) => !canonicalSlugs.has(skill.name);
  const other = found.filter((skill) => {
    if (coveredTargets.has(skillKey(skill))) return false;
    if (shareable(skill)) return true;
    if (!reportedNames.has(skill.name) && !reportedNames.has(skill.title)) return true;
    // A same-named skill in another harness's folder is not the one the provider reported.
    return harness.id !== "unknown" && folderCompatibility(harness, skill.folder) !== "discovered";
  });

  // Three sections need a snapshot to tell the Bot's workspace from the provider everywhere, and a
  // scope that says which of the two each skill belongs to. Without both, the list is not split.
  const scopes = visible.map((skill) => skillScopeGroup(skill.scope));
  const classified = Boolean(bot) && snapshot && scopes.every((group) => group !== "unknown");
  const forWorkspace = classified ? visible.filter((_, index) => scopes[index] === "workspace") : [];
  const providerWide = classified ? visible.filter((_, index) => scopes[index] === "global") : [];
  const unsplit = classified ? [] : visible;

  const needle = query.trim().toLowerCase();
  const matches = (...parts: (string | null | undefined)[]) => !needle || parts.some((part) => (part ?? "").toLowerCase().includes(needle));
  const shownForWorkspace = forWorkspace.filter((skill) => matches(skill.name, skill.title, skill.description, skill.provider, skill.scope));
  const shownProviderWide = providerWide.filter((skill) => matches(skill.name, skill.title, skill.description, skill.provider, skill.scope));
  const shownUnsplit = unsplit.filter((skill) => matches(skill.name, skill.title, skill.description, skill.provider, skill.scope));
  const shownOther = other.filter((skill) => matches(skill.name, skill.title, skill.description, skill.folder));
  const shownBotSkills = canonical.filter((skill) => matches(skill.slug, skill.title, skill.description));
  const showBotSection = props.mode === "bot" && (canonical.length > 0 || manifestError);
  const total = shownForWorkspace.length + shownProviderWide.length + shownUnsplit.length + shownOther.length + shownBotSkills.length;
  const pending = (!skills && !providerError) || (Boolean(bot?.slug) && !local && !workspaceError);
  // A result the user caused stays announced; otherwise the live region keeps up with the list.
  const status = refreshing ? "Refreshing skills." : pending ? "Loading skills." : `${total} ${total === 1 ? "skill" : "skills"} shown.`;
  const notice = announcement || status;

  const refresh = async () => {
    if (!bot || refreshing) return;
    // The workspace scan always runs again; provider discovery needs the model the Bot answers with.
    setWorkspaceAttempt((count) => count + 1);
    if (!effectiveModel) {
      setHint(NO_MODEL_NOTICE);
      return;
    }
    const startedAt = botRevision.current;
    const op = ++refreshOp.current;
    const current = () => startedAt === botRevision.current && op === refreshOp.current;
    setHint("");
    setAnnouncement("");
    setRefreshing(true);
    try {
      const result = await refreshWorkspaceSkills(effectiveModel.instanceId, bot.workspaceRoot, mainThreadKey);
      if (current()) {
        setSkills(parseSkills(result, bot.workspaceRoot));
        setSnapshot(hasWorkspaceSnapshot(result, bot.workspaceRoot, effectiveModel.instanceId));
        setProviderError("");
      }
    } catch {
      if (current()) setProviderError(PROVIDER_ERROR);
    } finally {
      // Its own token, not the shared one: a share that started meanwhile owns `sharing`, never this flag.
      if (current()) setRefreshing(false);
    }
  };

  /** Asks the provider to look again, without ever claiming it has loaded anything. */
  const refreshProvider = async (current: () => boolean) => {
    if (!bot || !effectiveModel) return;
    try {
      const result = await refreshWorkspaceSkills(effectiveModel.instanceId, bot.workspaceRoot, mainThreadKey);
      if (!current()) return;
      setSkills(parseSkills(result, bot.workspaceRoot));
      setSnapshot(hasWorkspaceSnapshot(result, bot.workspaceRoot, effectiveModel.instanceId));
      setProviderError("");
    } catch {
      if (current()) setProviderError(PROVIDER_ERROR);
    }
  };

  const retrySync = async (skill: CanonicalSkill) => {
    if (!bot || syncing || sharing) return;
    const startedAt = botRevision.current;
    const op = ++syncOp.current;
    const current = () => startedAt === botRevision.current && op === syncOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setSyncing({ key: skill.slug });
    try {
      const result = await requestSkillsSync(bot.slug);
      if (!current()) return;
      setLocal(result);
      const targets = result.canonical.find((entry) => entry.slug === skill.slug)?.targets ?? [];
      setHint("");
      setAnnouncement(targets.length > 0 && targets.every((target) => target.status === "synced")
        ? `${skill.title} is available in both skill folders.`
        : `${skill.title} was synced. Some skill folders were left unchanged; see the details below.`);
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key: skill.slug, message: error instanceof Error && error.message ? error.message : SYNC_FAILED });
    } finally {
      if (current()) setSyncing(null);
    }
  };

  const share = async (skill: BotSkill) => {
    if (!bot || sharing || syncing) return;
    const key = skillKey(skill);
    const startedAt = botRevision.current;
    const op = ++shareOp.current;
    const current = () => startedAt === botRevision.current && op === shareOp.current;
    setRowFailure(null);
    setAnnouncement("");
    setSharing({ key });
    try {
      const result = await shareBotSkill(bot.slug, { sourceFolder: skill.folder, slug: skill.name });
      if (!current()) return;
      setLocal(result);
      const targets = result.adopted?.targets ?? [];
      const settled = targets.length > 0 && targets.every((target) => target.status === "synced");
      setHint("");
      setAnnouncement(settled
        ? `${skill.title} was copied to this Bot’s skills and is available in both skill folders.`
        : `${skill.title} was copied to this Bot’s skills. Some skill folders were left unchanged; see the details below.`);
      // The copy is real either way; only the provider can say it has loaded it.
      if (effectiveModel) await refreshProvider(current);
      else setHint(NO_MODEL_SHARE);
    } catch (error) {
      if (!current()) return;
      setRowFailure({ key, message: error instanceof Error && error.message ? error.message : SHARE_FAILED });
    } finally {
      // Only its own attempt clears this: a refresh that finished meanwhile never touched it.
      if (current()) setSharing(null);
    }
  };

  const shareOffer: ShareOffer | undefined = bot && local?.available === true
    ? { enabled: !manifestError, shareable, busyKey: sharing?.key ?? null, blocked: Boolean(syncing), failure: rowFailure, onShare: (skill) => void share(skill) }
    : undefined;
  const empty = !pending && total === 0;

  return <div className="skills-view">
    {props.mode === "bot" ? <>
      {props.onBack && <button type="button" aria-label="Back to details" className="skills-back min-h-11 items-center gap-1.5 rounded-full pr-3 pl-1.5 text-[13.5px] text-muted hover:text-fg" onClick={props.onBack}><ArrowLeft size={16} /> Back</button>}
      <h2 ref={props.headingRef} tabIndex={-1} className="skills-title">Skills</h2>
      <p className="skills-subtitle">Skills reported for this Bot by its provider, plus skills found in its workspace.</p>
    </> : <p className="skills-subtitle">Skills reported by your providers. Open a Bot's Details to see its workspace skills.</p>}
    <div className="skills-controls">
      <label className="skills-search"><Search size={17} /><input aria-label="Search skills" placeholder="Search skills" autoComplete="off" className="max-sm:min-h-11" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {props.mode === "bot" && <Pill variant="soft" className="max-sm:min-h-11" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? <Spinner /> : null}Refresh skills</Pill>}
    </div>
    {/* Announced without moving the focus: the heading keeps it while the lists change. */}
    <p role="status" aria-live="polite" className="sr-only">{notice}</p>
    {hint && <p className="skills-note">{hint}</p>}
    {/* The two sources fail apart: one message never takes the other list away. */}
    {workspaceError && <p role="alert" className="skills-alert">{workspaceError} <Pill variant="soft" className="max-sm:min-h-11" onClick={() => setWorkspaceAttempt((count) => count + 1)}>Retry</Pill></p>}
    {providerError && <p role="alert" className="skills-alert">{providerError} <Pill variant="soft" className="max-sm:min-h-11" onClick={() => setProviderAttempt((count) => count + 1)}>Retry</Pill></p>}
    {bot && local?.available === false && local.reason === "remote" && <p className="skills-note">{REMOTE_NOTE}</p>}
    {bot && local?.available && local.incomplete && <p className="skills-note">{INCOMPLETE_NOTE}</p>}
    {bot && manifestError && <p role="alert" className="skills-alert">{MANIFEST_NOTE}</p>}
    {bot && !currentInstance && <p className="skills-note">{NO_PROVIDER_NOTE}</p>}
    {props.mode === "overview"
      ? <OverviewSections skills={shownUnsplit} providers={providers} />
      : <>
        {classified ? <>
          {shownForWorkspace.length > 0 && <Section title="Reported for this Bot" note={`Skills reported by ${providerName} for this Bot's workspace.`}><ReportedRows skills={shownForWorkspace} /></Section>}
          {shownOther.length > 0 && <Section title="Other skills in this Bot" note="Found in this Bot's workspace, but not reported above."><FoundRows skills={shownOther} harness={harness} share={shareOffer} /></Section>}
          {shownProviderWide.length > 0 && <Section title="Provider-wide skills" note={`Skills reported by ${providerName} outside this Bot's workspace.`}><ReportedRows skills={shownProviderWide} /></Section>}
        </> : <>
          {shownUnsplit.length > 0 && <Section title="Provider skills" note={`Workspace-specific results aren't available. These skills are reported by ${providerName}.`}><ReportedRows skills={shownUnsplit} /></Section>}
          {shownOther.length > 0 && <Section title="Other skills in this Bot" note="Found in this Bot's workspace, but not reported above."><FoundRows skills={shownOther} harness={harness} share={shareOffer} /></Section>}
        </>}
        {/* Last, because it is where a shared or retried skill's details show up: "see the details below". */}
        {showBotSection && <Section title="Bot skills" note="These skills belong to the Bot itself, and every harness reads a copy of them.">
          {shownBotSkills.length > 0
            ? <BotSkillRows skills={shownBotSkills} manifestError={manifestError} busy={syncing?.key ?? null} blocked={Boolean(sharing)} failure={rowFailure} onRetry={(skill) => void retrySync(skill)} />
            : null}
        </Section>}
      </>}
    {pending && total === 0 && <Spinner />}
    {empty && <p className="py-6 text-muted">{needle
      ? "No skills match your search."
      : props.mode === "overview" ? "No skills were reported by your providers." : "No skills were reported or found for this Bot."}</p>}
  </div>;
}

/** Settings → Skills: every provider's own list, and no claim about any Bot's folder. */
function OverviewSections({ skills, providers }: { skills: ProviderSkill[]; providers: readonly { instanceId: string; displayName: string }[] }) {
  const groups: { id: string; name: string; skills: ProviderSkill[] }[] = [];
  for (const skill of skills) {
    const group = groups.find((entry) => entry.id === skill.instanceId);
    if (group) group.skills.push(skill);
    else groups.push({ id: skill.instanceId, name: providers.find((provider) => provider.instanceId === skill.instanceId)?.displayName ?? skill.provider, skills: [skill] });
  }
  return <>{groups.map((group) => <Section key={group.id} title={group.name}><ReportedRows skills={group.skills} /></Section>)}</>;
}
