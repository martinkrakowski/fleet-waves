import {
  DEFAULT_ORGANIZATION_ID,
  isSafeTokenId,
  MAX_ORGANIZATION_TOKENS,
  parseCreateTokenBody,
  toListedToken,
  type ApiTokenRecord,
  type ListedApiToken,
} from "./token-records.js";
import {
  newTokenAuthorityEventId,
  type TokenAuthorityAction,
} from "./token-authority.js";
import { digestTokenSecret, mintTokenId, mintTokenSecret } from "./token-secret.js";
import { ApiTokenStore, type TokenChange } from "./token-store.js";

/**
 * The organisation token routes' use cases.
 *
 * The composition owns the store, the clock and the minting of secrets; the
 * routes only translate its answers into envelopes. A secret exists in the
 * answer of a create or a rotate and nowhere else: the store keeps its
 * digest, the list keeps no secret, and the authority trail records the
 * change without the secret.
 */

/** The clock the composition reads the moment from. */
export interface TokenClock {
  readonly nowIso: () => string;
}

/** The minting of the ids and secrets a new token carries. */
export interface TokenMint {
  readonly tokenId: () => string;
  readonly secret: () => string;
}

/** How the composition is built. */
export interface TokenCompositionOptions {
  /** The state directory the store and the authority trail live in. */
  readonly stateDir?: string;
  /** The clock; the system clock by default. */
  readonly clock?: TokenClock;
  /** The minting; the CSPRNG by default. */
  readonly mint?: TokenMint;
}

/** The answer of a token list read. */
export type ListTokensOutcome = {
  readonly outcome: "ok";
  readonly tokens: readonly ListedApiToken[];
};

/** The answer of a token create. */
export type CreateTokenOutcome =
  | {
      readonly outcome: "ok";
      readonly id: string;
      readonly secret: string;
      readonly expiresAt: string;
    }
  | { readonly outcome: "refused"; readonly reason: string };

/** The answer of a token rotation. */
export type RotateTokenOutcome =
  | {
      readonly outcome: "ok";
      readonly id: string;
      readonly secret: string;
      readonly expiresAt: string;
    }
  | { readonly outcome: "refused"; readonly reason: string }
  | { readonly outcome: "not-found" };

/** The answer of a token revocation. */
export type RevokeTokenOutcome =
  | { readonly outcome: "ok"; readonly id: string; readonly revokedAt: string }
  | { readonly outcome: "refused"; readonly reason: string }
  | { readonly outcome: "not-found" };

/** The use cases the token routes call. */
export interface TokenComposition {
  listTokens(): Promise<ListTokensOutcome>;
  createToken(body: unknown, actor: string): Promise<CreateTokenOutcome>;
  rotateToken(id: unknown, actor: string): Promise<RotateTokenOutcome>;
  revokeToken(id: unknown, actor: string): Promise<RevokeTokenOutcome>;
}

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** The default clock: the system clock at the composition root. */
const systemClock: TokenClock = { nowIso: () => new Date().toISOString() };

/** The default minting: the CSPRNG. */
const systemMint: TokenMint = { tokenId: mintTokenId, secret: mintTokenSecret };

/** The instant `days` after `nowIso`, as a zoned ISO-8601 instant. */
function addDays(nowIso: string, days: number): string {
  const startedAt = Date.parse(nowIso);
  if (Number.isNaN(startedAt)) {
    throw new Error("the clock did not answer a readable instant");
  }
  return new Date(startedAt + days * MILLISECONDS_PER_DAY).toISOString();
}

/** Whether `expiresAtIso` has passed at `nowIso`. */
function hasExpired(expiresAtIso: string, nowIso: string): boolean {
  const expiresAt = Date.parse(expiresAtIso);
  const now = Date.parse(nowIso);
  if (Number.isNaN(expiresAt) || Number.isNaN(now)) {
    return true;
  }
  return expiresAt <= now;
}

/** The use cases an API without a state directory answers with. */
function unconfiguredTokenComposition(): TokenComposition {
  const refuse = (): never => {
    throw new Error(
      "Not implemented: the organisation token routes need a configured state directory",
    );
  };
  return {
    listTokens: async () => refuse(),
    createToken: async () => refuse(),
    rotateToken: async () => refuse(),
    revokeToken: async () => refuse(),
  };
}

/**
 * Build the token use cases over one state directory. The composition is the
 * only place that knows the store, the clock and the minting; the routes know
 * none of them.
 */
