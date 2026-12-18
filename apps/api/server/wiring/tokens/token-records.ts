/**
 * Organisation API token records: the pure shapes and the pure decisions the
 * token routes use.
 *
 * Pure module: no Node, filesystem, subprocess, network or vendor imports, no
 * clock (`Date.now`, `new Date()`) and no randomness. The caller supplies the
 * moment, the ids and the secret digest, so every decision here is a total
 * function of its arguments and never throws.
 *
 * The scope list mirrors the frozen seven scopes of
 * `apps/api/server/wiring/route-scopes.ts`. A token may carry `orchestrate`,
 * but this route never grants it: the orchestrator registration route owns
 * that grant, and a client never decides authority.
 *
 * The secret never appears in a record. A record holds the digest of the
 * secret, so a stored token can be checked but never read back.
 */

/** The scopes a token created through this route may carry. */
export const TOKEN_SELECTABLE_SCOPES = [
  "read",
  "message",
  "hook",
  "verdict",
  "operate",
  "tail",
] as const;

/** One of {@link TOKEN_SELECTABLE_SCOPES}. */
export type TokenSelectableScope = (typeof TOKEN_SELECTABLE_SCOPES)[number];

/** The scope a registered orchestrator holds; never selectable here. */
export const ORCHESTRATE_SCOPE = "orchestrate";

/** The most scopes one token may carry. */
export const MAX_TOKEN_SCOPES = 6;

/** The most tokens one organisation may hold. */
export const MAX_ORGANIZATION_TOKENS = 64;

/** The least and most days a created token may live. */
export const MIN_EXPIRY_DAYS = 1;
export const MAX_EXPIRY_DAYS = 90;

/** The expiry a create body without `expiresInDays` gets. */
export const DEFAULT_EXPIRY_DAYS = 90;

/** The most characters a token id, an actor or an organisation id may hold. */
export const MAX_FIELD_LENGTH = 128;

/** The organisation a self-hosted installation issues tokens for. */
export const DEFAULT_ORGANIZATION_ID = "default";

/** A token id is a safe path parameter: it travels in a URL segment. */
const TOKEN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** An organisation id mirrors the tenancy domain's own pattern. */
const ORGANIZATION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A digest is exactly 64 lowercase hex characters. */
const SECRET_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** An instant is a zoned ISO-8601 date-time. */
const ISO_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const SELECTABLE_SCOPE_SET: ReadonlySet<string> = new Set<string>(
  TOKEN_SELECTABLE_SCOPES,
);

const STORED_SCOPE_SET: ReadonlySet<string> = new Set<string>([
  ...TOKEN_SELECTABLE_SCOPES,
  ORCHESTRATE_SCOPE,
]);

/** One stored organisation token. */
export interface ApiTokenRecord {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly createdBy: string;
  readonly scopes: readonly string[];
  /** The digest of the secret; the secret itself is never stored. */
  readonly secretDigest: string;
  readonly issuedAtIso: string;
  readonly expiresAtIso: string;
  readonly lastUsedAtIso: string | null;
  readonly revokedAtIso: string | null;
}

/** One token as the list shows it: no secret, no digest. */
export interface ListedApiToken {
  readonly id: string;
  readonly orgId: string;
  readonly createdBy: string;
  readonly expiresAt: string;
  readonly scopes: readonly string[];
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

/** The decision a create body reaches. */
export type CreateTokenDecision =
  | {
      readonly ok: true;
      readonly scopes: readonly string[];
      readonly expiresInDays: number;
    }
  | { readonly ok: false; readonly reason: string };

/** The decision a stored record set reaches. */
export type StoredTokenRecordsDecision =
  | { readonly ok: true; readonly records: readonly ApiTokenRecord[] }
  | { readonly ok: false; readonly reason: string };

/** The own keys a create body may carry. */
const CREATE_BODY_KEYS: ReadonlySet<string> = new Set(["scopes", "expiresInDays"]);

/** A token id that is safe to read from a URL segment. */
export function isSafeTokenId(value: unknown): value is string {
  if (typeof value !== "string" || !TOKEN_ID_PATTERN.test(value)) {
    return false;
  }
  // A traversal segment is never a token id, even though its characters are
  // inside the pattern.
  return value !== "." && value !== "..";
}

/** An actor a record may name: bounded and free of control characters. */
export function isSafeActor(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_FIELD_LENGTH &&
    !hasCharacterBelowSpace(value)
  );
}

/** An organisation id a record may name. */
export function isSafeOrganizationId(value: unknown): value is string {
  return typeof value === "string" && ORGANIZATION_ID_PATTERN.test(value);
}

/** True when the string holds a C0 control character. */
function hasCharacterBelowSpace(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint < 0x20) {
      return true;
    }
  }
  return false;
}

/** An instant a record may hold. */
function isIsoInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    ISO_INSTANT_PATTERN.test(value)
  );
}

/**
 * Decide one create body. The body is closed: it carries `scopes` and an
 * optional `expiresInDays` and nothing else, so a body that smuggles an extra
 * field is refused instead of ignored.
 *
 * `orchestrate` is refused by name: this route issues operator tokens, and
 * the orchestrator registration route owns that grant. An absent
 * `expiresInDays` means the default expiry. Every refusal is typed and never
 * echoes the supplied value.
 */
