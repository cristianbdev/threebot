import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronDown, Copy, Download, ExternalLink, Eye, EyeOff, FileUp, KeyRound, Search, UserRound, X } from "lucide-react";
import { IconButton, Modal, Pill, Spinner, Switch } from "./ui";
import { SettingsLoading } from "./SettingsParts";
import { HelpTip } from "./HelpTip";
import { ApplePasswords } from "./ApplePasswords";
import { toast, useApp } from "../store";
import { addressLines, contactSummary, exportUrl, siteDomain, siteUrl, vaultApi, vaultSourceApi, type ContactInput, type LoginInput, type OnePasswordVault, type PullCounts, type VaultContact, type VaultItem, type VaultLogin, type VaultSource } from "../lib/vault";
import { parseVaultCsv, type CsvImport } from "../lib/vaultCsv";
import { siteIconUrl } from "../lib/siteIcons";
import { useFormat, useT, type TranslateFn } from "../i18n";

// Settings › Vault: tabs with counts, search, New item, a list of logins and
// contact info, and a dialog per item. Passwords are fetched only to reveal or copy them.

type Tab = "all" | "login" | "payment" | "contact";
type Sheet = null | { kind: "view"; id: string } | { kind: "edit"; id: string } | { kind: "new"; type: "login" | "contact" } | { kind: "import" } | { kind: "1password" };

function kindLabel(kind: string | undefined, t: TranslateFn) {
  return kind === "work" ? t("settings.vault.kindWork") : kind === "other" ? t("settings.vault.kindOther") : t("settings.vault.kindHome");
}

