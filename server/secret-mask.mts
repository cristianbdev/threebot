// Server-side secret collection and gateway masking engine.
// Collects known secret values from Vault, environment variables, and configured token files,
// and exposes full-surface masking helpers (text, deep objects, streaming ring-buffer deltas,
// and short-lived single-use owner reveal tokens).
import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import {
  createRevealStore,
  createSecretMasker,
  createStreamMasker,
  DEFAULT_MASK_PLACEHOLDER,
  DEFAULT_MIN_SECRET_LENGTH,
  DEFAULT_REVEAL_TTL_MS,
  maskObject,
  maskText,
  normalizeKnownSecrets,
  SECRET_PATTERNS,
  type MaskMatchInfo,
  type RevealedSecret,
  type RevealIssueMeta,
  type RevealStore,
  type RevealStoreOptions,
  type RevealTokenRecord,
  type SecretMasker,
  type SecretMaskerOptions,
  type SecretPatternSpec,
  type StreamMasker,
  type StreamMaskerOptions,
} from "../shared/secret-mask.mts";

export {
  createRevealStore,
  createSecretMasker,
  createStreamMasker,
  DEFAULT_MASK_PLACEHOLDER,
  DEFAULT_MIN_SECRET_LENGTH,
  DEFAULT_REVEAL_TTL_MS,
  maskObject,
  maskText,
  normalizeKnownSecrets,
  SECRET_PATTERNS,
};

export type {
  MaskMatchInfo,
  RevealedSecret,
  RevealIssueMeta,
  RevealStore,
  RevealStoreOptions,
  RevealTokenRecord,
  SecretMasker,
  SecretMaskerOptions,
  SecretPatternSpec,
  StreamMasker,
  StreamMaskerOptions,
};

const MAX_TOKEN_FILE_BYTES = 16 * 1024;

// Env var names that hold secret values rather than file paths, flags, or hostnames.
const SECRET_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|API_KEY|ACCESS_KEY|PRIVATE_KEY|SIGNING_KEY|AUTH_KEY|CLIENT_SECRET|CREDENTIAL|CREDENTIALS|COOKIE|JWT)(?:$|_)/i;

const NON_SECRET_ENV_SUFFIX =
  /(?:_FILE|_PATH|_DIR|_URL|_URI|_HOST|_PORT|_ORG|_AUD|_DOMAIN|_EMAIL|_EMAILS|_BACKEND|_MODE|_ENABLED|_DISABLED|_TTL|_MS|_SECONDS|_TIMEOUT|_LIMIT|_COUNT|_MAX|_MIN|_SOCK|_NAME|_USER|_USERS|_LABEL|_ID)$/i;

const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:([^@\s/]+)@/i;

/** Minimal subset of server/vault.mts's Vault needed to harvest saved secret values. */
export interface VaultSecretSource {
  list(): Promise<Array<{ id: string; type: string; hasPassword?: boolean }>>;
  get(id: string, options?: { reveal?: boolean }): Promise<{ password?: string } | null>;
}

export interface CollectEnvSecretsOptions {
  minLength?: number;
  /** Additional explicit env variable names to treat as secrets regardless of naming convention. */
  includeNames?: Iterable<string>;
  /** Env variable names to never collect. */
  excludeNames?: Iterable<string>;
}

/**
 * Collect secret values from environment variables using name heuristics plus URL-embedded
 * credentials, enforcing the minimum length guard so short/generic values never cause false positives.
 */
