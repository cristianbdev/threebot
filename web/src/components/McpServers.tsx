// MCP servers: Settings → MCP servers (every Bot), a Bot's own list in Details, the add/edit sheet and
// T3's sign-in. Secrets are write-only: a stored one shows as "Stored" with Replace, never its value.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, KeyRound, Lock, Plus, Trash2 } from "lucide-react";
import { Group } from "./SettingsParts";
import { Modal, Pill, Spinner, Switch } from "./ui";
import { loadMachines, toast, useApp } from "../store";
import type { Bot, TurnItem } from "../lib/types";
import { asInput, markSignedIn, mcpApi, onMcpChange, serverSummary, signedInSince, signInNotices, withoutSecrets, type McpEffective, type McpList, type McpServer, type McpServerInput, type McpSignInNotice, type McpValueInput } from "../lib/mcp";

const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

function useMcpList() {
  const [list, setList] = useState<McpList | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);
  // Only the newest answer counts: reloads can overlap and finish out of order.
  const reload = useCallback(() => {
    const request = ++latest.current;
    return mcpApi.list().then((value) => { if (request === latest.current) { setList(value); setError(""); } },
      (e: unknown) => { if (request === latest.current) setError(errorText(e, "Couldn't load MCP servers")); });
  }, []);
  useEffect(() => { void reload(); return onMcpChange(() => void reload()); }, [reload]);
  return { list, error, reload };
}

