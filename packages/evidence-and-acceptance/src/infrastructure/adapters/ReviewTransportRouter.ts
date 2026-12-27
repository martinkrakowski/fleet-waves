/**
 * Review transport router: picks the installation's reviewer seat for the
 * requested reviewer model and dispatches to the transport for that seat's
 * tool. opencode seats go through `ocm-run`; `grok` seats through the CLI
 * transport.
 *
 * A seat is chosen only from the reviewer and high-risk-reviewer chains, and
 * only by an exact model match. `--agent reviewer` is the default from
 * `docs/planning/2026-10-15_cutover-completion.md` station 5. Independence
 * (a different model family from the implementer) is enforced before the
 * router by `IndependentReviewAdapter` and `RequestIndependentReviewUseCase`.
 */

import type { ReviewUnavailableCode, RunIndependentReviewRequest } from '../../application/ports/out/IndependentReviewPort.out-port.js';
import { CLI_REVIEW_ARGV_TEMPLATES, createCliReviewTransport, MAX_CLI_PROMPT_BYTES } from './CliReviewTransport.adapter.js';
import type { CliReviewSpawn } from './CliReviewTransport.adapter.js';
import type { IndependentReviewTransportResult } from './IndependentReviewAdapter.adapter.js';
import { createSdkApiReviewGenerate } from './ApiReviewProvider.js';
import {
  apiKindPlanOf,
  createApiReviewTransport,
  MAX_API_REVIEW_DIFF_BYTES,
  type ApiReviewGenerate,
  type ApiReviewTelemetryEvent,
  type ApiSchemaEnforcement,
} from './ApiReviewTransport.adapter.js';
import {
  createOcmReviewTransport,
  DEFAULT_REVIEW_TIMEOUT_MS,
  MAX_OCM_EMBEDDED_DIFF_BYTES,
  MAX_OCM_PROMPT_BYTES,
  ReviewTransportError,
} from './OcmReviewTransport.adapter.js';
import type { ReviewFallbackCode } from '../../domain/evidence-records.js';
import { isSameModelFamily, underlyingModelFamily } from '../../domain/entities/ReviewReceipt.js';
import { partitionDiff } from '../../domain/mutation-proof.js';
import type { ReviewReservedScope } from '../../domain/review-reserved-scope.js';
import { createCodec } from '@fleet/shared';
import { isProxy } from 'node:util/types';
import type { OcmReviewTransportOptions, OcmReviewTransportSpawn } from './OcmReviewTransport.adapter.js';
import { describeApiReviewConfigProblem, isApiReviewConfigProblemCode } from './ApiReviewSettings.js';
import type { ApiReviewConfigProblemCode } from './ApiReviewSettings.js';

export interface ReviewTransportSeat {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  /**
   * The optional bare provider wire model id of the `api` review transport.
   * An `opencode` seat that sets it is opted in to api-first routing and the
   * api call targets this id, while `model` stays the seat's opencode id used
   * for reviewer-chain matching. Absent means the seat is not opted in.
   */
  readonly reviewApiModel?: string;
  readonly variant?: string;
  readonly agent?: string;
  readonly roles: readonly string[];
}

export interface ReviewTransportChainStep {
  readonly seatId: string;
}

export interface ReviewTransportChains {
  readonly reviewer?: readonly ReviewTransportChainStep[];
  readonly 'high-risk-reviewer'?: readonly ReviewTransportChainStep[];
}

/** How an opencode review reaches the server that can see the attempt's worktree. */
export type ReviewRunnerRoute =
  | { readonly kind: 'installation'; readonly remotePort: number; readonly remoteHost: string; readonly authFile?: string }
  | { readonly kind: 'legacy'; readonly remotePort?: number; readonly remoteHost?: string }
  | { readonly kind: 'none'; readonly reason: string; readonly code?: 'route-host-changed' | 'route-not-opencode' | 'route-no-port' | 'route-no-auth-file' };

/** Where the attempt under review lives, and read-only git reads through its recorded host. */
export interface ReviewLocation {
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly route: ReviewRunnerRoute;
  readHead(): Promise<string | null>;
  readStatus(): Promise<string | null>;
  readDiff(fromSha: string, toSha: string): Promise<string | null>;
  /** CRI C6: whether the workspace at `headSha` is based on `baseCommit`; absent: not checked. */
  verifyBase?(baseCommit: string, headSha: string): Promise<boolean | null>;
  /** CRI C6: re-prepares the workspace after a base mismatch; returns the run's recorded base sha, or null. */
  reprepare?(headSha: string): Promise<string | null>;
  /**
   * Which changed tests were seen to pass on the recorded base, without the
   * change; absent when the location cannot answer, which is every location
   * today. The answer is decoded once at this boundary, as one of
   * `{ state: 'judged', passing: string[] }`, `{ state: 'not-judged', reason: string }`
   * or `{ state: 'nothing-to-run' }`; anything else reads as not judged.
   */
  testsPassingOnBase?(headSha: string): Promise<unknown>;
}

/**
 * Hard caps on the untrusted shapes these boundary helpers accept. Every read
 * below is linear in the capped input: a chain is at most
 * `MAX_REVIEW_CHAIN_STEPS` steps, the seat list at most `MAX_REVIEW_SEATS`
 * entries, a seat's roles at most `MAX_SEAT_ROLES` strings, and the reviewer
 * model at most `MAX_REVIEWER_MODEL_BYTES` bytes. Anything over a cap is
 * refused before any traversal, so no hostile length can drive a long loop.
 */
export const MAX_REVIEW_CHAIN_STEPS = 64;
export const MAX_REVIEW_SEATS = 256;
export const MAX_SEAT_ROLES = 32;
export const MAX_REVIEWER_MODEL_BYTES = 256;

/** Keys that must never travel as a seat id, whatever produced the object. */
const PROTOTYPE_POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A plain data object: prototype `Object.prototype` or `null`, never an array.
 * A class instance, a Map, or anything exotic is refused rather than probed.
 */
