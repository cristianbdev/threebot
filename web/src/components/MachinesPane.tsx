// Settings → Machines: every machine T3 links or Tailscale discovers, zero-code direct pairing
// via T3's peerLinks.pairClient, where Bots do coding work, and Threebot peer-node sync/failover.
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Compass, Laptop, RefreshCw, Server } from "lucide-react";
import { api, type AccessState } from "../lib/api";
import type { ClusterState, ConnectionKind } from "../lib/remoteSetup";
import { copyText } from "../lib/t3";
import type { CodingMachine, CodingWork, Machine, PeerDiagnostic } from "../lib/types";
import { Group, Row, Select } from "./SettingsParts";
import { Pill, Spinner } from "./ui";
import { machineDot, machineStatusLabel } from "./MachineBadge";
import { HostResourcesBadge } from "./HostResourcesBadge";
import { ConnectionTypes } from "./ConnectionTypes";
import { DeletionQuestions } from "./DeletionQuestions";
import { HelpTip, TitleWithHelp } from "./HelpTip";
import { extractPeerDiagnostic, PairControl, PeerDiagnosticMeta, threebotUnreachable } from "./MachinePairing";
import { RemoteSetupWizard } from "./RemoteSetupWizard";
import { loadMachines, refreshBots, toast, useApp } from "../store";
import { useFormat, useT, type Formatters, type MessageKey, type TranslateFn } from "../i18n";

export const LOCAL: CodingMachine = { environmentId: "local", label: "This machine" };

