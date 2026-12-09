import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowLeft, ArrowRightLeft, Brain, ChevronsRight, ChevronLeft, ChevronRight, CircleUser, Clock, FileText, Folder, Library as LibraryIcon, Monitor, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { ModelLabel, ModelPicker, modelDisplayName } from "./ModelPicker";
import { CodingWorkRows } from "./MachinesPane";
import { BotExportDialog } from "./BotArchive";
import { BotMcpSection } from "./McpServers";
import { t3 } from "../lib/t3";
import { Avatar, useLegacyValidatorRevision } from "./Avatar";
import { botRole } from "../lib/botRoles";
import { Library } from "./Library";
import { MemoryTab } from "./Memory";
import { InstructionsTab } from "./Instructions";
import { ThreadFamily } from "./ThreadFamily";
import { SideChatList } from "./SideChat";
import { DevServersRow, runningServers, useDevServers } from "./DevServers";
import { AuditTimeline } from "./AuditTimeline";
import { subagentStatus, threadIdentity } from "../lib/threadFamily";
import { AvatarEditorDialog } from "./AvatarEditor";
import { IconButton, Pill, Switch } from "./ui";
import { botMainThreadKey, botStatus, botThreadStatus, openDialog, refreshBots, refreshRoutineAlerts, refreshRoutineRuns, selectThread, setDetailsOpen, toast, updateBot, updateRoutineAlerts, useApp, setBotModel } from "../store";
import { sharedObjects } from "../lib/objectAvatars";
import { useAvatarDrawing } from "./useAvatarDrawing";
import { ComputerScreen, DesktopCard, useBotTabs, useDesktop } from "./Computer";
import type { Bot, ModelSelection, ScheduledTask } from "../lib/types";

import { chatDraft } from "../lib/chatDrafts";
import { formatTokens, readBotUsage, totalIn } from "../lib/usageApi";
import { pushDeviceStatus, type PushDeviceStatus } from "../lib/push";
import "./routines.css";
import { anyAlert, effectiveAlerts, routineOwner, routinePlace, taskForBot } from "../lib/routineAlerts";
import { changeRoutineEnabled, changeRoutineFreshSession, chatModelFrom, clearRoutineProgress, copyWebhookUrl, displayTimezone, isLocalBot, moveRoutineToChat, readRoutineProgress, removeRoutine, routineDate, routineDestination, routineHistory, scheduleText, setRoutineModel, testRoutine, threadMode, type RoutineProgressNote } from "../lib/routines";
import { shellWithCard } from "../lib/t3Cards";
import { RichMarkdown } from "./RichMarkdown";
export { scheduleText } from "../lib/routines";

/**
 * The five sections of the Details panel. At narrow panel widths the inactive tabs show only
 * their icon and the selected one keeps its label, so every destination stays visible and
 * clickable without a hidden carousel (see `.details-tabs` in index.css).
 */
const DETAILS_TABS = [
  { id: "details", label: "Details", icon: CircleUser },
  { id: "instructions", label: "Instructions", icon: FileText },
  { id: "library", label: "Library", icon: LibraryIcon },
  { id: "computer", label: "Computer", icon: Monitor },
  { id: "memory", label: "Memory", icon: Brain },
] as const;