export function collectEnvSecrets(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: CollectEnvSecretsOptions = {},
): string[] {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const forced = new Set<string>(options.includeNames ?? []);
  const excluded = new Set<string>(options.excludeNames ?? []);
  const found: string[] = [];

  for (const [name, rawValue] of Object.entries(env)) {
    if (excluded.has(name) || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value) continue;

    if (forced.has(name)) {
      if (value.length >= minLength) found.push(value);
      continue;
    }

    // Extract embedded credentials from URLs (e.g. DATABASE_URL=postgres://user:pass@host/db).
    if (/(?:^|_)(?:URL|URI|DSN)$/i.test(name)) {
      const urlMatch = URL_WITH_PASSWORD.exec(value);
      if (urlMatch?.[1]) {
        const rawPass = urlMatch[1];
        if (rawPass.length >= minLength) found.push(rawPass);
        try {
          const decoded = decodeURIComponent(rawPass);
          if (decoded !== rawPass && decoded.length >= minLength) found.push(decoded);
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      continue;
    }

    if (NON_SECRET_ENV_SUFFIX.test(name)) continue;
    if (SECRET_ENV_NAME.test(name) && value.length >= minLength) {
      found.push(value);
    }
  }

  return normalizeKnownSecrets(found, { minLength, includeUrlEncoded: false });
}

export interface CollectVaultSecretsOptions {
  minLength?: number;
  /** Ignore locked/unreadable vault errors instead of throwing. Defaults to true. */
  ignoreErrors?: boolean;
}

const SECRET_WORD = /^(?:pass\w*|\w*(?:passwd|password|pwd)|(?!bypass$|compass$)\w*pass|pw|\w*secrets?|\w*tokens?|\w*keys?|pins?|codes?|credentials?|auth|seeds?|\w*phrases?|mnemonic|salt)$/;
const isSecretField = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z]+/).some((word) => SECRET_WORD.test(word));
const PUBLIC_FIELD = /(?:ur[il]|_id|email|host|name|type|algorithm|created|modified|expires?|updated|date|time|_at)$/i;
/** KEY_FILE, AUTH_PROVIDER, token_type, AUTH_USER: about a secret, not one. */
const LABEL_FIELD = /(?:type|algorithm|provider|file|path|country|user(?:_?name)?|login|realm|domain|account|owner|email)$/i;
/** claude-sonnet-4-5, ap-southeast-2: words and short numbers people write, unless the field is named like a secret. */
const READABLE = /^(?:[a-z]+|\d{1,4})(?:[-._](?:[a-z]+\d{0,2}|\d{1,4}))+$/i;
/** A web address or a time: in many texts, and secret in none. A secret inside an address counts on its own. */
const PUBLIC_VALUE = /^(?:[a-z][a-z0-9+.-]*:\/\/\S*|\d{4}-\d\d-\d\d[T\d:.,+Z-]*|undefined)$/i;
const mixed = (text: string) => /[0-9]/.test(text) && /[A-Za-z]/.test(text);

/**
 * A saved value and the parts of it that give it away alone. A key file (JSON, PEM, env) is rarely shown whole:
 * a command prints one field or some of its lines. A field named like a secret counts from 8 characters, other
 * lines from 12 or when they mix letters and digits, other fields only when they do both.
 */
export function secretForms(value: string): string[] {
  return secretParts(value).forms;
}