function isPlainObject(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  // A revoked Proxy throws on the internal [[IsArray]] probe, so the check
  // sits inside try/catch like every other probe on untrusted input.
  try {
    if (Array.isArray(value)) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** One own data-property string, or null when absent, accessor-backed, or not a string. */
function ownString(target: object, key: string): string | null {
  const read = readOwn(target, key);
  if (read.kind !== 'value' || typeof read.value !== 'string') {
    return null;
  }
  return read.value;
}

/** A usable identifier: non-empty and not a prototype-polluting key. */
function cleanIdentifier(value: string): string | null {
  return value.length > 0 && !PROTOTYPE_POLLUTING_KEYS.has(value) ? value : null;
}

/**
 * The items of an own-data array: dense, bounded, accessor-free. Sparse
 * arrays (holes), accessor-backed indices, array-like objects, and any array
 * whose own `length` exceeds `cap` are refused — the length is read from its
 * own property descriptor and checked before any index is touched, so an
 * enormous `length` never drives a traversal. No getter and no Proxy `get`
 * trap is ever invoked.
 */
function ownArrayItems(value: unknown, cap: number): unknown[] | null {
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  if (!isArray) {
    return null;
  }
  const arr = value as unknown[];
  try {
    const lengthRead = readOwn(arr, 'length');
    if (lengthRead.kind !== 'value' || typeof lengthRead.value !== 'number') {
      return null;
    }
    const length = lengthRead.value;
    if (!Number.isSafeInteger(length) || length > cap) {
      return null;
    }
    const items: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(arr, index);
      if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
        return null;
      }
      items.push(descriptor.value);
    }
    return items;
  } catch {
    return null;
  }
}

/** A seat parsed down to its own data properties, or null when malformed. */
interface ParsedSeat {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  readonly reviewApiModel?: string;
  readonly variant?: string;
  readonly agent?: string;
  readonly roles: string[];
}

function parseSeat(value: unknown): ParsedSeat | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const id = ownString(value, 'id');
  const tool = ownString(value, 'tool');
  const model = ownString(value, 'model');
  if (id === null || tool === null || model === null) {
    return null;
  }
  const cleanId = cleanIdentifier(id);
  if (cleanId === null) {
    return null;
  }
  const readOptionalString = (key: string): string | undefined | null => {
    const read = readOwn(value, key);
    if (read.kind === 'absent') {
      return undefined;
    }
    return read.kind === 'value' && typeof read.value === 'string' ? read.value : null;
  };
  const variant = readOptionalString('variant');
  if (variant === null) {
    return null;
  }
  const reviewApiModel = readOptionalString('reviewApiModel');
  if (
    reviewApiModel === null ||
    (reviewApiModel !== undefined &&
      (reviewApiModel.trim().length === 0 ||
        reviewApiModel.length > MAX_REVIEWER_MODEL_BYTES ||
        new TextEncoder().encode(reviewApiModel).length > MAX_REVIEWER_MODEL_BYTES))
  ) {
    return null;
  }
  const agent = readOptionalString('agent');
  if (agent === null) {
    return null;
  }
  const rolesRead = readOwn(value, 'roles');
  if (rolesRead.kind !== 'value') {
    return null;
  }
  const roles = ownArrayItems(rolesRead.value, MAX_SEAT_ROLES);
  if (roles === null) {
    return null;
  }
  const roleStrings: string[] = [];
  for (const role of roles) {
    if (typeof role !== 'string') {
      return null;
    }
    roleStrings.push(role);
  }
  return {
    id: cleanId,
    tool,
    model,
    ...(reviewApiModel !== undefined ? { reviewApiModel } : {}),
    ...(variant !== undefined ? { variant } : {}),
    ...(agent !== undefined ? { agent } : {}),
    roles: roleStrings,
  };
}

/** The whole seat list, or null when it is not a dense bounded array of valid seats. */
function parseSeats(seats: unknown): ParsedSeat[] | null {
  const items = ownArrayItems(seats, MAX_REVIEW_SEATS);
  if (items === null) {
    return null;
  }
  const parsed: ParsedSeat[] = [];
  for (const item of items) {
    const seat = parseSeat(item);
    if (seat === null) {
      return null;
    }
    parsed.push(seat);
  }
  return parsed;
}

/** One chain step's seatId, or null when the step is malformed. */
function chainStepSeatId(step: unknown): string | null {
  if (!isPlainObject(step)) {
    return null;
  }
  const seatId = ownString(step, 'seatId');
  if (seatId === null) {
    return null;
  }
  return cleanIdentifier(seatId);
}

/**
 * The seat ids of one named chain, in order, or null when the chain entry is
 * malformed. An absent chain key contributes no steps (an empty list) and
 * never fails the other key; any other unreadable or non-value entry, a
 * non-array or over-cap or sparse chain, or a malformed step refuses the
 * whole parse.
 */
function parseChainKeySteps(
  chains: Record<string, string>,
  key: 'reviewer' | 'high-risk-reviewer',
): string[] | null {
  const read = readOwn(chains, key);
  if (read.kind === 'absent') {
    return [];
  }
  if (read.kind !== 'value') {
    return null;
  }
  const steps = ownArrayItems(read.value, MAX_REVIEW_CHAIN_STEPS);
  if (steps === null) {
    return null;
  }
  const keyIds: string[] = [];
  for (const step of steps) {
    const seatId = chainStepSeatId(step);
    if (seatId === null) {
      return null;
    }
    keyIds.push(seatId);
  }
  return keyIds;
}

/**
 * Deduplicates and appends seat ids in order: an id already in `seen` is
 * dropped, a new one is recorded and pushed.
 */
function appendUniqueSeatIds(ids: string[], seen: Set<string>, additions: readonly string[]): void {
  for (const seatId of additions) {
    if (!seen.has(seatId)) {
      seen.add(seatId);
      ids.push(seatId);
    }
  }
}

/**
 * The reviewer-chain seat ids, in order, duplicates dropped. Any malformed
 * chain (non-plain object, accessor-backed chain entry, non-array or
 * over-cap chain, sparse chain, malformed step) yields [].
 */