export function Details({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const threads = useApp((s) => s.threads);
  useApp((s) => s.threadData);
  const width = useApp((s) => s.detailsWidth);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId);
  const identity = threadId ? threadIdentity(bot, threadId, threads) : bot;
  // Beta → "Settle Bot threads in T3 Code" settles every quiet Bot, so on the main thread settled just means idle.
  const mainSettledByBeta = useApp((s) => s.settings?.beta?.settleBotThreads === true) && threadId === bot.mainThreadId;
  const [showRoutines, setShowRoutines] = useState(false);
  const tab = useApp((s) => s.detailsTab);
  const [picker, setPicker] = useState(false);
  const [editing, setEditing] = useState<"name" | "label" | null>(null);
  const [draft, setDraft] = useState("");
  const [routine, setRoutine] = useState<string | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const allTasks = useApp((s) => s.tasks);
  const allBots = useApp((s) => s.bots);
  const routineRecords = useApp((s) => s.routineAlerts);
  // A routine in a shared project shows up only where it is owned; an ambiguous one appears in each
  // candidate so it can be linked, never in the chat as somebody's result.
  const tasks = useMemo(() => allTasks.filter((task) => taskForBot(task, bot, Object.values(allBots), routineRecords)), [allTasks, allBots, bot, routineRecords]);
  const openRoutine = tasks.find((t) => t.id === routine);
  useEffect(() => { setRoutine(null); setShowRoutines(false); }, [bot.slug]);
  // Another device may have linked a routine or changed its alerts; Details is the place that acts on them.
  useEffect(() => { void refreshRoutineAlerts(); }, []);
  const runKey = tasks.filter((task) => (task.runCount ?? 0) > 0).map((task) => `${task.id}:${task.lastRunAt ?? ""}`).join("|");
  const runsStale = useApp((s) => s.routineRunsStale);
  const staleRunKey = tasks.filter((task) => (task.runCount ?? 0) > 0 && runsStale[task.id]).map((task) => task.id).join("|");
  const [runRetry, setRunRetry] = useState(0);
  useEffect(() => { setRunRetry(0); }, [runKey]);
  // New-thread and own routines can show a waiting run only when the last observed run is that
  // routine's; these persisted refs are the proof, and a manual turn never matches.
  useEffect(() => {
    const ids = tasks.filter((task) => (task.runCount ?? 0) > 0).map((task) => task.id);
    if (ids.length) void refreshRoutineRuns(ids);
  }, [runKey, runRetry]);
  // A failed or lagging read is retried while Details is open (bounded); it never leaves stale
  // attention on screen, and it stops as soon as the refs catch up.
  useEffect(() => {
    if (!staleRunKey || runRetry >= 10) return;
    const timer = window.setTimeout(() => setRunRetry((count) => count + 1), 6_000);
    return () => window.clearTimeout(timer);
  }, [staleRunKey, runRetry, runKey]);
  const tabs = DETAILS_TABS;

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const ids = tabs.map((entry) => entry.id);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % ids.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + ids.length) % ids.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = ids.length - 1;
    else return;
    event.preventDefault();
    const id = ids[next];
    useApp.setState({ detailsTab: id });
    requestAnimationFrame(() => tabRefs.current[id]?.focus());
  };

  const routineChat = (text: string) => {
    const draft = chatDraft(bot, bot.mainThreadId);
    draft.setText([draft.getSnapshot().text, text].filter(Boolean).join("\n\n"));
    if (bot.mainThreadId) selectThread(bot, bot.mainThreadId);
    setRoutine(null);
    setDetailsOpen(false);
  };

  const commit = () => {
    if (editing && draft.trim() !== (bot[editing] ?? "")) updateBot(bot.slug, { [editing]: editing === "name" ? draft.trim() || bot.name : draft.trim() });
    setEditing(null);
  };

  const role = !archived && threadId === bot.mainThreadId ? botRole(bot) : null;

  return (
    <aside className={clsx("bot-details flex h-full shrink-0 flex-col border-l border-line bg-details", (showRoutines || openRoutine) && "routine-page")} style={{ width }} aria-label="Conversation details">
      <div className="details-header flex h-[52px] shrink-0 items-center justify-end px-3">
        <IconButton onClick={() => { if (openRoutine) { setRoutine(null); return; } if (tab !== "details" || showRoutines) { useApp.setState({ detailsTab: "details" }); setShowRoutines(false); } else setDetailsOpen(false); }} title="Back" aria-label="Back" className="details-back mr-auto hidden"><ChevronLeft size={20} /></IconButton>
        <span className="details-page-title hidden flex-1 text-center text-[17px] font-medium">{openRoutine ? "Routine" : tab === "library" ? "Library" : tab === "computer" ? "Computer" : tab === "memory" ? "Memory" : tab === "instructions" ? "Instructions" : showRoutines ? "Routines" : ""}</span>
        <IconButton onClick={() => setDetailsOpen(false)} title="Hide details" className="details-close"><ChevronsRight size={16} /></IconButton>
      </div>
      {openRoutine ? (
        <RoutineDetail key={`routine-detail:${openRoutine.id}`} bot={bot} task={openRoutine} onBack={() => setRoutine(null)} onEdit={() => routineChat(`Edit your routine: ${openRoutine.title}`)} />
      ) : (
        <div className="details-content scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          <div className={clsx("details-profile flex flex-col items-center pt-1 pb-4", (tab !== "details" || showRoutines) && "details-profile-mobile-hidden")}>
            <button disabled={archived || threadId !== bot.mainThreadId} onClick={() => setPicker(true)} title="Change avatar" className="rounded-full transition-transform enabled:hover:scale-105">
              <Avatar shape={identity.shape} color={identity.color} material={identity.material} picture={identity.avatarImage} petdex={identity.avatarPetdex} size={88} role={role} />
            </button>
            {editing === "name" ? (
              <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} className="mt-3 w-full bg-transparent text-center text-[18px] font-medium outline-none" />
            ) : (
              <button disabled={archived || threadId !== bot.mainThreadId} onClick={() => { setEditing("name"); setDraft(bot.name); }} className="mt-3 max-w-full rounded-lg px-2 text-[18px] font-medium [overflow-wrap:anywhere] enabled:hover:bg-hover">
                {identity.name}
              </button>
            )}
            {role && <span className="mt-1 rounded-full bg-pill-soft px-2 py-0.5 text-[11px] text-muted">{role}</span>}
            {threadId && threads[threadId] && <p className="mt-1 text-[12px] text-muted">{subagentStatus(botThreadStatus(bot, threadId))}{!mainSettledByBeta && threads[threadId]?.settledOverride === "settled" ? " · Settled" : ""}</p>}
            {editing === "label" ? (
              <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} placeholder="Add a label" className="mt-1 w-full bg-transparent text-center text-[13px] text-muted outline-none" />
            ) : (
              <button disabled={archived} onClick={() => { setEditing("label"); setDraft(bot.label ?? ""); }} className="mt-0.5 rounded-lg px-2 text-[13px] text-muted enabled:hover:bg-hover">
                {archived ? "Archived Bot" : bot.label || "Add a label"}
              </button>
            )}
            {!archived && threadId === bot.mainThreadId && <Pill variant="soft" className="profile-edit mt-3 hidden" onClick={() => openDialog({ kind: "rename-bot", slug: bot.slug })}>Edit</Pill>}
          </div>

          <div className="details-tabs mb-4 flex justify-center gap-1" role="tablist" aria-label="Bot details sections">
            {tabs.map((entry, index) => {
              const Icon = entry.icon;
              return (
                <button
                  key={entry.id}
                  ref={(element) => { tabRefs.current[entry.id] = element; }}
                  type="button"
                  role="tab"
                  id={`details-tab-${entry.id}`}
                  aria-selected={tab === entry.id}
                  aria-controls={`details-panel-${entry.id}`}
                  tabIndex={tab === entry.id ? 0 : -1}
                  title={entry.label}
                  onClick={() => useApp.setState({ detailsTab: entry.id })}
                  onKeyDown={(event) => onTabKeyDown(event, index)}
                  className={clsx("details-tab inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px]", tab === entry.id ? "bg-active text-fg" : "text-muted hover:text-fg")}
                >
                  <Icon size={14} className="details-tab-icon" />
                  <span className="details-tab-label">{entry.label}</span>
                </button>
              );
            })}
          </div>

          <div role="tabpanel" id={`details-panel-${tab}`} aria-labelledby={`details-tab-${tab}`}>
          {tab === "details" && <>
            {!showRoutines && <div className="profile-actions mb-6 hidden overflow-hidden rounded-[20px] bg-card px-4">
              <ProfileAction icon={<Clock size={20} />} label="Routines" detail={`${tasks.filter((t) => t.enabled).length} on`} onClick={() => setShowRoutines(true)} />
              <ProfileAction icon={<FileText size={20} />} label="Instructions" onClick={() => useApp.setState({ detailsTab: "instructions" })} />
              <ProfileAction icon={<Brain size={20} />} label="Memory" onClick={() => useApp.setState({ detailsTab: "memory" })} />
              <ProfileAction icon={<LibraryIcon size={20} />} label="Library" onClick={() => useApp.setState({ detailsTab: "library" })} />
              <ProfileAction icon={<Monitor size={20} />} label="Computer" detail={botStatus(bot) === "working" ? "Working" : "Idle"} onClick={() => useApp.setState({ detailsTab: "computer" })} />
            </div>}
            {!showRoutines && !archived && <ModelSection bot={bot} threadId={threadId} />}
            {!showRoutines && !archived && <ConnectedAppsSection bot={bot} />}
            {!showRoutines && !archived && threadId === bot.mainThreadId && <BotMcpSection bot={bot} />}
            {!showRoutines && !archived && (threadId === bot.mainThreadId || threadId === botMainThreadKey(bot)) && <BotMachineSection bot={bot} />}
            {!showRoutines && !archived && threadId === bot.mainThreadId && <CodingWorkSection bot={bot} />}
            {!showRoutines && !archived && <BotUsageLine bot={bot} />}
            {!showRoutines && threadId && <ThreadFamily bot={bot} threadId={threadId} />}
            {!showRoutines && threadId && <SideChatList parentThreadId={threadId} />}
            {threadId && threadId !== bot.mainThreadId && bot.mainThreadId && <Pill variant="soft" className="mb-4" onClick={() => bot.mainThreadId && selectThread(bot, bot.mainThreadId)}>Back to {bot.name}</Pill>}
            {!archived && <div className={showRoutines ? "" : "profile-routines"}><DetailsTab bot={bot} tasks={tasks} onOpenRoutine={setRoutine} onCreate={() => routineChat("Set up a routine")} routinesOnly={showRoutines} /></div>}
          </>}
          {tab === "library" && <Library bot={bot} />}
          {tab === "instructions" && <InstructionsTab bot={bot} />}
          {tab === "computer" && <ComputerTab bot={bot} />}
          {tab === "memory" && <MemoryTab bot={bot} />}
          </div>
        </div>
      )}
      {picker && <AvatarDialog key={bot.slug} bot={bot} onClose={() => setPicker(false)} />}
    </aside>
  );
}

