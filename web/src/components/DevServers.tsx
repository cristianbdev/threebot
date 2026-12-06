import { useEffect, useState } from "react";
import { Modal } from "./ui";
import type { Bot } from "../lib/types";

type Server = { id: string; bot: string; project: string; machine: string; port: number; status: "running" | "stopped" | "unavailable"; urls: { kind: "localhost" | "lan" | "tailscale"; url: string }[]; logs: string | null };
type State = { status: "available" | "unavailable"; servers: Server[] };

function useDevServers(bot: Bot) {
  const [state, setState] = useState<State>({ status: "unavailable", servers: [] });
  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    const refresh = async () => {
      controller?.abort(); controller = new AbortController();
      try {
        const res = await fetch("/api/dev-servers", { cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error("Discovery unavailable");
        const value = await res.json() as State;
        if (active) setState({ status: value.status, servers: value.servers.filter((server) => server.bot === bot.slug) });
      } catch (error) { if (active && !(error instanceof DOMException && error.name === "AbortError")) setState({ status: "unavailable", servers: [] }); }
    };
    void refresh(); const timer = window.setInterval(refresh, 10000);
    return () => { active = false; controller?.abort(); window.clearInterval(timer); };
  }, [bot.slug]);
  return state;
}

export function DevServerPill({ bot }: { bot: Bot }) {
  const state = useDevServers(bot);
  const [open, setOpen] = useState(false);
  const count = state.servers.length;
  if (!count) return null;
  const label = count === 1 ? `Development server on port ${state.servers[0].port}, open status` : `${count} development servers, open status`;
  return <><button type="button" aria-label={label} onClick={() => setOpen(true)} className="hidden min-h-11 min-w-11 items-center justify-center rounded-full border border-line bg-chat px-3 text-[12px] text-fg hover:bg-hover sm:flex">{count === 1 ? `:${state.servers[0].port}` : `${count} servers`}</button>{open && <DevServersSheet state={state} onClose={() => setOpen(false)} />}</>;
}

export function DevServersRow({ bot }: { bot: Bot }) {
  const state = useDevServers(bot);
  const [open, setOpen] = useState(false);
  const count = state.servers.length;
  return <><button type="button" onClick={() => setOpen(true)} className="flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl bg-card px-3.5 py-3 text-left text-[13px] hover:bg-hover"><span>Dev servers</span><span className="flex items-center gap-2 text-muted"><span aria-hidden="true" className={`size-2 rounded-full ${state.status === "unavailable" ? "bg-muted" : count ? "bg-green-600" : "bg-muted"}`} />{state.status === "unavailable" ? "Unavailable" : `${count} running`}</span></button>{open && <DevServersSheet state={state} onClose={() => setOpen(false)} />}</>;
}

export function DevServersSheet({ state, onClose }: { state: State; onClose: () => void }) {
  const [copyMessage, setCopyMessage] = useState("");
  return <Modal title="Dev servers" onClose={onClose} className="w-full max-w-xl"><div className="space-y-5 p-4 text-[13px]">
    {state.status === "unavailable" && <p>Server discovery is unavailable on this machine.</p>}
    {state.status === "available" && !state.servers.length && <p>No running development servers found.</p>}
    {state.servers.map((server) => <section key={server.id} className="space-y-3 border-b border-line pb-4 last:border-0"><h3 className="font-semibold">Port {server.port} · {server.status}</h3><p className="break-all text-muted">{server.project} · {server.machine}</p>
      {server.urls.length === 0 && <p>No reachable address is known.</p>}
      {server.urls.map((item) => <div key={item.url} className="space-y-1"><div className="break-all">{item.kind === "lan" ? "LAN" : item.kind === "tailscale" ? "Tailscale" : "Localhost"}: {item.url}</div><div className="flex gap-2">{item.kind === "localhost" && !["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname) ? <span className="flex min-h-11 items-center text-muted">Only opens on the server’s machine</span> : <a href={item.url} target="_blank" rel="noreferrer" aria-label={`Open ${item.kind} ${item.url}`} className="inline-flex min-h-11 items-center rounded-lg border border-line px-3 hover:bg-hover">Open</a>}<button type="button" aria-label={`Copy ${item.kind} ${item.url}`} className="min-h-11 rounded-lg border border-line px-3 hover:bg-hover" onClick={() => void navigator.clipboard.writeText(item.url).then(() => setCopyMessage("Address copied."), () => setCopyMessage("Could not copy address."))}>Copy</button></div></div>)}
      <h4 className="font-medium">Logs</h4><div tabIndex={0} aria-label={`Logs for port ${server.port}`} className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-card p-3">{server.logs || "Logs are not available for discovered servers."}</div>
    </section>)}<p role="status">{copyMessage}</p></div></Modal>;
}