/** `certain`: the forms a field or address says are the secret itself. Others may be a user, an id or a site the file names. */
export function secretParts(value: string): { forms: string[]; certain: string[] } {
  const forms = new Set<string>(), certain = new Set<string>();
  const add = (part: string, min: number, sure = false) => {
    if (part.length < min || PUBLIC_VALUE.test(part)) return;
    forms.add(part);
    if (sure) certain.add(part);
  };
  /** A password in an address (postgres://user:pass@host) and a long random part of its path (a webhook). */
  const address = (text: string) => {
    for (const [, rest] of text.matchAll(/:\/\/([^\s"'<>]+)/g)) {
      const at = rest.split("/")[0].lastIndexOf("@");
      const login = at < 0 ? "" : rest.slice(0, at);
      if (login.includes(":")) add(login.slice(login.indexOf(":") + 1), 8, true);
      for (const part of rest.slice(at + 1).split(/[/?#&=]/).slice(1)) if (mixed(part)) add(part, 16, true);
    }
  };
  const field = (name: string, text: string) => {
    address(text);
    const about = isSecretField(name), secret = about && !LABEL_FIELD.test(name);
    if (!about && PUBLIC_FIELD.test(name)) return;
    // access_key_id and key_name are about a secret, but a login may well use them as its username.
    const sure = secret && !PUBLIC_FIELD.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
    for (const spelling of [text, escaped.get(text) ?? ""]) {
      for (const line of spelling.split(/[\r\n]+/).map((part) => part.trim())) if (secret || (mixed(line) && !READABLE.test(line))) add(line, secret ? 8 : 12, sure);
    }
  };
  // JSON may spell a value with escapes, and either spelling can be printed.
  const escaped = new Map<string, string>();
  /** What sits in a field named like a secret is one, however deep: {"password":{"value":…}}, {"codes":[…]}. */
  const walk = (name: string, node: unknown): void => {
    if (typeof node === "string" || typeof node === "number") field(name, String(node));
    else if (Array.isArray(node)) for (const item of node) walk(name, item);
    else if (node && typeof node === "object") for (const [key, child] of Object.entries(node)) walk(isSecretField(name) ? `${name}_${key}` : key, child);
  };
  let json: unknown;
  try {
    json = JSON.parse(value);
    if (json && typeof json === "object") {
      for (const text of value.match(/"(?:[^"\\]|\\.)*"/g) ?? []) if (text.includes("\\")) escaped.set(JSON.parse(text), text.slice(1, -1));
      walk("", json);
    } else if (typeof json === "string") field("password", json);
  } catch { /* not JSON */ }
  if (!(json && typeof json === "object") && /[\r\n=:]|\s/.test(value)) {
    for (const raw of value.split(/[\r\n]+/)) {
      const line = raw.trim().replace(/^-\s+/, "");
      // Comments, PEM headers and the name above a list aren't secret.
      if (!line || /^(?:#|-----)/.test(line) || /^[\w. -]+:$/.test(line)) continue;
      address(line);
      // .netrc: machine example.com login sam password …
      for (const [, word] of line.matchAll(/\b(?:password|passwd|token|secret)\s+(\S+)/gi)) add(word, 8, true);
      const named = /^(?:export\s+)?["']?([\w.-]+)["']?\s*(=|:)(\s*)(.+)$/.exec(line);
      // Base64 padding isn't a field, and neither is an address.
      if (!named || /^=*$/.test(named[4]) || named[4].startsWith("//")) { add(line, mixed(line) ? 8 : 12); continue; }
      const bare = (text: string) => text.replace(/^(["'])(.*)\1[,;]?$/, "$2").replace(/[,;]$/, "");
      // "sam:password" and .pgpass's host:port:db:user:password are sign-ins, whatever the first part is called.
      const signIn = named[2] === ":" && !named[3];
      const name = signIn && !PUBLIC_FIELD.test(named[1]) ? "password" : named[1];
      for (const text of [bare(named[4]), bare(named[4].replace(/\s+#.*$/, "")), ...(signIn ? [named[4].slice(named[4].lastIndexOf(":") + 1)] : [])]) field(name, text);
    }
  }
  // A long file is known by its lines: whole, dozens of them would make each search slow.
  if (!forms.size || value.length <= 1024) forms.add(value).add(value.trim());
  return { forms: [...forms], certain: [...certain] };
}

/**
 * Collect saved login passwords and API tokens from the encrypted Vault.
 * Only values meeting the minimum length guard are returned.
 */
export async function collectVaultSecrets(
  vault: VaultSecretSource | null | undefined,
  options: CollectVaultSecretsOptions = {},
): Promise<string[]> {
  if (!vault) return [];
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const ignoreErrors = options.ignoreErrors ?? true;
  try {
    const items = await vault.list();
    const values: string[] = [];
    for (const item of items) {
      if (item.type !== "login" || item.hasPassword === false) continue;
      const revealed = await vault.get(item.id, { reveal: true });
      if (typeof revealed?.password === "string" && revealed.password.length >= minLength) {
        values.push(...secretForms(revealed.password));
      }
    }
    return normalizeKnownSecrets(values, { minLength, includeUrlEncoded: false });
  } catch (error) {
    if (ignoreErrors) return [];
    throw error;
  }
}

export interface CollectTokenFileSecretsOptions {
  minLength?: number;
  maxBytes?: number;
}

/**
 * Safely read secret values from configured token files (e.g. .bot-mcp-token, session-secret,
 * t3-token, EXECUTOR_TOKEN_FILE). Missing, directory, symlinked, or oversized files are skipped.
 */
export async function collectTokenFileSecrets(
  files: Iterable<string | null | undefined>,
  options: CollectTokenFileSecretsOptions = {},
): Promise<string[]> {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const maxBytes = Math.max(64, Math.floor(options.maxBytes ?? MAX_TOKEN_FILE_BYTES));
  const found: string[] = [];
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

  for (const file of files) {
    if (typeof file !== "string" || !file.trim()) continue;
    let fh: fs.FileHandle | undefined;
    try {
      fh = await fs.open(file, flags);
      const stat = await fh.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) continue;
      const content = (await fh.readFile("utf8")).trim();
      if (content.length >= minLength) found.push(content);
    } catch {
      // Missing, unreadable, or symlinked token files are skipped cleanly.
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  return normalizeKnownSecrets(found, { minLength, includeUrlEncoded: false });
}

/** Create a server-side RevealStore backed by Node's crypto.randomBytes (10s default TTL, single-use). */
export function createServerRevealStore(options: RevealStoreOptions = {}): RevealStore {
  return createRevealStore({
    ttlMs: DEFAULT_REVEAL_TTL_MS,
    generateToken: () => `tb_rev_${randomBytes(18).toString("base64url")}`,
    ...options,
  });
}

export interface GatewaySecretMaskerOptions extends Omit<SecretMaskerOptions, "secrets"> {
  /** Environment object to inspect for secret values (pass null to disable). Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>> | null;
  /** Optional env collection overrides. */
  envOptions?: CollectEnvSecretsOptions;
  /** Optional Vault instance to harvest stored login secrets from during refresh(). */
  vault?: VaultSecretSource | null;
  /** Optional token file paths to harvest secrets from during refresh(). */
  tokenFiles?: Iterable<string | null | undefined>;
  /** Additional static or runtime-known secret values (e.g. per-bot HMAC tokens). */
  extraSecrets?: Iterable<string | null | undefined>;
  /** Reveal token TTL in ms when auto-creating a RevealStore. Defaults to 10s. */
  revealTtlMs?: number;
  /** Clock function forwarded to the default RevealStore. */
  now?: () => number;
}

export interface GatewaySecretMasker extends SecretMasker {
  /** Reload secrets from env, vault, token files, and dynamic additions. */
  refresh(): Promise<number>;
  /** Issue a short-lived single-use reveal token for an owner reveal action. */
  issueRevealToken(secret: string, meta?: RevealIssueMeta): RevealTokenRecord;
  /** Consume a reveal token once within its TTL; returns null if expired, unknown, or wrong owner. */
  revealToken(token: string, options?: { ownerId?: string }): RevealedSecret | null;
}

/**
 * Full-surface gateway secret masker ready to wrap chat deltas, rooms, routine history,
 * search results, and push notifications.
 */
export function createGatewaySecretMasker(options: GatewaySecretMaskerOptions = {}): GatewaySecretMasker {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const envSource = options.env === undefined ? process.env : options.env;
  const tokenFileList = options.tokenFiles ? [...options.tokenFiles] : [];
  const dynamicSecrets = new Set<string>();

  if (options.extraSecrets) {
    for (const value of options.extraSecrets) {
      if (typeof value === "string" && value.length >= minLength && value.trim().length >= minLength) {
        dynamicSecrets.add(value);
      }
    }
  }

  const revealStore =
    options.revealStore === null
      ? null
      : (options.revealStore ?? createServerRevealStore({
          ttlMs: options.revealTtlMs ?? DEFAULT_REVEAL_TTL_MS,
          ...(options.now ? { now: options.now } : {}),
        }));

  const initialEnvSecrets = envSource
    ? collectEnvSecrets(envSource, { ...options.envOptions, minLength })
    : [];

  const masker = createSecretMasker({
    secrets: [...initialEnvSecrets, ...dynamicSecrets],
    minLength,
    includeUrlEncoded: options.includeUrlEncoded,
    patterns: options.patterns,
    placeholder: options.placeholder,
    revealStore,
    embedRevealTokens: options.embedRevealTokens,
    revealOwnerId: options.revealOwnerId,
    formatMask: options.formatMask,
    maxStreamBuffer: options.maxStreamBuffer,
  });

  // One at a time: a slower refresh that read the Vault earlier would otherwise finish last and drop a newer secret.
  let refreshing: Promise<unknown> = Promise.resolve();
  function refresh(): Promise<number> {
    const run = refreshing.then(collect);
    refreshing = run.catch(() => {});
    return run;
  }

  async function collect(): Promise<number> {
    const [vaultSecrets, fileSecrets] = await Promise.all([
      collectVaultSecrets(options.vault, { minLength }),
      collectTokenFileSecrets(tokenFileList, { minLength }),
    ]);
    const envSecrets = envSource
      ? collectEnvSecrets(envSource, { ...options.envOptions, minLength })
      : [];
    masker.updateSecrets([...envSecrets, ...vaultSecrets, ...fileSecrets, ...dynamicSecrets]);
    return masker.secretCount;
  }

  function addSecret(secret: string): boolean {
    if (typeof secret !== "string" || secret.length < minLength || secret.trim().length < minLength) return false;
    dynamicSecrets.add(secret);
    return masker.addSecret(secret);
  }

  function removeSecret(secret: string): boolean {
    dynamicSecrets.delete(secret);
    return masker.removeSecret(secret);
  }

  function issueRevealToken(secret: string, meta: RevealIssueMeta = {}): RevealTokenRecord {
    if (!revealStore) throw new Error("Reveal store is disabled on this secret masker.");
    return revealStore.issue(secret, meta);
  }

  function revealToken(token: string, opts: { ownerId?: string } = {}): RevealedSecret | null {
    if (!revealStore) return null;
    return revealStore.reveal(token, opts);
  }

  return {
    maskText: masker.maskText,
    maskObject: masker.maskObject,
    createStreamMasker: masker.createStreamMasker,
    updateSecrets: (secrets) => {
      dynamicSecrets.clear();
      for (const s of secrets) {
        if (typeof s === "string" && s.length >= minLength && s.trim().length >= minLength) {
          dynamicSecrets.add(s);
        }
      }
      masker.updateSecrets(secrets);
    },
    addSecret,
    removeSecret,
    get maxSecretLength() {
      return masker.maxSecretLength;
    },
    get secretCount() {
      return masker.secretCount;
    },
    revealStore,
    refresh,
    issueRevealToken,
    revealToken,
  };
}