/** Executor's own approval, not a T3 permission mode: it decides whether app writes wait for the Bot. */
function ConnectedAppsSection({ bot }: { bot: Bot }) {
  const executorUrl = useApp((s) => s.executorUrl);
  const [busy, setBusy] = useState(false);
  if (!executorUrl) return null;
  const automatic = bot.executorApproval === "automatic";
  const titleId = `connected-apps-title-${bot.slug}`;
  const noteId = `${titleId}-note`;
  const change = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    try { await updateBot(bot.slug, { executorApproval: on ? "automatic" : "ask" }); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't change app approval"); }
    finally { setBusy(false); }
  };
  return <div className="details-connected-apps"><Section title="Connected apps">
    <div className="rounded-2xl bg-card px-3.5 py-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div id={titleId} className="text-[17px]">Automatic app approval</div>
          <p id={noteId} className="mt-1 text-[12px] leading-relaxed text-muted">Applies to new sessions. T3 permissions still decide what this Bot may run.</p>
        </div>
        <Switch checked={automatic} onChange={(on) => void change(on)} labelledBy={titleId} describedBy={noteId} busy={busy} disabled={busy} />
      </div>
      <p className={`mt-3 text-[13px] leading-relaxed ${automatic ? "text-attention" : "text-muted"}`}>{automatic
        ? `Executor approves every connected app write for ${bot.name}, without asking. All apps, not one tool.`
        : `Executor asks before writing to an app. ${bot.name} relays the request to you; one it doesn't relay expires after 15 minutes.`}</p>
    </div>
  </Section></div>;
}

/** Which model answers here. Lives with the Bot's other settings rather than in the writing row. */
function ModelSection({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const shell = useApp((s) => threadId ? s.threads[threadId] : undefined);
  const project = useApp((s) => (bot.projectId ? s.projects[bot.projectId] : undefined));
  const model = threadId === bot.mainThreadId ? chatModelFrom(bot, shell, project) : shell?.modelSelection ?? project?.defaultModelSelection ?? null;
  const change = (selection: ModelSelection) => (threadId && threadId !== bot.mainThreadId
    ? t3.dispatch({ type: "thread.model-selection.set", threadId, modelSelection: selection })
    : setBotModel(bot.slug, selection)).catch((error: unknown) => toast(error instanceof Error ? error.message : "Couldn't change the model"));
  return <div className="details-model"><Section title="Model"><div className="flex min-h-11 items-center rounded-2xl bg-card px-2.5 py-1.5"><ModelPicker value={model} onChange={change} /></div></Section></div>;
}

/** Which machine hosts this Bot right now, plus native T3 ThreadHandoff ("Move to machine…"). */
function BotMachineSection({ bot }: { bot: Bot }) {
  const machines = useApp((s) => s.machines);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  if (!machines || machines.length < 2) return null;
  const activeId = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  const current = machines.find((m) => m.environmentId === activeId || (activeId === "local" && m.local));
  const others = machines.filter((m) => m.status === "online" && m.environmentId !== current?.environmentId && (m.route === "local" || m.route === "direct" || m.route === "linked"));
  const offline = Boolean(current && current.status !== "online");

  const moveBot = async () => {
    const dest = target || others[0]?.environmentId;
    if (!dest || !bot.mainThreadId) return;
    setBusy(true);
    try {
      const sourceEnv = current?.local ? undefined : current?.environmentId;
      await api.handoffStart({ sourceEnvironmentId: sourceEnv, threadId: bot.mainThreadId, targetEnvironmentId: dest, botSlug: bot.slug });
      toast(`Moved ${bot.name} to ${others.find((m) => m.environmentId === dest)?.label ?? dest}`);
      await refreshBots();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't move Bot");
    } finally {
      setBusy(false);
    }
  };

  const failover = async () => {
    const dest = target || others.find((m) => m.route === "local" || m.route === "direct")?.environmentId;
    setBusy(true);
    try {
      const res = await api.failoverBot(bot.slug, dest ? { targetEnvironmentId: dest } : {});
      toast(`${bot.name} is now active on ${res.target.label}`);
      await refreshBots();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't fail over Bot");
    } finally {
      setBusy(false);
    }
  };

  return <div className="details-machine"><Section title="Active machine">
    <div className="rounded-2xl bg-card px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 text-[13.5px]">
        <span className="font-medium">{current?.label ?? "This machine"}</span>
        <span className="text-[12px] text-muted">{offline ? "Offline" : "Online"}</span>
      </div>
      {!bot.adopted && others.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <select aria-label="Destination machine" value={target || others[0].environmentId} onChange={(e) => setTarget(e.target.value)}
            className="h-8 flex-1 rounded-lg border border-line bg-elevated px-2 text-[12.5px] outline-none">
            {others.map((m) => <option key={m.environmentId} value={m.environmentId}>{m.label}</option>)}
          </select>
          {offline ? (
            <Pill variant="soft" disabled={busy} onClick={() => void failover()}>
              {busy ? "Continuing…" : "Continue here"}
            </Pill>
          ) : (
            <Pill variant="soft" disabled={busy || !bot.mainThreadId} onClick={() => void moveBot()} title="Move this Bot's conversation and workspace via T3 Thread Handoff">
              <ArrowRightLeft size={13} /> {busy ? "Moving…" : "Move"}
            </Pill>
          )}
        </div>
      )}
    </div>
  </Section></div>;
}

/** This Bot's own "Where coding work runs", over the default in Settings → Machines. Shown once other machines exist. */
function CodingWorkSection({ bot }: { bot: Bot }) {
  const machines = useApp((s) => s.machines);
  const global = useApp((s) => s.settings?.codingWork ?? null);
  if (!machines || machines.length < 2) return null;
  const inherit = `Default (${global?.preferred?.label ?? "This machine"})`;
  return <div className="details-coding-work"><Section title="Where coding work runs"><div className="overflow-hidden rounded-2xl bg-card">
    <CodingWorkRows value={bot.codingWork ?? null} machines={machines} inherit={inherit}
      onChange={(codingWork) => void updateBot(bot.slug, { codingWork })} />
  </div></Section></div>;
}

/** This Bot's token use this week; the line opens Settings → Usage. */
function BotUsageLine({ bot }: { bot: Bot }) {
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readBotUsage(7).then((data) => {
      if (live) setTotal(data.rows.filter((row) => row.bot === bot.slug).reduce((sum, row) => sum + totalIn(row) + row.output, 0));
    }).catch(() => {});
    return () => { live = false; };
  }, [bot.slug]);
  if (total === null) return null;
  return <div className="details-usage mb-5"><Section title="Usage">
    <button onClick={() => { useApp.setState({ settingsPane: "usage" }); openDialog("settings"); }} className="flex min-h-11 w-full items-center rounded-2xl bg-card px-3.5 text-left text-[13px] text-muted enabled:hover:text-fg">
      {formatTokens(total)} tokens this week
    </button>
  </Section></div>;
}

function AvatarDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const bots = useApp((s) => s.bots);
  const legacyRevision = useLegacyValidatorRevision();
  const shared = useMemo(() => sharedObjects(Object.values(bots)), [bots, legacyRevision]);
  const draw = useAvatarDrawing(bot);
  return <AvatarEditorDialog initial={{ shape: bot.shape, color: bot.color, material: bot.material, avatarImage: bot.avatarImage, avatarPetdex: bot.avatarPetdex, avatarDefinition: bot.avatarDefinition }} onSave={draft => updateBot(bot.slug, draft)} onClose={onClose} shared={shared} draw={draw} />;
}

function Section({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-5">
      <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted">
        {title}
        <span className="ml-auto">{action}</span>
      </div>
      {children}
    </div>
  );
}

