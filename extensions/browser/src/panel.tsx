// The side panel, and the window that asks while it is closed: pairing, the connection, the groups and the questions.
// It holds no rule and no secret: the service worker sends the whole state and gets requests back.
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ActionKind } from "./consequential.mts";
import type { AskedQuestion, PairError, PanelMessage, PanelRequest, PanelState } from "./types.mts";

/** A question can't be allowed until it has been on screen this long, so a click meant for something else doesn't. */
export const ALLOW_AFTER_MS = 600;

const t = (key: string, ...values: string[]) => chrome.i18n.getMessage(key, values);
/** Names come from outside: no control or direction characters, and short. */
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, 80);

/** A site keeps its end, which is the part that says whose it is. */
const site = (host: string) => host.length > 80 ? `…${host.slice(-79)}` : host;

/** `abcde 12345` → `ABCDE-12345`. */
export function formatCode(input: string): string {
  const code = input.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 10);
  return code.length > 5 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

const PAIR_ERRORS: Record<PairError, string> = { address: "errAddress", code: "errCode", unreachable: "errUnreachable", outdated: "outdated" };
const ACTIONS: Record<ActionKind, string> = {
  pay: "askPay", delete: "askDelete", publish: "askPublish", send: "askSend",
  share: "askShare", submit: "askSubmit", unnamed: "askUnnamed", keyboard: "askKeyboard",
};

type Send = (request: PanelRequest) => void;

/** The service worker may be stopped and started again under us: connect again and keep the last state meanwhile. */
function useWorker() {
  const [state, setState] = useState<PanelState | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [pairing, setPairing] = useState<{ busy: boolean; error: PairError | null }>({ busy: false, error: null });
  const port = useRef<chrome.runtime.Port | null>(null);
  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const next = chrome.runtime.connect({ name: "panel" });
      next.onMessage.addListener((raw) => {
        const message = raw as PanelMessage;
        if (message.type === "state") { setReconnecting(false); setState(message.state); }
        else setPairing({ busy: false, error: message.result.ok ? null : message.result.error });
      });
      next.onDisconnect.addListener(() => {
        port.current = null;
        setReconnecting(true);
        setPairing((current) => current.busy ? { busy: false, error: "unreachable" } : current);
        if (!closed) retry = setTimeout(connect, 500);
      });
      port.current = next;
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      port.current?.disconnect();
    };
  }, []);
  const send: Send = (request) => {
    // Between two connections nothing would answer.
    if (!port.current) return;
    if (request.type === "pair") setPairing({ busy: true, error: null });
    port.current.postMessage(request);
  };
  return { state, reconnecting, pairing, send, clearError: () => setPairing((current) => ({ ...current, error: null })) };
}

export function Question({ question, send, disabled = false }: { question: AskedQuestion; send: Send; disabled?: boolean }) {
  const titleId = useId(), detailId = useId();
  const deny = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    setArmed(false);
    deny.current?.focus();
    const arm = setTimeout(() => setArmed(true), ALLOW_AFTER_MS);
    const clock = setInterval(() => setNow(Date.now()), 500);
    setNow(Date.now());
    return () => { clearTimeout(arm); clearInterval(clock); };
  }, [question.id]);

  const bot = plain(question.bot.name), host = site(question.host);
  const title = question.type === "bot" ? t("askBot", bot)
    : question.type === "dialog" ? t("askDialog", bot, host)
    : t(ACTIONS[question.kind], bot, host);
  const quoted = question.type === "action" ? question.label : question.type === "dialog" ? question.text : "";
  const detail = question.type === "bot" ? t("askBotDetail", host) : quoted && t("pageSays", plain(quoted));
  const answer = (yes: boolean) => send({ type: "answer", id: question.id, yes });
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    answer(false);
  };
  return (
    <section className="card ask" role="alertdialog" aria-labelledby={titleId} aria-describedby={detail ? detailId : undefined} onKeyDown={escape}>
      <h2 id={titleId}>{title}</h2>
      {detail && <p id={detailId}>{detail}</p>}
      <p className="muted">{t("timeLeft", String(Math.max(0, Math.ceil((question.expiresAt - now) / 1000))))}</p>
      <div className="row">
        <button ref={deny} type="button" disabled={disabled} onClick={() => answer(false)}>{t("deny")}</button>
        <button type="button" className="primary" disabled={disabled || !armed} onClick={() => answer(true)}>{t(question.type === "bot" ? "allow" : "allowOnce")}</button>
      </div>
    </section>
  );
}