function parseReviewerChains(chains: unknown): string[] {
  if (chains === undefined || !isPlainObject(chains)) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const key of ['reviewer', 'high-risk-reviewer'] as const) {
    const keyIds = parseChainKeySteps(chains, key);
    if (keyIds === null) {
      return [];
    }
    appendUniqueSeatIds(ids, seen, keyIds);
  }
  return ids;
}

/**
 * The reviewer-chain seat ids, in order, duplicates dropped.
 *
 * Cost: linear in the capped chain input (`MAX_REVIEW_CHAIN_STEPS`); an
 * over-cap length is refused before any traversal. Never throws: any
 * malformed `unknown` input — null, a primitive, a sparse or over-cap array,
 * an array-like object, a getter or Proxy `get` trap (which is never
 * invoked), a prototype-polluting seat id — yields [].
 */
export function reviewerChainSeatIds(chains?: unknown): string[] {
  if (chains === undefined) {
    return [];
  }
  return parseReviewerChains(chains);
}

/**
 * Whether any reviewer chain names a configured seat.
 *
 * Cost: linear in the capped inputs (`MAX_REVIEW_SEATS` seats plus
 * `MAX_REVIEW_CHAIN_STEPS` steps). Never throws: any malformed `unknown`
 * input yields false. No getter and no Proxy `get` trap is ever invoked: an
 * accessor-backed field is reported by `readOwn` and refused.
 */
export function hasReviewerSeat(seats?: unknown, chains?: unknown): boolean {
  if (seats === undefined) {
    return false;
  }
  const parsedSeats = parseSeats(seats);
  if (parsedSeats === null) {
    return false;
  }
  const seatIds = new Set(parsedSeats.map((seat) => seat.id));
  for (const id of parseReviewerChains(chains)) {
    if (seatIds.has(id)) {
      return true;
    }
  }
  return false;
}

/**
 * The one reviewer seat serving the requested model, or a typed refusal.
 *
 * Cost: linear in the capped inputs (`MAX_REVIEW_SEATS` seats, each with at
 * most `MAX_SEAT_ROLES` roles, plus `MAX_REVIEW_CHAIN_STEPS` chain steps; the
 * model is at most `MAX_REVIEWER_MODEL_BYTES` bytes). Never throws: any
 * malformed `unknown` input is a refusal, never a crash.
 */
export function selectReviewerSeat(
  seats: unknown,
  chains: unknown,
  reviewerModel: unknown,
): { ok: true; seat: ReviewTransportSeat } | { ok: false; reason: string; code: ReviewUnavailableCode } {
  if (typeof reviewerModel !== 'string') {
    return { ok: false, reason: 'Reviewer model must be a string', code: 'seat-none' };
  }
  // Every code unit costs at least one UTF-8 byte, so a string longer than the
  // cap cannot fit under it: refuse before `trim` or any encoding scan touches
  // an arbitrarily large string (bounded-input cost requirement).
  if (reviewerModel.length > MAX_REVIEWER_MODEL_BYTES) {
    return { ok: false, reason: 'Reviewer model must be a non-empty string within the length cap', code: 'seat-none' };
  }
  const model = reviewerModel.trim();
  if (model.length === 0 || new TextEncoder().encode(model).length > MAX_REVIEWER_MODEL_BYTES) {
    return { ok: false, reason: 'Reviewer model must be a non-empty string within the length cap', code: 'seat-none' };
  }
  const parsedSeats = parseSeats(seats);
  if (parsedSeats === null) {
    return { ok: false, reason: 'Reviewer seats must be a bounded array of seat objects', code: 'seat-none' };
  }
  const candidates: ParsedSeat[] = [];
  for (const id of parseReviewerChains(chains)) {
    const seat = parsedSeats.find((candidate) => candidate.id === id);
    if (seat !== undefined && seat.model === model) {
      candidates.push(seat);
    }
  }

  if (candidates.length === 0) {
    return { ok: false, reason: `No reviewer seat in the installation serves model '${model}'`, code: 'seat-none' };
  }

  if (candidates.length > 1) {
    const ids = candidates.map((seat) => seat.id).join(', ');
    return {
      ok: false,
      reason: `Reviewer model '${model}' matches several reviewer seats (${ids}); refused as ambiguous`,
      code: 'seat-ambiguous',
    };
  }

  const seat = candidates[0];
  if (seat.roles.includes('implementer')) {
    return { ok: false, reason: `Reviewer seat '${seat.id}' also holds the implementer role`, code: 'seat-implementer' };
  }

  // A normalized copy of the seat's own data properties: the input object is
  // never echoed back, so an input shaped like a seat can never impersonate
  // the answer by identity.
  const normalized: ReviewTransportSeat = {
    id: seat.id,
    tool: seat.tool,
    model: seat.model,
    ...(seat.reviewApiModel !== undefined ? { reviewApiModel: seat.reviewApiModel } : {}),
    ...(seat.variant !== undefined ? { variant: seat.variant } : {}),
    ...(seat.agent !== undefined ? { agent: seat.agent } : {}),
    roles: [...seat.roles],
  };
  return { ok: true, seat: normalized };
}

/** The api configuration that decides whether an opted-in opencode seat really runs the api transport first. */
export type ReviewApiRouteOptions = Pick<
  ReviewTransportRouterOptions,
  'apiBaseURL' | 'apiSchemaEnforcement' | 'apiConfigProblemCode'
>;

/**
 * Bytes a review prompt carries beyond the diff and the brief (the header,
 * instructions, known-false-positive text and reply contract). Measured from the
 * real prompt builder with an empty diff and an empty brief, for the largest of
 * the diff-embedding kinds, plus headroom for a long attempt id and head and for
 * later wording; a test pins that the constant keeps at least 512 bytes above that
 * measurement.
 */
export const REVIEW_PROMPT_FRAMING_RESERVE_BYTES = 5120;

/** What one seat's transport can embed: a diff cap, a whole-prompt cap, or both; null means no such cap. */
export interface ReviewSeatEmbedLimit {
  readonly diffBytes: number | null;
  readonly promptBytes: number | null;
}