function ProfileAction({ icon, label, detail, onClick }: { icon: React.ReactNode; label: string; detail?: string; onClick: () => void }) {
  return <button className="flex w-full items-center gap-3 border-b border-line py-4 text-left last:border-0" onClick={onClick}><span className="text-muted">{icon}</span><span className="flex-1 text-[17px]">{label}</span><span className="text-[15px] text-muted">{detail}</span><ChevronRight size={18} className="text-muted" /></button>;
}

function DetailsTab({ bot, tasks, onOpenRoutine, onCreate, routinesOnly }: { bot: Bot; tasks: ScheduledTask[]; onOpenRoutine: (id: string) => void; onCreate: () => void; routinesOnly: boolean }) {
  // Nothing running (or no discovery here) means no section at all: Details stays for what exists.
  const hasDevServers = runningServers(useDevServers(bot)).length > 0;
  const [exporting, setExporting] = useState(false);
  return (
    <>
      <div className={routinesOnly ? "" : "routine-section"}><Section title={routinesOnly ? "" : "Routines"} action={<button onClick={onCreate} disabled={!bot.projectId} aria-label="New routine" className="flex min-h-9 items-center gap-1 text-fg disabled:opacity-40"><Plus size={14} /> New</button>}>
        {tasks.length === 0 ? (
          <div className={clsx("rounded-2xl px-3.5 py-3 leading-relaxed text-muted", routinesOnly ? "flex min-h-[calc(100dvh-322px)] items-center justify-center text-center text-[18px]" : "bg-card text-[13px]")}>Routines are recurring tasks this Bot runs on a schedule. Ask it in chat to set one up.</div>
        ) : (
          <div className="overflow-hidden rounded-2xl bg-card">
            {tasks.map((t) => <RoutineRow key={t.id} task={t} onOpen={() => onOpenRoutine(t.id)} />)}
          </div>
        )}
      </Section>
      </div>
      {!routinesOnly && <>{hasDevServers && <Section title="Dev servers"><DevServersRow bot={bot} /></Section>}<div className="notifications-setting"><Section title="Notifications">
        <div className="overflow-hidden rounded-2xl bg-card">
          <div className="flex items-center gap-3 px-3.5 py-3">
            <div className="notifications-label hidden min-w-0 flex-1 text-[17px]">Notifications</div>
            <div className="notifications-inline min-w-0 flex-1 text-[13px] text-muted">Get notified when this Bot finishes or is waiting for you.</div>
            <Switch checked={bot.notifications !== false} onChange={(v) => updateBot(bot.slug, { notifications: v })} label="Notifications" />
          </div>
          <DevicePushRow />
        </div>
        <p className="notifications-below hidden">Get notified when this Bot finishes or is waiting for you</p>
      </Section></div>
      <Section title="Folder">
        <div className="flex items-center gap-2 rounded-2xl bg-card px-3.5 py-3 font-mono text-[11.5px] text-muted">
          <Folder size={13} className="shrink-0" />
          <span className="truncate" title={bot.workspaceRoot}>{bot.workspaceRoot}</span>
        </div>
      </Section>
      <Section title="Share">
        <button type="button" onClick={() => setExporting(true)} className="min-h-11 w-full rounded-2xl bg-card px-3.5 text-left text-[13px] hover:bg-hover">Export Bot…</button>
      </Section>
      {exporting && <BotExportDialog bot={bot} onClose={() => setExporting(false)} />}
      <AuditTimeline bot={bot} /></>}
    </>
  );
}

function DevicePushRow() {
  const [status, setStatus] = useState<PushDeviceStatus | null>(null);
  useEffect(() => {
    void pushDeviceStatus().then(setStatus);
  }, []);
  const stateLabel = !status ? null : !status.supported || !status.secure ? "Unavailable" : status.subscribed ? "On" : "Off";
  return (
    <button
      type="button"
      onClick={() => {
        useApp.setState({ settingsPane: "notifications" });
        openDialog("settings");
      }}
      className="flex min-h-10 w-full items-center justify-between border-t border-line px-3.5 py-2.5 text-left text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <span>Push on this device</span>
      <span className="flex items-center gap-1.5 font-medium">
        {stateLabel && <span className={clsx("rounded-full px-2 py-0.5 text-[11px]", status?.subscribed ? "bg-active text-fg" : "text-muted")}>{stateLabel}</span>}
        <ChevronRight size={14} className="text-muted" />
      </span>
    </button>
  );
}

function RoutineRow({ task, onOpen }: { task: ScheduledTask; onOpen: () => void }) {
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState("");
  const timezone = useApp((s) => s.settings?.timezone ?? "");
  const runRef = useApp((s) => s.routineRuns[task.id]);
  const stale = useApp((s) => s.routineRunsStale[task.id] === true);
  // The conversation that produced the verified run wins over a task that was just moved to
  // another thread: a waiting run A must still be visible while task.threadId already points at B.
  const thread = useApp((s) => shellWithCard(s, runRef?.threadId ?? task.threadId));
  // Only the run we observed for this routine counts: a manual turn in the same conversation has
  // its own latestRunId and must not be labelled as routine attention or failure.
  const currentRun = !stale && !!runRef && !!thread?.latestRunId && thread.latestRunId === runRef.runId;
  const needsAttention = currentRun && !!thread?.pendingRuntimeRequest && !thread.archivedAt;
  const failed = task.lastRunStatus === "failed" || (currentRun && (thread?.activityRunStatus ?? thread?.status) === "failed");
  const stateText = needsAttention ? "Needs attention · " : failed ? "Failed · " : stale && !!runRef ? "Run state unavailable · " : task.blockedByPolicy ? "Blocked · " : !task.enabled ? "Paused · " : "";
  const toggle = async (enabled: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true); setError("");
    try { await changeRoutineEnabled(task, enabled); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't update this routine"); }
    finally { busy.current = false; setPending(false); }
  };
  return <div className="border-b border-line last:border-0">
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <button onClick={onOpen} className="min-w-0 flex-1 text-left hover:text-muted"><span className="block truncate text-[13.5px]">{task.title}</span><span className={clsx("block text-[12px]", needsAttention ? "text-attention" : failed ? "text-danger" : "text-muted")}>{stateText}{scheduleText(task, timezone)}</span></button>
      <span className={pending ? "opacity-50" : ""}><Switch checked={task.enabled} disabled={pending} busy={pending} onChange={(v) => void toggle(v)} label={`Routine enabled: ${task.title}`} /></span>
    </div>
    {error && <p role="alert" className="px-3.5 pb-2 text-[12px] text-danger">{error}</p>}
  </div>;
}