export function VaultPane() {
  const t = useT();
  const items = useApp((s) => s.vault);
  const [tab, setTab] = useState<Tab>("all");
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const newItemMenu = useRef<HTMLDivElement>(null);
  const openFromMenu = (next: Exclude<Sheet, null>) => {
    // The clicked menu item disappears. Give the dialog a persistent return target.
    newItemMenu.current?.querySelector("button")?.focus({ preventScroll: true });
    setMenu(false);
    setSheet(next);
  };
  useEffect(() => {
    let active = true;
    setError("");
    vaultApi.list().then((vault) => { if (active) useApp.setState({ vault }); }).catch((error: unknown) => {
      if (active) setError(error instanceof Error ? error.message : t("settings.vault.loadError"));
    });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => {
    if (!menu) return;
    const closeMenu = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setMenu(false);
    };
    window.addEventListener("keydown", closeMenu, true);
    return () => window.removeEventListener("keydown", closeMenu, true);
  }, [menu]);

  const logins = (items ?? []).filter((i): i is VaultLogin => i.type === "login");
  const contacts = (items ?? []).filter((i): i is VaultContact => i.type === "contact");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pool = tab === "payment" ? [] : tab === "login" ? logins : tab === "contact" ? contacts : [...logins, ...contacts];
    return pool
      .filter((i) => !q || [i.title, i.type === "login" ? `${(i.websites ?? [i.website]).join(" ")} ${i.username} ${i.hints}` : `${contactSummary(i)} ${i.label} ${addressLines(i).join(" ")}`].join(" ").toLowerCase().includes(q))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
  }, [items, tab, query]);

  const tabs: [Tab, string, number][] = [
    ["all", t("settings.vault.tabAll"), logins.length + contacts.length],
    ["login", t("settings.vault.tabLogins"), logins.length],
    ["payment", t("settings.vault.tabPayments"), 0],
    ["contact", t("settings.vault.tabContacts"), contacts.length],
  ];

  return (
    <div className="vault-pane">
      <p className="vault-inline-description mb-4 flex items-center text-[12.5px] text-muted">{t("settings.vault.inlineDesc")}<HelpTip topic="vault" /></p>

      <div className="vault-tabs scroll-thin -mx-1 mb-3 flex gap-1 overflow-x-auto px-1 pb-0.5">
        {tabs.map(([id, label, n]) => (
          <button key={id} onClick={() => setTab(id)} aria-pressed={tab === id} className={clsx("flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px]", tab === id ? "bg-active text-fg" : "text-muted hover:bg-hover hover:text-fg")}>
            {label}
            <span className="text-[12px] tabular-nums">{n}</span>
          </button>
        ))}
      </div>

      <div className="vault-toolbar mb-3 flex items-center gap-2">
        <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full border border-line bg-elevated px-3 focus-within:border-line-strong">
          <Search size={14} className="shrink-0 text-muted" />
          <input ref={search} aria-label={t("settings.vault.searchPlaceholder")} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("settings.vault.searchPlaceholder")} className="min-w-0 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-faint" />
          {query && (
            <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }} className="-me-1 grid size-6 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg" aria-label={t("common.clearSearch")}>
              <X size={13} />
            </button>
          )}
        </label>
        <div ref={newItemMenu} className="vault-new-item relative shrink-0">
          <Pill onClick={() => setMenu((v) => !v)} aria-label={t("settings.vault.newItem")} aria-expanded={menu} className="h-9">
            {t("settings.vault.newItem")} <ChevronDown size={14} />
          </Pill>
          {menu && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenu(false)} />
              <div data-popover className="pop-in absolute top-10 right-0 z-50 w-[200px] rounded-xl border border-line bg-elevated p-1 shadow-[var(--shadow-pop)]">
                <MenuButton icon={<KeyRound size={14} />} onClick={() => openFromMenu({ kind: "new", type: "login" })}>{t("settings.vault.login")}</MenuButton>
                <MenuButton icon={<UserRound size={14} />} onClick={() => openFromMenu({ kind: "new", type: "contact" })}>{t("settings.vault.contactInfo")}</MenuButton>
                <div className="my-1 h-px bg-line" />
                <MenuButton icon={<FileUp size={14} />} onClick={() => openFromMenu({ kind: "import" })}>{t("settings.vault.importCsv")}</MenuButton>
                <MenuButton icon={<Download size={14} />} onClick={() => openFromMenu({ kind: "1password" })}>{t("settings.vault.pullOnePasswordAction")}</MenuButton>
              </div>
            </>
          )}
        </div>
      </div>

      {error && <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 rounded-xl bg-danger/10 p-3.5 text-[13px] text-danger"><span className="min-w-0 flex-1 break-words">{t("settings.vault.loadErrorDetail", { error })}</span><Pill variant="soft" onClick={() => retry((n) => n + 1)}>{t("common.retry")}</Pill></div>}
      {tab === "payment" ? <div role="status" className="vault-payments-boundary"><h3>{t("settings.vault.paymentsUnavailableTitle")}</h3><p>{t("settings.vault.paymentsUnavailableDesc")}</p></div> : items === null && !error ? (
        <SettingsLoading />
      ) : items === null ? null : shown.length === 0 ? (
        <div role="status" className="flex min-h-32 flex-col items-center justify-center gap-1.5 px-4 py-8 text-center">
          {query.trim() ? <Search size={20} aria-hidden="true" /> : <KeyRound size={20} aria-hidden="true" />}
          <p className="text-[14px] font-medium">{query.trim() ? t("common.noMatches") : t("settings.vault.empty")}</p>
        </div>
      ) : (
        <div className="vault-items settings-card overflow-hidden rounded-[18px]">
          {shown.map((i) => (
            <button key={i.id} onClick={() => setSheet({ kind: "view", id: i.id })} className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-hover">
              <ItemIcon item={i} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px]">{i.title}</span>
                <span className="block truncate text-[12.5px] text-muted">{i.type === "login" ? i.username || i.domain || t("settings.vault.noUsername") : contactSummary(i) || t("settings.vault.contactInfo")}</span>
              </span>
              {i.type === "contact" && i.kind && <span className="shrink-0 rounded-full bg-active px-2 py-0.5 text-[11px] text-muted capitalize">{kindLabel(i.kind, t)}</span>}
            </button>
          ))}
        </div>
      )}

      <div className="vault-boundary mt-4 text-[12px] leading-relaxed text-muted">
        {t("settings.vault.boundaryNote")}
      </div>
      <ApplePasswords items={items} />
      <div className="vault-exports mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        <a href={exportUrl("login")} download className="inline-flex items-center gap-1 text-muted underline-offset-2 hover:text-fg hover:underline">
          <Download size={12} /> {t("settings.vault.exportLogins")}
        </a>
        <a href={exportUrl("contact")} download className="inline-flex items-center gap-1 text-muted underline-offset-2 hover:text-fg hover:underline">
          <Download size={12} /> {t("settings.vault.exportContacts")}
        </a>
      </div>

      {sheet?.kind === "view" && <ItemDialog id={sheet.id} onEdit={() => setSheet({ kind: "edit", id: sheet.id })} onClose={() => setSheet(null)} />}
      {sheet?.kind === "edit" && <EditDialog item={items?.find((i) => i.id === sheet.id) ?? null} onClose={() => setSheet({ kind: "view", id: sheet.id })} />}
      {sheet?.kind === "new" && <EditDialog type={sheet.type} item={null} onClose={() => setSheet(null)} />}
      {sheet?.kind === "import" && <ImportDialog onClose={() => setSheet(null)} />}
      {sheet?.kind === "1password" && <OnePasswordDialog onClose={() => setSheet(null)} />}
    </div>
  );
}

function MenuButton({ icon, children, onClick }: { icon: ReactNode; children: ReactNode; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] hover:bg-hover">
      <span className="grid w-4 place-items-center text-muted">{icon}</span>
      {children}
    </button>
  );
}

export function SiteIcon({ domain, size = 32 }: { domain: string; size?: number }) {
  const [broken, setBroken] = useState("");
  const logo = domain && broken !== domain;
  return (
    <span className={clsx("grid shrink-0 place-items-center overflow-hidden rounded-lg text-muted ring-1 ring-line", logo ? "bg-white" : "bg-card-inner")} style={{ width: size, height: size, fontSize: size * 0.42 }}>
      {logo ? <img src={siteIconUrl(domain)} alt="" loading="lazy" className="object-contain" style={{ width: size * 0.68, height: size * 0.68 }} onError={() => setBroken(domain)} /> : domain ? domain[0].toUpperCase() : <KeyRound size={size * 0.45} />}
    </span>
  );
}

function ItemIcon({ item, size = 32 }: { item: VaultItem; size?: number }) {
  if (item.type === "login") return <SiteIcon domain={item.domain} size={size} />;
  return (
    <span className="grid shrink-0 place-items-center rounded-lg bg-card-inner text-muted ring-1 ring-line" style={{ width: size, height: size }}>
      <UserRound size={size * 0.5} />
    </span>
  );
}