/** The reviewer roles whose seats embed the diff in the review prompt. */
export type ReviewEmbedRole = 'reviewer' | 'high-risk-reviewer';

/** One role's chain seats' limits (deduplicated); every seat of the chain was classified. */
export interface ReviewRoleEmbedLimits {
  readonly role: ReviewEmbedRole;
  readonly seats: readonly ReviewSeatEmbedLimit[];
}

/** The embed limits of every role whose whole chain could be classified; a role that could not be is absent. */
export interface ReviewEmbedLimits {
  readonly roles: readonly ReviewRoleEmbedLimits[];
}

/**
 * The embed limit of one seat's transport, or null when the seat cannot be
 * classified. The numbers are the transports' own exported caps. A CLI seat
 * (agy, grok) is capped on the WHOLE prompt; an opencode seat that names a
 * `reviewApiModel` and has no variant runs the api transport first and is
 * classed api.
 */
function embedLimitOfSeat(seat: ParsedSeat, apiRoute: ReviewApiRouteOptions): ReviewSeatEmbedLimit | null {
  if (Object.hasOwn(CLI_REVIEW_ARGV_TEMPLATES, seat.tool)) {
    return { diffBytes: null, promptBytes: MAX_CLI_PROMPT_BYTES };
  }
  if (seat.tool === 'api') {
    return { diffBytes: MAX_API_REVIEW_DIFF_BYTES, promptBytes: null };
  }
  if (seat.tool === 'opencode') {
    // The router's own test decides: an opted-in seat with a variant, an incomplete api configuration or a
    // wire model of another family really runs opencode, so it is capped like opencode.
    return apiFirstSeatOf(apiRoute, seat) !== null
      ? { diffBytes: MAX_API_REVIEW_DIFF_BYTES, promptBytes: null }
      : { diffBytes: MAX_OCM_EMBEDDED_DIFF_BYTES, promptBytes: MAX_OCM_PROMPT_BYTES };
  }
  return null;
}

/** The deduplicated limits of every seat of one chain, or null when a step names no configured seat or a seat cannot be classified. */
function chainEmbedLimits(
  ids: readonly string[],
  seats: readonly ParsedSeat[],
  apiRoute: ReviewApiRouteOptions,
): readonly ReviewSeatEmbedLimit[] | null {
  const limits: ReviewSeatEmbedLimit[] = [];
  for (const id of ids) {
    const seat = seats.find((candidate) => candidate.id === id);
    const limit = seat === undefined ? null : embedLimitOfSeat(seat, apiRoute);
    if (limit === null) {
      return null;
    }
    const known = limits.some(
      (entry) => entry.diffBytes === limit.diffBytes && entry.promptBytes === limit.promptBytes,
    );
    if (!known) {
      limits.push(limit);
    }
  }
  return limits;
}

/**
 * What each required reviewer role's chain can embed, from the installation's
 * seats and chains. A role with an empty chain, a malformed chain, a step that
 * names no configured seat or a seat that cannot be classified is left out (it
 * is not checked, never guessed). `apiRoute` is the router's own api configuration: without a complete one an
 * opted-in opencode seat is capped as opencode, exactly as the router would run it.
 *
 * Cost: linear in the capped inputs (`MAX_REVIEW_SEATS` seats plus
 * `MAX_REVIEW_CHAIN_STEPS` steps per chain). Never throws: any malformed
 * `unknown` input yields no roles; no getter and no Proxy trap is invoked.
 */
export function reviewEmbedLimitsOf(seats: unknown, chains: unknown, apiRoute: ReviewApiRouteOptions = {}): ReviewEmbedLimits {
  const parsedSeats = parseSeats(seats);
  if (parsedSeats === null || !isPlainObject(chains)) {
    return { roles: [] };
  }
  const roles: ReviewRoleEmbedLimits[] = [];
  for (const role of ['reviewer', 'high-risk-reviewer'] as const) {
    const ids = parseChainKeySteps(chains, role);
    if (ids === null || ids.length === 0) {
      continue;
    }
    const limits = chainEmbedLimits(ids, parsedSeats, apiRoute);
    if (limits !== null) {
      roles.push({ role, seats: limits });
    }
  }
  return { roles };
}

export interface ReviewTransportRouterOptions {
  readonly seats: readonly ReviewTransportSeat[];
  readonly chains?: ReviewTransportChains;
  /** Resolve the attempt's location; throws with a reason when it cannot. */
  readonly locate: (attemptId: string) => Promise<ReviewLocation>;
  /** Path of the ocm-run binary the opencode transport runs. */
  readonly ocmRunBin: string;
  readonly timeoutMs?: number;
  /** Test seams. */
  readonly ocmSpawn?: OcmReviewTransportSpawn;
  readonly makeNonce?: () => string;
  readonly cliSpawn?: CliReviewSpawn;
  readonly makeScratchDir?: () => Promise<string>;
  /**
   * The `api` transport's endpoint: the host-side key proxy's base URL, which
   * adds the provider key on egress so no credential reaches this process.
   * Absent means the installation has no api reviewer configured, and an `api`
   * seat is then refused rather than attempted.
   */
  readonly apiBaseURL?: string;
  /**
   * How the endpoint behind the proxy constrains the answer, declared by the
   * operator per installation. The router does NOT infer it: an `api` seat
   * without it is refused, because a json-mode endpoint would otherwise look
   * schema-enforcing (ADR-0001, requirement 6).
   */
  readonly apiSchemaEnforcement?: ApiSchemaEnforcement;
  /**
   * Which api configuration variable was not accepted, from
   * `resolveApiReviewSettings`, as a typed code. It travels into the refusal so
   * an operator typo surfaces as a typo instead of looking like "not
   * configured". A code, not text, because the api composition root may pass
   * this one refusal through to a public caller.
   */
  readonly apiConfigProblemCode?: ApiReviewConfigProblemCode;
  /**
   * Test seam only. Absent binds the provider library through
   * `createSdkApiReviewGenerate`, which is what `runApi` now does: an earlier
   * version of this comment claimed that and the code did not do it, so an
   * `api` seat refused with `transport-missing` instead of calling anything.
   */
  readonly apiGenerate?: ApiReviewGenerate;
  /** Observes each `api` review call with a closed, text-free event; a failure never changes the review. */
  readonly onApiReviewTelemetry?: (event: ApiReviewTelemetryEvent) => void | Promise<void>;
  /**
   * Receives each `api` review call's token usage, with the attempt, seat and
   * model it was spent on. A failure here never fails the review.
   */
  readonly onApiUsage?: (event: {
    readonly attemptId: string;
    readonly seatId: string;
    readonly model: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly recordedAtIso: string;
    readonly nonce: string;
  }) => Promise<void> | void;
}