export function createConfiguredTokenComposition(
  options?: TokenCompositionOptions,
): TokenComposition {
  const stateDir = options?.stateDir;
  if (stateDir === undefined) {
    return unconfiguredTokenComposition();
  }
  const clock = options?.clock ?? systemClock;
  const mint = options?.mint ?? systemMint;
  const store = new ApiTokenStore({ stateDir });

  /** The authority event one change is recorded as. */
  const authorityEvent = (
    action: TokenAuthorityAction,
    actor: string,
    atIso: string,
    tokenId: string,
  ) => ({
    eventId: newTokenAuthorityEventId(),
    kind: "key-change" as const,
    action,
    actor,
    organizationId: DEFAULT_ORGANIZATION_ID,
    atIso,
    tokenId,
  });

  async function listTokens(): Promise<ListTokensOutcome> {
    const records = await store.list();
    return { outcome: "ok", tokens: records.map(toListedToken) };
  }

  async function createToken(
    body: unknown,
    actor: string,
  ): Promise<CreateTokenOutcome> {
    const decision = parseCreateTokenBody(body);
    if (!decision.ok) {
      return { outcome: "refused", reason: decision.reason };
    }
    return store.apply<CreateTokenOutcome>(
      async (records): Promise<TokenChange<CreateTokenOutcome>> => {
        if (records.length >= MAX_ORGANIZATION_TOKENS) {
          return {
            outcome: "unchanged",
            result: {
              outcome: "refused",
              reason: "the organisation already holds the maximum number of tokens",
            },
          };
        }
        const nowIso = clock.nowIso();
        const expiresAtIso = addDays(nowIso, decision.expiresInDays);
        const secret = mint.secret();
        const tokenId = mint.tokenId();
        const record: ApiTokenRecord = {
          tokenId,
          organizationId: DEFAULT_ORGANIZATION_ID,
          createdBy: actor,
          scopes: decision.scopes,
          secretDigest: digestTokenSecret(secret),
          issuedAtIso: nowIso,
          expiresAtIso,
          lastUsedAtIso: null,
          revokedAtIso: null,
        };
        return {
          outcome: "changed",
          records: [...records, record],
          event: authorityEvent("create", actor, nowIso, tokenId),
          result: { outcome: "ok", id: tokenId, secret, expiresAt: expiresAtIso },
        };
      },
    );
  }

  /**
   * The stored record a token id names. An unsafe id and an already revoked
   * token are refusals, an id the organisation does not hold is a known
   * absence: neither is ever an empty list.
   */
  const lookupToken = (
    records: readonly ApiTokenRecord[],
    id: unknown,
  ):
    | {
        readonly outcome: "found";
        readonly index: number;
        readonly record: ApiTokenRecord;
      }
    | { readonly outcome: "not-found" }
    | { readonly outcome: "refused"; readonly reason: string } => {
    if (!isSafeTokenId(id)) {
      return { outcome: "refused", reason: "the token id is missing or unsafe" };
    }
    const index = records.findIndex((entry) => entry.tokenId === id);
    if (index === -1) {
      return { outcome: "not-found" };
    }
    const record = records[index] as ApiTokenRecord;
    if (record.revokedAtIso !== null) {
      return { outcome: "refused", reason: "the token is already revoked" };
    }
    return { outcome: "found", index, record };
  };

  async function rotateToken(
    id: unknown,
    actor: string,
  ): Promise<RotateTokenOutcome> {
    return store.apply<RotateTokenOutcome>(
      async (records): Promise<TokenChange<RotateTokenOutcome>> => {
        const found = lookupToken(records, id);
        if (found.outcome !== "found") {
          return { outcome: "unchanged", result: found };
        }
        const current = found.record;
        const nowIso = clock.nowIso();
        if (hasExpired(current.expiresAtIso, nowIso)) {
          return {
            outcome: "unchanged",
            result: { outcome: "refused", reason: "the token has expired" },
          };
        }
        const secret = mint.secret();
        const successorId = mint.tokenId();
        // The successor keeps the scopes and the expiry of the token it
        // replaces: a rotation changes the secret, not the authority behind it.
        const successor: ApiTokenRecord = {
          ...current,
          tokenId: successorId,
          createdBy: actor,
          secretDigest: digestTokenSecret(secret),
          issuedAtIso: nowIso,
          lastUsedAtIso: null,
          revokedAtIso: null,
        };
        const revoked: ApiTokenRecord = { ...current, revokedAtIso: nowIso };
        return {
          outcome: "changed",
          records: [
            ...records.slice(0, found.index),
            revoked,
            successor,
            ...records.slice(found.index + 1),
          ],
          event: authorityEvent("rotate", actor, nowIso, successorId),
          result: {
            outcome: "ok",
            id: successorId,
            secret,
            expiresAt: successor.expiresAtIso,
          },
        };
      },
    );
  }

  async function revokeToken(
    id: unknown,
    actor: string,
  ): Promise<RevokeTokenOutcome> {
    return store.apply<RevokeTokenOutcome>(
      async (records): Promise<TokenChange<RevokeTokenOutcome>> => {
        const found = lookupToken(records, id);
        if (found.outcome !== "found") {
          return { outcome: "unchanged", result: found };
        }
        const current = found.record;
        const nowIso = clock.nowIso();
        const revoked: ApiTokenRecord = { ...current, revokedAtIso: nowIso };
        return {
          outcome: "changed",
          records: [
            ...records.slice(0, found.index),
            revoked,
            ...records.slice(found.index + 1),
          ],
          event: authorityEvent("revoke", actor, nowIso, current.tokenId),
          result: { outcome: "ok", id: current.tokenId, revokedAt: nowIso },
        };
      },
    );
  }

  return { listTokens, createToken, rotateToken, revokeToken };
}

let configured: TokenComposition | undefined;
let composition: TokenComposition | undefined;

/**
 * The composition the routes use. Without a configured runtime it is the
 * unconfigured composition, whose use cases refuse with the not-implemented
 * answer rather than an empty list.
 */
export function getTokenComposition(): TokenComposition {
  if (configured !== undefined) {
    return configured;
  }
  composition ??= createConfiguredTokenComposition();
  return composition;
}

/** True when the value is a composition rather than options for one. */
function isTokenComposition(
  value: TokenComposition | TokenCompositionOptions,
): value is TokenComposition {
  return typeof value === "object" && "listTokens" in value;
}

/** Configure the composition; `null` restores the unconfigured one. */
export function configureTokenComposition(
  custom: TokenComposition | TokenCompositionOptions | null,
): void {
  if (custom === null) {
    configured = undefined;
    composition = undefined;
    return;
  }
  configured = isTokenComposition(custom)
    ? custom
    : createConfiguredTokenComposition(custom);
  composition = undefined;
}