export function parseCreateTokenBody(body: unknown): CreateTokenDecision {
  try {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { ok: false, reason: "the create body must be a JSON object" };
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!CREATE_BODY_KEYS.has(key)) {
        return {
          ok: false,
          reason: "the create body accepts only scopes and expiresInDays",
        };
      }
    }
    const scopes = record["scopes"];
    if (!Array.isArray(scopes)) {
      return { ok: false, reason: "scopes must be an array of scope names" };
    }
    if (scopes.length < 1 || scopes.length > MAX_TOKEN_SCOPES) {
      return {
        ok: false,
        reason: `scopes must hold between one and ${MAX_TOKEN_SCOPES} scopes`,
      };
    }
    const chosen: string[] = [];
    for (const entry of scopes) {
      if (typeof entry !== "string") {
        return { ok: false, reason: "every scope must be a scope name" };
      }
      if (entry === ORCHESTRATE_SCOPE) {
        return {
          ok: false,
          reason: "orchestrate is not a selectable scope for this route",
        };
      }
      if (!SELECTABLE_SCOPE_SET.has(entry)) {
        return { ok: false, reason: "one scope is not selectable" };
      }
      if (chosen.includes(entry)) {
        return { ok: false, reason: "the scopes must be unique" };
      }
      chosen.push(entry);
    }
    const expiresInDays = Object.hasOwn(record, "expiresInDays")
      ? record["expiresInDays"]
      : DEFAULT_EXPIRY_DAYS;
    if (
      typeof expiresInDays !== "number" ||
      !Number.isInteger(expiresInDays) ||
      expiresInDays < MIN_EXPIRY_DAYS ||
      expiresInDays > MAX_EXPIRY_DAYS
    ) {
      return {
        ok: false,
        reason: `expiresInDays must be an integer from ${MIN_EXPIRY_DAYS} through ${MAX_EXPIRY_DAYS}`,
      };
    }
    return { ok: true, scopes: chosen, expiresInDays };
  } catch {
    return { ok: false, reason: "the create body could not be read" };
  }
}

/** One stored record's own fields, read once and validated. */
function buildStoredRecord(value: unknown): ApiTokenRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const tokenId = record["tokenId"];
  const organizationId = record["organizationId"];
  const createdBy = record["createdBy"];
  const scopes = record["scopes"];
  const secretDigest = record["secretDigest"];
  const issuedAtIso = record["issuedAtIso"];
  const expiresAtIso = record["expiresAtIso"];
  const lastUsedAtIso = record["lastUsedAtIso"];
  const revokedAtIso = record["revokedAtIso"];
  if (!isSafeTokenId(tokenId) || !isSafeOrganizationId(organizationId)) {
    return null;
  }
  if (!isSafeActor(createdBy)) {
    return null;
  }
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > MAX_TOKEN_SCOPES) {
    return null;
  }
  const seen: string[] = [];
  for (const entry of scopes) {
    if (typeof entry !== "string" || !STORED_SCOPE_SET.has(entry)) {
      return null;
    }
    if (seen.includes(entry)) {
      return null;
    }
    seen.push(entry);
  }
  if (
    typeof secretDigest !== "string" ||
    secretDigest.length !== 64 ||
    !SECRET_DIGEST_PATTERN.test(secretDigest)
  ) {
    return null;
  }
  if (!isIsoInstant(issuedAtIso) || !isIsoInstant(expiresAtIso)) {
    return null;
  }
  if (lastUsedAtIso !== null && !isIsoInstant(lastUsedAtIso)) {
    return null;
  }
  if (revokedAtIso !== null && !isIsoInstant(revokedAtIso)) {
    return null;
  }
  return {
    tokenId,
    organizationId,
    createdBy,
    scopes: seen,
    secretDigest,
    issuedAtIso,
    expiresAtIso,
    lastUsedAtIso,
    revokedAtIso,
  };
}

/**
 * Read a stored record set. The stored shape is `{ schemaVersion, tokens }`;
 * an absent `schemaVersion` reads as 1 and an unknown one is refused without
 * quoting it. A record that does not validate refuses the whole set: a
 * half-read list is never a list.
 */
export function parseStoredTokenRecords(value: unknown): StoredTokenRecordsDecision {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, reason: "the stored token set is not an object" };
    }
    const record = value as Record<string, unknown>;
    const schemaVersion = Object.hasOwn(record, "schemaVersion")
      ? record["schemaVersion"]
      : 1;
    if (schemaVersion !== 1) {
      return { ok: false, reason: "the stored token set has an unknown schema version" };
    }
    const tokens = record["tokens"];
    if (!Array.isArray(tokens)) {
      return { ok: false, reason: "the stored token set has no token list" };
    }
    if (tokens.length > MAX_ORGANIZATION_TOKENS) {
      return { ok: false, reason: "the stored token set holds too many tokens" };
    }
    const records: ApiTokenRecord[] = [];
    for (const entry of tokens) {
      const built = buildStoredRecord(entry);
      if (built === null) {
        return { ok: false, reason: "the stored token set holds an invalid record" };
      }
      records.push(built);
    }
    return { ok: true, records };
  } catch {
    return { ok: false, reason: "the stored token set could not be read" };
  }
}

/** The list view of one stored record: never a secret, never a digest. */
export function toListedToken(record: ApiTokenRecord): ListedApiToken {
  return {
    id: record.tokenId,
    orgId: record.organizationId,
    createdBy: record.createdBy,
    expiresAt: record.expiresAtIso,
    scopes: [...record.scopes],
    lastUsedAt: record.lastUsedAtIso,
    revokedAt: record.revokedAtIso,
  };
}