/** How long ago, to follow words such as "Last seen". Only the stand-alone labels are lowercased: units and months keep their case. */
function ago(at: string | null, t: TranslateFn, format: Formatters) {
  if (!at) return t("common.never").toLowerCase();
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return t("common.never").toLowerCase();
  if (minutes < 2) return t("common.justNow").toLowerCase();
  if (minutes < 60) return t("settings.machines.minAgo", { minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("settings.machines.hoursAgo", { hours });
  return format.formatDate(at);
}

const ROUTE_KEYS: Record<Machine["route"], MessageKey> = {
  local: "settings.machines.routeLocal",
  direct: "settings.machines.routeDirect",
  linked: "settings.machines.routeLinked",
  none: "settings.machines.routeNone",
};

/** A machine select for "Where coding work runs": this machine, or one T3 links. */
export function MachineSelect({ label, value, onChange, machines, allowEmpty, inSettings }: {
  label: string; value: CodingMachine | null; onChange: (machine: CodingMachine | null) => void; machines: Machine[]; allowEmpty?: string; inSettings?: boolean;
}) {
  const t = useT();
  const localLabel = t("bots.create.thisMachine");
  const options: CodingMachine[] = [LOCAL, ...machines.filter((m) => !m.local).map((m) => ({ environmentId: m.environmentId, label: m.label }))];
  // A saved machine T3 no longer lists stays selectable, so the setting isn't lost without a word.
  if (value && !options.some((o) => o.environmentId === value.environmentId)) options.push({ ...value, label: t("settings.machines.notLinked", { label: value.label }) });
  const optionLabel = (option: CodingMachine) => option.environmentId === LOCAL.environmentId ? localLabel : option.label;
  const change = (id: string) => onChange(options.find((option) => option.environmentId === id) ?? null);
  if (inSettings) {
    const pairs: (readonly [string, string])[] = options.map((option) => [option.environmentId, optionLabel(option)]);
    if (allowEmpty !== undefined) pairs.unshift(["", allowEmpty]);
    return <Select label={label} className="max-w-48" value={value?.environmentId ?? ""} onChange={change} options={pairs} />;
  }
  return <select aria-label={label} value={value?.environmentId ?? ""} onChange={(event) => change(event.target.value)}
    className="h-8 max-w-48 rounded-lg border border-line bg-elevated px-2 text-[13px] outline-none">
    {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
    {options.map((option) => <option key={option.environmentId} value={option.environmentId}>{optionLabel(option)}</option>)}
  </select>;
}

/** Preferred machine, and where work goes while it's away. `inherit` adds "use the default" (per Bot). */
export function CodingWorkRows({ value, onChange, machines, inherit, inSettings }: { value: CodingWork | null; onChange: (work: CodingWork | null) => void; machines: Machine[]; inherit?: string; inSettings?: boolean }) {
  const t = useT();
  const custom = !inherit || value !== null;
  const preferred = custom ? value?.preferred ?? LOCAL : null;
  return <>
    <Row title={t("settings.machines.preferredTitle")} desc={t("settings.machines.preferredDesc")}>
      <MachineSelect inSettings={inSettings} label={t("settings.machines.preferredTitle")} value={preferred} machines={machines} allowEmpty={inherit}
        onChange={(machine) => onChange(machine ? { preferred: machine, fallback: machine.environmentId === LOCAL.environmentId ? null : value?.fallback ?? LOCAL } : null)} />
    </Row>
    {preferred && preferred.environmentId !== LOCAL.environmentId && <Row title={t("settings.machines.fallbackTitle")} desc={t("settings.machines.fallbackDesc", { machine: preferred.label })}>
      <MachineSelect inSettings={inSettings} label={t("settings.machines.fallbackMachine")} value={value?.fallback ?? LOCAL} machines={machines.filter((m) => m.environmentId !== preferred.environmentId)}
        onChange={(machine) => onChange({ preferred, fallback: machine ?? LOCAL })} />
    </Row>}
  </>;
}

function MachineRow({ machine }: { machine: Machine }) {
  const t = useT();
  const format = useFormat();
  const Icon = machine.laptop ? Laptop : Server;
  const unreachable = machine.threebotStatus === "unreachable";
  const gateway = unreachable ? threebotUnreachable(machine)
    : machine.threebotStatus === "unknown" ? t("settings.machines.threebotStatusUnknown")
    : machine.threebotVersion ? t("settings.machines.threebotVersion", { version: machine.threebotVersion })
    : machine.local ? null : t("settings.machines.noThreebot");
  const machineLabel = machine.local && machine.label === "This machine" ? t("bots.create.thisMachine") : machine.label;
  const details = [
    machine.local ? t("bots.create.thisMachine") : machine.status === "online" ? t("settings.machines.seenJustNow") : t("settings.machines.lastSeen", { when: ago(machine.lastSeenAt, t, format) }),
    machine.t3Version ? t("settings.machines.t3Version", { version: machine.t3Version }) : t("settings.machines.t3VersionUnknown"),
    gateway,
    machine.tailscaleHost ? "Tailscale" : null,
    machine.canHandoff ? t("settings.machines.handoffReady") : null,
  ].filter(Boolean).join(" · ");
  return <div className="machine-row flex items-start gap-3 px-5 py-3.5" data-machine={machine.environmentId} data-machine-status={machine.status}>
    <span className="mt-0.5 grid size-8 flex-none place-items-center rounded-[10px] border border-line text-muted"><Icon size={16} /></span>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-[14.5px]">
        <span className="font-medium">{machineLabel}</span>
        <span className={clsx("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px]", machine.status === "online" ? "bg-success/15 text-success" : machine.status === "asleep" ? "bg-attention/15 text-attention" : "bg-danger/15 text-danger")}>
          <span aria-hidden="true" className={clsx("size-1.5 rounded-full", machineDot(machine.status))} />{machineStatusLabel(machine.status, t)}
        </span>
        {machine.local && <HostResourcesBadge />}
      </div>
      <div className="mt-0.5 text-[12.5px] text-muted">{details}</div>
      {unreachable && <div className="mt-0.5 flex items-center text-[12px] text-muted">{t("settings.machines.unreachableHelp", { machine: machineLabel })}<HelpTip topic="gateway" /></div>}
      {unreachable && machine.threebotError && <div className="mt-1 break-words text-[12px] leading-4 text-danger" data-machine-diagnostic>
        {machine.threebotError}
        <PeerDiagnosticMeta diagnostic={machine.threebotDiagnostic} />
      </div>}
      <div className="mt-0.5 flex items-center text-[12px] text-muted">{t(ROUTE_KEYS[machine.route])}{!machine.local && <HelpTip topic="route" />}</div>
    </div>
    {!machine.local && <PairControl machine={machine} />}
  </div>;
}

type JoinCodeState = Awaited<ReturnType<typeof api.clusterCreateJoinCode>>;

function ClusterSyncGroup({ machines, cluster, joinCode, setJoinCode, reload, bumpClusterGen }: {
  machines: Machine[];
  cluster: ClusterState | null;
  joinCode: JoinCodeState | null;
  setJoinCode: (value: JoinCodeState | null) => void;
  reload: () => void;
  bumpClusterGen: () => number;
}) {
  const t = useT();
  const format = useFormat();
  const [joining, setJoining] = useState(false);
  const [peerUrl, setPeerUrl] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinDiagnostic, setJoinDiagnostic] = useState<PeerDiagnostic | null>(null);
  const [busy, setBusy] = useState(false);
  const makeCodeGenRef = useRef(0);

  if (!cluster?.enabled) return null;

  const { primaryUrl, primaryUrlAccess } = joinCode?.primaryUrl === undefined ? cluster : joinCode;
  const candidates = machines.flatMap((machine) => {
    if (machine.local || machine.threebotStatus !== "detected" || !machine.threebotUrl) return [];
    try {
      const url = new URL(machine.threebotUrl);
      return url.protocol === "https:" && url.origin === machine.threebotUrl ? [{ machine, url: url.origin }] : [];
    } catch { return []; }
  });
  const unreachable = machines.filter((machine) => !machine.local && machine.threebotStatus === "unreachable");
  const copy = (value: string, message: string) => void copyText(value).then(() => toast(message), () => toast(t("settings.machines.copyError")));

  const makeCode = async () => {
    setBusy(true);
    const codeGen = ++makeCodeGenRef.current;
    bumpClusterGen();
    try {
      const created = await api.clusterCreateJoinCode();
      if (codeGen === makeCodeGenRef.current) {
        bumpClusterGen();
        setJoinCode(created);
      }
    }
    catch (e) { toast(e instanceof Error ? e.message : t("settings.machines.joinCodeError")); }
    finally { setBusy(false); }
  };
  const submitJoin = async () => {
    setBusy(true);
    setJoinError(null);
    setJoinDiagnostic(null);
    try {
      const joined = await api.clusterJoin(peerUrl.trim(), codeInput.trim());
      setJoining(false); setCodeInput("");
      toast(joined.synced.error ? t("settings.machines.joinedSyncFailed", { error: joined.synced.error }) : t("settings.machines.joinedCluster"));
      reload();
      void refreshBots();
    } catch (e) {
      const msg = e instanceof Error ? e.message : t("settings.machines.joinError");
      setJoinError(msg);
      setJoinDiagnostic(extractPeerDiagnostic(e));
      toast(msg);
    }
    finally { setBusy(false); }
  };
  const syncNow = async () => {
    setBusy(true);
    try {
      const { results } = await api.clusterSync();
      const ok = results.filter((r) => !r.error).length;
      toast(results.length ? t("settings.machines.syncedToast", { ok, total: results.length }) : t("settings.machines.noPeersToSync"));
      reload();
      void refreshBots();
    } catch (e) { toast(e instanceof Error ? e.message : t("settings.machines.syncFailed")); }
    finally { setBusy(false); }
  };

  return <Group title={<TitleWithHelp topic="nodeSync">{t("settings.machines.nodeSyncTitle")}</TitleWithHelp>}>
    <div className="px-5 py-3.5 text-[12.5px] text-muted">
      {t("settings.machines.nodeSyncDescBefore")}<strong>{t("settings.machines.joinAnotherNode")}</strong>{t("settings.machines.nodeSyncDescAfter")}
    </div>
    <DeletionQuestions questions={cluster.deletionQuestions ?? []} busy={busy} setBusy={setBusy} reload={reload} />
    {cluster.peers.map((peer) => (
      <div key={peer.url} className="flex items-start gap-3 border-t border-line px-5 py-3 text-[13px]">
        <div className="min-w-0 flex-1">
          <div className="font-medium">{peer.label}</div>
          <div className="truncate font-mono text-[11.5px] text-muted">{peer.url}{!peer.lastError && ` · ${t("settings.machines.syncedAt", { when: ago(peer.lastSyncedAt, t, format) })}`}</div>
          {peer.lastError && <div className="mt-1 break-words text-[12px] leading-4 text-danger" data-peer-error>
            {peer.lastError}
            <PeerDiagnosticMeta diagnostic={peer.lastDiagnostic} />
          </div>}
        </div>
        <Pill variant="ghost" disabled={busy} onClick={() => void api.clusterRemovePeer(peer.url).then(reload)}>{t("common.remove")}</Pill>
      </div>
    ))}
    {joinCode && (
      <div className="space-y-2 border-t border-line px-5 py-3 text-[12.5px]">
        <div className="text-muted">{t("settings.machines.addressCodeHelp")}</div>
        {primaryUrl ? <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center">{primaryUrlAccess === "private" ? t("settings.machines.privateAddress") : primaryUrlAccess === "public" ? t("settings.machines.publicAddress") : t("settings.machines.nodeAddress")}<HelpTip topic="primaryAddress" /></span>
          <span className="select-all break-all font-mono">{primaryUrl}</span>
          <Pill variant="soft" onClick={() => copy(primaryUrl, t("settings.machines.addressCopied"))}>{t("settings.machines.copyAddress")}</Pill>
        </div> : <div className="text-muted">{t("settings.machines.noPrivateHttps")}</div>}
        {primaryUrlAccess === "public" && <div className="text-muted">{t("settings.machines.publicHttpsNoteBefore")} <code>THREEBOT_CLUSTER_PEER_ORIGINS</code> {t("settings.machines.publicHttpsNoteAfter")}</div>}
        {primaryUrlAccess === "unverified" && <div className="text-muted">{t("settings.machines.unverifiedAddress")}</div>}
        <div className="flex flex-wrap items-center gap-2">
          <span className="select-all font-mono text-[14px] font-medium">{joinCode.code}</span>
          <Pill variant="soft" onClick={() => copy(joinCode.code, t("settings.machines.codeCopied"))}>{t("settings.machines.copyCode")}</Pill>
          <HelpTip topic="joinCode" />
        </div>
      </div>
    )}
    {joining && (
      <form className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3" onSubmit={(e) => { e.preventDefault(); void submitJoin(); }}>
        <p className="w-full text-[12px] leading-5 text-muted">
          {t("settings.machines.joiningHelpBefore")}<strong>{t("settings.machines.generateJoinCode")}</strong>{t("settings.machines.joiningHelpAfter")}
        </p>
        {candidates.length > 0 && <div className="flex w-full flex-wrap gap-2">
          {candidates.map(({ machine, url }) => <Pill key={machine.environmentId} variant="soft" type="button" aria-pressed={peerUrl === url} onClick={() => setPeerUrl(url)}>
            {machine.label} · <span className="break-all font-mono">{url}</span>
          </Pill>)}
        </div>}
        {unreachable.length > 0 && <ul className="w-full space-y-1 text-[12px] text-muted">
          {unreachable.map((machine) => <li key={machine.environmentId} className="break-words">
            {machine.label} · {threebotUnreachable(machine)}{machine.threebotUnreachableUrl && <> · <span className="break-all font-mono">{machine.threebotUnreachableUrl}</span></>}
            {machine.threebotError && <div className="mt-0.5 text-danger">{machine.threebotError}</div>}
          </li>)}
        </ul>}
        <input type="url" aria-label={t("settings.machines.primaryAddressAria")} value={peerUrl} onChange={(e) => { setPeerUrl(e.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="https://truenas.ts.net:8443" className="settings-input min-w-48 flex-1" />
        <HelpTip topic="primaryAddress" />
        <input aria-label={t("settings.machines.joinCodeAria")} value={codeInput} onChange={(e) => { setCodeInput(e.target.value); setJoinError(null); setJoinDiagnostic(null); }} placeholder="TB-XXXXXX-..." className="settings-input w-44 font-mono" />
        <HelpTip topic="joinCode" />
        <Pill type="submit" disabled={busy || !peerUrl.trim() || !codeInput.trim()}>{busy ? t("settings.machines.joining") : t("settings.machines.join")}</Pill>
        <Pill variant="ghost" type="button" onClick={() => { setJoining(false); setJoinError(null); setJoinDiagnostic(null); }}>{t("common.cancel")}</Pill>
        {joinError && <div role="alert" className="w-full rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] leading-5 text-danger">
          <div className="break-words">{joinError}</div>
          <PeerDiagnosticMeta diagnostic={joinDiagnostic} />
        </div>}
      </form>
    )}
    <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
      <Pill variant="soft" disabled={busy} onClick={() => void makeCode()}>{t("settings.machines.generateJoinCode")}</Pill>
      <Pill variant="soft" disabled={busy} onClick={() => setJoining((v) => !v)}>{t("settings.machines.joinAnotherNode")}</Pill>
      {cluster.peers.length > 0 && <Pill variant="ghost" disabled={busy} onClick={() => void syncNow()}><RefreshCw size={13} /> {t("settings.machines.syncNow")}</Pill>}
    </div>
  </Group>;
}

export function MachinesPane({ save }: { save: (patch: { codingWork: CodingWork | null }) => Promise<boolean> }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const settings = useApp((s) => s.settings);
  const [state, setState] = useState<{ loading: boolean; linksSupported: boolean }>({ loading: true, linksSupported: true });
  const [cluster, setCluster] = useState<ClusterState | null>(null);
  const [joinCode, setJoinCode] = useState<JoinCodeState | null>(null);
  const [access, setAccess] = useState<AccessState | null>(null);
  const [wizard, setWizard] = useState<{ goal: ConnectionKind | null } | null>(null);
  const clusterGenRef = useRef(0);
  const bumpClusterGen = () => ++clusterGenRef.current;
  const reloadCluster = () => {
    const gen = ++clusterGenRef.current;
    void api.clusterStatus().then((next) => {
      if (gen !== clusterGenRef.current) return;
      setCluster(next);
      setJoinCode((current) => {
        if (!current) return null;
        if (!next.enabled || !next.activeJoinCode || next.activeJoinCode.expiresAt !== current.expiresAt) return null;
        return current;
      });
    }).catch(() => {});
  };
  const reloadAccess = () => void api.access().then(setAccess).catch(() => setAccess(null));
  useEffect(() => {
    void loadMachines(true).then((result) => setState({ loading: false, linksSupported: result?.linksSupported ?? false }));
    reloadCluster();
    reloadAccess();
    // Sync also runs by itself, and may leave a question.
    const timer = setInterval(() => { if (!document.hidden) reloadCluster(); }, 15_000);
    return () => clearInterval(timer);
  }, []);
  const list = machines ?? [];
  return <>
    <p className="mb-4 text-[13px] text-muted">{t("settings.machines.intro")}</p>
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <Pill onClick={() => setWizard({ goal: null })}><Compass size={14} aria-hidden="true" />{t("common.guidedSetup")}</Pill>
      <span className="text-[12.5px] text-muted">{t("settings.machines.guidedSetupDesc")}</span>
    </div>
    <ConnectionTypes access={access} machines={machines} cluster={cluster} onSetUp={(goal) => setWizard({ goal })} />
    {!state.loading && !state.linksSupported && <div role="note" className="mb-4 rounded-xl bg-active p-3.5 text-[13px] text-muted">{t("settings.machines.linksUnsupported")}</div>}
    <Group title={<TitleWithHelp topic="machineLinking">{t("settings.pane.machines")}</TitleWithHelp>}>
      {machines === null ? <div role="status" className="grid h-20 place-items-center"><Spinner /></div> : list.map((machine) => <MachineRow key={machine.environmentId} machine={machine} />)}
      {machines !== null && list.length === 1 && <div className="px-5 py-3.5 text-[12.5px] text-muted">{t("settings.machines.noOtherMachines")}</div>}
    </Group>
    <Group title={<TitleWithHelp topic="codingWork">{t("bots.details.codingWorkTitle")}</TitleWithHelp>}>
      <CodingWorkRows inSettings value={settings?.codingWork ?? null} machines={list} onChange={(codingWork) => void save({ codingWork })} />
    </Group>
    <ClusterSyncGroup machines={list} cluster={cluster} joinCode={joinCode} setJoinCode={setJoinCode} reload={reloadCluster} bumpClusterGen={bumpClusterGen} />
    <p className="text-[12.5px] text-muted">{t("settings.machines.codingWorkNoteBefore")} <code>t3 auth pairing create</code> {t("settings.machines.codingWorkNoteAfter")}<HelpTip topic="pairingCode" /></p>
    {wizard && <RemoteSetupWizard initialGoal={wizard.goal} onClose={() => { setWizard(null); reloadCluster(); reloadAccess(); void loadMachines(true); }} />}
  </>;
}
