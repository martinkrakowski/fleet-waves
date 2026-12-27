import { isSafePathParam } from "../../lib/write-operations";

export const TOKEN_PAGE_SCOPES = [
  "read",
  "message",
  "hook",
  "verdict",
  "operate",
  "tail",
] as const;

export type TokenPageScope = (typeof TOKEN_PAGE_SCOPES)[number];
export type ListedTokenScope = TokenPageScope | "orchestrate";

export const MAX_LISTED_TOKENS = 64;
export const MAX_FIELD_LENGTH = 128;
export const MIN_SECRET_LENGTH = 8;
export const MAX_SECRET_LENGTH = 128;

const LISTED_TOKEN_SCOPES: ReadonlySet<string> = new Set<ListedTokenScope>([
  ...TOKEN_PAGE_SCOPES,
  "orchestrate",
]);
const PAGE_SCOPES: ReadonlySet<string> = new Set<TokenPageScope>(TOKEN_PAGE_SCOPES);
const BANNED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_RECORD_KEYS = 12;
const MAX_QUERY_KEYS = 8;

export interface TokenListItem {
  readonly id: string;
  readonly orgId: string;
  readonly createdBy: string;
  readonly expiresAt: string;
  readonly scopes: readonly ListedTokenScope[];
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
}

export type TokenListParseResult =
  | { readonly outcome: "ok"; readonly tokens: readonly TokenListItem[] }
  | { readonly outcome: "refused"; readonly reason: string };

export type OnceShownParseResult =
  | {
      readonly outcome: "ok";
      readonly id: string;
      readonly secret: string;
      readonly expiresAt: string;
    }
  | { readonly outcome: "refused"; readonly reason: string };

export type RevokedParseResult =
  | {
      readonly outcome: "ok";
      readonly id: string;
      readonly revokedAt: string;
    }
  | { readonly outcome: "refused"; readonly reason: string };

export interface TokenConfirmCopy {
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
}

export interface CreateTokenDraft {
  readonly scopes?: unknown;
  readonly expiresInDays?: unknown;
}

export type CreateDraftValidation =
  | {
      readonly ok: true;
      readonly scopes: readonly TokenPageScope[];
      readonly expiresInDays: number;
    }
  | { readonly ok: false; readonly reason: string };

export interface CreateTokenPayload {
  readonly scopes: readonly TokenPageScope[];
  readonly expiresInDays: number;
}

interface PlainRecord {
  readonly record: Record<string, unknown>;
  readonly names: readonly string[];
  readonly tooMany: boolean;
}

function refused(reason: string): { readonly outcome: "refused"; readonly reason: string } {
  return { outcome: "refused", reason };
}

function plainRecord(value: unknown, maxKeys: number): PlainRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return null;
  }
  const names = Object.getOwnPropertyNames(value);
  if (names.some((key) => BANNED_KEYS.has(key))) {
    return null;
  }
  return {
    record: value as Record<string, unknown>,
    names,
    tooMany: names.length > maxKeys,
  };
}

function ownData(
  record: Record<string, unknown>,
  key: string,
): { readonly found: boolean; readonly value: unknown } | null {
  if (BANNED_KEYS.has(key)) {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    return { found: false, value: undefined };
  }
  if (!("value" in descriptor)) {
    return null;
  }
  return { found: true, value: descriptor.value };
}

function boundedArray(
  value: unknown,
  maxItems: number,
): { readonly values: readonly unknown[]; readonly length: number } | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined ||
    !("value" in lengthDescriptor) ||
    !Number.isInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0 ||
    lengthDescriptor.value > maxItems
  ) {
    return null;
  }
  const length = lengthDescriptor.value as number;
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== length + 1 || !names.includes("length")) {
    return null;
  }
  const values: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!names.includes(String(index))) {
      return null;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor === undefined || !("value" in descriptor)) {
      return null;
    }
    values.push(descriptor.value);
  }
  return { values, length };
}

