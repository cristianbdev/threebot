import { Children, isValidElement, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import clsx from "clsx";
import { useT } from "../i18n";
import { copyText } from "../lib/t3";
import { hostLinkAddress } from "../lib/workspaceLinks";

type LabelProps = { children?: ReactNode; src?: unknown };

/** The text of a link's label, through `code` and emphasis; null when it holds a picture, which brings its own button. */
function labelText(node: ReactNode): string | null {
  let text = "";
  for (const child of Children.toArray(node)) {
    if (!isValidElement<LabelProps>(child)) { text += String(child); continue; }
    const inner = child.props.src === undefined ? labelText(child.props.children) : null;
    if (inner === null) return null;
    text += inner;
  }
  return text;
}

/** One spelling to compare: decoded, and on Windows with one kind of slash and any case. */
function spelling(path: string): string {
  const address = hostLinkAddress(path) ?? path;
  return /^(?:[a-z]:|\\\\)/i.test(address) ? address.replaceAll("\\", "/").toLowerCase() : address;
}

function CopyPath({ address, className }: { address: string; className: string }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    window.clearTimeout(timer.current);
    let next: "copied" | "error" = "copied";
    try { await copyText(address); } catch { next = "error"; }
    setState(next);
    if (next === "copied") timer.current = window.setTimeout(() => setState("idle"), 2000);
  };
  return <>
    <button type="button" onClick={() => void copy()} aria-label={t("chat.hostPath.copy")} title={t("chat.hostPath.copy")}
      className={clsx("shrink-0 place-items-center rounded-lg text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-fg", className)}>
      {state === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
    {state === "error" && <span role="alert" className="text-[12px] text-danger in-[[role=group]]:basis-full in-[[role=group]]:pb-1.5">{t("common.copyError")}</span>}
    <span role="status" className="sr-only">{state === "copied" ? t("common.copied") : ""}</span>
  </>;
}

/**
 * A link to a file on the host that this chat may not open: its label, and on request the full path to
 * read, select or copy. It is never an address to follow, and nothing here asks for the file.
 */
export function HostPathLink({ address, children }: { address: string; children?: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const id = useId();
  const text = labelText(children)?.trim();
  if (text && spelling(text) === spelling(address)) {
    return <><bdi dir="ltr">{children}</bdi><CopyPath address={address} className="relative ms-0.5 inline-grid size-6 align-middle before:absolute before:-inset-1.5 before:content-[''] pointer-coarse:before:-inset-2.5" /></>;
  }
  return <>
    {!text && children}
    <button type="button" aria-label={text ? `${text}, ${t("chat.hostPath.label")}` : t("chat.hostPath.label")} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((shown) => !shown)}
      className="relative rounded-sm text-start underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-fg pointer-coarse:before:absolute pointer-coarse:before:-inset-y-2 pointer-coarse:before:inset-x-0 pointer-coarse:before:content-['']">
      {text && children}
      <ChevronDown size={12} aria-hidden="true" className={clsx("ms-0.5 inline-block align-middle text-muted transition-transform motion-reduce:transition-none", open && "rotate-180")} />
    </button>
    {open && <span id={id} role="group" aria-label={t("chat.hostPath.label")} className="my-1 flex max-w-full flex-wrap items-center gap-x-1 rounded-xl border border-line bg-elevated py-0.5 ps-3 pe-1">
      <span dir="ltr" className="min-w-0 flex-1 py-1 font-mono text-[12px] leading-[18px] break-all whitespace-pre-wrap select-text">{address}</span>
      <CopyPath address={address} className="grid size-9 pointer-coarse:size-11" />
    </span>}
  </>;
}
