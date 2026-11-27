import { snapshotPlainData, type IsProxy, type PlainDataLimits } from "@fleet/shared";

/**
 * Hosted forge configuration validator (plan FC-7.4 / FC-D16).
 *
 * The unit accepts only GitHub App credentials for hosted deployments and
 * refuses personal forge tokens outright. Self-host `ForgeSection` /
 * `ForgeSectionV2` configuration in the installation package is
 * deliberately out of scope and must never flow through this validator;
 * importing that package (or any Node specifier) is forbidden here.
 *
 * Hostile-input rule: the untrusted `raw` value is read exactly once, through
 * the bounded `snapshotPlainData` copy, so no getter, Proxy trap, or
 * flip-flopping value can change behaviour between check and use. Every
 * refusal is a typed result — nothing throws, and no rejected value, key
 * name, or key text is ever echoed.
 */

/** The only forge kind the hosted deployment accepts. */
export interface HostedForgeConfig {
  readonly kind: "github-app";
  /** 1–64 chars, `[A-Za-z0-9_-]`. */
  readonly installationId: string;
  /** 1–64 chars, `[A-Za-z0-9_-]`. */
  readonly appId?: string;
  /** 1–39 chars, GitHub owner shape. */
  readonly owner?: string;
  /** 1–512 chars, `https://` origin prefix, no query, fragment, or credentials. */
  readonly apiBaseUrl?: string;
}

/** Fields that can carry a refusal; emitted from this fixed enum only. */
export type HostedForgeRefusalField = "kind" | "installationId" | "appId" | "owner" | "apiBaseUrl";

export type HostedForgeRefusalReason =
  | "personal-credential-refused"
  | "unsupported-forge-kind"
  | "invalid-forge-config"
  | "unknown-key"
  | "forbidden-key"
  | "proxy-detector-required";

export type HostedForgeValidationResult =
  | { readonly ok: true; readonly config: HostedForgeConfig }
  | { readonly ok: false; readonly reason: HostedForgeRefusalReason; readonly field?: HostedForgeRefusalField };

/** Domain-sized bounds; the snapshot refuses anything beyond these. */
const HOSTED_FORGE_LIMITS: Partial<PlainDataLimits> = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: 64,
  maxNodes: 256,
  maxStringLength: 4096,
});

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_ROOT_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "installationId",
  "appId",
  "owner",
  "apiBaseUrl",
]);

// `token`, `password`, `secret` anywhere, case-insensitively.
const CREDENTIAL_SUBSTRING = /token|password|secret/i;

// `pat` only at identifier or word boundaries, so ordinary words such as
// `compatibilityMode`, `pattern`, `patch`, or `path` are never misread:
const PAT_BOUNDARY_CASE_INSENSITIVE = /(?:^|[^a-z0-9])pat(?:$|[^a-z0-9])/i;
const PAT_CAMEL_SUFFIX = /(?<=[a-z0-9])Pat(?:$|[^a-z])/;
const PAT_CAMEL_PREFIX = /^pat(?=[A-Z])/;

/**
 * Whether a key name is credential-named. Cost bound: O(key length) — a
 * fixed number of single-pass regular expressions per key.
 */
function isCredentialKey(key: string): boolean {
  if (CREDENTIAL_SUBSTRING.test(key)) {
    return true;
  }
  return (
    PAT_BOUNDARY_CASE_INSENSITIVE.test(key)
    || PAT_CAMEL_SUFFIX.test(key)
    || PAT_CAMEL_PREFIX.test(key)
  );
}

/**
 * Walk the frozen snapshot and report the first disallowed key. The
 * snapshot is bounded (`maxNodes: 256`, `maxKeys: 32`, `maxDepth: 8`) and
 * acyclic, so this walk costs O(own keys): one enumeration per visited
 * object, each object visited once.
 */
function firstDisallowedKey(
  value: unknown,
  stack: ReadonlySet<object>,
): "forbidden-key" | "personal-credential-refused" | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  if (stack.has(value)) {
    return null;
  }
  const visited = new Set<object>(stack);
  visited.add(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return "forbidden-key";
    }
    if (isCredentialKey(key)) {
      return "personal-credential-refused";
    }
    const child = (value as Record<string, unknown>)[key];
    const childFinding = firstDisallowedKey(child, visited);
    if (childFinding !== null) {
      return childFinding;
    }
  }
  return null;
}

/** Map a snapshot path prefix to the refusal field, or `null` when none applies. */
function fieldForPath(path: string): HostedForgeRefusalField | null {
  for (const field of ALLOWED_ROOT_KEYS) {
    if (path === field || path.startsWith(`${field}.`) || path.startsWith(`${field}[`)) {
      return field as HostedForgeRefusalField;
    }
  }
  return null;
}