function RoutineDetail({ bot, task, onBack, onEdit }: { bot: Bot; task: ScheduledTask; onBack: () => void; onEdit: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const [error, setError] = useState("");
  // A failure from the model control is shown in that card, next to the control that can retry it.
  const [errorAt, setErrorAt] = useState<"page" | "card">("page");
  const [confirmBack, setConfirmBack] = useState(false);
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  // Older T3 versions keep every bound routine in the same conversation and ignore a mode.
  const modes = useApp((s) => s.runtimeFeatures.scheduledTaskThreadModes);
  const mode = threadMode(task);
  const destination = routineDestination(task, bot);
  const ownThreadId = destination === "own" ? task.threadId : null;
  const ownThread = useApp((s) => (ownThreadId ? s.threads[ownThreadId] : undefined));
  const chatThread = useApp((s) => (bot.mainThreadId ? s.threads[bot.mainThreadId] : undefined));
  const project = useApp((s) => (bot.projectId ? s.projects[bot.projectId] : undefined));
  const chatModel = chatModelFrom(bot, chatThread, project);
  const providers = useApp((s) => s.providers);
  const bots = useApp((s) => s.bots);
  const records = useApp((s) => s.routineAlerts);
  const owner = routineOwner(task, Object.values(bots), records);
  const ambiguous = owner.kind === "ambiguous";
  const nameOf = (selection: ModelSelection | null | undefined) => modelDisplayName(selection, providers) || "its model";
  const model = destination === "own" ? ownThread?.modelSelection ?? task.modelSelection ?? null : destination === "chat" ? chatModel : task.modelSelection ?? null;
  // A run in progress owns the thread until it ends; moving the routine then is a change nobody asked for.
  const running = task.lastRunStatus === "running";
  const picker = useRef<HTMLButtonElement>(null);
  const modelAction = useRef<HTMLButtonElement>(null);
  const backAction = useRef<HTMLButtonElement>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const previousDestination = useRef(destination);
  const busyBlock = pending === "model" || pending === "move" || pending === "back" || pending === "fresh";
  // The region is mounted empty: a node that appears already filled is not announced by every reader.
  const announce = (text: string) => {
    const node = status.current;
    if (!node) return;
    node.textContent = "";
    window.setTimeout(() => { if (status.current === node) node.textContent = text; }, 20);
  };
  // Moving the routine replaces the control that had focus; send it to the control that appears.
  useEffect(() => {
    if (previousDestination.current === destination) return;
    previousDestination.current = destination;
    (destination === "own" ? picker : modelAction).current?.focus();
  }, [destination]);
  useEffect(() => {
    if (!confirmBack) return;
    confirmBox.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [confirmBack]);
  const action = async (label: string, work: () => Promise<unknown>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(label); setError(""); setErrorAt(label === "model" ? "card" : "page");
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn't update this routine"); }
    finally { busy.current = false; setPending(null); }
  };
  // In the chat, the chat owns the model: the move needs its own step, and the sheet asks for it.
  const chooseModel = (selection: ModelSelection) => {
    if (destination === "chat") return;
    void action("model", async () => {
      await setRoutineModel(task, bot, selection);
      announce(`Model set to ${nameOf(selection)}.`);
    });
  };
  // The sheet owns this step: it stays open, with the pick, until the move really worked.
  const moveOut = async (selection: ModelSelection) => {
    if (busy.current) throw new Error("Another change is already in progress.");
    busy.current = true;
    setPending("move"); setError("");
    try {
      await setRoutineModel(task, bot, selection);
      announce(`Moved to its own conversation on ${nameOf(selection)}.`);
    } finally { busy.current = false; setPending(null); }
  };
  const moveBack = () => {
    void action("back", async () => {
      await moveRoutineToChat(task, bot);
      setConfirmBack(false);
      announce("Back in the chat. Its old conversation is still open.");
    });
  };
  const destinationNote = destination === "chat"
    ? `Runs with the model of ${bot.name}’s chat. Change it there and this routine follows.`
    : destination === "own"
      ? !ownThread?.latestRunId
        ? `Runs on ${nameOf(model)} in its own conversation. Nothing there until the first run.`
        : ownThread.archivedAt
          ? `Runs on ${nameOf(model)} in its own conversation.`
          : `Runs on ${nameOf(model)} in its own conversation. ${bot.name}’s chat gets a one-line summary.`
      : destination === "own-pending"
        ? "The first run starts its own conversation with this model."
        : (task.runCount ?? 0) > 0
          ? `Each run starts a new thread with this model. ${bot.name}’s chat gets a one-line summary.`
          : "Each run starts a new thread with this model.";
  const freshNote = mode === "fresh_session"
    ? destination === "chat"
      ? `Each run starts a fresh session instead of re-reading the whole chat. ${bot.name} keeps its memory and files, and your next message carries on from the run.`
      : "Each run starts a fresh session instead of re-reading the earlier runs."
    : destination === "chat"
      ? "Each run continues the conversation, re-reading the chat so far."
      : "Each run continues the conversation, re-reading the earlier runs.";
  return <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-6">
    <div className="routine-detail-back mb-3 flex items-center gap-2"><IconButton onClick={onBack} aria-label="Back to routines"><ArrowLeft size={16} /></IconButton><span className="text-[14px] font-medium">Routine</span></div>
    <div className="mb-4 flex flex-col items-center gap-2 pt-2 text-center"><span className="grid size-12 place-items-center rounded-2xl bg-card text-muted"><Clock size={20} /></span><div className="max-w-full break-words text-[16px] font-medium">{task.title}</div><div className="text-[13px] text-muted">{!task.enabled && "Paused · "}{scheduleText(task, timezone)}</div></div>
    <div className="mb-5 flex flex-wrap justify-center gap-2">
      <Pill variant="soft" disabled={!!pending} onClick={() => void action("state", () => changeRoutineEnabled(task, !task.enabled))}>{pending === "state" ? "Saving…" : task.enabled ? "Pause" : "Resume"}</Pill>
      <Pill variant="soft" disabled={!!pending} onClick={onEdit}>Edit</Pill>
      {task.schedule.type !== "webhook" && <Pill disabled={!!pending || task.lastRunStatus === "running"} onClick={() => void action("test", async () => {
        await testRoutine(task);
        if (destination === "own" && task.threadId) toast("Test run started in its own conversation.", { href: "#", label: "Open", open: () => selectThread(bot, task.threadId!) });
        else if (destination !== "chat") toast("Test run started in a new thread.");
      })}><Play size={12} fill="currentColor" />{pending === "test" || task.lastRunStatus === "running" ? "Running…" : "Test"}</Pill>}
    </div>
    {error && errorAt === "page" && <p role="alert" id="routine-error" className="mb-4 break-words text-[13px] text-danger">{error}</p>}
    {task.blockedByPolicy && <p role="status" className="mb-4 break-words rounded-2xl bg-card px-3.5 py-3 text-[13px]">This routine can’t run: {task.blockedByPolicy}</p>}
    {ambiguous && <div className="mb-4 rounded-2xl bg-card px-3.5 py-3 text-[13px]">
      <p className="text-muted">Bot association unavailable. This project is shared, so nothing proves which Bot owns this routine.</p>
      <button type="button" disabled={!!pending} onClick={() => void action("link", async () => { await updateRoutineAlerts(task.id, { bot: bot.slug }); announce(`Linked to ${bot.name}.`); })} className="mt-1 flex min-h-10 items-center text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">{pending === "link" ? "Linking…" : `Link it to ${bot.name}`}</button>
    </div>}
    <Section title="Instruction"><div className="whitespace-pre-wrap break-words rounded-2xl bg-card px-3.5 py-3 text-[13.5px]">{task.prompt}</div></Section>
    <Section title="When to run"><div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]">{scheduleText(task, timezone)}{!task.enabled && <p className="mt-1 text-muted">{task.schedule.type === "webhook" ? "Paused. Webhook deliveries will not dispatch work." : "Paused. Scheduled runs are off; Test still dispatches work."}</p>}{task.schedule.type === "fixed_time" && <p className="mt-1 text-[12px] text-muted">Uses the T3 server’s clock and daylight saving rules. Changing your display timezone does not change this schedule.</p>}</div></Section>
    <Section title="Where it runs"><div role="group" aria-label="Where it runs" className={clsx("rounded-2xl bg-card px-3.5 py-3 text-[13px]", busyBlock && "opacity-60")} aria-busy={busyBlock || undefined}>
      {destination === "chat" ? <>
        <div className="flex min-w-0 items-center gap-2"><ModelLabel value={chatModel} wrap /></div>
        <p id="routine-destination-note" className="mt-1 text-[12px] leading-relaxed text-muted">{destinationNote}</p>
        <ModelPicker value={chatModel} onChange={chooseModel} trigger={(open) => <button ref={modelAction} type="button" onClick={open} disabled={running} aria-haspopup="dialog" aria-describedby={`routine-destination-note${error && errorAt === "card" ? " routine-error" : ""}`} className="mt-1 flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Use its own model…</button>} title="Model for this routine" note={`A model of its own means a conversation of its own. ${bot.name}’s chat keeps its model.`} confirmStep={{
          title: "Move this routine to its own conversation?",
          describe: () => <>Future runs answer in the routine’s own conversation. {bot.name}’s chat gets a one-line summary and keeps its model.</>,
          actionLabel: "Move routine",
          busyLabel: "Moving…",
          unavailable: running ? "A run is in progress. You can move it when the run finishes." : undefined,
          onConfirm: moveOut,
        }} />
      </> : <>
        <ModelPicker value={model} onChange={chooseModel} triggerRef={picker} triggerClassName="min-h-11" describedBy={`routine-destination-note${error && errorAt === "card" ? " routine-error" : ""}`} title="Model for this routine" />
        <p id="routine-destination-note" className="mt-1 text-[12px] leading-relaxed text-muted">{destinationNote}</p>
      </>}
      {destination === "own" && <div className="mt-1 flex flex-wrap items-center gap-x-4">
        {!!ownThread?.latestRunId && <button type="button" className="flex min-h-10 items-center text-[13px] text-fg hover:underline max-sm:min-h-11" onClick={() => { if (task.threadId) selectThread(bot, task.threadId); }}>Open conversation</button>}
        <button ref={backAction} type="button" onClick={() => setConfirmBack(true)} disabled={running} className="flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Move it back to the chat</button>
      </div>}
      {running && destination !== "new-thread" && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can move it when the run finishes.</p>}
      {error && errorAt === "card" && <p role="alert" id="routine-error" className="mt-2 break-words text-[13px] text-danger">{error}</p>}
      {confirmBack && <div ref={confirmBox} className="mt-2.5 border-t border-line pt-2.5">
        <p className="text-[13px]">Move it back to {bot.name}’s chat? Its old conversation stays open.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" disabled={pending === "back" || running} onClick={moveBack}>{pending === "back" ? "Moving…" : "Move it back"}</Pill>
          <Pill variant="soft" disabled={pending === "back"} onClick={() => { setConfirmBack(false); backAction.current?.focus(); }}>Keep it here</Pill>
        </div>
      </div>}
      {modes && destination !== "new-thread" && <>
        <div className="mt-2.5 flex items-center gap-3 border-t border-line pt-2.5">
          <span className="flex-1" id="routine-fresh-label">Start fresh each run</span>
          <Switch labelledBy="routine-fresh-label" describedBy="routine-fresh-note" busy={pending === "fresh"} disabled={!!pending} checked={mode === "fresh_session"} onChange={(on) => void action("fresh", async () => {
            await changeRoutineFreshSession(task, bot, on);
            announce(on ? "Each run now starts a fresh session." : "Each run now continues the conversation.");
          })} />
        </div>
        <p id="routine-fresh-note" className="mt-1 text-[12px] leading-relaxed text-muted">{freshNote}</p>
      </>}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" ref={status} />
    </div></Section>
    <RoutineProgress bot={bot} task={task} fresh={mode === "fresh_session"} ambiguous={ambiguous} announce={announce} />
    <Section title="Notifications"><RoutineNotifications bot={bot} task={task} /></Section>
    {task.schedule.type === "webhook" && <WebhookDetails task={task} />}
    <RoutineHistory task={task} timezone={timezone} bot={bot} />
    {confirm ? <div className="flex flex-wrap items-center gap-2"><span className="flex-1 text-[13px]">Delete this routine?</span><Pill variant="soft" disabled={!!pending} onClick={() => setConfirm(false)}>Cancel</Pill><Pill variant="danger" disabled={!!pending} onClick={() => void action("delete", async () => { await removeRoutine(task); onBack(); })}>{pending === "delete" ? "Deleting…" : "Delete"}</Pill></div> : <button onClick={() => setConfirm(true)} className="flex min-h-10 items-center gap-2 px-1 text-[13px] text-danger hover:underline"><Trash2 size={13} /> Delete routine</button>}
  </div>;
}
const PROGRESS_PREVIEW_LINES = 6;
const PROGRESS_PREVIEW_CHARS = 420;