export const DEFAULT_REVIEW_AGENT = 'reviewer';

/**
 * The report of which changed tests pass without the change. The kinds whose
 * review the location is asked at all: a brief check only starts the run
 * early, and neither a manual review nor a brief-verify is told anything.
 */
const TESTS_ON_BASE_KINDS: readonly string[] = ['brief-check', 'code-review', 'pre-merge'];

/** How long the location may take to answer; past it the report is not judged. */
export const TESTS_ON_BASE_TIMEOUT_MS = 30_000;

/**
 * The most titles one answer may carry: a longer list is refused from its
 * length alone, before any title is looked at.
 */
const MAX_TESTS_ON_BASE_ANSWER_TITLES = 500;

/** The most titles the report carries into the prompt. */
const MAX_TESTS_ON_BASE_REPORT_TITLES = 20;

/** One title of the report is cut at this many characters. */
const MAX_TESTS_ON_BASE_TITLE_LENGTH = 200;

/** A title or quoted span longer than this is never matched; no real title reaches it. */
const MAX_TESTS_ON_BASE_MATCH_LENGTH = 2_048;

/** The length bound of one reason word. */
const MAX_TESTS_ON_BASE_REASON_LENGTH = 64;

/**
 * The most bytes one title of the serialized answer can take: its two quotes
 * and, at worst, six bytes per character (a control character is written as
 * `\u00XX`).
 */
const MAX_TESTS_ON_BASE_ANSWER_TITLE_BYTES = 2 + MAX_TESTS_ON_BASE_MATCH_LENGTH * 6;

/**
 * The bytes the serialized answer's own envelope may take: its keys, its
 * brackets and the separators between its titles.
 */
const MAX_TESTS_ON_BASE_ANSWER_ENVELOPE_BYTES = 4_096;

/**
 * The most bytes the serialized answer may carry before it is parsed. The cap
 * is derived from the schema's own bounds, so an answer the schema could
 * accept is never refused for its length: the most titles it may carry, at
 * the most bytes one of them can take, plus the envelope. A longer text is
 * refused before `JSON.parse` sees it, so a padded or hostile answer cannot
 * spend unbounded parsing time and memory on the fields the caps do bound.
 */
export const MAX_TESTS_ON_BASE_ANSWER_BYTES =
  MAX_TESTS_ON_BASE_ANSWER_TITLES * MAX_TESTS_ON_BASE_ANSWER_TITLE_BYTES + MAX_TESTS_ON_BASE_ANSWER_ENVELOPE_BYTES;

type TestsOnBaseAnswer =
  | { readonly state: 'judged'; readonly passing: readonly string[] }
  | { readonly state: 'not-judged'; readonly reason: string }
  | { readonly state: 'nothing-to-run' };

/** The one schema the serialized answer is decoded through at this boundary. */
const TESTS_ON_BASE_ANSWER_CODEC = createCodec(
  'evidence-and-acceptance.tests-on-base-answer',
  {
    kind: 'object',
    exact: true,
    fields: {
      state: { kind: 'enum', values: ['judged', 'not-judged', 'nothing-to-run'] },
      passing: {
        optional: {
          kind: 'array',
          maxItems: MAX_TESTS_ON_BASE_ANSWER_TITLES,
          items: { kind: 'string', maxLength: MAX_TESTS_ON_BASE_MATCH_LENGTH },
        },
      },
      reason: { optional: { kind: 'string', maxLength: MAX_TESTS_ON_BASE_REASON_LENGTH } },
    },
  },
  { isProxy },
);

/**
 * Whether the serialized answer is within its byte cap. The length in
 * characters is checked first, because every character is at least one byte:
 * a text longer than the cap in characters cannot fit under it in bytes, and
 * is refused without being measured. The byte count is then exact, so an
 * answer of few characters but many bytes is refused as well.
 */
function withinAnswerBytes(answer: string): boolean {
  if (answer.length > MAX_TESTS_ON_BASE_ANSWER_BYTES) {
    return false;
  }
  return Buffer.byteLength(answer, 'utf8') <= MAX_TESTS_ON_BASE_ANSWER_BYTES;
}

/**
 * The location's serialized answer, parsed once and decoded once at this
 * boundary through the shared codec: a plain object whose exact keys are the
 * ones its state needs. A text over `MAX_TESTS_ON_BASE_ANSWER_BYTES` is
 * refused before `JSON.parse` runs. Every refusal is the typed result null —
 * the caller reports not judged with `unreadable` — never a thrown error: a
 * non-string, a text over the byte cap, a string that does not parse, a null,
 * a wrong type, a missing field, an unknown or reserved key, an array-like
 * where the array is declared, a title list over 500 entries (refused by
 * length before any title is read), a title or reason over its bound, and a
 * key that belongs to another state.
 */
function decodeTestsOnBaseAnswer(answer: unknown): TestsOnBaseAnswer | null {
  if (typeof answer !== 'string') {
    return null;
  }
  if (!withinAnswerBytes(answer)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    return null;
  }
  const decoded = TESTS_ON_BASE_ANSWER_CODEC.decode(parsed);
  if (!decoded.ok) {
    return null;
  }
  const value = decoded.value;
  if (value.state === 'nothing-to-run') {
    return value.passing === undefined && value.reason === undefined ? { state: 'nothing-to-run' } : null;
  }
  if (value.state === 'not-judged') {
    return value.passing === undefined && value.reason !== undefined
      ? { state: 'not-judged', reason: value.reason }
      : null;
  }
  return value.reason === undefined && value.passing !== undefined
    ? { state: 'judged', passing: value.passing }
    : null;
}