// ---------- sheets ----------

/** A dialog above the Settings dialog. Escape closes only this one. */
function Sheet({ title, icon, onClose, children, footer, headerActions, className }: { title: ReactNode; icon?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; headerActions?: ReactNode; className?: string }) {
  return (
    <Modal onClose={onClose} onBack={onClose} headerActions={headerActions} className={clsx("vault-sheet w-[460px]", className)} title={<span className="flex min-w-0 items-center gap-3"><span className="vault-title-icon">{icon}</span><span className="min-w-0 truncate">{title}</span></span>}>
      <div className="dialog-body scroll-thin px-4 py-4">{children}</div>
      {footer && <div className="dialog-footer flex items-center gap-2 border-t border-line px-4 py-3">{footer}</div>}
    </Modal>
  );
}

function copy(text: string, what: string, t: TranslateFn) {
  if (!navigator.clipboard) { toast(t("common.clipboardUnavailable")); return; }
  navigator.clipboard.writeText(text).then(
    () => toast(t("settings.vault.copied", { what })),
    () => toast(t("common.copyError")),
  );
}

function ItemDialog({ id, onEdit, onClose }: { id: string; onEdit: () => void; onClose: () => void }) {
  const t = useT();
  const item = useApp((s) => s.vault?.find((i) => i.id === id));
  const [password, setPassword] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!item) return null;

  const fetchPassword = async () => {
    if (password !== null) return password;
    const full = await vaultApi.reveal(id);
    setPassword(full.password ?? "");
    return full.password ?? "";
  };
  const remove = async () => {
    if (!confirmRemove) return setConfirmRemove(true);
    setBusy(true);
    try {
      await vaultApi.remove(id);
      useApp.setState((s) => ({ vault: s.vault?.filter((item) => item.id !== id) ?? null }));
      toast(t("settings.vault.removedToast"));
      onClose();
    } catch (e: any) {
      toast(e.message);
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={item.title}
      icon={<ItemIcon item={item} size={30} />}
      onClose={onClose}
      footer={
        <>
          <Pill variant={confirmRemove ? "danger" : "ghost"} onClick={remove} disabled={busy} className={confirmRemove ? "" : "!text-danger"}>
            {confirmRemove ? t("common.removeForever") : t("common.remove")}
          </Pill>
          <span className="flex-1" />
          <Pill variant="soft" onClick={onEdit}>
            {t("common.edit")}
          </Pill>
          <Pill onClick={onClose}>{t("common.done")}</Pill>
        </>
      }
    >
      {item.type === "login" ? (
        <div className="overflow-hidden rounded-xl border border-line">
          <ViewRow label={t("settings.vault.fieldWebsite")}>
            {siteUrl(item.website) ? (
              <a href={siteUrl(item.website)!} target="_blank" rel="noreferrer noopener" className="inline-flex min-w-0 items-center gap-1 hover:underline">
                <span className="truncate">{item.website}</span> <ExternalLink size={12} className="shrink-0 text-muted" />
              </a>
            ) : (
              <span className="text-muted">{item.website || t("common.none")}</span>
            )}
          </ViewRow>
          {(item.websites ?? []).slice(1).map(website => <ViewRow key={website} label={t("settings.vault.fieldWebsite")}>{siteUrl(website) ? <a href={siteUrl(website) ?? undefined} target="_blank" rel="noreferrer" className="underline">{website}</a> : website}</ViewRow>)}
          <ViewRow label={t("settings.vault.fieldUsername")} action={item.username ? <CopyButton onClick={() => copy(item.username!, t("settings.vault.fieldUsername"), t)} /> : null}>
            {item.username || <span className="text-muted">{t("common.none")}</span>}
          </ViewRow>
          <ViewRow
            label={t("settings.vault.fieldPassword")}
            action={
              item.hasPassword ? (
                <>
                  <IconButton
                    className="size-7"
                    aria-label={reveal ? t("settings.vault.hidePassword") : t("settings.vault.showPassword")}
                    onClick={async () => {
                      try {
                        if (!reveal) await fetchPassword();
                        setReveal(!reveal);
                      } catch (error) { toast(error instanceof Error ? error.message : t("settings.vault.revealError")); }
                    }}
                  >
                    {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
                  </IconButton>
                  <CopyButton onClick={() => fetchPassword().then((p) => copy(p, t("settings.vault.fieldPassword"), t), (e) => toast(e.message))} />
                </>
              ) : null
            }
          >
            {!item.hasPassword ? <span className="text-muted">{t("common.none")}</span> : reveal && password !== null ? <span className="block max-h-60 overflow-y-auto font-mono text-[13px] break-all whitespace-pre-wrap">{password}</span> : <span className="tracking-[0.2em] text-muted">••••••••••</span>}
          </ViewRow>
          <ViewRow label={t("settings.vault.fieldHints")}>{item.hints || <span className="text-muted">{t("settings.vault.hintsHelper")}</span>}</ViewRow>
          {item.botCanRead && <ViewRow label={t("settings.pane.bots")}>{t("settings.vault.canReadApiToken")}</ViewRow>}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-line">
          {item.label && <ViewRow label={t("settings.vault.fieldLabel")}>{item.label}</ViewRow>}
          <ViewRow label={t("settings.vault.fieldName")}>{item.name || <span className="text-muted">{t("common.none")}</span>}</ViewRow>
          <ViewRow label={t("settings.vault.fieldEmail")} action={item.email ? <CopyButton onClick={() => copy(item.email!, t("settings.vault.fieldEmail"), t)} /> : null}>
            {item.email || <span className="text-muted">{t("common.none")}</span>}
          </ViewRow>
          <ViewRow label={t("settings.vault.fieldPhone")} action={item.phone ? <CopyButton onClick={() => copy(item.phone!, t("settings.vault.fieldPhone"), t)} /> : null}>
            {item.phone || <span className="text-muted">{t("common.none")}</span>}
          </ViewRow>
          {(item.emails ?? []).slice(1).map((email, index) => <ViewRow key={email} label={t("settings.vault.emailAddressN", { number: index + 2 })} action={<CopyButton onClick={() => copy(email, t("settings.vault.fieldEmail"), t)} />}>{email}</ViewRow>)}
          {(item.phones ?? []).slice(1).map((phone, index) => <ViewRow key={phone} label={t("settings.vault.phoneN", { number: index + 2 })} action={<CopyButton onClick={() => copy(phone, t("settings.vault.fieldPhone"), t)} />}>{phone}</ViewRow>)}
          <ViewRow label={t("settings.vault.fieldAddress")}>
            {addressLines(item).length ? addressLines(item).map((l) => <div key={l}>{l}</div>) : <span className="text-muted">{t("common.none")}</span>}
          </ViewRow>
          <ViewRow label={t("settings.vault.fieldType")}>
            <span className="capitalize">{kindLabel(item.kind, t)}</span>
          </ViewRow>
          {item.hints && <ViewRow label={t("settings.vault.fieldHints")}>{item.hints}</ViewRow>}
        </div>
      )}
      {item.type === "login" && item.domain && !item.botCanRead && <div className="mt-3 text-[12px] text-muted">{t("settings.vault.fillsOn", { domain: item.domain })}</div>}
    </Sheet>
  );
}

function ViewRow({ label, children, action }: { label: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 border-b border-line px-3.5 py-2.5 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-[11.5px] text-muted">{label}</div>
        <div className="mt-0.5 min-w-0 text-[13.5px] break-words">{children}</div>
      </div>
      {action && <div className="flex shrink-0 items-center gap-0.5 self-center">{action}</div>}
    </div>
  );
}

function CopyButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <IconButton className="size-7" onClick={onClick} aria-label={t("common.copy")}>
      <Copy size={13} />
    </IconButton>
  );
}