/** Sign-in notices in the given threads' loaded items, newest per server, minus the ones signed in since. */
function useSignInNotices(threadIds: (string | null)[]) {
  const threadData = useApp((s) => s.threadData);
  const [signedIn, setSignedIn] = useState(0);
  useEffect(() => onMcpChange(() => setSignedIn((n) => n + 1)), []);
  const key = threadIds.join("\n");
  const notices = useMemo(() => threadIds.flatMap((id) => (id ? signInNotices(Object.values(threadData[id]?.items ?? {}) as TurnItem[]) : [])),
    // `key` stands for the ids; `signedIn` re-reads after a sign-in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadData, key, signedIn]);
  return { notices };
}

// ---------- Settings → MCP servers ----------
export function McpServersPane() {
  const { list, error, reload } = useMcpList();
  const bots = useApp((s) => s.bots);
  const { notices } = useSignInNotices(Object.values(bots).map((bot) => bot.mainThreadId));
  const [editing, setEditing] = useState<{ name: string | null; copy?: { name: string; server: McpServer } } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  if (!list) return error ? <p role="alert" className="px-1 text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-32 place-items-center"><Spinner /></div>;
  if (!list.supported) return <Unsupported />;
  const names = Object.keys(list.servers).sort();
  const toggle = async (name: string, on: boolean) => {
    setBusy(name);
    try { await mcpApi.save(name, asInput(list.servers[name], on)); await reload(); }
    catch (e) { toast(errorText(e, "Couldn't change the server")); }
    finally { setBusy(null); }
  };
  return <>
    <SignInBanners notices={notices} />
    <Group title="On every Bot">
      {names.length === 0 && <p className="px-4 py-3.5 text-[13px] text-muted">No MCP servers yet. Add one to give your Bots its tools.</p>}
      {names.map((name) => <ServerRow key={name} name={name} summary={serverSummary(list.servers[name])} tag={exceptions(list, name, bots)} enabled={list.servers[name].enabled} busy={busy === name}
        needsSignIn={notices.some((notice) => notice.server === name)} onOpen={() => setEditing({ name })} onToggle={(on) => void toggle(name, on)} />)}
    </Group>
    <Pill onClick={() => setEditing({ name: null })}><Plus size={14} /> Add server</Pill>
    <p className="mt-4 px-1 text-[12.5px] leading-5 text-muted">Bots get changes when their next session starts. Open a server to choose which Bots get it.</p>
    <CopyFromMachine taken={names} onCopy={(copy) => setEditing({ name: null, copy })} />
    {editing && <ServerEditor name={editing.name} initialName={editing.copy?.name} server={editing.name ? list.servers[editing.name] : editing.copy?.server} taken={names}
      list={editing.name ? list : undefined} reload={reload} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
  </>;
}

/** "Off for Beta" or "On for 2 Bots": the Bots that differ from the server's own switch. */
function exceptions(list: McpList, name: string, bots: Record<string, Bot>) {
  const on = list.servers[name].enabled;
  const differ = Object.values(bots).filter((bot) => bot.projectId && (list.projects[bot.projectId]?.[name]?.enabled ?? on) !== on);
  if (!differ.length) return undefined;
  return `${on ? "Off" : "On"} for ${differ.length === 1 ? differ[0].name : `${differ.length} Bots`}`;
}

// ---------- Copy a server from a linked machine ----------
/** Another machine's servers through T3's link. Only the definition comes over; secrets are entered again here. */
function CopyFromMachine({ taken, onCopy }: { taken: string[]; onCopy: (copy: { name: string; server: McpServer }) => void }) {
  const machines = useApp((s) => s.machines);
  const [open, setOpen] = useState<string | null>(null);
  const [servers, setServers] = useState<Record<string, McpServer> | null | "unsupported">(null);
  const [error, setError] = useState("");
  useEffect(() => { if (!machines) void loadMachines(); }, [machines]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setServers(null); setError("");
    mcpApi.machine(open).then((result) => { if (live) setServers(result.supported ? result.servers : "unsupported"); },
      (e: unknown) => { if (live) setError(errorText(e, "That machine didn't answer")); });
    return () => { live = false; };
  }, [open]);
  const linked = (machines ?? []).filter((machine) => !machine.local && machine.route !== "none");
  if (!linked.length) return null;
  const show = (environmentId: string) => setOpen(open === environmentId ? null : environmentId);
  return <div className="mt-6"><Group title="Copy from another machine">
    {linked.map((machine) => <div key={machine.environmentId} className="border-b border-line last:border-0">
      <button type="button" onClick={() => show(machine.environmentId)} aria-expanded={open === machine.environmentId} className="flex w-full items-center px-4 py-3 text-left text-[13.5px]">
        <span className="flex-1">{machine.label}</span><span className="text-[12.5px] text-muted">{open === machine.environmentId ? "Hide" : "Show servers"}</span>
      </button>
      {open === machine.environmentId && <div className="px-4 pb-3">
        {error ? <p role="alert" className="text-[13px] text-danger">{error}</p>
          : servers === null ? <div role="status" className="py-2"><Spinner /></div>
          : servers === "unsupported" ? <p className="text-[13px] text-muted">That machine's T3 Code can't share its MCP servers.</p>
          : !Object.keys(servers).length ? <p className="text-[13px] text-muted">No MCP servers there.</p>
          : Object.keys(servers).sort().map((name) => <div key={name} className="flex items-center gap-3 py-1.5">
            <span className="min-w-0 flex-1"><span className="block text-[13px]">{name}{taken.includes(name) && <span className="text-muted"> · here too</span>}</span>
              <span className="block truncate font-mono text-[12px] text-muted">{serverSummary(servers[name])}</span></span>
            <Pill variant="soft" onClick={() => onCopy({ name, server: withoutSecrets(servers[name]) })} aria-label={`Copy ${name}`}><Copy size={13} /> Copy</Pill>
          </div>)}
      </div>}
    </div>)}
  </Group></div>;
}

function Unsupported() {
  return <p className="px-1 text-[13px] leading-5 text-muted">This T3 Code can't manage MCP servers. Update T3 Code to add servers here.</p>;
}

function ServerRow({ name, summary, tag, enabled, busy, needsSignIn, onOpen, onToggle }: {
  name: string; summary: string; tag?: string; enabled: boolean; busy?: boolean; needsSignIn?: boolean; onOpen?: () => void; onToggle: (on: boolean) => void;
}) {
  const labelId = useId();
  return <div className="flex items-center gap-3 border-b border-line px-4 py-3 last:border-0">
    <button type="button" onClick={onOpen} disabled={!onOpen} className="min-w-0 flex-1 text-left disabled:cursor-default">
      <span id={labelId} className="flex items-center gap-2 text-[13.5px]">{name}
        {tag && <span className="rounded-full bg-pill-soft px-2 py-px text-[11px] text-muted">{tag}</span>}
        {needsSignIn && <span className="rounded-full bg-pill-soft px-2 py-px text-[11px] text-attention">Needs sign-in</span>}
      </span>
      <span className="mt-0.5 block truncate font-mono text-[12px] text-muted">{summary}</span>
    </button>
    <Switch checked={enabled} onChange={onToggle} labelledBy={labelId} busy={busy} disabled={busy} />
  </div>;
}

// ---------- A Bot's MCP servers (Details) ----------
export function BotMcpSection({ bot }: { bot: Bot }) {
  const { list, error, reload } = useMcpList();
  const { notices } = useSignInNotices([bot.mainThreadId]);
  const [editing, setEditing] = useState<{ name: string | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const projectId = bot.projectId;
  // T3's own word on what the Bot's sessions get, re-read with the list.
  // Kept with the list and Bot it answers, so it never speaks for another Bot or an older list.
  const [effective, setEffective] = useState<{ list: McpList; projectId: string; servers: McpEffective[] | null } | null>(null);
  useEffect(() => {
    if (!projectId || !list?.supported) return;
    let live = true;
    mcpApi.effective(projectId).then((value) => { if (live) setEffective({ list, projectId, servers: value.servers }); }, () => {});
    return () => { live = false; };
  }, [projectId, list]);
  if (!projectId || (list && !list.supported)) return null;
  const own = list?.projects[projectId] ?? {};
  const rows = list ? [...new Set([...Object.keys(list.servers), ...Object.keys(own)])].sort().flatMap((name) => {
    const local = own[name], global = list.servers[name];
    const server = local?.url !== undefined || local?.command !== undefined ? local : global;
    if (!server) return [];
    const ownServer = server === local;
    const live = effective?.list === list && effective.projectId === projectId ? effective.servers?.find((entry) => entry.name === name)?.enabled : undefined;
    return [{ name, server, ownServer, enabled: live ?? (local ?? global).enabled, globalEnabled: global?.enabled ?? false }];
  }) : [];
  const change = async (row: (typeof rows)[number], on: boolean) => {
    setBusy(row.name);
    try {
      // A Bot's own server is saved whole; a global one gets a switch, or none when it matches every Bot.
      if (row.ownServer) await mcpApi.saveForBot(projectId, row.name, asInput(row.server, on));
      else if (on === row.globalEnabled) await mcpApi.inherit(projectId, row.name);
      else await mcpApi.saveForBot(projectId, row.name, { enabled: on });
      await reload();
    } catch (e) { toast(errorText(e, "Couldn't change the server")); }
    finally { setBusy(null); }
  };
  return <div className="details-mcp mb-5">
    <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted">MCP servers
      <button onClick={() => setEditing({ name: null })} disabled={!list} aria-label={`Add an MCP server for ${bot.name}`} className="ml-auto flex min-h-9 items-center gap-1 text-fg disabled:opacity-40"><Plus size={14} /> Add</button>
    </div>
    <SignInBanners notices={notices} />
    <div className="overflow-hidden rounded-2xl bg-card">
      {!list && (error ? <p role="alert" className="px-3.5 py-3 text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-16 place-items-center"><Spinner /></div>)}
      {list && rows.length === 0 && <p className="px-3.5 py-3 text-[13px] text-muted">No MCP servers. Add one for {bot.name}, or for every Bot in Settings.</p>}
      {rows.map((row) => <ServerRow key={row.name} name={row.name} summary={serverSummary(row.server)} tag={row.ownServer ? `${bot.name} only` : undefined}
        enabled={row.enabled} busy={busy === row.name} needsSignIn={notices.some((notice) => notice.server === row.name)}
        onOpen={row.ownServer ? () => setEditing({ name: row.name }) : undefined} onToggle={(on) => void change(row, on)} />)}
    </div>
    {editing && <ServerEditor projectId={projectId} botName={bot.name} name={editing.name} server={editing.name ? own[editing.name] : undefined}
      taken={rows.map((row) => row.name)} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />}
  </div>;
}

// ---------- Add / edit ----------
type Variable = { id: number; name: string; value: string; secret: boolean; stored: boolean };
let nextVariableId = 1;
const CREDENTIAL = /auth|token|key|secret|passw|cookie|bearer/i;

function variablesOf(values: McpServer["env"] = {}): Variable[] {
  return Object.entries(values).map(([name, value]) => typeof value === "string"
    ? { id: nextVariableId++, name, value, secret: false, stored: false }
    : { id: nextVariableId++, name, value: "", secret: true, stored: value.stored });
}

function ServerEditor({ name: existing, initialName, server, taken, list, reload, projectId, botName, onClose, onSaved }: {
  name: string | null; initialName?: string; server?: McpServer; taken: string[]; list?: McpList; reload?: () => Promise<void>; projectId?: string; botName?: string; onClose: () => void; onSaved: () => void;
}) {
  const [name, setName] = useState(existing ?? initialName ?? "");
  const [kind, setKind] = useState<"http" | "stdio">(server?.command !== undefined ? "stdio" : "http");
  const [url, setUrl] = useState(server?.url ?? "");
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [variables, setVariables] = useState<Variable[]>(() => variablesOf(server?.command !== undefined ? server.env : server?.headers));
  const [oauth, setOauth] = useState(Boolean(server?.oauth));
  const [clientId, setClientId] = useState(server?.oauth?.clientId ?? "");
  const storedClientSecret = typeof server?.oauth?.clientSecret === "object" && server.oauth.clientSecret.stored;
  const [clientSecret, setClientSecret] = useState<Variable>({ id: 0, name: "clientSecret", value: "", secret: true, stored: storedClientSecret });
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  // What stopped a save: a check that couldn't reach the server, or one that needs its sign-in. Both keep
  // "Save anyway" next to the message, because saving an offline or not-yet-signed-in server is still allowed.
  const [problem, setProblem] = useState<{ tone: "error" | "sign-in"; text: string; saveAnyway?: boolean } | null>(null);
  const nameError = !existing && name && (!/^[a-z][a-z0-9_-]{0,47}$/.test(name) ? "Lowercase letters, digits, - and _, starting with a letter."
    : name === "t3-code" || name === "t3-code-direct" ? "That name is T3 Code's own." : taken.includes(name) ? "A server already has this name." : "");
  const update = (id: number, patch: Partial<Variable>) => setVariables((list) => list.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  const valueOf = (v: Variable): McpValueInput | null => v.stored ? { stored: true } : v.secret ? (v.value ? { secret: v.value } : null) : v.value;

  const input = (): McpServerInput => {
    const values: Record<string, McpValueInput> = {};
    for (const v of variables) {
      if (!v.name.trim()) continue;
      const value = valueOf(v);
      if (value === null) throw new Error(`Enter the value for ${v.name.trim()}.`);
      if (Object.hasOwn(values, v.name.trim())) throw new Error(`${v.name.trim()} is there twice.`);
      values[v.name.trim()] = value;
    }
    if (kind === "stdio") return { enabled, command: command.trim(), args: args.split("\n").map((a) => a.trim()).filter(Boolean), env: values };
    const secret = valueOf(clientSecret);
    if (oauth && !clientId.trim()) throw new Error("Enter the OAuth client ID, or remove the OAuth client.");
    // A stored secret, or one left behind on the machine a server was copied from, needs a value here.
    if (oauth && server?.oauth?.clientSecret !== undefined && !secret) throw new Error(storedClientSecret ? "Enter the new client secret." : "Enter the client secret.");
    return { enabled, url: url.trim(), headers: values, ...(oauth ? { oauth: { clientId: clientId.trim(), ...(secret ? { clientSecret: secret } : {}) } } : {}) };
  };
  const check = async (body: McpServerInput) => {
    setChecking(true); setProblem(null); setNotice("");
    try {
      const result = await mcpApi.verify(name, body, projectId);
      const stored = result.withheld?.length ? " Stored secrets can't be read for a test." : "";
      if (result.status === "auth-required") {
        // Reachable, but a Bot can't use it until someone signs in. That is the user's call to save.
        setProblem({ tone: "sign-in", text: `Needs sign-in: ${result.message ?? "the server is reachable, but a Bot can't use it until someone signs in."}${stored}`, saveAnyway: true });
      } else {
        setNotice(result.status === "skipped" ? "This server is off, so it wasn't checked."
          : `Found ${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}.${stored}`);
      }
      return result;
    } catch (e) {
      setProblem({ tone: "error", text: errorText(e, "Couldn't verify the server"), saveAnyway: true });
      return null;
    } finally { setChecking(false); }
  };
  const save = async (force = false) => {
    if (busy || checking) return;
    setProblem(null); setNotice("");
    let body: McpServerInput;
    try { body = input(); } catch (e) { setProblem({ tone: "error", text: errorText(e, "Check the fields") }); return; }
    // A server that is off never needs a live handshake. A check that fails, or one that asks for a sign-in,
    // stops here with "Save anyway" beside the message: that button skips the check it already failed.
    if (!force && body.enabled !== false) {
      const result = await check(body);
      if (result === null || result.status === "auth-required") return;
    }
    setBusy(true);
    try {
      if (projectId) await mcpApi.saveForBot(projectId, name, body); else await mcpApi.save(name, body);
      onSaved();
    } catch (e) { setProblem({ tone: "error", text: errorText(e, "Couldn't save the server") }); setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { if (projectId) await mcpApi.inherit(projectId, name); else await mcpApi.remove(name); onSaved(); }
    catch (e) { setProblem({ tone: "error", text: errorText(e, "Couldn't remove the server") }); setBusy(false); }
  };
  const ready = name && !nameError && (kind === "http" ? /^https?:\/\/\S+$/i.test(url.trim()) : command.trim());
  const label = kind === "http" ? "Header" : "Environment variable";
  // The same region is always mounted and only its text changes, so a screen reader hears the busy line and
  // the result without the region appearing already populated.
  const status = busy ? "Saving…" : checking ? "Verifying…" : notice;
  return <Modal onClose={onClose} title={existing ? existing : projectId ? `Add a server for ${botName}` : "Add an MCP server"} className="w-[min(560px,94vw)]">
    <form className="dialog-body flex flex-1 flex-col gap-4 p-4 sm:p-5" onSubmit={(e) => { e.preventDefault(); if (ready && !busy && !checking) void save(); }}>
      {!existing && <Field label="Name" hint={nameError || "Agents see its tools as mcp__name__tool."} error={Boolean(nameError)}>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value.trim())} placeholder="work-docs" autoCapitalize="off" autoCorrect="off" spellCheck={false} className="settings-input w-full" />
      </Field>}
      <div role="radiogroup" aria-label="Server type" className="flex gap-1 rounded-full bg-card p-1 text-[13px]">
        {([["http", "URL"], ["stdio", "Command"]] as const).map(([value, text]) => <button key={value} type="button" role="radio" aria-checked={kind === value}
          onClick={() => { if (value !== kind) { setKind(value); setVariables([]); } }} className={`h-8 flex-1 rounded-full ${kind === value ? "bg-elevated shadow-sm" : "text-muted"}`}>{text}</button>)}
      </div>
      {kind === "http" ? <Field label="URL"><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" inputMode="url" autoCapitalize="off" spellCheck={false} className="settings-input w-full" /></Field>
        : <>
          <Field label="Command"><input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" autoCapitalize="off" spellCheck={false} className="settings-input w-full" /></Field>
          <Field label="Arguments" hint="One per line."><textarea value={args} onChange={(e) => setArgs(e.target.value)} rows={3} placeholder={"-y\nexample-mcp"} spellCheck={false} className="settings-input w-full py-2 font-mono text-[13px]" /></Field>
        </>}
      <div>
        <div className="mb-1.5 text-[13px]">{kind === "http" ? "Headers" : "Environment variables"}</div>
        <div className="flex flex-col gap-2">
          {variables.map((v) => <VariableRow key={v.id} variable={v} label={label}
            onChange={(patch) => update(v.id, patch)} onRemove={() => setVariables((list) => list.filter((x) => x.id !== v.id))} />)}
          <button type="button" onClick={() => setVariables((list) => [...list, { id: nextVariableId++, name: "", value: "", secret: false, stored: false }])}
            className="flex h-9 items-center gap-1.5 self-start rounded-full px-2 text-[13px] text-muted hover:text-fg"><Plus size={14} /> Add {label.toLowerCase()}</button>
        </div>
      </div>
      {kind === "http" && (oauth ? <div className="flex flex-col gap-2 rounded-2xl bg-card p-3">
        <div className="flex items-center text-[13px]">OAuth client<button type="button" onClick={() => setOauth(false)} className="ml-auto text-[12.5px] text-muted hover:text-fg">Remove</button></div>
        <p className="text-[12px] leading-5 text-muted">Only for servers that need a client you registered with them, such as Google's. Claude and Codex use it.</p>
        <input value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label="Client ID" placeholder="Client ID" autoCapitalize="off" spellCheck={false} className="settings-input w-full" />
        <SecretInput variable={clientSecret} label="Client secret" onChange={(patch) => setClientSecret((v) => ({ ...v, ...patch }))} />
      </div> : <button type="button" onClick={() => setOauth(true)} className="flex h-9 items-center gap-1.5 self-start rounded-full px-2 text-[13px] text-muted hover:text-fg"><KeyRound size={14} /> Use my own OAuth client</button>)}
      <label className="flex items-center gap-3 text-[13.5px]"><span className="flex-1">On</span><Switch checked={enabled} onChange={setEnabled} label="On" /></label>
      {existing && list && reload && server && <WhichBots name={existing} server={server} list={list} reload={reload!} unsaved={enabled !== server.enabled} />}
      <div className={status ? "flex items-center gap-2 text-[13px] text-muted" : "sr-only"}>
        {(busy || checking) && <Spinner />}
        <div role="status" aria-live="polite" aria-atomic="true">{status}</div>
      </div>
      {problem && <div role="alert" className={`flex flex-col gap-2 rounded-2xl border border-line px-3.5 py-3 text-[13px] leading-5 sm:flex-row sm:items-center ${problem.tone === "sign-in" ? "text-attention" : "text-danger"}`}>
        <span className="min-w-0 flex-1 break-words">{problem.text}</span>
        {problem.saveAnyway && <Pill variant="soft" onClick={() => void save(true)} disabled={busy || checking} className="min-h-11 w-full justify-center sm:w-auto">Save anyway</Pill>}
      </div>}
      {enabled && <p className="text-[12px] leading-5 text-muted">Verify &amp; save checks the server first. Test checks it without saving.</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        {existing && <Pill variant="ghost" onClick={() => void remove()} disabled={busy || checking} className="min-h-11 w-full justify-center text-danger sm:w-auto"><Trash2 size={14} /> {projectId ? `Remove from ${botName}` : "Remove"}</Pill>}
        <div className="flex gap-2 sm:ml-auto">
          <Pill variant="ghost" onClick={() => { let body: McpServerInput; try { body = input(); } catch (e) { setProblem({ tone: "error", text: errorText(e, "Check the fields") }); return; } void check(body); }}
            disabled={!ready || busy || checking} className="min-h-11 flex-1 justify-center sm:flex-none">Test</Pill>
          <Pill variant="soft" onClick={onClose} disabled={busy || checking} className="min-h-11 flex-1 justify-center sm:flex-none">Cancel</Pill>
        </div>
        <Pill type="submit" disabled={!ready || busy || checking} className="min-h-11 w-full justify-center sm:w-auto">{busy ? "Saving…" : enabled ? "Verify & save" : "Save"}</Pill>
      </div>
      <p className="text-[12px] leading-5 text-muted"><Lock size={12} className="mr-1 inline align-[-1px]" />Secrets go to T3 Code's secret store. Threebot never shows them again.</p>
    </form>
  </Modal>;
}

/** Which Bots get a global server: a switch per Bot, saved at once as that Bot's own setting (T3's per-project switch). */
/** Disabled while the server's own switch has an unsaved change: each Bot's switch is kept relative to the saved one. */
function WhichBots({ name, server, list, reload, unsaved }: { name: string; server: McpServer; list: McpList; reload: () => Promise<void>; unsaved: boolean }) {
  const bots = Object.values(useApp((s) => s.bots)).filter((bot) => bot.projectId).sort((a, b) => a.name.localeCompare(b.name));
  const [busy, setBusy] = useState<string | null>(null);
  if (!bots.length) return null;
  const change = async (projectId: string, on: boolean) => {
    setBusy(projectId);
    try { if (on === server.enabled) await mcpApi.inherit(projectId, name); else await mcpApi.saveForBot(projectId, name, { enabled: on }); await reload(); }
    catch (e) { toast(errorText(e, "Couldn't change the server")); }
    finally { setBusy(null); }
  };
  return <div>
    <div className="mb-1.5 text-[13px]">Bots that get it{unsaved && <span className="text-muted"> · save first to change these</span>}</div>
    <div className="overflow-hidden rounded-2xl bg-card">
      {bots.map((bot) => {
        const own = list.projects[bot.projectId!]?.[name];
        const replaced = own?.url !== undefined || own?.command !== undefined;
        const labelId = `mcp-bot-${bot.projectId}`;
        return <div key={bot.projectId} className="flex min-h-12 items-center gap-3 border-b border-line px-3.5 py-2 last:border-0">
          <span id={labelId} className="min-w-0 flex-1 truncate text-[13.5px]">{bot.name}</span>
          {replaced ? <span className="text-[12.5px] text-muted">Has its own {name}</span>
            : <Switch checked={own?.enabled ?? server.enabled} onChange={(on) => void change(bot.projectId!, on)} labelledBy={labelId} busy={busy === bot.projectId} disabled={unsaved || busy === bot.projectId} />}
        </div>;
      })}
    </div>
  </div>;
}

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: boolean; children: React.ReactNode }) {
  return <label className="flex flex-col gap-1.5 text-[13px]">{label}{children}{hint && <span className={`text-[12px] ${error ? "text-danger" : "text-muted"}`}>{hint}</span>}</label>;
}

function VariableRow({ variable: v, label, onChange, onRemove }: { variable: Variable; label: string; onChange: (patch: Partial<Variable>) => void; onRemove: () => void }) {
  return <div className="flex flex-col gap-1.5 rounded-2xl bg-card p-2.5">
    <div className="flex items-center gap-2">
      <input value={v.name} disabled={v.stored} onChange={(e) => onChange({ name: e.target.value, ...(CREDENTIAL.test(e.target.value) && !v.value ? { secret: true } : {}) })}
        aria-label={`${label} name`} placeholder="Name" autoCapitalize="off" spellCheck={false} className="settings-input min-w-0 flex-1 font-mono text-[13px]" />
      <label className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-muted"><input type="checkbox" checked={v.secret} disabled={v.stored} onChange={(e) => onChange({ secret: e.target.checked })} />Secret</label>
      <button type="button" onClick={onRemove} aria-label={`Remove ${v.name || label.toLowerCase()}`} className="grid size-8 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg"><Trash2 size={14} /></button>
    </div>
    {v.secret ? <SecretInput variable={v} label={`${v.name || label} value`} onChange={onChange} />
      : <input value={v.value} onChange={(e) => onChange({ value: e.target.value })} aria-label={`${v.name || label} value`} placeholder="Value, or ${ENV_VAR}" autoCapitalize="off" spellCheck={false} className="settings-input w-full font-mono text-[13px]" />}
  </div>;
}

/** A write-only value: "Stored" with Replace, or a password field that is sent once and never read back. */
function SecretInput({ variable: v, label, onChange }: { variable: Variable; label: string; onChange: (patch: Partial<Variable>) => void }) {
  if (v.stored) return <div className="flex h-[34px] items-center gap-2 px-1 text-[13px]">
    <Lock size={13} className="text-muted" /><span className="flex-1 text-muted">Stored</span>
    <button type="button" onClick={() => onChange({ stored: false, value: "" })} aria-label={`Replace ${label}`} className="text-[13px] text-fg hover:underline">Replace</button>
  </div>;
  return <input type="password" value={v.value} onChange={(e) => onChange({ value: e.target.value })} aria-label={label} placeholder="Paste the secret" autoComplete="off" spellCheck={false} className="settings-input w-full" />;
}

// ---------- Sign-in ----------
function SignInBanners({ notices }: { notices: McpSignInNotice[] }) {
  const [open, setOpen] = useState<McpSignInNotice | null>(null);
  if (!notices.length && !open) return null;
  return <div className="mb-4 flex flex-col gap-2">
    {notices.map((notice) => <div key={`${notice.threadId}:${notice.server}`} className="flex items-center gap-3 rounded-2xl bg-card px-3.5 py-3">
      <KeyRound size={16} className="shrink-0 text-attention" />
      <span className="min-w-0 flex-1 truncate text-[13px]"><span className="font-medium">{notice.server}</span> needs sign-in</span>
      <Pill onClick={() => setOpen(notice)}>Sign in</Pill>
    </div>)}
    {open && <McpSignInDialog notice={open} onClose={() => setOpen(null)} />}
  </div>;
}

/**
 * T3's flow: approve in a browser. The agent takes the answer on a localhost page of its own machine (T3 can't
 * send it to Threebot), so when the browser is on that machine the agent finishes by itself and this dialog
 * notices. Anywhere else, such as a phone, that page won't load and its address is pasted here instead.
 */
export function McpSignInDialog({ notice, onClose }: { notice: McpSignInNotice; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [paste, setPaste] = useState(() => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const done = () => { markSignedIn(notice); toast(`Signed in to ${notice.server}`); onClose(); };
  useEffect(() => {
    let live = true;
    mcpApi.signInStart(notice).then((result) => {
      if (!live) return;
      if (result.authorizationUrl === null) done();
      else { setUrl(result.authorizationUrl); setBusy(false); }
    }, (e: unknown) => { if (live) { setError(errorText(e, "Couldn't start the sign-in")); setBusy(false); } });
    return () => { live = false; };
    // Starts once per dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Once the page is open, ask every few seconds (and on coming back to this tab) whether the agent finished.
  useEffect(() => {
    if (!opened || busy) return;
    let live = true, asking = false;
    const ask = () => {
      if (asking || document.visibilityState === "hidden") return;
      asking = true;
      mcpApi.signInCheck(notice).then((result) => { if (live && result.signedIn) done(); }, () => {}).finally(() => { asking = false; });
    };
    const timer = setInterval(ask, 3000);
    const stop = setTimeout(() => clearInterval(timer), 10 * 60_000);
    window.addEventListener("focus", ask);
    return () => { live = false; clearInterval(timer); clearTimeout(stop); window.removeEventListener("focus", ask); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, busy]);
  const finish = async () => {
    setBusy(true); setError("");
    try { await mcpApi.signInComplete(notice, callback.trim()); setCallback(""); done(); }
    catch (e) { setError(errorText(e, "Couldn't finish the sign-in")); setBusy(false); }
  };
  return <Modal onClose={onClose} title={`Sign in to ${notice.server}`} className="w-[min(480px,94vw)]">
    <form className="dialog-body flex flex-1 flex-col gap-4 p-4 sm:p-5" onSubmit={(e) => { e.preventDefault(); if (callback.trim() && !busy) void finish(); }}>
      {!url && busy && <div role="status" className="flex items-center gap-2 text-[13px] text-muted"><Spinner /> Starting the sign-in…</div>}
      {url && <>
        <p className="text-[13.5px] leading-5">Approve access on the sign-in page.{!paste && " Threebot finishes the sign-in when you're done."}</p>
        <a href={url} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(true)} className="flex h-10 items-center justify-center gap-1.5 rounded-full bg-pill text-[13.5px] font-medium text-pill-fg">Open sign-in page <ExternalLink size={14} /></a>
        {opened && !paste && <div role="status" className="flex items-center gap-2 text-[13px] text-muted"><Spinner /> Waiting for you to approve…</div>}
        {paste ? <div className="flex flex-col gap-2">
          <p className="text-[13px] leading-5 text-muted">The browser then opens a page that may not load. Copy that page's address and paste it here.</p>
          <input value={callback} onChange={(e) => setCallback(e.target.value)} aria-label="Address after approving" placeholder="http://localhost:…/callback?code=…" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false} className="settings-input w-full" />
        </div> : <button type="button" onClick={() => setPaste(true)} className="self-start text-[13px] text-muted underline-offset-2 hover:text-fg hover:underline">The page after approving didn't load?</button>}
      </>}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Pill variant="soft" onClick={onClose}>Cancel</Pill>
        {url && paste && <Pill type="submit" disabled={!callback.trim() || busy}>{busy ? "Finishing…" : "Finish sign-in"}</Pill>}
      </div>
    </form>
  </Modal>;
}

/** The chat line for T3's notice: the server and a Sign in button. */
export function McpSignInCard({ notice }: { notice: McpSignInNotice }) {
  const [open, setOpen] = useState(false);
  const [signedIn, setSignedIn] = useState(() => signedInSince(notice));
  useEffect(() => onMcpChange(() => setSignedIn(signedInSince(notice))), [notice]);
  return <div className="my-2 flex w-full max-w-[560px] items-center gap-3 rounded-2xl bg-card px-3.5 py-3">
    <KeyRound size={16} className={`shrink-0 ${signedIn ? "text-muted" : "text-attention"}`} />
    <span className="min-w-0 flex-1 text-[13px]"><span className="font-medium">{notice.server}</span> {signedIn ? "is signed in" : "needs a sign-in before the Bot can use it"}</span>
    {!signedIn && <Pill onClick={() => setOpen(true)}>Sign in</Pill>}
    {open && <McpSignInDialog notice={notice} onClose={() => setOpen(false)} />}
  </div>;
}