/**
 * The location's answer within the bound: a method that throws, answers late
 * or never answers gives null, and the timer never outlives the call.
 */
function boundedTestsOnBaseAnswer(method: (headSha: string) => Promise<unknown>, headSha: string): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), TESTS_ON_BASE_TIMEOUT_MS);
    Promise.resolve()
      .then(() => method(headSha))
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
  });
}

/**
 * The spans that stand in quotes in the added lines of the test patch. Only a
 * passing title that equals one of them is reported, so a title the change
 * did not add is left out. A span over the match bound is skipped, and the
 * walk stays linear in the diff.
 */
function quotedSpansInAddedLines(testPatch: string): ReadonlySet<string> {
  const spans = new Set<string>();
  for (const line of testPatch.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }
    let open = '';
    let span = '';
    let overlong = false;
    for (const character of line) {
      const quote = character === "'" || character === '"' || character === '`';
      if (!quote) {
        if (open !== '' && !overlong) {
          span += character;
          overlong = span.length > MAX_TESTS_ON_BASE_MATCH_LENGTH;
        }
        continue;
      }
      if (open === '') {
        open = character;
        span = '';
        overlong = false;
      } else if (character === open) {
        if (!overlong) {
          spans.add(span);
        }
        open = '';
        span = '';
        overlong = false;
      } else {
        span += character;
      }
    }
  }
  return spans;
}

/** One title on one line: no line break survives the cut. */
function oneReportLine(title: string): string {
  return title.slice(0, MAX_TESTS_ON_BASE_TITLE_LENGTH).replace(/[\r\n\u2028\u2029]/g, ' ');
}

/**
 * The passing titles the change itself added, from the one read of the diff
 * against the recorded base: at most 20, each cut at 200 characters. A diff
 * that cannot be read or split is null — not judged with `diff-unreadable`.
 */
async function titlesAddedByChange(
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
  passing: readonly string[],
): Promise<readonly string[] | null> {
  let diff: unknown = null;
  try {
    diff = await location.readDiff(location.baseCommit, request.candidateHeadSha);
  } catch {
    diff = null;
  }
  const partition = partitionDiff(diff);
  if (!partition.ok) {
    return null;
  }
  const spans = quotedSpansInAddedLines(partition.testPatch);
  const titles: string[] = [];
  for (const title of passing) {
    if (spans.has(title)) {
      titles.push(oneReportLine(title));
      if (titles.length === MAX_TESTS_ON_BASE_REPORT_TITLES) {
        break;
      }
    }
  }
  return titles;
}

/**
 * The request the transports receive, with the tests-on-base report added to
 * its reserved scope — or to an empty scope when it has none. The location's
 * optional answer is called once, bounded, and decoded once; every failure is
 * swallowed as not judged and the review always runs. A brief check only
 * starts the run early and its request gains nothing but the strip of a
 * report the request itself carried; a location without the method, a kind
 * that is not told and `nothing-to-run` add nothing at all — never an extra
 * diff read — and a report the request itself carries is removed for every
 * told kind, so nothing but the location's own answer reaches the prompt.
 */
async function requestWithTestsOnBase(
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
): Promise<RunIndependentReviewRequest> {
  if (typeof request.kind !== 'string' || !TESTS_ON_BASE_KINDS.includes(request.kind)) {
    return request;
  }
  const carried = request.reservedScope;
  const scope = carried !== undefined && 'testsOnBase' in carried ? { ...carried, testsOnBase: undefined } : carried;
  const method = location.testsPassingOnBase;
  let addition: ReviewReservedScope['testsOnBase'] | undefined;
  if (method !== undefined) {
    const answer = decodeTestsOnBaseAnswer(await boundedTestsOnBaseAnswer(method, request.candidateHeadSha));
    if (request.kind !== 'brief-check') {
      if (answer === null) {
        addition = { notJudged: 'unreadable' };
      } else if (answer.state === 'not-judged') {
        addition = { notJudged: answer.reason };
      } else if (answer.state === 'judged') {
        const titles = await titlesAddedByChange(location, request, answer.passing);
        addition = titles === null ? { notJudged: 'diff-unreadable' } : { passing: titles };
      }
    }
  }
  if (addition === undefined && scope === carried) {
    return request;
  }
  const base: ReviewReservedScope = scope === undefined ? { reservedParts: [], ownedPaths: [] } : scope;
  return { ...request, reservedScope: { ...base, ...(addition !== undefined ? { testsOnBase: addition } : {}) } };
}

export function createReviewTransportRouter(
  options: ReviewTransportRouterOptions,
): (request: RunIndependentReviewRequest) => Promise<IndependentReviewTransportResult> {
  return async (request: RunIndependentReviewRequest): Promise<IndependentReviewTransportResult> => {
    const selected = selectReviewerSeat(options.seats, options.chains, request.reviewerModel);
    if (!selected.ok) {
      throw new ReviewTransportError(selected.reason, selected.code);
    }

    const seat = selected.seat;
    const location = await options.locate(request.attemptId);
    const reviewRequest = await requestWithTestsOnBase(location, request);

    if (Object.hasOwn(CLI_REVIEW_ARGV_TEMPLATES, seat.tool)) {
      if (seat.variant !== undefined) {
        throw new ReviewTransportError(
          `Reviewer seat '${seat.id}' sets a variant, which the ${seat.tool} review transport does not support`,
          'seat-variant-unsupported',
        );
      }
      return runCli(options, seat, location, reviewRequest);
    }

    switch (seat.tool) {
      case 'opencode':
        return runOpencodeOrApiFirst(options, seat, location, reviewRequest);
      case 'api':
        return runApi(options, seat, location, reviewRequest);
      default:
        throw new ReviewTransportError(
          `Reviewer seat '${seat.id}' uses tool '${seat.tool}', which has no review transport`,
          'seat-tool-no-transport',
        );
    }
  };
}