/** Map a failed snapshot to the unit's refusal (never echoing any value). */
function mapSnapshotRefusal(path: string | null): HostedForgeValidationResult {
  if (path === null) {
    return { ok: false, reason: "invalid-forge-config" };
  }
  const field = fieldForPath(path);
  return field === null
    ? { ok: false, reason: "invalid-forge-config" }
    : { ok: false, reason: "invalid-forge-config", field };
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * Whether a value is a valid optional string field. Cost bound: O(value
 * length), one pass.
 */
function isBoundedPlainString(value: unknown): value is string {
  return typeof value === "string";
}

/**
 * Whether the parsed URL on `value` agrees with the raw text. `new URL`
 * throws for inputs such as `'https://'` and `'https://:443'`; a
 * `'next character is not /'` check alone is not sufficient, because
 * `'https://\\v1'` also parses (host `v1`) and `new URL('https:///v1')`
 * parses with hostname `v1`.
 */
function urlAgreesWithText(url: URL, value: string): boolean {
  if (url.protocol !== "https:") return false;
  if (url.hostname.length === 0) return false;
  if (url.username !== "" || url.password !== "") return false;
  if (url.search !== "" || url.hash !== "") return false;
  return value.startsWith(`https://${url.host}`);
}

/**
 * Whether `value` is an acceptable `apiBaseUrl`. Cost bound: O(value
 * length), one character pass plus one URL parse.
 */
function isValidApiBaseUrl(value: unknown): boolean {
  if (!isBoundedPlainString(value)) return false;
  if (value.length < 1 || value.length > 512) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return false;
    if (/\s/.test(character)) return false;
  }
  if (!value.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return urlAgreesWithText(url, value);
}

/**
 * Validate untrusted hosted forge configuration. The `isProxy` detector is
 * a REQUIRED positional parameter with no default: every caller passes
 * `node:util`'s `types.isProxy`. Never make it optional, never place it in
 * an options object, and never substitute a fallback detector.
 *
 * Cost bound: one bounded snapshot pass over `raw` plus O(own keys) key
 * scans, one enumeration per visited object (`maxNodes: 256`, `maxKeys:
 * 32`, `maxDepth: 8`).
 */
export function validateHostedForgeConfig(raw: unknown, isProxy: IsProxy): HostedForgeValidationResult {
  if (typeof isProxy !== "function") {
    return { ok: false, reason: "proxy-detector-required" };
  }
  const snapshot = snapshotPlainData(raw, isProxy, HOSTED_FORGE_LIMITS);
  if (!snapshot.ok) {
    return mapSnapshotRefusal(snapshot.path);
  }
  const value = snapshot.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "invalid-forge-config" };
  }
  // A copied own `__proto__` key would surface as plain data here, so the
  // root type and every key (root and nested) are checked explicitly.
  const keyFinding = firstDisallowedKey(value, new Set<object>());
  if (keyFinding === "forbidden-key") {
    return { ok: false, reason: "forbidden-key" };
  }
  if (keyFinding === "personal-credential-refused") {
    return { ok: false, reason: "personal-credential-refused" };
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "personal-token") {
    return { ok: false, reason: "personal-credential-refused", field: "kind" };
  }
  if (record.kind !== "github-app") {
    return { ok: false, reason: "unsupported-forge-kind", field: "kind" };
  }
  for (const key of Object.keys(record)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      return { ok: false, reason: "unknown-key" };
    }
  }
  const installationId = record.installationId;
  if (installationId === undefined || !isBoundedPlainString(installationId) || !ID_PATTERN.test(installationId)) {
    return { ok: false, reason: "invalid-forge-config", field: "installationId" };
  }
  const config: Record<string, unknown> = { kind: "github-app", installationId };
  const appId = record.appId;
  if (appId !== undefined) {
    if (!isBoundedPlainString(appId) || !ID_PATTERN.test(appId)) {
      return { ok: false, reason: "invalid-forge-config", field: "appId" };
    }
    config.appId = appId;
  }
  const owner = record.owner;
  if (owner !== undefined) {
    if (!isBoundedPlainString(owner) || !OWNER_PATTERN.test(owner)) {
      return { ok: false, reason: "invalid-forge-config", field: "owner" };
    }
    config.owner = owner;
  }
  const apiBaseUrl = record.apiBaseUrl;
  if (apiBaseUrl !== undefined) {
    if (!isValidApiBaseUrl(apiBaseUrl)) {
      return { ok: false, reason: "invalid-forge-config", field: "apiBaseUrl" };
    }
    config.apiBaseUrl = apiBaseUrl;
  }
  return { ok: true, config: Object.freeze(config) as unknown as HostedForgeConfig };
}