// ---------- forms ----------

export function Field({ label, desktopLabel, field, children, hint }: { label: string; desktopLabel?: string; field?: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className={`vault-field vault-field-${field ?? label.toLowerCase().replace(/[^a-z]+/g, "-")}`}>
      <span className="mb-1 block text-[12px] text-muted"><span className={desktopLabel ? "vault-mobile-label" : undefined}>{label}</span>{desktopLabel && <span className="vault-desktop-label">{desktopLabel}</span>}</span>
      {children}
      {hint && <span className="mt-1 block text-[11.5px] text-muted">{hint}</span>}
    </label>
  );
}

export const inputClass = "settings-input w-full placeholder:text-faint";

export function PasswordInput({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean }) {
  const t = useT();
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <input type={show ? "text" : "password"} autoComplete="new-password" autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={clsx(inputClass, "pr-9")} />
      <button type="button" onClick={() => setShow(!show)} className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted hover:text-fg" aria-label={show ? t("settings.vault.hidePassword") : t("settings.vault.showPassword")}>
        {show ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

type RepeatedField = "website" | "phone" | "email";
function repeated(values: string[] | undefined, primary: string | undefined): string[] {
  return values?.length ? values : [primary ?? ""];
}

function RepeatedFields({ kind, values, onChange, single }: { kind: RepeatedField; values: string[]; onChange: (values: string[]) => void; single?: boolean }) {
  const t = useT();
  const label = kind === "website" ? t("settings.vault.fieldWebsite") : kind === "phone" ? t("settings.vault.fieldPhone") : t("settings.vault.fieldEmail");
  return <div className={`vault-repeated-fields vault-repeated-${kind}`}>
    {values.map((value, index) => <div key={index} className="vault-repeated-row">
      <Field field={kind === "website" ? "website" : kind === "phone" ? `phone${index === 0 ? "" : `-${index + 1}`}` : `email${index === 0 ? "" : `-address-${index + 1}`}`} label={index === 0 || kind === "website" ? label : kind === "phone" ? t("settings.vault.phoneN", { number: index + 1 }) : t("settings.vault.emailAddressN", { number: index + 1 })}>
        <input value={value} onChange={event => onChange(values.map((entry, at) => at === index ? event.target.value : entry))} type={kind === "phone" ? "tel" : kind === "email" ? "email" : "text"} inputMode={kind === "website" ? "url" : undefined} autoComplete={kind === "phone" ? "tel" : kind === "email" ? "email" : "off"} placeholder={kind === "website" ? "https://example.com" : kind === "phone" ? "(555) 555-5555" : "name@example.com"} className={inputClass} />
      </Field>
      {(index > 0 || (kind === "website" && values.length > 1)) && <div className="vault-repeated-actions">
        {index > 0 && kind !== "website" && <button type="button" onClick={() => onChange([value, ...values.filter((_, at) => at !== index)])}>{t("settings.vault.makePrimary")}</button>}
        <button type="button" className={kind === "website" ? "text-muted" : "text-danger"} onClick={() => onChange(values.filter((_, at) => at !== index))}>{t("common.remove")}</button>
      </div>}
    </div>)}
    {!single && <button type="button" className="vault-add-field" disabled={values.length >= 20} onClick={() => onChange([...values, ""])}>{kind === "website" ? t("settings.vault.addWebsite") : kind === "phone" ? t("settings.vault.addPhone") : t("settings.vault.addEmail")}</button>}
  </div>;
}

export function ContactFields({ value, onChange, compact }: { value: ContactInput; onChange: (v: ContactInput) => void; compact?: boolean }) {
  const t = useT();
  const f = (k: Exclude<keyof ContactInput, "emails" | "phones">) => ({ value: value[k] ?? "", onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value }) });
  return <div className="vault-contact-fields space-y-2.5">
    <div className="vault-contact-group">
      {!compact && <Field field="label" label={t("settings.vault.fieldLabel")}><input {...f("label")} placeholder={t("settings.vault.kindHome")} className={inputClass} /></Field>}
      <Field field="full-name" label={t("settings.vault.fieldFullName")}><input {...f("name")} autoComplete="name" placeholder={t("common.optional")} className={inputClass} /></Field>
      <RepeatedFields kind="phone" values={repeated(value.phones, value.phone)} onChange={phones => onChange({ ...value, phones, phone: phones[0] ?? "" })} />
      <RepeatedFields kind="email" values={repeated(value.emails, value.email)} onChange={emails => onChange({ ...value, emails, email: emails[0] ?? "" })} />
    </div>
    <p className="vault-contact-caption">{t("settings.vault.contactCaption")}</p>
    <div className="vault-address-title">{t("settings.vault.fieldAddress")}</div>
    <div className="vault-contact-group">
      <Field field="country" label={t("settings.vault.fieldCountry")}><input {...f("country")} placeholder="US" autoComplete="country" className={inputClass} /></Field>
      <Field field="street" label={t("settings.vault.fieldStreet")} desktopLabel={t("settings.vault.fieldAddress")}><input {...f("street")} autoComplete="address-line1" placeholder={t("settings.vault.placeholderStreet")} className={inputClass} /></Field>
      <Field field="apt-or-unit" label={t("settings.vault.fieldApt")} desktopLabel={t("settings.vault.fieldAddressLine2")}><input {...f("apt")} autoComplete="address-line2" placeholder={t("common.optional")} className={inputClass} /></Field>
      <Field field="city" label={t("settings.vault.fieldCity")}><input {...f("city")} placeholder={t("settings.vault.fieldCity")} autoComplete="address-level2" className={inputClass} /></Field>
      <Field field="state" label={t("settings.vault.fieldState")} desktopLabel={t("settings.vault.fieldStateRegion")}><input {...f("state")} placeholder={t("settings.vault.fieldState")} autoComplete="address-level1" className={inputClass} /></Field>
      <Field field="zip-code" label={t("settings.vault.fieldZip")} desktopLabel={t("settings.vault.fieldZipPostal")}><input {...f("zip")} placeholder={t("settings.vault.fieldZip")} autoComplete="postal-code" className={inputClass} /></Field>
    </div>
    <div className="flex gap-1">{(["home", "work", "other"] satisfies NonNullable<ContactInput["kind"]>[]).map((kind) => <button key={kind} type="button" onClick={() => onChange({ ...value, kind })} className={clsx("h-8 rounded-full px-3 text-[13px] capitalize", (value.kind ?? "home") === kind ? "bg-pill text-pill-fg" : "bg-pill-soft hover:bg-active")}>{kindLabel(kind, t)}</button>)}</div>
  </div>;
}