function Pairing({ pairing, send, clearError, disabled = false }: { pairing: { busy: boolean; error: PairError | null }; send: Send; clearError: () => void; disabled?: boolean }) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && !pairing.busy && address.trim() && code) send({ type: "pair", address, code });
  };
  const invalid = (which: "address" | "code") => pairing.error === which || undefined;
  return (
    <form className="card" onSubmit={submit} onKeyDown={(event) => { if (event.key === "Escape") clearError(); }}>
      <p className="muted">{t("pairIntro")}</p>
      <label>{t("address")}
        <input value={address} onChange={(event) => setAddress(event.target.value)} autoFocus inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false}
          placeholder="https://" aria-invalid={invalid("address")} aria-describedby={pairing.error ? errorId : undefined} />
      </label>
      <label>{t("code")}
        <input value={code} onChange={(event) => setCode(formatCode(event.target.value))} autoComplete="off" autoCapitalize="characters" spellCheck={false}
          placeholder="XXXXX-XXXXX" aria-invalid={invalid("code")} aria-describedby={pairing.error ? errorId : undefined} />
      </label>
      {pairing.error && <p id={errorId} className="alert" role="alert">{t(PAIR_ERRORS[pairing.error])}</p>}
      <div className="row">
        <button type="submit" className="primary" disabled={disabled || pairing.busy || !address.trim() || !code}>{t(pairing.busy ? "connecting" : "pair")}</button>
      </div>
    </form>
  );
}

function Connection({ state, send, disabled = false }: { state: PanelState; send: Send; disabled?: boolean }) {
  const { connection, address } = state;
  if (connection === "unpaired") return null;
  const shown = disabled ? "connecting" : connection;
  return (
    <section className="card">
      <div className="row">
        <span className={shown === "online" ? "dot online" : "dot"} aria-hidden="true" />
        <p className="grow" role="status">{t(shown)}</p>
      </div>
      {address && <p className="muted">{address}</p>}
      {address && (
        <div className="row">
          {connection === "replaced" && <button type="button" className="primary" disabled={disabled} onClick={() => send({ type: "resume" })}>{t("useHere")}</button>}
          <button type="button" disabled={disabled} onClick={() => send({ type: "unpair" })}>{t("unpair")}</button>
        </div>
      )}
    </section>
  );
}

/** The tab in view in this window, to offer adding it to a group. */
function useActiveTab(revision: unknown): chrome.tabs.Tab | null {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  const [switches, setSwitches] = useState(0);
  useEffect(() => {
    const changed = () => setSwitches((count) => count + 1);
    chrome.tabs.onActivated.addListener(changed);
    return () => chrome.tabs.onActivated.removeListener(changed);
  }, []);
  useEffect(() => {
    let live = true;
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([found]) => { if (live) setTab(found ?? null); });
    return () => { live = false; };
  }, [revision, switches]);
  return tab;
}