function hasCharacterBelowSpace(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && codePoint < 0x20) {
      return true;
    }
  }
  return false;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f))
    ) {
      return true;
    }
  }
  return false;
}

function boundedDisplayString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_FIELD_LENGTH &&
    !hasCharacterBelowSpace(value)
  );
}

function optionalTimestamp(value: unknown): value is string | null {
  return value === null || boundedDisplayString(value);
}

function parseListedScopes(value: unknown): readonly ListedTokenScope[] | null {
  const array = boundedArray(value, TOKEN_PAGE_SCOPES.length);
  if (array === null || array.length < 1 || array.length > TOKEN_PAGE_SCOPES.length) {
    return null;
  }
  const scopes: ListedTokenScope[] = [];
  const seen = new Set<string>();
  for (const entry of array.values) {
    if (typeof entry !== "string" || !LISTED_TOKEN_SCOPES.has(entry)) {
      return null;
    }
    if (seen.has(entry)) {
      return null;
    }
    seen.add(entry);
    scopes.push(entry as ListedTokenScope);
  }
  return scopes;
}

function parseTokenItem(value: unknown): TokenListItem | { readonly refused: string } {
  const plain = plainRecord(value, MAX_RECORD_KEYS);
  if (plain === null) {
    return { refused: "a token list item is not a plain object" };
  }
  if (plain.names.includes("secret") || plain.names.includes("hash")) {
    return { refused: "secret-in-list" };
  }
  if (plain.tooMany) {
    return { refused: "a token list item has too many fields" };
  }

  const id = ownData(plain.record, "id");
  const orgId = ownData(plain.record, "orgId");
  const createdBy = ownData(plain.record, "createdBy");
  const expiresAt = ownData(plain.record, "expiresAt");
  const scopes = ownData(plain.record, "scopes");
  const lastUsedAt = ownData(plain.record, "lastUsedAt");
  const revokedAt = ownData(plain.record, "revokedAt");
  if (
    id === null ||
    orgId === null ||
    createdBy === null ||
    expiresAt === null ||
    scopes === null ||
    lastUsedAt === null ||
    revokedAt === null ||
    !id.found ||
    !orgId.found ||
    !createdBy.found ||
    !expiresAt.found ||
    !scopes.found ||
    !lastUsedAt.found ||
    !revokedAt.found
  ) {
    return { refused: "a token list item has an unreadable field" };
  }
  if (!isSafePathParam(id.value) || !isSafePathParam(orgId.value)) {
    return { refused: "a token list item has an unsafe id" };
  }
  if (!boundedDisplayString(createdBy.value) || !boundedDisplayString(expiresAt.value)) {
    return { refused: "a token list item has an invalid display field" };
  }
  const parsedScopes = parseListedScopes(scopes.value);
  if (parsedScopes === null) {
    return { refused: "a token list item has invalid scopes" };
  }
  if (!optionalTimestamp(lastUsedAt.value) || !optionalTimestamp(revokedAt.value)) {
    return { refused: "a token list item has an invalid timestamp" };
  }

  return {
    id: id.value,
    orgId: orgId.value,
    createdBy: createdBy.value,
    expiresAt: expiresAt.value,
    scopes: parsedScopes,
    lastUsedAt: lastUsedAt.value,
    revokedAt: revokedAt.value,
  };
}

export function parseTokenListEnvelope(value: unknown): TokenListParseResult {
  try {
    const envelope = plainRecord(value, MAX_RECORD_KEYS);
    if (envelope === null || envelope.tooMany) {
      return refused("the token list envelope is not a plain object");
    }
    const code = ownData(envelope.record, "code");
    if (code === null || !code.found || code.value !== "OK") {
      return refused("the token list envelope did not answer OK");
    }
    const result = ownData(envelope.record, "result");
    if (result === null || !result.found) {
      return refused("the token list envelope has no result");
    }
    const resultRecord = plainRecord(result.value, MAX_RECORD_KEYS);
    if (resultRecord === null || resultRecord.tooMany) {
      return refused("the token list result is not a plain object");
    }
    const tokens = ownData(resultRecord.record, "tokens");
    if (tokens === null || !tokens.found) {
      return refused("the token list result has no token list");
    }
    const list = boundedArray(tokens.value, MAX_LISTED_TOKENS);
    if (list === null) {
      return refused("the token list is not a bounded real array");
    }

    const parsed: TokenListItem[] = [];
    for (const entry of list.values) {
      const item = parseTokenItem(entry);
      if ("refused" in item) {
        return refused(item.refused);
      }
      parsed.push(item);
    }
    return { outcome: "ok", tokens: parsed };
  } catch {
    return refused("the token list envelope could not be read");
  }
}