/** A long note keeps its first lines; the cut is in the Markdown, so nothing focusable hides inside a clip. */
function progressPreview(text: string): string {
  const kept: string[] = [];
  for (const line of text.split("\n").slice(0, PROGRESS_PREVIEW_LINES)) {
    if (kept.length && kept.join("\n").length + 1 + line.length > PROGRESS_PREVIEW_CHARS) break;
    kept.push(line);
  }
  const joined = kept.join("\n");
  const cut = joined.length > PROGRESS_PREVIEW_CHARS ? joined.slice(0, PROGRESS_PREVIEW_CHARS).replace(/\s+\S*$/u, "") : joined;
  return cut.trimEnd();
}

function longProgress(text: string): boolean {
  return text.split("\n").length > PROGRESS_PREVIEW_LINES || text.length > PROGRESS_PREVIEW_CHARS;
}

/** KB with one decimal at most: `7.5 of 8 KB`, the same numbers the Bot sees. */
function progressKb(bytes: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / 1024);
}

/**
 * Details › Routine › Progress note: the one note a routine keeps between runs. It sits between Where
 * it runs and Notifications, reads only this machine's Bot folder, and stays out of the way when there
 * is nothing to say: no note, no fresh-session promise, no section.
 */
function RoutineProgress({ bot, task, fresh, ambiguous, announce }: { bot: Bot; task: ScheduledTask; fresh: boolean; ambiguous: boolean; announce: (text: string) => void }) {
  const machines = useApp((s) => s.machines);
  const timezone = displayTimezone(useApp((s) => s.settings?.timezone ?? ""));
  const local = isLocalBot(bot, machines);
  const [note, setNote] = useState<RoutineProgressNote | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [remote, setRemote] = useState(!local);
  const [hidden, setHidden] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<"failed" | "conflict" | "running" | "remote" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const clearAction = useRef<HTMLButtonElement>(null);
  const confirmBox = useRef<HTMLDivElement>(null);
  const refocusClear = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const questionId = useId();
  const running = task.lastRunStatus === "running";

  useEffect(() => {
    if (ambiguous) return;
    if (!local) { setRemote(true); setHidden(false); setNote(null); setFailed(false); setLoading(false); return; }
    const controller = new AbortController();
    readController.current = controller;
    setLoading(true); setFailed(false);
    readRoutineProgress(bot.slug, task.id, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (!result.available) {
          // Ambiguous or an older gateway: nothing to show, and nothing this screen may guess at.
          setNote(null); setRemote(result.reason === "remote"); setHidden(result.reason !== "remote");
          return;
        }
        // A note that arrived after a clear brings the section back to reading, not to the cleared state.
        if (result.status === "too_large" || result.progress !== null) setCleared(false);
        setHidden(false); setRemote(false); setNote(result); setExpanded(false);
      })
      .catch(() => { if (!controller.signal.aborted) { setLoading(false); setFailed(true); } });
    return () => { controller.abort(); if (readController.current === controller) readController.current = null; };
  }, [ambiguous, bot.slug, task.id, task.lastRunAt, task.lastRunStatus, local, revision]);

  // A different routine or Bot starts clean, never showing the previous one's note or confirmation.
  useEffect(() => {
    setNote(null); setCleared(false); setConfirming(false); setClearError(null); setExpanded(false);
  }, [bot.slug, task.id]);

  // The confirmation opens on Cancel: the safe choice keeps the note, and the focus says so.
  useEffect(() => {
    if (confirming) confirmBox.current?.querySelector<HTMLButtonElement>("button")?.focus();
    else if (refocusClear.current) { refocusClear.current = false; clearAction.current?.focus(); }
  }, [confirming]);

  const clear = async (expected: string | null | undefined) => {
    if (clearing) return;
    setClearing(true); setClearError(null);
    try {
      const result = await clearRoutineProgress(bot.slug, task.id, expected);
      if (result.ok) {
        readController.current?.abort();
        readController.current = null;
        setLoading(false); setFailed(false);
        setNote(null); setCleared(true); setConfirming(false); setClearError(null); setExpanded(false);
        heading.current?.focus();
        announce("Progress note cleared.");
      } else if (result.code === "conflict") {
        // Reload the newer note so the next confirmation clears what the user has just reviewed.
        setRevision((r) => r + 1); setClearError("conflict");
      } else if (result.code === "running") setClearError("running");
      else if (result.code === "remote") setClearError("remote");
      else setClearError("failed");
    } catch { setClearError("failed"); }
    finally { setClearing(false); }
  };

  if (ambiguous) return null;
  if (hidden) return null;
  if (remote && !fresh) return null;
  // A saved note is the section; an empty read is not a note the user needs to see.
  const saved = note && (note.status === "too_large" || note.progress !== null) ? note : null;
  if (!remote && !saved && !failed && !cleared && !fresh) return null;

  const refresh = local && !remote && (
    <button type="button" onClick={() => setRevision((r) => r + 1)} aria-label="Refresh progress note" disabled={loading}
      className="grid min-h-10 min-w-10 place-items-center rounded-full text-muted hover:text-fg disabled:opacity-40 max-sm:min-h-11">
      <RefreshCw size={13} className={loading ? "animate-spin" : undefined} />
    </button>
  );
  const size = saved?.status === "ok" && saved.bytes / saved.maxBytes >= 0.9 ? <span className="ml-2">{progressKb(saved.bytes)} of {progressKb(saved.maxBytes)} KB</span> : null;

  return <div className="mb-5">
    <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted">
      <h3 ref={heading} tabIndex={-1} className="min-w-0 font-normal outline-none">Progress note</h3>
      <span className="ml-auto">{refresh}</span>
    </div>
    <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]" aria-busy={(loading && !!saved) || undefined}>
      <p className="text-[12px] leading-relaxed text-muted">Where this routine left off and what's next.</p>
      {remote
        ? <p className="mt-1">The progress note is on the Bot's machine and isn't available here.</p>
        : loading && !saved && !failed
          ? <p className="mt-1 text-muted">Loading progress note…</p>
          : null}
      {failed && <>
        <p role="alert" className="mt-1 break-words text-danger">{saved ? "Couldn't refresh the progress note. Showing the last loaded note." : "Couldn't load the progress note."}</p>
        <button type="button" onClick={() => setRevision((r) => r + 1)} disabled={loading} className="mt-1 flex min-h-10 items-center text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Retry</button>
      </>}
      {!remote && saved && <>
        {saved.updatedAt && <p className="mt-1 text-[12px] text-muted">Updated {routineDate(saved.updatedAt, timezone)}{size}</p>}
        {saved.status === "too_large"
          ? <>
            <p className="mt-1 break-words">This progress note is over the 8 KB limit and can't be read. Ask the Bot to shorten or clear it.</p>
            <p className="mt-1 text-[12px] text-muted">It is {progressKb(saved.bytes)} KB.</p>
          </>
          : saved.progress !== null && <div className="md mt-1 min-w-0 max-w-full [overflow-wrap:anywhere] text-[13px] leading-[19px]">
            <RichMarkdown sortableTables={false}>{longProgress(saved.progress) && !expanded ? progressPreview(saved.progress) : saved.progress}</RichMarkdown>
          </div>}
        {saved.status === "ok" && saved.progress !== null && longProgress(saved.progress) && <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)} className="mt-1 flex min-h-10 items-center text-[13px] text-fg hover:underline max-sm:min-h-11">{expanded ? "Show less" : "Show more"}</button>}
      </>}
      {!remote && !saved && !failed && fresh && !loading && <p className="mt-1">No progress note yet. The routine can save one between runs.</p>}
      {!remote && !saved && !failed && cleared && !fresh && !loading && <p className="mt-1 text-muted">Progress note cleared.</p>}
      {!remote && saved && !confirming && <div className="mt-2 border-t border-line pt-2">
        <button ref={clearAction} type="button" disabled={running || clearing} onClick={() => { setClearError(null); setConfirming(true); }} className="flex min-h-10 items-center text-[13px] text-fg hover:underline disabled:text-muted disabled:hover:no-underline max-sm:min-h-11">Clear progress note</button>
        {running && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can clear the note when it finishes.</p>}
      </div>}
      {!remote && confirming && <div ref={confirmBox} role="group" aria-labelledby={questionId} className="mt-2 rounded-xl border border-line px-3 py-2">
        <p id={questionId}>Clear this progress note? The next run won't have this note to refer to.</p>
        {clearError === "failed" && <p role="alert" className="mt-1 text-[12px] text-danger">Couldn't clear the progress note.</p>}
        {clearError === "conflict" && <p role="alert" className="mt-1 text-[12px] text-danger">A newer progress note was saved. Review it before clearing.</p>}
        {clearError === "running" && <p role="alert" className="mt-1 text-[12px] text-danger">A run is in progress. You can clear the note when it finishes.</p>}
        {clearError === "remote" && <p role="alert" className="mt-1 text-[12px] text-danger">The progress note is on the Bot's machine and isn't available here.</p>}
        <div className="mt-2 flex flex-wrap gap-2">
          <Pill variant="soft" className="max-sm:min-h-11" disabled={clearing} onClick={() => { refocusClear.current = true; setConfirming(false); setClearError(null); }}>Cancel</Pill>
          <Pill variant="soft" className="max-sm:min-h-11" disabled={clearing || running} onClick={() => void clear(saved?.updatedAt ?? null)}>{clearing ? "Clearing…" : clearError === "failed" ? "Retry" : "Clear note"}</Pill>
        </div>
        {running && <p className="mt-1 text-[12px] text-muted">A run is in progress. You can clear the note when it finishes.</p>}
      </div>}
    </div>
  </div>;
}