function EditDialog({ item, type, onClose }: { item: VaultItem | null; type?: "login" | "contact"; onClose: () => void }) {
  const t = useT();
  const kind = item?.type ?? type ?? "login";
  const [login, setLogin] = useState<LoginInput>(() => (item?.type === "login" ? { title: item.title, website: item.website ?? "", websites: item.websites, username: item.username ?? "", hints: item.hints ?? "", botCanRead: item.botCanRead === true } : { website: "", username: "", password: "", hints: "", botCanRead: false }));
  const [password, setPassword] = useState("");
  const [generate, setGenerate] = useState(false);
  const [length, setLength] = useState("20");
  const [symbols, setSymbols] = useState("!@#$%*-_?");
  const [contact, setContact] = useState<ContactInput>(() => {
    if (item?.type !== "contact") return { kind: "home" };
    const { id: _i, type: _t, createdAt: _c, updatedAt: _u, title: _ti, ...rest } = item;
    return rest;
  });
  const [busy, setBusy] = useState(false);
  const websites = repeated(login.websites, login.website);
  const domain = siteDomain(websites.find(value => value.trim()));
  const wasDomainTitle = item?.type === "login" && (item.title === item.domain || !item.title);

  const canGenerate = kind === "login" && !item && !login.botCanRead && !password && websites.length === 1;
  const canSave = generate
    ? canGenerate && Boolean(domain && login.username?.trim()) && Number.isInteger(Number(length)) && Number(length) >= 12 && Number(length) <= 64
    : kind === "login" ? Boolean(domain || login.title?.trim()) : Boolean(repeated(contact.emails, contact.email).some(value => value.trim()) || repeated(contact.phones, contact.phone).some(value => value.trim()) || contact.street?.trim());
  const save = async () => {
    if (!canSave || busy) return;
    setBusy(true);
    try {
      let saved: VaultItem;
      if (generate) {
        saved = await vaultApi.generate({
          website: websites[0].trim(), username: login.username!.trim(), title: login.title, hints: login.hints,
          length: Number(length), symbols,
        });
      } else if (kind === "login") {
        const title = !login.title?.trim() || wasDomainTitle ? domain || login.title : login.title;
        const body: LoginInput = { ...login, title };
        if (!item || password) body.password = password;
        saved = item ? await vaultApi.update(item.id, body) : await vaultApi.create({ type: "login", ...body });
      } else {
        const title = contact.label || contact.name || contact.email || "Contact info"; // Saved with the item, so not translated: the server's own default.
        saved = item ? await vaultApi.update(item.id, { ...contact, title }) : await vaultApi.create({ type: "contact", ...contact, title });
      }
      useApp.setState((s) => ({ vault: [...(s.vault ?? []).filter((entry) => entry.id !== saved.id), saved] }));
      toast(item ? t("common.saved") : t("settings.vault.savedToVault"));
      onClose();
    } catch (e: any) {
      toast(e.message);
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={item ? t("settings.vault.editTitle", { title: item.title }) : kind === "login" ? t("settings.vault.newLogin") : t("settings.vault.newContact")}
      className={clsx("vault-edit-sheet", kind === "login" ? "vault-login-sheet" : "vault-contact-sheet")}
      headerActions={kind === "login" ? <Pill className="vault-header-save" variant="soft" onClick={save} disabled={!canSave || busy}>{busy ? <Spinner /> : t("common.save")}</Pill> : undefined}
      icon={kind === "login" ? <SiteIcon domain={domain} size={30} /> : <UserRound size={18} className="text-muted" />}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Pill className="vault-cancel-edit" variant="soft" onClick={onClose}>
            {t("common.cancel")}
          </Pill>
          <Pill onClick={save} disabled={!canSave || busy}>
            {busy && <Spinner />} {generate ? t("settings.vault.generateAndSave") : kind === "login" ? t("settings.vault.saveLogin") : t("settings.vault.saveContact")}
          </Pill>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <fieldset disabled={busy} className="min-w-0 space-y-2.5">
          {kind === "login" ? (
            <>
              <Field field="name" label={t("settings.vault.fieldLoginName")}><input value={login.title ?? ""} onChange={(e) => setLogin({ ...login, title: e.target.value })} className={inputClass} /></Field>
              <RepeatedFields kind="website" values={websites} single={generate} onChange={websites => setLogin({ ...login, websites, website: websites[0] ?? "" })} />
              <div className="vault-credentials">
              <Field field="username-or-email" label={t("settings.vault.fieldUsernameOrEmail")}>
                <input value={login.username ?? ""} onChange={(e) => setLogin({ ...login, username: e.target.value })} autoComplete="off" className={inputClass} />
              </Field>
              {!generate && <Field field="password" label={t("settings.vault.fieldPassword")}>
                <PasswordInput value={password} onChange={setPassword} placeholder={item?.type === "login" && item.hasPassword ? t("settings.vault.unchanged") : ""} />
              </Field>}
              {canGenerate && <div className="px-3 pb-2 md:px-0 md:pb-0">
                <button type="button" aria-pressed={generate} onClick={() => setGenerate(!generate)} className="inline-flex min-h-9 items-center gap-1.5 text-[13px] text-accent hover:underline">
                  <KeyRound size={15} aria-hidden /> {generate ? t("settings.vault.enterPasswordInstead") : t("settings.vault.generatePassword")}
                </button>
                {generate && <>
                  <p className="mb-2 text-[12px] text-muted">{t("settings.vault.generateIntro")}</p>
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-2">
                    <Field field="length" label={t("settings.vault.fieldLength")}>
                      <input type="number" min={12} max={64} required value={length} onChange={e => setLength(e.target.value)} className={inputClass} />
                    </Field>
                    <Field field="allowed-symbols" label={t("settings.vault.fieldSymbols")}>
                      <input autoComplete="off" spellCheck={false} maxLength={32} value={symbols} onChange={e => setSymbols(e.target.value)} className={inputClass} />
                    </Field>
                  </div>
                  <p className="mt-1 text-[12px] text-muted">{t("settings.vault.generateHelp")}</p>
                </>}
              </div>}
              </div>
              <Field field="hints" label={t("settings.vault.fieldHints")}>
                <textarea value={login.hints ?? ""} onChange={(e) => setLogin({ ...login, hints: e.target.value })} rows={2} className={clsx(inputClass, "h-auto resize-none py-2")} />
              </Field>
              <p className="vault-hints-helper">{t("settings.vault.hintsHelper")}</p>
              {!generate && <div className="flex items-center gap-3 rounded-xl bg-card px-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-[13.5px]">{t("settings.vault.apiTokenTitle")}</span>
                  <span className="block text-[12px] text-muted">{t("settings.vault.apiTokenDesc")}</span>
                </span>
                <Switch checked={login.botCanRead === true} onChange={(v) => setLogin({ ...login, botCanRead: v })} label={t("settings.vault.apiTokenTitle")} />
              </div>}

            </>
          ) : (
            <>
              <ContactFields value={contact} onChange={setContact} />
              <Field field="hints" label={t("settings.vault.fieldHints")}>
                <textarea value={contact.hints ?? ""} onChange={(e) => setContact({ ...contact, hints: e.target.value })} rows={2} className={clsx(inputClass, "h-auto resize-none py-2")} />
              </Field><p className="vault-hints-helper">{t("settings.vault.hintsHelper")}</p>
            </>
          )}
          <button type="submit" hidden />
        </fieldset>
      </form>
    </Sheet>
  );
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [parsed, setParsed] = useState<(CsvImport & { fileName: string }) | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const logins = parsed?.items.filter((i) => i.type === "login").length ?? 0;
  const contacts = (parsed?.items.length ?? 0) - logins;

  const read = async (file: File) => {
    setError("");
    setParsed(null);
    if (file.size > 20 * 1024 * 1024) return setError(t("settings.vault.importTooBig"));
    try {
      const result = parseVaultCsv(await file.text());
      if (!result.items.length) return setError(t("settings.vault.importEmpty"));
      setParsed({ ...result, fileName: file.name });
    } catch {
      setError(t("settings.vault.importReadError"));
    }
  };
  const doImport = async () => {
    if (!parsed) return;
    setBusy(true);
    try {
      const r = await vaultApi.import(parsed.items);
      try { useApp.setState({ vault: await vaultApi.list() }); }
      catch { toast(t("settings.vault.importRefreshError")); onClose(); return; }
      const count = r.added + r.updated;
      toast(r.skipped ? t("settings.vault.importedToastSkipped", { count, skipped: r.skipped }) : t("settings.vault.importedToast", { count }));
      onClose();
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={t("settings.vault.importCsvTitle")}
      icon={<FileUp size={18} className="text-muted" />}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Pill className="vault-cancel-edit" variant="soft" onClick={onClose}>
            {t("common.cancel")}
          </Pill>
          <Pill onClick={doImport} disabled={!parsed || busy}>
            {busy && <Spinner />} {parsed ? t("settings.vault.importButton", { count: parsed.items.length }) : t("settings.vault.importButtonEmpty")}
          </Pill>
        </>
      }
    >
      <p className="text-[13px] text-muted">{t("settings.vault.importIntro")}</p>
      <p className="mt-2 text-[13px] text-muted">{t("settings.vault.importPrivacy")}</p>
      <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => e.target.files?.[0] && read(e.target.files[0])} />
      <Pill variant="soft" className="mt-4" onClick={() => input.current?.click()}>
        <FileUp size={14} /> {t("settings.vault.chooseCsv")}
      </Pill>
      {parsed && (
        <div className="mt-4 rounded-xl border border-line px-3.5 py-3 text-[13px]">
          <div className="truncate font-medium">{parsed.fileName}</div>
          <div className="mt-0.5 text-muted">
            {[
              t("settings.vault.importFormatExport", { format: parsed.format }),
              t("settings.vault.importLoginCount", { count: logins }),
              contacts ? t("settings.vault.importContactCount", { count: contacts }) : null,
              parsed.skipped ? t("settings.vault.importSkippedCount", { count: parsed.skipped }) : null,
            ].filter(Boolean).join(" · ")}
          </div>
          <div className="mt-2 text-[12px] text-muted">{t("settings.vault.importUpdateNote")}</div>
        </div>
      )}
      {error && <div className="mt-3 text-[13px] text-danger">{error}</div>}
      <p className="mt-4 text-[12px] text-muted">{t("settings.vault.importDeleteNote")}</p>
    </Sheet>
  );
}