/**
 * The api transport's configuration refusal, marked as such by a typed code.
 *
 * `message` is for an operator and names the seat; the CODE is what a
 * composition root that answers a public caller is allowed to use, because
 * `describeApiReviewConfigProblem` composes its text from literals alone. A
 * reader must therefore never pass `message` on.
 */
export class ApiReviewConfigProblemError extends ReviewTransportError {
  readonly configProblemCode: ApiReviewConfigProblemCode;

  constructor(code: ApiReviewConfigProblemCode, seatId: string) {
    super(
      `Reviewer seat '${seatId}' uses the api transport and its configuration was refused: ${describeApiReviewConfigProblem(code)}`,
      'transport-missing',
    );
    this.name = 'ApiReviewConfigProblemError';
    this.configProblemCode = code;
  }
}

/**
 * One own DATA property. An absent, inherited or accessor-backed field, or a
 * descriptor read that throws, is reported rather than read: a thrown value
 * must never be able to run code here or to decide a code through a getter.
 */
type OwnRead =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' };

function readOwn(target: object, key: string): OwnRead {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined) {
      return { kind: 'absent' };
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return { kind: 'unreadable' };
    }
    return { kind: 'value', value: descriptor.value };
  } catch {
    // A Proxy trap that throws is a malformed answer, not a crash.
    return { kind: 'unreadable' };
  }
}

/**
 * The api configuration problem code of a thrown value, or `undefined` for
 * every other failure. Structural and membership-checked rather than
 * `instanceof`: a duplicated module instance would defeat `instanceof`, and
 * only a member of the closed set may select a pass-through text.
 * An own data property is read; an accessor-backed property yields `undefined`;
 * a throwing trap yields `undefined`; the function never throws.
 */
export function apiReviewConfigProblemCodeOf(error: unknown): ApiReviewConfigProblemCode | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const read = readOwn(error, 'configProblemCode');
  if (read.kind !== 'value') {
    return undefined;
  }
  return isApiReviewConfigProblemCode(read.value) ? read.value : undefined;
}

/**
 * The `api` transport: one single-turn, read-only, schema-checked call to the
 * key proxy. A variant is meaningless for it (there is no agent and no server
 * profile to select), so a seat that sets one is refused rather than silently
 * ignored.
 */
async function runApi(
  options: ReviewTransportRouterOptions,
  seat: ReviewTransportSeat,
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
): Promise<IndependentReviewTransportResult> {
  if (seat.variant !== undefined) {
    throw new ReviewTransportError(
      `Reviewer seat '${seat.id}' sets a variant, which the api review transport does not support`,
      'seat-variant-unsupported',
    );
  }
  if (options.apiConfigProblemCode !== undefined) {
    // A set-but-rejected variable is an operator error, not an absent one.
    throw new ApiReviewConfigProblemError(options.apiConfigProblemCode, seat.id);
  }
  if (options.apiBaseURL === undefined || options.apiBaseURL.trim() === '') {
    throw new ReviewTransportError(
      `Reviewer seat '${seat.id}' uses the api transport, which has no endpoint configured`,
      'transport-missing',
    );
  }
  if (options.apiSchemaEnforcement === undefined) {
    throw new ReviewTransportError(
      `Reviewer seat '${seat.id}' uses the api transport with no declared schema enforcement`,
      'transport-missing',
    );
  }

  const generate =
    options.apiGenerate ??
    createSdkApiReviewGenerate({
      baseURL: options.apiBaseURL,
      model: seat.model,
      schemaEnforcement: options.apiSchemaEnforcement,
    });

  const onApiUsage = options.onApiUsage;
  const transport = createApiReviewTransport({
    baseURL: options.apiBaseURL,
    model: seat.model,
    schemaEnforcement: options.apiSchemaEnforcement,
    location,
    generate,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.makeNonce !== undefined ? { makeNonce: options.makeNonce } : {}),
    ...(options.onApiReviewTelemetry !== undefined ? { onTelemetry: options.onApiReviewTelemetry } : {}),
    ...(onApiUsage !== undefined
      ? {
          onUsage: (event: {
            readonly inputTokens?: number;
            readonly outputTokens?: number;
            readonly recordedAtIso: string;
            readonly nonce: string;
          }) =>
            onApiUsage({
              ...event,
              attemptId: request.attemptId,
              seatId: seat.id,
              model: seat.model,
            }),
        }
      : {}),
  });
  return { ...(await transport(request)), transport: 'api' };
}

/** Seat tokens whose errors mean the api transport could not answer, so one opencode attempt is allowed. */
const API_FALLBACK_CODES: readonly ReviewFallbackCode[] = ['transport', 'transport-failed', 'seat-busy', 'timeout'];

function isApiFallbackCode(code: unknown): code is ReviewFallbackCode {
  return typeof code === 'string' && (API_FALLBACK_CODES as readonly string[]).includes(code);
}

/**
 * An opencode seat opts in to api-first routing by naming a `reviewApiModel`.
 * Every condition must hold: no variant (the api transport has none), a
 * complete api configuration, and a wire model of the seat's own family, since
 * the reviewer model and the same-family check are on `seat.model`.
 */
function apiFirstSeatOf(options: ReviewApiRouteOptions, seat: ReviewTransportSeat): ReviewTransportSeat | null {
  const apiModel = seat.reviewApiModel;
  if (apiModel === undefined || seat.variant !== undefined) {
    return null;
  }
  if (
    options.apiConfigProblemCode !== undefined ||
    options.apiBaseURL === undefined ||
    options.apiBaseURL.trim() === '' ||
    options.apiSchemaEnforcement === undefined
  ) {
    return null;
  }
  // An empty family (an id the family rule cannot place) is no match: the
  // same-family helper treats it as compatible, which is the wrong way here.
  const apiFamily = underlyingModelFamily(apiModel);
  const seatFamily = underlyingModelFamily(seat.model);
  if (apiFamily === '' || seatFamily === '' || !isSameModelFamily(apiFamily, seatFamily)) {
    return null;
  }
  return { ...seat, model: apiModel };
}