function RoutineNotifications({ bot, task }: { bot: Bot; task: ScheduledTask }) {
  const records = useApp((s) => s.routineAlerts);
  const [device, setDevice] = useState<PushDeviceStatus | null>(null);
  const [pending, setPending] = useState<"finished" | "failed" | "waiting" | null>(null);
  const [error, setError] = useState("");
  const busy = useRef(false);
  useEffect(() => { void pushDeviceStatus().then(setDevice); }, []);
  const place = routinePlace(task, bot);
  const alerts = effectiveAlerts(records[task.id], place);
  const toggle = async (kind: "finished" | "failed" | "waiting", on: boolean) => {
    if (busy.current) return;
    busy.current = true;
    setPending(kind); setError("");
    try { await updateRoutineAlerts(task.id, { alerts: { [kind]: on } }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Couldn’t save this notification"); }
    finally { busy.current = false; setPending(null); }
  };
  const blocked = !!device && device.permission !== "granted";
  const noPush = !!device && device.supported && device.secure && device.permission === "granted" && !device.subscribed;
  const rows = [
    ["finished", "Finished", "The run completed."],
    ["failed", "Failed", "The run ended in an error."],
    ["waiting", "Needs attention", "The run is waiting for you."],
  ] as const;
  return <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px]">
    <p className="text-muted">{place === "chat"
      ? "Its runs happen in the main chat and follow the Bot’s Notifications switch. These choices refine them for this routine."
      : place === "new" ? "Each run starts a new thread, away from this chat. Choose what this routine tells you." : "Its runs happen in their own conversation, away from this chat. Choose what this routine tells you."}</p>
    <div className="mt-1">
      {rows.map(([kind, label, hint]) => <div key={kind} className="flex min-h-11 items-center gap-3 border-t border-line py-2 first:border-0">
        <span className="min-w-0 flex-1"><span className="block">{label}</span><span className="block text-[12px] text-muted">{hint}</span></span>
        <Switch checked={alerts[kind]} disabled={!!pending || bot.notifications === false} busy={pending === kind} onChange={(on) => void toggle(kind, on)} label={`Routine notifications: ${label}`} />
      </div>)}
    </div>
    {error && <p role="alert" className="mt-1 break-words text-[12px] text-danger">{error}</p>}
    {bot.notifications === false
      ? <p role="status" className="mt-1 text-muted">Notifications are off for this Bot. Turn them on above to use these choices.</p>
      : blocked
        ? <p role="status" className="mt-1 text-muted">This device can’t show notifications.</p>
        : noPush
          ? <p role="status" className="mt-1 text-muted">Push is off on this device. An open tab can still show these notices.</p>
          : !anyAlert(alerts) && <p role="status" className="mt-1 text-muted">Muted. This routine’s runs stay silent.</p>}
    {(blocked || noPush) && <button type="button" onClick={() => { useApp.setState({ settingsPane: "notifications" }); openDialog("settings"); }} className="mt-1 flex min-h-10 items-center text-fg hover:underline max-sm:min-h-11">Open device notification settings</button>}
  </div>;
}

function RoutineHistory({ task, timezone, bot }: { task: ScheduledTask; timezone: string; bot: Bot }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof routineHistory>> | null>(null);
  const [error, setError] = useState(""); const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setError("");
    routineHistory(task.id, controller.signal).then(setResult).catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Couldn't read history"); });
    return () => controller.abort();
  }, [task.id, task.lastRunAt, task.lastRunStatus, task.runCount, revision]);
  // Opening the history also proves the newest run for the list's attention state.
  useEffect(() => {
    if (!result) return;
    const latest = result.rows.filter((row) => row.source === "execution" && row.threadId).sort((left, right) => right.at.localeCompare(left.at))[0];
    if (!latest?.threadId) return;
    useApp.setState((state) => {
      const current = state.routineRuns[task.id];
      if (current && current.at >= latest.at) return {};
      return { routineRuns: { ...state.routineRuns, [task.id]: { threadId: latest.threadId!, runId: latest.runId ?? "", at: latest.at, status: latest.status } } };
    });
  }, [result, task.id]);
  return <Section title="History" action={<button className="min-h-9 hover:text-fg" onClick={() => refresh((r) => r + 1)}>Refresh</button>}>
    <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px] text-muted">
      {error ? <p role="status">{error}</p> : !result ? <p role="status">Loading…</p> : <>
        {!result.observing && <p role="status" className="mb-2">History is unavailable. Try again.</p>}
        {!result.rows.length && <p>No history yet.</p>}
        {result.rows.map((row) => <div key={row.id} className="border-b border-line py-2 last:border-0"><span className="capitalize text-fg">{row.status.replaceAll("_", " ")}</span><div className="mt-1 text-[12px]">{routineDate(row.at, timezone)}</div>{row.threadId && row.runId && <button className="mt-1 min-h-10 text-fg hover:underline max-sm:min-h-11" onClick={() => { if (row.threadId) selectThread(bot, row.threadId); }}>Open conversation</button>}</div>)}
        {result.incomplete && <p className="mt-2 text-[12px]">Some history may be missing.</p>}
      </>}
    </div>
  </Section>;
}
function WebhookDetails({ task }: { task: ScheduledTask }) {
  const [error, setError] = useState("");
  return <Section title="Webhook URL"><div className="space-y-3 rounded-2xl bg-card px-3.5 py-3 text-[13px]">
    <p className="text-muted">The address an outside service sends its request to. Each request runs this routine once. It is the "POST to" field.</p>
    <Pill variant="soft" onClick={() => void copyWebhookUrl(task).then(() => toast("Copied")).catch(() => setError("Couldn't load the webhook URL and key"))}>Copy</Pill>
    {error && <p role="alert" className="text-muted">{error}</p>}
  </div></Section>;
}