export function parseOnceShown(value: unknown): OnceShownParseResult {
  try {
    const envelope = plainRecord(value, MAX_RECORD_KEYS);
    if (envelope === null || envelope.tooMany) {
      return refused("the token creation answer is not a plain object");
    }
    const code = ownData(envelope.record, "code");
    if (code === null || !code.found || code.value !== "OK") {
      return refused("the token creation answer did not answer OK");
    }
    const result = ownData(envelope.record, "result");
    if (result === null || !result.found) {
      return refused("the token creation answer has no result");
    }
    const resultRecord = plainRecord(result.value, MAX_RECORD_KEYS);
    if (
      resultRecord === null ||
      resultRecord.tooMany ||
      resultRecord.names.length !== 3 ||
      !resultRecord.names.includes("id") ||
      !resultRecord.names.includes("secret") ||
      !resultRecord.names.includes("expiresAt")
    ) {
      return refused("the token creation answer has an unexpected result");
    }
    const id = ownData(resultRecord.record, "id");
    const secret = ownData(resultRecord.record, "secret");
    const expiresAt = ownData(resultRecord.record, "expiresAt");
    if (
      id === null ||
      secret === null ||
      expiresAt === null ||
      !id.found ||
      !secret.found ||
      !expiresAt.found ||
      !isSafePathParam(id.value) ||
      typeof secret.value !== "string" ||
      secret.value.length < MIN_SECRET_LENGTH ||
      secret.value.length > MAX_SECRET_LENGTH ||
      hasControlCharacter(secret.value) ||
      !boundedDisplayString(expiresAt.value)
    ) {
      return refused("the token creation answer has an invalid secret");
    }
    return {
      outcome: "ok",
      id: id.value,
      secret: secret.value,
      expiresAt: expiresAt.value,
    };
  } catch {
    return refused("the token creation answer could not be read");
  }
}

export function parseRevoked(value: unknown): RevokedParseResult {
  try {
    const envelope = plainRecord(value, MAX_RECORD_KEYS);
    if (envelope === null || envelope.tooMany) {
      return refused("the token revocation answer is not a plain object");
    }
    const code = ownData(envelope.record, "code");
    if (code === null || !code.found || code.value !== "OK") {
      return refused("the token revocation answer did not answer OK");
    }
    const result = ownData(envelope.record, "result");
    if (result === null || !result.found) {
      return refused("the token revocation answer has no result");
    }
    const resultRecord = plainRecord(result.value, MAX_RECORD_KEYS);
    if (
      resultRecord === null ||
      resultRecord.tooMany ||
      resultRecord.names.length !== 2 ||
      !resultRecord.names.includes("id") ||
      !resultRecord.names.includes("revokedAt")
    ) {
      return refused("the token revocation answer has an unexpected result");
    }
    const id = ownData(resultRecord.record, "id");
    const revokedAt = ownData(resultRecord.record, "revokedAt");
    if (
      id === null ||
      revokedAt === null ||
      !id.found ||
      !revokedAt.found ||
      !isSafePathParam(id.value) ||
      !boundedDisplayString(revokedAt.value)
    ) {
      return refused("the token revocation answer has an invalid result");
    }
    return { outcome: "ok", id: id.value, revokedAt: revokedAt.value };
  } catch {
    return refused("the token revocation answer could not be read");
  }
}

