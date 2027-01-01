// The Vault: logins (and API tokens) and contact info shared by all Bots, encrypted at rest.
//
// File format (version 1), JSON:
//   {"format":"bot-vault","version":1,"cipher":"aes-256-gcm","iv":b64,"tag":b64,"data":b64}
// `data` decrypts (key = 32 raw bytes in the key file, AAD "bot-vault:v1") to
//   {"items":[...], "updatedAt": iso, "sources":{...}}
// Writes are atomic (temp file + fsync + rename) and serialized.
//
// Never log or return passwords from here except through get(id, {reveal:true}), exportCsv() and exportApple().
import { createCipheriv, createDecipheriv, randomBytes, randomInt, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

const FORMAT = "bot-vault";
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}:v${VERSION}`);

// botCanRead: an API token or key the Bots may read (vault_secret_file). Other passwords are only ever typed into pages.
export const LOGIN_FIELDS = ["title", "website", "websites", "username", "password", "hints", "botCanRead"];
export const CONTACT_FIELDS = ["title", "label", "name", "email", "emails", "phone", "phones", "street", "apt", "city", "state", "zip", "country", "kind", "hints"];
const CONTACT_KINDS = ["home", "work", "other"];
const MAX_FIELD = 4000;
/** Room for a token or key file: as much as vault_save_login reads. */
const MAX_PASSWORD = 16 * 1024;
const MAX_ITEMS = 10000;
/** Secrets one Bot may save itself: masking looks for each of them, and a sync carries the whole file. */
const MAX_GENERATED = 100;

export type VaultItemType = "login" | "contact";
/** A saved item as stored (decrypted). Records written by older versions may lack newer fields. */
/** Which upstream item a login was pulled from. Kept for matching only: redact() strips it. */
export interface VaultItemSource { provider: "1password"; vaultId: string; itemId: string }

export interface VaultItem {
  id: string;
  type: VaultItemType;
  source?: VaultItemSource;
  createdAt?: string;
  updatedAt?: string;
  title?: string;
  // login
  website?: string;
  websites?: string[];
  username?: string;
  password?: string;
  hints?: string;
  botCanRead?: boolean;
  /** A Bot generated this value, so this may be the only copy: only the Bot, or a new password typed in the app, replaces it. The value's own id. */
  generated?: string;
  /** Ids of the generated values this entry had before, so a sync can tell an old one from one it hasn't seen. */
  replaced?: string[];
  /** That Bot. Gone once anyone else changes the entry: then the Bot can't replace it either. */
  savedBy?: string;
  /** When the owner last turned Bot access on or off, so a later edit of something else elsewhere can't undo it. */
  accessAt?: string;
  /** A second copy a sync made of a value it couldn't keep in the login itself. */
  spare?: boolean;
  // contact
  label?: string;
  name?: string;
  email?: string;
  emails?: string[];
  phone?: string;
  phones?: string[];
  street?: string;
  apt?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  kind?: string;
  [field: string]: unknown;
}
/** Item fields as the app, Bots or an import send them (a JSON body); normalize() checks every field it keeps. */
export type VaultInput = Record<string, any>;
export interface VaultEnvelope { format: string; version: number; cipher: string; iv: string; tag: string; data: string }
/**
 * A password manager the Vault pulls logins from. The token is a service-account credential: it is
 * stored in the same encrypted payload as the items and never leaves the server.
 */
export interface OnePasswordSource { token: string; vaultId: string; vaultName: string; lastPullAt: string | null }
interface VaultSourceState { onepassword?: OnePasswordSource }
/** What the app may see of a connected source: which vault, when it was last pulled, never the token. */
export interface SourceSummary { id: "1password"; vaultId: string; vaultName: string; lastPullAt: string | null }
/** New logins waiting to be imported into Apple Passwords. Only ids: the login itself stays in items. */
interface AppleQueue { on: boolean; ids: string[] }
export interface AppleWaiting { id: string; title: string; username: string; updatedAt: string; problem?: string }
export type AppleTarget = string | { id: string; updatedAt?: string };
interface VaultPayload { items?: unknown; updatedAt?: string; sources?: unknown; apple?: unknown; /** Ids of generated values deleted on purpose, so a sync doesn't bring them back. */ gone?: unknown }
type RepeatedField = "website" | "email" | "phone";
/** An item as the app list and Bots see it; logins also carry where they fill and whether a password is saved. */
export interface RedactedItem extends VaultItem { domain?: string; hasPassword?: boolean }

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

// ---------- key ----------
export async function loadOrCreateKey(keyFile: string, { create = true }: { create?: boolean } = {}): Promise<Buffer> {
  try {
    const key = await fs.readFile(keyFile);
    if (key.length !== 32) throw httpError(500, "The vault key file is not a 32-byte key.");
    return key;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!create) throw httpError(500, "The vault key file is missing, so the vault can't be opened. Restore it (VAULT_KEY_FILE).");
  await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  try {
    await fs.writeFile(keyFile, key, { mode: 0o600, flag: "wx" });
    return key;
  } catch (e) {
    // Another process created it first.
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return loadOrCreateKey(keyFile, { create: false });
    throw e;
  }
}

// ---------- encryption ----------
export function encrypt(key: Buffer, payload: unknown): VaultEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final()]);
  return { format: FORMAT, version: VERSION, cipher: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

export function decrypt(key: Buffer, envelope: VaultEnvelope | null | undefined): VaultPayload {
  if (envelope?.format !== FORMAT) throw httpError(500, "This file is not a Bot vault.");
  if (envelope.version !== VERSION || envelope.cipher !== "aes-256-gcm") throw httpError(500, `Unsupported vault version ${envelope.version}.`);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch {
    // Don't echo anything from the plaintext or the key.
    throw httpError(500, "Couldn't decrypt the vault. The key file doesn't match the vault file, or the file is damaged.");
  }
}

export async function writeAtomic(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fh = await fs.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
}

/** Makes a finished write (a folder: the names in it) survive a power cut, where the system can do that. Throws when the disk fails. */
async function flush(target: string) {
  // Windows flushes only a file opened for writing, and no folder.
  const handle = await fs.open(target, process.platform === "win32" ? "r+" : "r").catch(() => null);
  try {
    await handle?.sync();
  } catch (error) {
    if (["EIO", "ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// ---------- sites ----------
/** "https://www.GitHub.com/login" or "github.com" → URL, or null. */
export function parseSite(input: unknown): URL | null {
  const s = String(input ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (!u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

/** A URL's hostname without trailing dots. The lookbehind tries each run of dots once, so a host full of them stays fast. */
const hostName = (url: URL) => url.hostname.toLowerCase().replace(/(?<!\.)\.+$/, "");

/** The domain a login fills on: the website's hostname without a leading "www.". */
export function siteDomain(website: unknown): string {
  const u = parseSite(website);
  if (!u) return "";
  return hostName(u).replace(/^www\./, "");
}

/** Second-level names registries hand out to the public under a country code (co.uk, gov.uk, com.au). */
const REGISTRY_LABELS = new Set(["ac", "co", "com", "edu", "go", "gob", "gouv", "gov", "mil", "ne", "net", "nom", "or", "org"]);
/** Well-known domains where anyone can have a subdomain. Not every one there is: the Public Suffix List has thousands. */
const SHARED_DOMAINS = new Set([
  "asn.au", "gen.nz", "id.au", "ltd.uk", "me.uk", "nhs.uk", "plc.uk", "police.uk", "sch.uk",
  "appspot.com", "azurestaticapps.net", "azurewebsites.net", "blogspot.com", "cloudfront.net", "deno.dev", "duckdns.org", "firebaseapp.com",
  "fly.dev", "gitbook.io", "github.io", "gitlab.io", "glitch.me", "herokuapp.com", "myshopify.com", "netlify.app", "ngrok-free.app",
  "ngrok.app", "ngrok.io", "onrender.com", "pages.dev", "repl.co", "replit.app", "replit.dev", "run.app", "s3.amazonaws.com", "surge.sh",
  "trycloudflare.com", "tumblr.com", "up.railway.app", "vercel.app", "web.app", "webflow.io", "wixsite.com", "wordpress.com", "workers.dev",
]);

/**
 * Whether a domain's subdomains belong to other people, so a login saved for it fills on that host
 * alone. Dropping "www." gets there from a real site: www.gov.uk is saved as gov.uk, and www.com as com.
 */
export function sharedSuffix(domain: string): boolean {
  const labels = domain.split(".");
  // A bare name is a top-level domain, or a machine on this network. `*.localhost` is always this machine.
  if (labels.length === 1) return domain !== "localhost";
  return SHARED_DOMAINS.has(domain) || (labels.length === 2 && labels[1]!.length === 2 && REGISTRY_LABELS.has(labels[0]!));
}

/** Where a login saved for `domain` fills, in words. */
export const fillScope = (domain: string) => sharedSuffix(domain) ? `${domain} only, not its subdomains` : `${domain} and its subdomains`;

/**
 * Whether a page URL is the login's saved site or one of its subdomains.
 * Lookalikes (google.com.evil.io, accounts-google.com, xn--ggle-…) don't match.
 * A page served over plain http only matches a login saved with an explicit http:// address.
 */
export function matchesSite(pageUrl: unknown, website: unknown): boolean {
  const domain = siteDomain(website);
  if (!domain) return false;
  let page: URL;
  try {
    page = new URL(String(pageUrl ?? ""));
  } catch {
    return false;
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") return false;
  if (page.protocol === "http:" && !/^http:\/\//i.test(String(website).trim())) return false;
  const host = hostName(page);
  if (host === domain || host === `www.${domain}`) return true;
  return !sharedSuffix(domain) && host.endsWith(`.${domain}`);
}

// ---------- items ----------
function clean(v: unknown, max = MAX_FIELD): string {
  if (v === undefined || v === null) return "";
  return String(v).slice(0, max);
}

function normalizeWebsite(w: unknown): string {
  const s = clean(w, 2000).trim();
  if (!s) return "";
  const u = parseSite(s);
  if (!u) return s;
  // Keep what the user typed, but give bare domains a scheme.
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
}

// Ordered values: first is primary. Scalar mirrors preserve existing records and callers.
const REPEATED = { website: 'websites', email: 'emails', phone: 'phones' } as const;
export function repeatedValues(item: VaultItem, field: RepeatedField): string[] {
  const values = item[REPEATED[field]];
  return Array.isArray(values) ? values : item[field] ? [item[field]] : [];
}
function normalizeRepeated(input: VaultInput, out: VaultItem, field: RepeatedField) {
  const plural = REPEATED[field];
  if (!(plural in input) && !(field in input)) return;
  let values: unknown[];
  if (plural in input) {
    if (!Array.isArray(input[plural]) || input[plural].length > 20 || input[plural].some(value => typeof value !== 'string' || value.length > MAX_FIELD)) {
      throw httpError(400, `${plural} must contain at most 20 text values.`);
    }
    values = input[plural];
  } else {
    // Older clients update the primary without silently discarding secondary values.
    values = [input[field], ...repeatedValues(out, field).slice(1)];
  }
  out[plural] = [...new Set(values.map(value => field === 'website' ? normalizeWebsite(value) : clean(value).trim()).filter(Boolean))];
  out[field] = out[plural][0] ?? '';
}

function normalize(input: VaultInput, existing: VaultItem | null = null): VaultItem {
  const type = existing?.type ?? input.type;
  if (type !== "login" && type !== "contact") throw httpError(400, "type must be login or contact");
  const fields = type === "login" ? LOGIN_FIELDS : CONTACT_FIELDS;
  const out: VaultItem = existing ? { ...existing } : { id: randomUUID(), type, createdAt: new Date().toISOString() };
  delete out.savedBy; // Only saveGenerated() sets it again.
  for (const f of fields) {
    if (!(f in input) || f in REPEATED || (Object.values(REPEATED) as readonly string[]).includes(f)) continue;
    if (f === "password") out.password = clean(input.password, MAX_PASSWORD);
    else if (f === "botCanRead") out.botCanRead = input.botCanRead === true;
    else if (f === "kind") out.kind = CONTACT_KINDS.includes(input.kind) ? input.kind : "other";
    else out[f] = clean(input[f]).trim();
  }
  if (type === "login" && input.source && typeof input.source === "object") {
    const source = input.source as Partial<VaultItemSource>;
    if (source.provider === "1password" && typeof source.vaultId === "string" && typeof source.itemId === "string" && source.vaultId.length <= 200 && source.itemId.length <= 200) {
      out.source = { provider: "1password", vaultId: source.vaultId, itemId: source.itemId };
    }
  }
  for (const field of type === "login" ? ["website"] as const : ["email", "phone"] as const) normalizeRepeated(input, out, field);
  if (type === "login") {
    if (!out.website && !out.title) throw httpError(400, "A login needs a website or a title.");
    if (!out.title) out.title = siteDomain(out.website) || out.website;
  } else {
    out.kind ??= "home";
    if (!out.title) out.title = out.label || out.name || out.email || "Contact info";
  }
  if (existing?.generated && out.password !== existing.password) {
    out.replaced = [...(existing.replaced ?? []), existing.generated].slice(-100);
    delete out.generated;
  }
  const nowIso = new Date().toISOString();
  const prevMs = existing?.updatedAt ? Date.parse(existing.updatedAt) : Number.NaN;
  out.updatedAt = Number.isFinite(prevMs) && nowIso <= existing!.updatedAt!
    ? new Date(prevMs + 1).toISOString()
    : nowIso;
  if ((existing?.generated || existing?.replaced?.length) && Boolean(out.botCanRead) !== Boolean(existing.botCanRead)) out.accessAt = out.updatedAt;
  return out;
}

/** Only the Vault handles the generated value. A site can limit length or allowed punctuation. */
function generatePassword(length: unknown = 20, symbols: unknown = "!@#$%*-_?"): string {
  if (typeof length !== "number" || !Number.isInteger(length) || length < 12 || length > 64) {
    throw httpError(400, "Choose a password length from 12 to 64.");
  }
  if (typeof symbols !== "string" || symbols.length > 32 || /[a-zA-Z0-9]|[^\x21-\x7e]/.test(symbols)) {
    throw httpError(400, "Use only ASCII punctuation for symbols or leave them empty.");
  }
  const groups = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789"];
  if (symbols) groups.push([...new Set(symbols)].join(""));
  const alphabet = groups.join("");
  const pick = (choices: string) => choices[randomInt(choices.length)]!;
  const chars = groups.map(pick);
  while (chars.length < length) chars.push(pick(alphabet));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

/** What the app list and Bots may see: everything except the password. */
export function redact(item: VaultItem): RedactedItem {
  if (item.type !== "login") return { ...item };
  const { password, source: _source, savedBy: _savedBy, generated: _generated, replaced: _replaced, accessAt: _accessAt, spare: _spare, ...rest } = item;
  return { ...rest, domain: siteDomain(item.website), hasPassword: Boolean(password) };
}

// ---------- CSV export ----------
function csvCell(v: unknown) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(rows: unknown[][]) {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
export const LOGIN_CSV_HEADER = ["name", "url", "username", "password", "note"];
export const CONTACT_CSV_HEADER = ["label", "name", "email", "phone", "street", "apt", "city", "state", "zip", "country", "kind", "note"];

// ---------- sources ----------
/**
 * 1Password vault ids are opaque (26 characters on 1Password.com), but a leading "-" would reach the
 * `op` CLI as an option, so it is refused here as well as at the transport.
 */
export function cleanVaultId(v: unknown): string {
  const s = clean(v, 200).trim();
  if (!s) throw httpError(400, "Pick a 1Password vault first.");
  if (s.startsWith("-") || !/^[\w-]{1,64}$/.test(s)) throw httpError(400, "That isn't a 1Password vault id.");
  return s;
}

/**
 * A service-account token: no whitespace and no control characters. A NUL would make Node's execFile
 * throw with a message that quotes the value, so it is refused here before anything runs.
 */
export function cleanSourceToken(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw httpError(400, "Paste a 1Password service-account token.");
  if (s.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(s)) throw httpError(400, "That doesn't look like a service-account token. Copy it whole from 1Password and paste it again.");
  return s;
}

const cleanToken = cleanSourceToken;

function isoTimestamp(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const time = Date.parse(v);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Reads the stored sources back; anything unrecognized is dropped rather than trusted. */
function readSources(raw: unknown): VaultSourceState {
  const source = (raw as VaultSourceState | null | undefined)?.onepassword;
  if (!source || typeof source.token !== "string" || !source.token) return {};
  return {
    onepassword: {
      token: source.token,
      vaultId: typeof source.vaultId === "string" ? source.vaultId : "",
      vaultName: typeof source.vaultName === "string" ? source.vaultName : "",
      lastPullAt: isoTimestamp(source.lastPullAt),
    },
  };
}

// ---------- the store ----------
/**
 * What a mutation hands back: the next item list, the sources to store beside it, and the caller's
 * result. Sources are only published once the write lands, so memory never runs ahead of the file.
 */
type Mutation<T> = { next: VaultItem[]; nextSources?: VaultSourceState; nextApple?: AppleQueue; nextGone?: string[]; /** A login that didn't exist before, to queue for Apple Passwords. */ created?: VaultItem; result: T };

function readApple(raw: unknown): AppleQueue {
  const apple = raw as Partial<AppleQueue> | null | undefined;
  return { on: apple?.on === true, ids: Array.isArray(apple?.ids) ? apple.ids.filter((id) => typeof id === "string") : [] };
}

function parseAppleTargets(targets: unknown): { id: string; updatedAt?: string }[] | null {
  if (!Array.isArray(targets)) return null;
  const parsed: { id: string; updatedAt?: string }[] = [];
  for (const entry of targets) {
    if (typeof entry === "string") {
      parsed.push({ id: entry });
    } else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") {
      const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;
      if (updatedAt !== undefined && typeof updatedAt !== "string") return null;
      parsed.push(updatedAt !== undefined ? { id: (entry as { id: string }).id, updatedAt } : { id: (entry as { id: string }).id });
    } else {
      return null;
    }
  }
  return parsed;
}

/** Why Apple Passwords can't take this login, or undefined when it can. */
function appleProblem(item: VaultItem): string | undefined {
  if (item.botCanRead) return "API token";
  if (!siteDomain(item.website)) return "No website";
  if (!item.username) return "No username";
  if (!item.password) return "No password";
}

/**
 * Which saved login an imported one updates: the upstream item it came from first, then site and
 * username. A blank username on a shared host is how two API credentials look, so only a matching
 * title joins those. A secret a Bot generated may exist nowhere else, so nothing imported replaces it.
 */
function matchLogin(all: VaultItem[], item: VaultItem): number {
  if (item.source) {
    const bySource = all.findIndex((x) => x.type === "login" && x.source?.provider === item.source!.provider && x.source.vaultId === item.source!.vaultId && x.source.itemId === item.source!.itemId);
    if (bySource !== -1) return bySource;
  }
  const domain = siteDomain(item.website);
  const sameSite = (x: VaultItem) => x.type === "login" && (!x.generated || x.password === item.password) && (domain ? repeatedValues(x, "website").some((site) => siteDomain(site) === domain) : !siteDomain(x.website));
  const username = item.username ?? "";
  if (!username) return all.findIndex((x) => sameSite(x) && (x.username ?? "") === "" && x.title === item.title);
  return all.findIndex((x) => sameSite(x) && (x.username ?? "") === username);
}

/** Adds imported items to `all` in place: a matching login is updated, an identical one is skipped. */
function importInto(all: VaultItem[], list: unknown[], replacePasswords: boolean) {
  let added = 0, updated = 0, skipped = 0;
  for (const raw of list.slice(0, MAX_ITEMS)) {
    let item: VaultItem;
    try {
      item = normalize({ ...(raw as VaultInput), type: (raw as { type?: unknown })?.type === "contact" ? "contact" : "login" });
    } catch {
      skipped++;
      continue;
    }
    if (item.type === "login") {
      const same = matchLogin(all, item);
      if (same !== -1) {
        const prev = all[same];
        if (replacePasswords && prev.botCanRead === true) {
          skipped++;
          continue;
        }
        // A pull says nothing about a password it doesn't carry; a field it holds empty is a clear.
        const password = replacePasswords ? ("password" in (raw as object) ? item.password ?? "" : prev.password ?? "") : item.password || prev.password || "";
        const websitesChanged = "websites" in (raw as object) && JSON.stringify(repeatedValues(prev, "website")) !== JSON.stringify(item.websites);
        const hintsChanged = Boolean(item.hints) && prev.hints !== item.hints;
        if ((prev.password ?? "") === password && !hintsChanged && !websitesChanged) skipped++;
        else {
          all[same] = normalize({ password, hints: item.hints || prev.hints, ...(websitesChanged ? { websites: (raw as { websites?: unknown }).websites } : {}) }, prev);
          updated++;
        }
        continue;
      }
    } else {
      const same = all.some((x) => x.type === "contact" && CONTACT_FIELDS.every((f) => f === "title" || (f === "emails" || f === "phones" ? JSON.stringify(repeatedValues(x, f === "emails" ? "email" : "phone")) === JSON.stringify(repeatedValues(item, f === "emails" ? "email" : "phone")) : JSON.stringify(x[f] ?? "") === JSON.stringify(item[f] ?? ""))));
      if (same) {
        skipped++;
        continue;
      }
    }
    all.push(item);
    added++;
  }
  return { added, updated, skipped };
}

type Synced = { items: VaultItem[]; gone: string[] };

// Only the key changes in an offline rotation. A Bot cannot undo the owner's edits, even
// if its machine has a later clock. In particular, never put back savedBy or botCanRead.
function withRotatedKey(owner: VaultItem, rotation: VaultItem): VaultItem {
  return { ...owner, password: rotation.password, generated: rotation.generated, replaced: rotation.replaced };
}

/** Of two machines' versions of an entry, the one with the owner's latest settings: never what a Bot saved last, then the later edit. */
function ownerLatest(kept: VaultItem, other: VaultItem): VaultItem {
  if (Boolean(kept.savedBy) !== Boolean(other.savedBy)) return kept.savedBy ? other : kept;
  return !kept.savedBy && (other.updatedAt ?? "") > (kept.updatedAt ?? "") ? other : kept;
}

/**
 * Another machine's vault wins a sync, but a generated value it neither replaced nor deleted is put back: the
 * file it came from is gone. Dates can't tell (a hint edited there is newer than a key rotated here), so values
 * have ids. When both machines changed the same entry, both values stay.
 */
function mergeSynced(theirs: Synced, ours: Synced): Synced & { changed: boolean } {
  const gone = [...new Set([...theirs.gone, ...ours.gone])];
  const deleted = new Set(gone);
  // Removing a spare copy removes that value's other copies, whose ids differ, but not the login that uses it.
  const isDeleted = (x: VaultItem) => x.generated
    ? deleted.has(x.generated) && (x.spare === true || deleted.has(`login:${x.id}`))
    : deleted.has(`login:${x.id}`);
  // An owner deleted the login without seeing a key generated offline. Preserve its only
  // copy separately, with no site to fill, no Bot access and no permission to rotate it.
  function privateCopy(item: VaultItem, label: string): VaultItem {
    return {
      id: randomUUID(), type: "login", title: `${item.title} (${label})`,
      generated: item.generated, password: item.password, botCanRead: false, spare: true,
    };
  }
  function recover(item: VaultItem): VaultItem {
    if (!item.generated || !deleted.has(`login:${item.id}`)) return item;
    return privateCopy(item, "recovered key");
  }
  const items = theirs.items.filter((x) => !isDeleted(x)).map(recover);
  let changed = gone.length !== theirs.gone.length || items.length !== theirs.items.length || items.some((x, i) => x !== theirs.items[i]);
  // Resolve the original login before comparing the extra copies. A private copy has a
  // different id and must never displace a login or hide an edit to its permissions.
  const conflicts: VaultItem[] = [];
  for (const local of ours.items) {
    if (isDeleted(local) || !(local.generated || local.replaced?.length)) continue;
    const item = recover(local);
    const value = item.generated;
    const i = items.findIndex((x) => x.id === item.id);
    const there = items[i];
    /** Keeps this version's value, with the owner's latest settings: an older copy must not turn Bot access back on. */
    const settle = (kept: VaultItem) => {
      const other = kept === item ? there : item;
      const owner = ownerLatest(kept, other);
      let next = owner === kept ? kept : withRotatedKey(owner, kept);
      const access = (other.accessAt ?? "") > (kept.accessAt ?? "") ? other : kept;
      if (access.accessAt && next.accessAt !== access.accessAt) next = { ...next, botCanRead: access.botCanRead, accessAt: access.accessAt };
      if (next === there) return;
      items[i] = next;
      changed = true;
    };
    if (!value) {
      // Typing a password ends Bot ownership. The owner may have done that while a
      // different machine was rotating the original key, in either sync direction.
      if (!there) {
        items.push(item);
        changed = true;
      } else {
        if (there.generated && !item.replaced?.includes(there.generated)) conflicts.push(there);
        settle(there.generated ? item : ownerLatest(there, item));
      }
      continue;
    }
    if (!there) {
      if (items.some((x) => x.replaced?.includes(value) || (x.generated === value && x.password === item.password))) continue;
      items.push(item);
      changed = true;
      continue;
    }
    if (there.replaced?.includes(value) || (there.generated === value && there.password === item.password)) {
      settle(there);
      continue;
    }
    if (there.generated && item.replaced?.includes(there.generated)) {
      settle(item);
    } else if (there.generated !== value) {
      // Sibling rotations, or an owner-typed password against a rotation. Keep the
      // owner's login in place. A second key must not restore revoked Bot access.
      // Pick the same login on both machines when both rotations came from Bots.
      if (there.savedBy && there.generated && (!item.savedBy || value > there.generated)) {
        settle(item);
        conflicts.push(there);
      } else {
        settle(there);
        conflicts.push(item);
      }
    } else {
      // A machine with an older Threebot changes the value but not its id. Only the owner could type it there.
      const { generated: _old, savedBy: _by, ...older } = there;
      settle(older);
      conflicts.push(item);
    }
    const duplicate = items.findIndex((x) => x.id !== item.id && x.generated && x.generated === items[i].generated && x.password === items[i].password);
    if (duplicate !== -1) {
      items.splice(duplicate, 1);
      changed = true;
    }
  }
  for (const extra of conflicts) {
    if (deleted.has(extra.generated!) || items.some((x) => x.generated === extra.generated && x.password === extra.password)) continue;
    items.push(privateCopy(extra, "other version"));
    changed = true;
  }
  return { items, gone, changed };
}
const readGone = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((id) => typeof id === "string") : []);

export type Vault = ReturnType<typeof createVault>;
export function createVault({ file, keyFile }: { file: string; keyFile: string }) {
  let key: Buffer | null = null;
  let items: VaultItem[] | null = null;
  // Sources load and clear with items: a node-synced vault.enc must apply without a restart.
  let sources: VaultSourceState = {};
  let apple: AppleQueue = readApple(null);
  // Bumped whenever the saved source changes, so a pull in flight knows a disconnect beat it home.
  let sourceRevision = 0;
  let gone: string[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  // One read of the file at a time, and none that began before a reload counts: a slow one would bring back an old list.
  let loading: Promise<void> | null = null;
  let epoch = 0;
  // Our vault file from just before a sync replaces it, until its generated entries are in the new one. Survives a crash.
  const beforeSync = `${file}.before-sync`;
  let restored = false;
  /** beforeSync is there but can't be read (another key, a disk hiccup): never deleted or overwritten. */
  let stuck = false;

  function summaryOf(state: VaultSourceState): SourceSummary | null {
    const source = state.onepassword;
    return source ? { id: "1password", vaultId: source.vaultId, vaultName: source.vaultName, lastPullAt: source.lastPullAt } : null;
  }
  const summary = () => summaryOf(sources);

  async function load(): Promise<VaultItem[]> {
    while (!items) {
      const mine = (loading ??= read(epoch));
      try { await mine; } finally { if (loading === mine) loading = null; }
    }
    return items;
  }

  function forget() {
    items = null; sources = {}; apple = readApple(null); gone = []; key = null; restored = false; stuck = false;
    loading = null;
    epoch++;
  }

  async function read(at: number): Promise<void> {
    let raw: string | null = null;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    // A new key is only made for a new vault; an existing vault without its key stays locked.
    const opened = key ?? await loadOrCreateKey(keyFile, { create: raw === null });
    if (raw === null) {
      if (epoch !== at) return;
      key = opened;
      items = [];
      sources = {};
      apple = readApple(null);
      gone = [];
      return;
    }
    let envelope;
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw httpError(500, "The vault file is damaged.");
    }
    const payload = decrypt(opened, envelope);
    const saved: VaultItem[] = Array.isArray(payload.items) ? payload.items : [];
    let ours: VaultPayload | null = null, unreadable = false;
    try { ours = decrypt(opened, JSON.parse(await fs.readFile(beforeSync, "utf8"))); }
    catch (error) { unreadable = (error as NodeJS.ErrnoException).code !== "ENOENT"; }
    const theirs = { items: saved, gone: readGone(payload.gone) };
    const kept = Array.isArray(ours?.items) ? mergeSynced(theirs, { items: ours.items, gone: readGone(ours.gone) }) : { ...theirs, changed: false };
    if (epoch !== at) return;
    key = opened;
    items = kept.items;
    restored = kept.changed;
    stuck = unreadable;
    sources = readSources(payload.sources);
    apple = readApple(payload.apple);
    gone = kept.gone;
  }

  async function save(next: VaultItem[], nextSources: VaultSourceState, nextApple: AppleQueue, nextGone = gone) {
    // load() always runs first (in mutate), so the key is set.
    const envelope = encrypt(key!, { items: next, ...(nextSources.onepassword ? { sources: nextSources } : {}), ...(nextApple.on || nextApple.ids.length ? { apple: nextApple } : {}), ...(nextGone.length ? { gone: nextGone } : {}), updatedAt: new Date().toISOString() });
    await writeAtomic(file, JSON.stringify(envelope) + "\n");
    // Published only after the file is written: a failed write leaves both as they were.
    items = next;
    if (nextSources !== sources) sourceRevision++;
    sources = nextSources;
    apple = nextApple;
    gone = nextGone;
    if (restored) await fs.rm(beforeSync, { force: true }).catch(() => {});
    restored = false;
  }

  /** Runs fn(items) → next items under a lock and persists the result. */
  function mutate<T>(fn: (items: VaultItem[]) => Mutation<T> | Promise<Mutation<T>>): Promise<T> {
    const run = queue.then(async () => {
      const current = await load();
      const { next, nextSources, nextApple = apple, nextGone, created, result } = await fn(current.slice());
      if (next.length > MAX_ITEMS) throw httpError(400, `The vault holds at most ${MAX_ITEMS} items.`);
      const queued = created?.type === "login" && nextApple.on ? { ...nextApple, ids: [...nextApple.ids, created.id] } : nextApple;
      await save(next, nextSources ?? sources, queued, nextGone);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  async function find(id: string) {
    const all = await load();
    return all.find((i) => i.id === id) ?? null;
  }

  return {
    file,
    keyFile,
    async list() {
      return (await load()).map(redact);
    },
    /** The full item; the password only with reveal. */
    async get(id: string, { reveal = false }: { reveal?: boolean } = {}): Promise<VaultItem | null> {
      const item = await find(id);
      if (!item) return null;
      return reveal ? { ...item } : redact(item);
    },
    create(input?: VaultInput | null) {
      return mutate((all) => {
        const item = normalize(input ?? {});
        return { next: [...all, item], created: item, result: redact(item) };
      });
    },
    /** Create only. Check aliases and write inside the same queue, including when the app and a Bot race. */
    generateLogin(input: VaultInput) {
      return mutate((all) => {
        if (!input || Object.keys(input).some(key => !["website", "username", "title", "hints", "length", "symbols"].includes(key))) {
          throw httpError(400, "Generate a new website login using only site, username, title, hints and password rules.");
        }
        const { website, username, title, hints, length, symbols } = input;
        const site = typeof website === "string" && website.length <= 2000 ? parseSite(website) : null;
        if (!site || site.protocol !== "https:" || site.username || site.password || /[\\\s@?#]/.test(website.trim())) {
          throw httpError(400, "Enter an HTTPS website without credentials, a query or a fragment.");
        }
        if (typeof username !== "string" || !username.trim() || username.length > MAX_FIELD) {
          throw httpError(400, "Enter a username or email.");
        }
        const domain = siteDomain(site.origin);
        const user = username.trim().toLowerCase();
        if (all.some((x) => x.type === "login" && x.username?.toLowerCase() === user &&
          repeatedValues(x, "website").some((alias) => siteDomain(alias) === domain))) {
          throw httpError(409, "A login already exists for this site and username. Check the saved login in Vault.");
        }
        const item = normalize({ type: "login", website: site.origin, username, title, hints, botCanRead: false });
        item.password = generatePassword(length, symbols);
        return { next: [...all, item], created: item, result: redact(item) };
      });
    },
    update(id: string, patch?: VaultInput | null) {
      return mutate((all) => {
        const i = all.findIndex((x) => x.id === id);
        if (i === -1) throw httpError(404, "Not found");
        const { id: _i, type: _t, createdAt: _c, ...rest } = patch ?? {};
        all[i] = normalize(rest, all[i]);
        return { next: all, result: redact(all[i]) };
      });
    },
    remove(id: string) {
      return mutate((all) => {
        const next = all.filter((x) => x.id !== id);
        if (next.length === all.length) throw httpError(404, "Not found");
        const nextApple = apple.ids.includes(id) ? { ...apple, ids: apple.ids.filter((queued) => queued !== id) } : apple;
        const removed = all.find((x) => x.id === id);
        const nextGone = [...new Set([...gone, ...(removed?.replaced ?? []), ...(removed?.generated ? [removed.generated] : []),
          ...(removed?.generated || removed?.replaced?.length ? [`login:${id}`] : [])])];
        return { next, nextApple, nextGone, result: { ok: true } };
      });
    },
    /**
     * Saves a login a Bot collected with T3's secure card. A login with the same domain and username
     * is updated instead of duplicated, except a secret a Bot generated (see saveGenerated).
     */
    saveLogin(input?: VaultInput | null) {
      return mutate((all) => {
        const item = normalize({ ...(input ?? {}), type: "login" });
        const domain = siteDomain(item.website);
        const i = all.findIndex((x) => x.type === "login" && !x.generated && domain && repeatedValues(x, "website").some(site => siteDomain(site) === domain) && (x.username ?? "") === (item.username ?? ""));
        if (i === -1) return { next: [...all, item], created: item, result: { item: redact(item), updated: false } };
        const patch: VaultInput = { ...input, ...("title" in (input ?? {}) ? {} : { title: all[i].title }) };
        // A password refresh through any already-saved site keeps the site's order.
        if (!("websites" in patch) && repeatedValues(all[i], "website").some(site => siteDomain(site) === domain)) delete patch.website;
        all[i] = normalize(patch, all[i]);
        return { next: all, result: { item: redact(all[i]), updated: true } };
      });
    },
    /**
     * Saves a secret a Bot generated itself. The owner saw no card, so this never replaces an entry the
     * owner made or another Bot saved: `savedBy` can only replace its own, and only by naming it, because
     * the old value may be the one copy of a key. Resolves once the vault file on disk gives the value back.
     */
    async saveGenerated(input: VaultInput, { savedBy, replaceId }: { savedBy: string; replaceId?: string }) {
      const result = await mutate(async (all) => {
        // Before anything changes: a vault whose key is only left in memory can't be opened again.
        if (!(await loadOrCreateKey(keyFile, { create: false })).equals(key!)) throw httpError(500, "The vault key on disk isn't the one in use.");
        const item = normalize({ ...input, type: "login" });
        if (!item.password || item.password !== input.password) throw httpError(400, "That secret is empty or too long to save.");
        const domain = siteDomain(item.website);
        const user = (item.username ?? "").toLowerCase();
        const sameAccount = (x: VaultItem) => x.type === "login" && (x.username ?? "").toLowerCase() === user && repeatedValues(x, "website").some((site) => siteDomain(site) === domain);
        const own = (x: VaultItem) => x.savedBy === savedBy;
        let i: number;
        if (replaceId) {
          i = all.findIndex((x) => x.id === replaceId && own(x));
          if (i === -1) throw httpError(403, "You can only replace an entry you saved with botFile that nobody changed since. Ask the user to change or remove this one in Settings › Vault.");
          if (!sameAccount(all[i])) throw httpError(409, "That entry is for another site or username. Pass its own, or save a new entry.");
        } else {
          const sameTitle = (x: VaultItem) => (x.title ?? "").toLowerCase() === (item.title ?? "").toLowerCase();
          // The same save again, after a lost answer or a file that couldn't be deleted.
          i = all.findIndex((x) => own(x) && sameAccount(x) && sameTitle(x) && x.password === item.password);
          if (i === -1) {
            const taken = all.find((x) => sameAccount(x) && (sameTitle(x) || (user && !own(x))));
            if (taken && own(taken)) throw httpError(409, `You already saved an entry with this site, username and title. To replace its value for good, pass replaceLoginId "${taken.id}". For a different secret, use another title.`);
            if (taken?.generated) throw httpError(409, "The Vault already has a secret a Bot generated for this site and username, which this conversation can't replace, and it may be the only copy. Save yours as a new entry: leave the username out and use another title. Then tell the user there are two.");
            if (taken) throw httpError(409, "The Vault already has an entry for this site and username that isn't yours to replace. Ask the user to remove it in Settings › Vault, then save again. For a different secret (a key, say), leave the username out and use another title.");
          }
        }
        const updated = i !== -1;
        // A replacement changes the value, and the hints and apiToken it gives; the rest stays.
        const saved = updated ? normalize({ password: item.password, ...("hints" in input ? { hints: input.hints } : {}), ...("botCanRead" in input ? { botCanRead: input.botCanRead } : {}) }, all[i]) : item;
        saved.savedBy = savedBy;
        delete saved.accessAt; // Only the owner's own switch counts.
        saved.generated ??= randomUUID();
        if (updated) all[i] = saved;
        else if (all.filter(own).length >= MAX_GENERATED) throw httpError(409, `You already have ${MAX_GENERATED} secrets saved this way. Replace one you no longer need, or ask the user to remove some in Settings › Vault.`);
        else all.push(saved);
        return { next: all, ...(updated ? {} : { created: saved }), result: { item: redact(saved), updated } };
      });
      // The Bot's copy is deleted next, so trust only the files: with the key as it is on disk, not the one in memory.
      const stored = decrypt(await loadOrCreateKey(keyFile, { create: false }), JSON.parse(await fs.readFile(file, "utf8")));
      if (!Array.isArray(stored.items) || (stored.items as VaultItem[]).find((x) => x.id === result.item.id)?.password !== input.password) throw httpError(500, "The vault file doesn't hold the secret.");
      for (const saved of [keyFile, path.dirname(keyFile), path.dirname(file)]) await flush(saved);
      return result;
    },
    /**
     * Adds imported items. A login with the same domain and username as a saved one updates it
     * (password and hints); an identical one is skipped.
     *
     * `replacePasswords` is for a source pull: the incoming password is authoritative, so a password
     * cleared where the pull came from clears here too instead of keeping the old one, and a login a
     * Bot may read is left alone — swapping a readable token's secret for a pulled password would
     * make that password readable.
     */
    importItems(list: unknown, { replacePasswords = false }: { replacePasswords?: boolean } = {}) {
      if (!Array.isArray(list)) throw httpError(400, "items must be a list");
      return mutate((all) => ({ next: all, result: importInto(all, list, replacePasswords) }));
    },
    /**
     * A source pull: the items and the connection are committed in one write. `revision` is
     * sourceRevision() read before the pull started, so a disconnect or a token change that happened
     * while it ran is not undone by it — the items still land, the connection is left as it is.
     */
    commitPull({ items, token, revision, vaultId, vaultName, lastPullAt }: {
      items: unknown[]; token: string; revision: number; vaultId: string; vaultName: string; lastPullAt: string;
    }) {
      return mutate((all) => {
        const counts = importInto(all, items, true);
        if (revision !== sourceRevision) return { next: all, result: { counts, source: summary() } };
        const nextSources: VaultSourceState = { onepassword: { token: cleanToken(token), vaultId: cleanVaultId(vaultId), vaultName: clean(vaultName, 200).trim(), lastPullAt: isoTimestamp(lastPullAt) } };
        return { next: all, nextSources, result: { counts, source: summaryOf(nextSources) } };
      });
    },
    /** Changes whenever the saved source does, so a pull can tell whether a disconnect happened. */
    sourceRevision: () => sourceRevision,
    /** New logins waiting for Apple Passwords, each with the reason when it can't go. */
    async appleQueue(): Promise<{ on: boolean; waiting: AppleWaiting[] }> {
      const all = await load();
      const waiting = all.filter((x) => apple.ids.includes(x.id)).map((x) => {
        const problem = appleProblem(x);
        return { id: x.id, title: x.title ?? "", username: x.username ?? "", updatedAt: x.updatedAt ?? "", ...(problem ? { problem } : {}) };
      });
      return { on: apple.on, waiting };
    },
    /** Off stops adding new logins; the ones already waiting stay. */
    setApple(on: boolean) {
      return mutate((all) => ({ next: all, nextApple: { ...apple, on }, result: { ok: true } }));
    },
    /** Takes logins off the waiting list. One saved meanwhile isn't in `targets`, and one edited after download keeps waiting. */
    clearApple(targets: unknown) {
      const parsed = parseAppleTargets(targets);
      if (!parsed) throw httpError(400, "ids must be a list.");
      return mutate((all) => {
        const byId = new Map(all.map((item) => [item.id, item]));
        const clear = new Set<string>();
        for (const target of parsed) {
          if (target.updatedAt === undefined) {
            clear.add(target.id);
          } else {
            const current = byId.get(target.id);
            if (!current || (current.updatedAt ?? "") === target.updatedAt) clear.add(target.id);
          }
        }
        return { next: all, nextApple: { ...apple, ids: apple.ids.filter((id) => !clear.has(id)) }, result: { ok: true } };
      });
    },
    /** CSV with passwords, in Apple Passwords' format, of just the waiting logins asked for. */
    async exportApple(targets: unknown) {
      const parsed = parseAppleTargets(targets);
      if (!parsed || !parsed.length) throw httpError(409, "The waiting list changed. Try again.");
      const requested = new Map<string, string | undefined>();
      for (const target of parsed) {
        if (requested.has(target.id)) throw httpError(409, "The waiting list changed. Try again.");
        requested.set(target.id, target.updatedAt);
      }
      const all = await load();
      const picked = all.filter((x) => {
        if (!requested.has(x.id) || !apple.ids.includes(x.id) || appleProblem(x)) return false;
        const expectedUpdatedAt = requested.get(x.id);
        return expectedUpdatedAt === undefined || (x.updatedAt ?? "") === expectedUpdatedAt;
      });
      if (picked.length !== requested.size) throw httpError(409, "The waiting list changed. Try again.");
      return toCsv([["Title", "URL", "Username", "Password", "Notes", "OTPAuth"], ...picked.map((x) => [x.title, x.website, x.username, x.password, "", ""])]);
    },
    /** CSV with passwords: logins in Chrome's format, or contact info in the Bot format. */
    async exportCsv(type = "login") {
      const all = await load();
      if (type === "contact") {
        const contacts = all.filter(i => i.type === "contact");
        const repeated = contacts.some(item => repeatedValues(item, "email").length > 1 || repeatedValues(item, "phone").length > 1);
        return toCsv([[...CONTACT_CSV_HEADER, ...(repeated ? ["emails", "phones"] : [])], ...contacts.map(c => [c.label || c.title, c.name, c.email, c.phone, c.street, c.apt, c.city, c.state, c.zip, c.country, c.kind, c.hints, ...(repeated ? [JSON.stringify(repeatedValues(c, "email")), JSON.stringify(repeatedValues(c, "phone"))] : [])])]);
      }
      const logins = all.filter(i => i.type === "login");
      const repeated = logins.some(item => repeatedValues(item, "website").length > 1);
      return toCsv([[...LOGIN_CSV_HEADER, ...(repeated ? ["websites"] : [])], ...logins.map(l => [l.title, l.website, l.username, l.password, l.hints, ...(repeated ? [JSON.stringify(repeatedValues(l, "website"))] : [])])]);
    },
    /** The connected source as the app may see it (never the token). */
    async sources(): Promise<{ onepassword: SourceSummary | null }> {
      await load();
      return { onepassword: summary() };
    },
    /** The service-account token, for the 1Password transport only. Never sent to the app or a Bot. */
    async sourceToken(): Promise<string | null> {
      await load();
      return sources.onepassword?.token ?? null;
    },
    /** Saves the connection; a field left out keeps its saved value. */
    setSource(input: VaultInput = {}) {
      return mutate((all) => {
        const prev = sources.onepassword;
        const nextSources: VaultSourceState = {
          onepassword: {
            token: "token" in input ? cleanToken(input.token) : (prev?.token ?? cleanToken(undefined)),
            vaultId: "vaultId" in input ? cleanVaultId(input.vaultId) : prev?.vaultId ?? "",
            vaultName: "vaultName" in input ? clean(input.vaultName, 200).trim() : prev?.vaultName ?? "",
            lastPullAt: "lastPullAt" in input ? isoTimestamp(input.lastPullAt) : prev?.lastPullAt ?? null,
          },
        };
        return { next: all, nextSources, result: summaryOf(nextSources) };
      });
    },
    /** Disconnects the source and wipes its token from the vault file. */
    clearSource() {
      return mutate((all) => ({ next: all, nextSources: {}, result: { ok: true } }));
    },
    /** Drop cached vault items, sources & key so a synced vault.enc / .vault-key takes effect without restart. */
    reload() {
      const run = queue.then(async () => { forget(); sourceRevision++; });
      queue = run.catch(() => {});
      return run;
    },
    /**
     * Lets a sync replace vault.enc with another machine's. The whole file wins, so an entry that machine
     * hasn't seen would go; a generated secret is put back, since its file is already deleted. `restored`: sync again.
     */
    applySynced(write: () => Promise<boolean>): Promise<{ applied: boolean; restored: boolean }> {
      const run = queue.then(async () => {
        const ours = await load().catch(() => null);
        // Dated just after the file it completes, however the clocks run: "now" would also beat what the other
        // machine saved while that file was on its way, a login of the owner's perhaps.
        const complete = async (all: VaultItem[]) => {
          const arrived = (await fs.stat(file)).mtimeMs;
          await save(all, sources, apple);
          await fs.utimes(file, new Date(), (Math.floor(arrived) + 1.5) / 1000);
        };
        // An interrupted sync left entries only in memory and in beforeSync, which is about to be written again.
        let kept = Boolean(ours && restored);
        if (ours && restored) await complete(ours);
        const guarded = Boolean(ours && (gone.length || ours.some((x) => x.generated || x.replaced?.length)));
        if (stuck) {
          await fs.rename(beforeSync, `${beforeSync}.${randomBytes(4).toString("hex")}`);
          stuck = false; // Set aside for good: what is there from now on is ours.
        }
        if (guarded) await fs.copyFile(file, beforeSync);
        // Our vault can't be opened right now: keep it as it is, unless an earlier one is waiting there.
        else if (!ours) await fs.copyFile(file, beforeSync, constants.COPYFILE_EXCL).catch((error) => { if (!["EEXIST", "ENOENT"].includes(error.code)) throw error; });
        if (guarded || !ours) for (const target of [beforeSync, path.dirname(file)]) await flush(target);
        let applied = false, failure: unknown;
        try { applied = await write(); } catch (error) { failure = error ?? new Error("The sync failed."); }
        if (applied || failure) { forget(); sourceRevision++; }
        const now = await load().catch(() => null);
        if (now && restored) {
          await complete(now);
          kept = true;
        } else if (now && !stuck && (guarded || !ours)) await fs.rm(beforeSync, { force: true });
        if (failure) throw failure;
        return { applied, restored: kept };
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}