/**
 * Settings › Vault › Pull from 1Password: paste a service-account token, pick one vault, press Pull.
 * Reads through 1Password's `op` CLI; nothing is ever written back to 1Password.
 */
function OnePasswordDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const format = useFormat();
  const [source, setSource] = useState<VaultSource | null>(null);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState("");
  const [vaults, setVaults] = useState<OnePasswordVault[] | null>(null);
  const [vaultId, setVaultId] = useState("");
  const [busy, setBusy] = useState<"" | "list" | "pull" | "disconnect">("");
  const [error, setError] = useState("");
  const [pulled, setPulled] = useState<PullCounts | null>(null);

  useEffect(() => {
    let active = true;
    vaultSourceApi.get()
      .then((saved) => { if (active) { setSource(saved); setVaultId(saved?.vaultId ?? ""); } })
      .catch((e: unknown) => { if (active) setError(e instanceof Error ? e.message : t("settings.vault.sourcesLoadError")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  // A dialog that closed must not set state from a late answer. React's Strict Mode mounts, cleans
  // up and mounts again, so the flag is set in the effect body rather than only in the initializer.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // List vaults only previews what the token can read: Pull is what saves the connection.
  const list = async () => {
    setBusy("list");
    setError("");
    setPulled(null);
    try {
      const found = await vaultSourceApi.vaults(token.trim() || undefined);
      if (!mounted.current) return;
      setVaults(found);
      setVaultId((current) => (found.some((v) => v.id === current) ? current : found.length === 1 ? found[0].id : ""));
      if (!found.length) setError(t("settings.vault.onePasswordNoVaults"));
    } catch (e: any) {
      if (mounted.current) setError(e.message);
    } finally {
      if (mounted.current) setBusy("");
    }
  };

  const pull = async () => {
    const chosen = vaults?.find((v) => v.id === vaultId);
    setBusy("pull");
    setError("");
    try {
      const counts = await vaultSourceApi.pull({ ...(token.trim() ? { token: token.trim() } : {}), vaultId, vaultName: chosen?.name ?? (source?.vaultId === vaultId ? source.vaultName : "") });
      // The Vault itself is shared state: it reloads even if this dialog closed mid-pull.
      const refreshed = await vaultApi.list().catch(() => null);
      if (refreshed) useApp.setState({ vault: refreshed });
      else toast(t("settings.vault.pullRefreshError"));
      if (!mounted.current) return;
      setPulled(counts);
      setSource(counts.source);
      setToken("");
    } catch (e: any) {
      if (mounted.current) setError(e.message);
    } finally {
      if (mounted.current) setBusy("");
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    setError("");
    try {
      await vaultSourceApi.disconnect();
      if (!mounted.current) return;
      setSource(null);
      setToken("");
      setVaults(null);
      setVaultId("");
      setPulled(null);
      toast(t("settings.vault.onePasswordDisconnected"));
    } catch (e: any) {
      if (mounted.current) setError(e.message);
    } finally {
      if (mounted.current) setBusy("");
    }
  };

  const connected = source ? source.vaultName || source.vaultId : "";
  const canPull = Boolean(vaultId) && (Boolean(token.trim()) || Boolean(source)) && !busy;

  return (
    <Sheet
      title={t("settings.vault.pullOnePasswordTitle")}
      icon={<KeyRound size={18} className="text-muted" />}
      onClose={onClose}
      footer={
        <>
          {source && <Pill variant="ghost" className="!text-danger" onClick={disconnect} disabled={Boolean(busy)}>{busy === "disconnect" && <Spinner />} {t("settings.vault.disconnect")}</Pill>}
          <span className="flex-1" />
          <Pill variant="soft" onClick={list} disabled={Boolean(busy) || (!token.trim() && !source)}>{busy === "list" && <Spinner />} {t("settings.vault.listVaults")}</Pill>
          <Pill onClick={pull} disabled={!canPull}>{busy === "pull" && <Spinner />} {t("settings.vault.pull")}</Pill>
        </>
      }
    >
      <p className="text-[13px] text-muted">{t("settings.vault.onePasswordIntroBefore")} <code>op</code> {t("settings.vault.onePasswordIntroAfter")}</p>
      {loading ? (
        <div className="grid h-16 place-items-center text-muted"><Spinner /></div>
      ) : (
        <>
          {source && (
            <div className="mt-3 rounded-xl border border-line px-3.5 py-3 text-[13px]">
              <div className="truncate font-medium">{t("settings.vault.connectedTo", { name: connected })}</div>
              <div className="mt-0.5 text-muted">{source.lastPullAt ? t("settings.vault.lastPulled", { when: format.formatDate(source.lastPullAt, { dateStyle: "medium", timeStyle: "short" }) }) : t("settings.vault.notPulledYet")}</div>
            </div>
          )}
          <div className="mt-3">
            <Field field="service-account-token" label={t("settings.vault.serviceAccountToken")} hint={source ? t("settings.vault.serviceTokenKeepHint") : t("settings.vault.serviceTokenCreateHint")}>
              <PasswordInput value={token} onChange={setToken} placeholder={source ? t("settings.vault.savedTokenPlaceholder") : "ops_…"} />
            </Field>
          </div>
          {/* The token is read by the gateway and never returned to this page. */}
          <p className="mt-3 text-[12px] text-muted">
            {t("settings.vault.needsCli")} <a href="https://developer.1password.com/docs/cli/get-started/" target="_blank" rel="noreferrer noopener" className="underline underline-offset-2 hover:text-fg">{t("settings.vault.installCli")}</a>
          </p>
          {vaults && (
            <div className="mt-3">
              <Field field="vault" label={t("settings.pane.vault")}>
                <select aria-label={t("settings.vault.onePasswordVaultAria")} value={vaultId} onChange={(e) => setVaultId(e.target.value)} className="settings-select w-full">
                  <option value="">{t("settings.vault.chooseVault")}</option>
                  {vaults.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              </Field>
            </div>
          )}
          {pulled && (
            <div className="mt-3 rounded-xl border border-line px-3.5 py-3 text-[13px]">
              <div className="font-medium">{t("settings.vault.pulledFrom", { vault: pulled.source?.vaultName || pulled.source?.vaultId || "" })}</div>
              <div className="mt-0.5 text-muted">
                {t("settings.vault.pulledAdded", { count: pulled.added })}
                {pulled.updated ? t("settings.vault.pulledUpdated", { count: pulled.updated }) : ""}
                {pulled.skipped ? t("settings.vault.pulledAlreadySaved", { count: pulled.skipped }) : ""}
                {pulled.ignored ? t("settings.vault.pulledIgnored", { count: pulled.ignored }) : ""}
              </div>
            </div>
          )}
          {error && <div className="mt-3 text-[13px] text-danger">{error}</div>}
          <p className="mt-4 text-[12px] text-muted">{t("settings.vault.onePasswordVisibilityNote")}</p>
        </>
      )}
    </Sheet>
  );
}