export function validateCreateDraft(value: unknown): CreateDraftValidation {
  try {
    const draft = plainRecord(value, MAX_RECORD_KEYS);
    if (draft === null || draft.tooMany) {
      return { ok: false, reason: "the create draft is not a plain object" };
    }
    const scopesProperty = ownData(draft.record, "scopes");
    if (scopesProperty === null) {
      return { ok: false, reason: "the scope choices could not be read" };
    }
    if (!scopesProperty.found) {
      return { ok: false, reason: "at least one scope is required" };
    }
    const scopeArray = boundedArray(scopesProperty.value, TOKEN_PAGE_SCOPES.length);
    if (scopeArray === null) {
      return { ok: false, reason: "the scope choices are not a bounded list" };
    }
    if (scopeArray.length < 1) {
      return { ok: false, reason: "at least one scope is required" };
    }
    const scopes: TokenPageScope[] = [];
    const seen = new Set<string>();
    for (const entry of scopeArray.values) {
      if (entry === "orchestrate") {
        return { ok: false, reason: "orchestrate is not a selectable scope" };
      }
      if (typeof entry !== "string" || !PAGE_SCOPES.has(entry)) {
        return { ok: false, reason: "one scope is not selectable" };
      }
      if (seen.has(entry)) {
        return { ok: false, reason: "scope choices must be unique" };
      }
      seen.add(entry);
      scopes.push(entry as TokenPageScope);
    }

    const expiryProperty = ownData(draft.record, "expiresInDays");
    if (expiryProperty === null) {
      return { ok: false, reason: "the expiry could not be read" };
    }
    const expiresInDays = expiryProperty.found ? expiryProperty.value : 90;
    if (
      typeof expiresInDays !== "number" ||
      !Number.isInteger(expiresInDays) ||
      expiresInDays < 1 ||
      expiresInDays > 90
    ) {
      return { ok: false, reason: "expiry days must be an integer from 1 through 90" };
    }
    return { ok: true, scopes, expiresInDays };
  } catch {
    return { ok: false, reason: "the create draft could not be read" };
  }
}

export function buildCreatePayload(value: unknown): CreateTokenPayload | null {
  const draft = validateCreateDraft(value);
  if (!draft.ok) {
    return null;
  }
  return { scopes: draft.scopes, expiresInDays: draft.expiresInDays };
}

export function refuseTokenQuery(value: unknown): boolean {
  try {
    const query = plainRecord(value, MAX_QUERY_KEYS);
    if (query === null || query.tooMany) {
      return true;
    }
    return query.names.length > 0;
  } catch {
    return true;
  }
}

export function createConfirmCopy(): TokenConfirmCopy {
  return {
    does: "creates one organisation token with the selected scopes and expiry",
    doesNot:
      "does not store the secret, write a file, change an existing token, or grant orchestrate",
    route:
      "live: POST /v1/tokens (operate, via the web write proxy); a missing route performs nothing",
  };
}

export function rotateConfirmCopy(): TokenConfirmCopy {
  return {
    does: "rotates one organisation token and shows its replacement secret once",
    doesNot: "does not change the token scopes or expiry",
    route:
      "live: POST /v1/tokens/:id/rotate (operate, via the web write proxy); a missing route performs nothing",
  };
}

export function revokeConfirmCopy(): TokenConfirmCopy {
  return {
    does: "revokes one organisation token",
    doesNot: "does not show a secret",
    route:
      "live: POST /v1/tokens/:id/revoke (operate, via the web write proxy); a missing route performs nothing",
  };
}

export function tokenTargetCopy(
  tokens: readonly TokenListItem[],
  selectedId: string | null,
): { readonly found: boolean; readonly line: string } {
  if (selectedId === null) {
    return { found: false, line: "no active token is selected" };
  }
  const token = tokens.find((entry) => entry.id === selectedId);
  if (token === undefined || token.revokedAt !== null) {
    return { found: false, line: "no active token is selected" };
  }
  return {
    found: true,
    line: `token ${token.id} · scopes ${token.scopes.join(", ")} · expires ${token.expiresAt}`,
  };
}
