import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { copyText } from "../lib/t3";
import { watchProviderData } from "../lib/providerData";
import { folderCompatibility, hasWorkspaceSnapshot, parseSkills, readBotSkills, refreshWorkspaceSkills, skillHarness, skillScopeGroup, type BotSkill, type BotSkills, type ProviderSkill, type SkillHarness } from "../lib/skillsApi";
import { botMainThreadKey, botProject, toast, useApp } from "../store";
import { Pill, Spinner } from "./ui";
import type { Bot } from "../lib/types";

const PROVIDER_ERROR = "Couldn't load provider skills. Workspace skills are still shown.";
const WORKSPACE_ERROR = "Couldn't check this Bot's workspace. Provider skills are still shown.";
const REMOTE_NOTE = "This Bot's workspace can't be checked from this device. Provider-reported skills are shown when available.";
const INCOMPLETE_NOTE = "Some skill folders couldn't be checked. This list may be incomplete.";
const NO_PROVIDER_NOTE = "No provider is selected for this Bot. Workspace skills are shown when available.";
const NO_MODEL_NOTICE = "Pick a model for this Bot to refresh its provider skills.";

/** Why a skill found on disk is not in the provider's own list. One sentence, no controls. */
function sourceNote(skill: BotSkill, harness: SkillHarness) {
  const compatibility = folderCompatibility(harness, skill.folder);
  if (compatibility === "mismatch") return `In ${skill.folder} · ${harness.name} doesn't discover skills from this folder.`;
  if (compatibility === "unknown") return `In ${skill.folder} · Availability for this provider is unknown.`;
  return `In ${skill.folder} · Not reported by the current provider.`;
}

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

/** A skill only this Bot's folder holds: it can say where it is, never run it. */
function FoundRows({ skills, harness }: { skills: BotSkill[]; harness: SkillHarness }) {
  return <ul className="skills-list">{skills.map((skill) => <li className="skill-row" key={`${skill.folder}/${skill.name}`}>
    <div>
      <strong>{skill.title}</strong>
      {skill.description && <p>{skill.description}</p>}
      <small className="skills-source">{sourceNote(skill, harness)}</small>
    </div>
  </li>)}</ul>;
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
  const [notice, setNotice] = useState("");
  const [hint, setHint] = useState("");
  // A refresh that started for one Bot must never write into the next Bot's view.
  const revision = useRef(0);
  const effectiveModel = bot ? threadModel ?? projectModel ?? bot.model ?? null : null;
  const harness = skillHarness(effectiveModel, providers);
  const botKey = bot ? [bot.slug, bot.workspaceRoot ?? "", envKey, mainThreadKey ?? "", effectiveModel?.instanceId ?? "", effectiveModel?.model ?? ""].join("\u0000") : "";

  useEffect(() => {
    revision.current++;
    setSkills(null);
    setSnapshot(false);
    setProviderError("");
    setRefreshing(false);
    setHint("");
    const cwd = bot?.workspaceRoot ?? null;
    const instanceId = effectiveModel?.instanceId ?? null;
    const stop = watchProviderData((value) => {
      try {
        setSkills(parseSkills(value, cwd));
        setSnapshot(hasWorkspaceSnapshot(value, cwd, instanceId));
        setProviderError("");
      } catch { setProviderError(PROVIDER_ERROR); }
    }, () => setProviderError(PROVIDER_ERROR), mainThreadKey);
    return () => { revision.current++; stop(); };
  }, [botKey, providerAttempt]);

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
  const reportedNames = new Set(visible.flatMap((skill) => [skill.name, skill.title]));
  const other = found.filter((skill) => {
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
  const total = shownForWorkspace.length + shownProviderWide.length + shownUnsplit.length + shownOther.length;
  const pending = (!skills && !providerError) || (Boolean(bot?.slug) && !local && !workspaceError);

  useEffect(() => {
    if (refreshing) setNotice("Refreshing skills.");
    else if (pending) setNotice("Loading skills.");
    else setNotice(`${total} ${total === 1 ? "skill" : "skills"} shown.`);
  }, [refreshing, pending, total]);

  const refresh = async () => {
    if (!bot || refreshing) return;
    // The workspace scan always runs again; provider discovery needs the model the Bot answers with.
    setWorkspaceAttempt((count) => count + 1);
    if (!effectiveModel) {
      setHint(NO_MODEL_NOTICE);
      return;
    }
    const startedAt = ++revision.current;
    setHint("");
    setRefreshing(true);
    try {
      const result = await refreshWorkspaceSkills(effectiveModel.instanceId, bot.workspaceRoot, mainThreadKey);
      if (startedAt === revision.current) {
        setSkills(parseSkills(result, bot.workspaceRoot));
        setSnapshot(hasWorkspaceSnapshot(result, bot.workspaceRoot, effectiveModel.instanceId));
        setProviderError("");
      }
    } catch {
      if (startedAt === revision.current) setProviderError(PROVIDER_ERROR);
    } finally {
      if (startedAt === revision.current) setRefreshing(false);
    }
  };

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
    {bot && !currentInstance && <p className="skills-note">{NO_PROVIDER_NOTE}</p>}
    {props.mode === "overview"
      ? <OverviewSections skills={shownUnsplit} providers={providers} />
      : classified ? <>
        {shownForWorkspace.length > 0 && <Section title="Reported for this Bot" note={`Skills reported by ${providerName} for this Bot's workspace.`}><ReportedRows skills={shownForWorkspace} /></Section>}
        {shownOther.length > 0 && <Section title="Other skills in this Bot" note="Found in this Bot's workspace, but not reported above."><FoundRows skills={shownOther} harness={harness} /></Section>}
        {shownProviderWide.length > 0 && <Section title="Provider-wide skills" note={`Skills reported by ${providerName} outside this Bot's workspace.`}><ReportedRows skills={shownProviderWide} /></Section>}
      </> : <>
        {shownUnsplit.length > 0 && <Section title="Provider skills" note={`Workspace-specific results aren't available. These skills are reported by ${providerName}.`}><ReportedRows skills={shownUnsplit} /></Section>}
        {shownOther.length > 0 && <Section title="Other skills in this Bot" note="Found in this Bot's workspace, but not reported above."><FoundRows skills={shownOther} harness={harness} /></Section>}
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