function ComputerTab({ bot }: { bot: Bot }) {
  const desktop = useDesktop();
  return desktop ? <DesktopCard bot={bot} /> : <BrowserTab bot={bot} />;
}

function BrowserTab({ bot }: { bot: Bot }) {
  const tabs = useBotTabs(bot.mainThreadId);
  const tab = tabs?.[tabs.length - 1];
  const open = () => openDialog({ kind: "computer", slug: bot.slug });
  return (
    <div>
      <button onClick={open} className="block w-full overflow-hidden rounded-2xl border border-line bg-card text-left">
        {tab && bot.mainThreadId ? (
          <ComputerScreen threadId={bot.mainThreadId} tabId={tab.tabId} interactive={false} className="pointer-events-none aspect-[16/10] w-full" />
        ) : (
          <div className="grid aspect-[16/10] place-items-center text-center text-[13px] text-muted">
            <div>
              <Monitor size={22} className="mx-auto mb-2 opacity-60" />
              {tabs === null ? "Waking up…" : "Computer is asleep"}
            </div>
          </div>
        )}
      </button>
      <div className="mt-2 flex items-center px-1 text-[12px] text-muted">
        <span className="min-w-0 flex-1 truncate">{tab ? tab.title || tab.url : `${bot.name}'s screen`}</span>
        {tab && (
          <button onClick={open} className="ml-2 shrink-0 text-fg hover:underline">
            Open
          </button>
        )}
      </div>
    </div>
  );
}