/**
 * The opencode seat's route. An opted-in seat tries the api transport first
 * with half of the time budget and falls back at most once to opencode on a
 * typed transport failure, with what remains of the budget. A returned verdict
 * is never retried. The deadline is taken before the api call because the
 * head and diff reads run outside its abort signal.
 */
async function runOpencodeOrApiFirst(
  options: ReviewTransportRouterOptions,
  seat: ReviewTransportSeat,
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
): Promise<IndependentReviewTransportResult> {
  const apiSeat = apiFirstSeatOf(options, seat);
  // The api transport refuses an unknown kind and a kind without a diff before
  // any call; those go straight to opencode rather than being stamped a fallback.
  const kind: unknown = request.kind;
  const kindPlan = kind === undefined ? undefined : apiKindPlanOf(kind);
  if (apiSeat === null || (kind !== undefined && (kindPlan === null || kindPlan === undefined || !kindPlan.diff))) {
    return runOpencode(options, seat, location, request);
  }
  const budgetMs = options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS;
  const deadlineMs = Date.now() + budgetMs;
  try {
    return await runApi({ ...options, timeoutMs: Math.floor(budgetMs / 2) }, apiSeat, location, request);
  } catch (error) {
    if (!(error instanceof ReviewTransportError) || !isApiFallbackCode(error.code)) {
      throw error;
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new ReviewTransportError('Independent review time budget exhausted before fallback', 'timeout');
    }
    const fallback = await runOpencode({ ...options, timeoutMs: remainingMs }, seat, location, request);
    return { ...fallback, transport: 'opencode', fallbackFrom: 'api', fallbackCode: error.code };
  }
}

function runCli(
  options: ReviewTransportRouterOptions,
  seat: ReviewTransportSeat,
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
): Promise<IndependentReviewTransportResult> {
  const transport = createCliReviewTransport({
    argvTemplate: CLI_REVIEW_ARGV_TEMPLATES[seat.tool],
    model: seat.model,
    location,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.makeNonce !== undefined ? { makeNonce: options.makeNonce } : {}),
    ...(options.cliSpawn !== undefined ? { spawn: options.cliSpawn } : {}),
    ...(options.makeScratchDir !== undefined ? { makeScratchDir: options.makeScratchDir } : {}),
  });
  return transport(request);
}

type ActiveReviewRunnerRoute = Exclude<ReviewRunnerRoute, { kind: 'none' }>;

/** The ocm transport options every opencode route shares, whatever the route. */
function buildCommonOcmTransportOptions(
  options: ReviewTransportRouterOptions,
  seat: ReviewTransportSeat,
  location: ReviewLocation,
): Pick<OcmReviewTransportOptions, 'ocmRunBin' | 'agent' | 'model' | 'resolveReviewDir' | 'readHead'> &
  Pick<OcmReviewTransportOptions, 'timeoutMs' | 'spawn' | 'makeNonce'> {
  return {
    ocmRunBin: options.ocmRunBin,
    agent: seat.agent ?? DEFAULT_REVIEW_AGENT,
    model: seat.model,
    resolveReviewDir: () => location.worktreePath,
    readHead: () => location.readHead(),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.ocmSpawn !== undefined ? { spawn: options.ocmSpawn } : {}),
    ...(options.makeNonce !== undefined ? { makeNonce: options.makeNonce } : {}),
  };
}

/** The route-carried ocm transport options: host mode, host, auth file, variant. */
function buildActiveOcmRouteOptions(
  route: ActiveReviewRunnerRoute,
  seat: ReviewTransportSeat,
): Pick<OcmReviewTransportOptions, 'remoteHost' | 'hostMode' | 'authFile' | 'variant'> {
  return {
    ...(route.remoteHost !== undefined ? { remoteHost: route.remoteHost } : {}),
    hostMode: route.kind,
    ...(route.kind === 'installation' && route.authFile !== undefined
      ? { authFile: route.authFile }
      : {}),
    ...(seat.variant !== undefined ? { variant: seat.variant } : {}),
  };
}

/**
 * The remote port an active route dials. A legacy route without a recorded
 * port is a configuration failure and refuses before any spawn.
 */
function resolveOpencodeRemotePort(route: ActiveReviewRunnerRoute, attemptId: string): number {
  if (route.kind === 'legacy') {
    if (typeof route.remotePort !== 'number') {
      throw new ReviewTransportError(
        `No runner port is configured for the review of attempt ${attemptId}`,
        'transport-failed',
      );
    }
    return route.remotePort;
  }
  return route.remotePort;
}

async function runOpencode(
  options: ReviewTransportRouterOptions,
  seat: ReviewTransportSeat,
  location: ReviewLocation,
  request: RunIndependentReviewRequest,
): Promise<IndependentReviewTransportResult> {
  const route = location.route;
  if (route.kind === 'none') {
    // The opencode transport owns the `none` route refusal (KF-14a): it throws
    // ReviewTransportError with the route's code before any spawn.
    const transport = createOcmReviewTransport({
      ...buildCommonOcmTransportOptions(options, seat, location),
      remotePort: 0,
      route,
    });
    return { ...(await transport(request)), transport: 'opencode' };
  }

  const transport = createOcmReviewTransport({
    ...buildCommonOcmTransportOptions(options, seat, location),
    remotePort: resolveOpencodeRemotePort(route, request.attemptId),
    route,
    ...buildActiveOcmRouteOptions(route, seat),
    // F68: a kind review judges the change, so the location supplies the
    // base..head diff; an unreadable or over-cap diff refuses the review.
    baseCommit: location.baseCommit,
    readDiff: (fromSha: string, toSha: string) => location.readDiff(fromSha, toSha),
    ...(location.verifyBase !== undefined
      ? { verifyBase: (base: string, head: string) => location.verifyBase!(base, head) }
      : {}),
    ...(location.reprepare !== undefined ? { reprepare: (headSha: string) => location.reprepare!(headSha) } : {}),
  });

  return { ...(await transport(request)), transport: 'opencode' };
}