function Group({ group, tab, send, disabled = false }: { group: PanelState["groups"][number]; tab: chrome.tabs.Tab | null; send: Send; disabled?: boolean }) {
  const id = useId();
  const bot = plain(group.bot), leaseId = group.leaseId;
  const url = URL.parse(tab?.url ?? "");
  const navigating = tab?.status === "loading" || Boolean(tab?.pendingUrl);
  const addable = tab?.id !== undefined && !navigating && (url?.protocol === "https:" || url?.protocol === "http:") && !group.tabs.some((held) => held.tabId === tab.id);
  return (
    <li className="card" aria-labelledby={id}>
      <div className="row">
        <h3 id={id} className="grow">{bot}</h3>
        <span className="muted">{group.control === "bot" ? t("botControls", bot) : t("youControl")}</span>
      </div>
      <ul className="tabs">
        {group.tabs.map((held) => <li key={held.tabId} className="muted">{plain(held.title) || held.host}{held.title && held.host ? ` · ${held.host}` : ""}</li>)}
      </ul>
      {group.extraTabs > 0 && <p className="muted">{t("extraTabs", bot)}</p>}
      {group.problem && <p className="alert" role="alert">{t(group.problem === "tab_hidden" ? "hidden" : "iframeBlocked", bot)}</p>}
      <div className="row">
        {group.control === "bot"
          ? <button type="button" className="primary" disabled={disabled} onClick={() => send({ type: "takeOver", leaseId })}>{t("takeOver")}</button>
          : <button type="button" className="primary" disabled={disabled} onClick={() => send({ type: "handBack", leaseId })}>{t("handBack")}</button>}
        <button type="button" className="danger" disabled={disabled} onClick={() => send({ type: "stop", leaseId })}>{t("stop")}</button>
        {group.problem === "tab_hidden" && <button type="button" disabled={disabled} onClick={() => send({ type: "show", leaseId })}>{t("show")}</button>}
      </div>
      {addable && (
        <div className="row">
          <button type="button" disabled={disabled} aria-describedby={`${id}-note`} onClick={() => send({ type: "addTab", leaseId, tabId: tab.id!, expectedOrigin: url!.origin })}>{t("addTab", bot)}</button>
          <p id={`${id}-note`} className="muted">{t("addTabNote", bot, url!.host)}</p>
        </div>
      )}
    </li>
  );
}

export function Panel({ popup = false }: { popup?: boolean }) {
  const { state, reconnecting, pairing, send, clearError } = useWorker();
  const tab = useActiveTab(state);
  const botsId = useId(), groupsId = useId();
  if (!state) return <main><p role="status">{t("connecting")}</p></main>;
  const paired = state.connection !== "unpaired" && state.connection !== "revoked";
  return (
    <main>
      {!popup && <h1>My Browser</h1>}
      {reconnecting && (!paired || popup) && <p role="status" className="muted">{t("connecting")}</p>}
      {state.question && <Question key={state.question.id} question={state.question} send={send} disabled={reconnecting} />}
      {!popup && <>
        {state.connection === "revoked" && <p className="alert" role="alert">{t("revoked")}</p>}
        {paired && <Connection state={state} send={send} disabled={reconnecting} />}
        {(!paired || state.connection === "outdated") && <Pairing pairing={pairing} send={send} clearError={clearError} disabled={reconnecting} />}
        {(paired || state.groups.length > 0) && (
          <section aria-labelledby={groupsId}>
            <h2 id={groupsId}>{t("groups")}</h2>
            {state.groups.length === 0 ? <p className="muted">{t("noGroups")}</p> : (
              <>
                <ul className="tabs" style={{ gap: 8, marginTop: 6 }}>{state.groups.map((group) => <Group key={group.leaseId} group={group} tab={tab} send={send} disabled={reconnecting} />)}</ul>
                {state.groups.length > 1 && <p style={{ marginTop: 8 }}><button type="button" className="danger" disabled={reconnecting} onClick={() => send({ type: "stopAll" })}>{t("stopAll")}</button></p>}
              </>
            )}
          </section>
        )}
        {state.bots.length > 0 && (
          <section className="card" aria-labelledby={botsId}>
            <h2 id={botsId}>{t("bots")}</h2>
            <ul className="tabs">
              {state.bots.map((bot) => (
                <li key={`${bot.slug}\n${bot.instance}`} className="row">
                  <span className="grow">{plain(bot.name)}</span>
                  <button type="button" disabled={reconnecting} onClick={() => send({ type: "forgetBot", slug: bot.slug, instance: bot.instance })}>{t("forget", plain(bot.name))}</button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </>}
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  createRoot(root).render(<Panel popup={location.hash === "#popup"} />);
}
