/**
 * Overlap admission (PT1ca), pure domain: the bounds, the path and secret
 * screening, the path codes and the canonical request digest of a registration
 * that overlaps an active work order or an open pull request, and the held
 * record that keeps such a registration instead of dropping it. Nothing here
 * touches a filesystem, a subprocess or a Node builtin (ADR-0054); the SHA-256
 * below is a local pure implementation so the domain can compute a digest the
 * `node:crypto` adapters agree with. Outputs name ids, pull request numbers and
 * `path-<12-hex>` codes only, never a path.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS, snapshotPlainData } from '@fleet/shared';

import { WORK_ORDER_RISKS, type PlanRef, type WorkOrderRecord, type WorkOrderRisk } from './execution-records.js';
import { isCanonicalIso } from './lane-activity-records.js';
import { isSharedAppendPath } from './lane-run-packages.js';
import { validateWorktreeRelativePath } from './worktree-path.js';

/** The most files the forge lists for one pull request; a list this long may be cut short, so it is unknown. */
export const MAX_PULL_REQUEST_CHANGED_FILES = 3000;
export const MAX_REPO_REL_PATH_LENGTH = 512;
export const MAX_OWNED_PATHS = 256;
export const MAX_PREREQUISITE_WORK_ORDER_IDS = 128;
export const MAX_HELD_WORK_ORDERS = 1000;
export const MAX_OPEN_PRS_FOR_OVERLAP_CHECK = 200;
export const MAX_PULL_REQUEST_NUMBER = 999_999_999;

/** An id or digest token only: rejects `/`, `\`, spaces, `.` and `..` by construction of the first character. */
export const BRIEF_REQUEST_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const HOLD_INTENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const ID_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
export const PATH_CODE_PATTERN = /^path-[0-9a-f]{12}$/;
export const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;

const MAX_HELD_ID_LENGTH = 128;
const MAX_REPOSITORY_LENGTH = 256;
const COORDINATE_PART_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\x00-\x20\x7f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

/** True when the shared legacy scan or any canonical secret rule matches `value`. */
export function containsAnySecretPattern(value: string): boolean {
  if (containsSecretShape(value)) {
    return true;
  }
  return LANE_DIFF_SECRET_PATTERNS.some((entry) => {
    entry.regex.lastIndex = 0;
    return entry.regex.test(value);
  });
}

export const PULL_REQUEST_TITLE_MAX_LENGTH = 256;

/**
 * The longest split waiver reason, in UTF-16 code units.
 */
export const SPLIT_WAIVER_MAX_LENGTH = 512;

/**
 * Parse an optional pull-request title given at registration. Accepts only a
 * string of 1..256 UTF-16 code units that equals its own `trim()`, is free of
 * control characters and fails no secret shape. Returns the typed refusal and
 * never throws. The long-title refusal is decided by `length` alone, before
 * `containsAnySecretPattern`, so an over-long input is not scanned.
 */
export function parsePullRequestTitle(
  value: unknown,
): { ok: true; title: string } | { ok: false; reason: 'invalid-pull-request-title' } {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
  if (value.length < 1 || value.length > PULL_REQUEST_TITLE_MAX_LENGTH) {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
  if (value.trim() !== value) {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
  if (CONTROL_CHARACTER.test(value)) {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
  if (containsAnySecretPattern(value)) {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
  return { ok: true, title: value };
}

/**
 * The outcome of reading an optional split waiver: absent (`waiver` absent),
 * accepted (the trimmed reason), or refused (a present but unusable value).
 * A refusal never names the value.
 */
export type SplitWaiverRead =
  | { readonly ok: true; readonly waiver: string | undefined }
  | { readonly ok: false };

/**
 * Read an optional split waiver given at registration: the explicit reason why
 * a brief owning more files than the cap was not split. An absent value is
 * read as "no waiver". A present value must be a string of 1..512 UTF-16 code
 * units that is not empty after trimming, is free of control characters and
 * fails no secret shape; the trimmed reason is the one that is kept. The
 * refusal is typed and never throws; the over-long refusal is decided by
 * `length` alone, before the secret scan, so an over-long input is not
 * scanned.
 */
export function readSplitWaiver(value: unknown): SplitWaiverRead {
  if (value === undefined) {
    return { ok: true, waiver: undefined };
  }
  if (typeof value !== 'string') {
    return { ok: false };
  }
  if (value.length < 1 || value.length > SPLIT_WAIVER_MAX_LENGTH) {
    return { ok: false };
  }
  const waiver = value.trim();
  if (waiver.length < 1) {
    return { ok: false };
  }
  if (CONTROL_CHARACTER.test(value)) {
    return { ok: false };
  }
  if (containsAnySecretPattern(value)) {
    return { ok: false };
  }
  return { ok: true, waiver };
}

export type ConductedOpenPullRequestTitleResult =
  | { readonly ok: true; readonly title: string }
  | { readonly ok: false; readonly reason: 'invalid-pull-request-title' | 'invalid-work-order-id' };

/**
 * Resolve the pull-request title for a conducted open-pr act, purely from the
 * registered work order. A valid stored `pullRequestTitle` (an own data
 * property) wins; an absent one, or an own data value of `undefined`, falls
 * back to `Fleet work order <id>`. Malformed or hostile input refuses with a
 * typed result. Never throws: an outer guard converts any trap throw into the
 * typed refusal. The id is validated first, and the work order is only read
 * through its own `pullRequestTitle` descriptor, never enumerated, and never
 * via `get`/`set` invocation.
 */
export function conductedOpenPullRequestTitle(
  workOrder: unknown,
  workOrderId: unknown,
): ConductedOpenPullRequestTitleResult {
  try {
    // The id is validated before any read of the work order, using length only
    // for the bound so no regex or secret scan runs on an over-long id.
    if (typeof workOrderId !== 'string' || workOrderId.length < 1 || workOrderId.length > 128) {
      return { ok: false, reason: 'invalid-work-order-id' };
    }
    const id = workOrderId;
    if (!ID_TOKEN_PATTERN.test(id) || containsAnySecretPattern(id)) {
      return { ok: false, reason: 'invalid-work-order-id' };
    }

    if (workOrder === null || typeof workOrder !== 'object') {
      return { ok: false, reason: 'invalid-pull-request-title' };
    }

    // Only plain objects (`Object.prototype`) or null-prototype records are
    // accepted. Arrays, class instances and any other custom prototype are
    // refused before any key is read.
    const prototype = Object.getPrototypeOf(workOrder);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, reason: 'invalid-pull-request-title' };
    }

    // Read only the own `pullRequestTitle` descriptor; never enumerate, never
    // use `in` or `??`, and never invoke an accessor.
    const descriptor = Object.getOwnPropertyDescriptor(workOrder, 'pullRequestTitle');
    if (descriptor === undefined) {
      return { ok: true, title: 'Fleet work order ' + id };
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return { ok: false, reason: 'invalid-pull-request-title' };
    }
    if (descriptor.value === undefined) {
      return { ok: true, title: 'Fleet work order ' + id };
    }
    const parsed = parsePullRequestTitle(descriptor.value);
    if (parsed.ok) {
      return { ok: true, title: parsed.title };
    }
    return { ok: false, reason: 'invalid-pull-request-title' };
  } catch {
    return { ok: false, reason: 'invalid-pull-request-title' };
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

function decodeCodePointAt(value: string, index: number): { readonly codePoint: number; readonly step: number } {
  const code = value.charCodeAt(index);
  if (isHighSurrogate(code) && index + 1 < value.length) {
    const next = value.charCodeAt(index + 1);
    if (isLowSurrogate(next)) {
      return { codePoint: 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00), step: 2 };
    }
  }
  if (isSurrogate(code)) {
    return { codePoint: 0xfffd, step: 1 };
  }
  return { codePoint: code, step: 1 };
}

function pushUtf8CodePoint(bytes: number[], code: number): void {
  if (code < 0x80) {
    bytes.push(code);
    return;
  }
  if (code < 0x800) {
    bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    return;
  }
  if (code < 0x10000) {
    bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    return;
  }
  bytes.push(
    0xf0 | (code >> 18),
    0x80 | ((code >> 12) & 0x3f),
    0x80 | ((code >> 6) & 0x3f),
    0x80 | (code & 0x3f),
  );
}

/** The UTF-8 bytes of a string, a lone surrogate encoded as U+FFFD like `TextEncoder`. */
function utf8Bytes(value: string): number[] {
  const bytes: number[] = [];
  let index = 0;
  while (index < value.length) {
    const { codePoint, step } = decodeCodePointAt(value, index);
    pushUtf8CodePoint(bytes, codePoint);
    index += step;
  }
  return bytes;
}

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** SHA-256 (FIPS 180-4) of the UTF-8 bytes of `input`, as 64 lowercase hex characters. Pure; no Node imports. */
export function pureSha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) {
    bytes.push(0);
  }
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  bytes.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  bytes.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);

  const state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Array<number>(64).fill(0);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const at = offset + index * 4;
      words[index] = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15];
      const w2 = words[index - 2];
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3);
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let index = 0; index < 64; index += 1) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + choice + SHA256_K[index] + words[index]) >>> 0;
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let index = 0; index < 8; index += 1) {
      state[index] = (state[index] + next[index]) >>> 0;
    }
  }
  return state.map((word) => word.toString(16).padStart(8, '0')).join('');
}

export type DigestFn = (text: string) => string;

/** A repo-relative path screened for use in an overlap check; `null` when it cannot be trusted. */
export function screenRepoRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let normalized = raw.trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length < 1 || normalized.length > MAX_REPO_REL_PATH_LENGTH) {
    return null;
  }
  if (utf8Bytes(normalized).length > MAX_REPO_REL_PATH_LENGTH) {
    return null;
  }
  if (CONTROL_CHARACTER.test(normalized) || validateWorktreeRelativePath(normalized) !== null) {
    return null;
  }
  if (normalized.includes('//')) {
    return null;
  }
  if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  return containsAnySecretPattern(normalized) ? null : normalized;
}

/** A brief request reference screened to an id or digest token; `null` otherwise. */
export function screenBriefRequestRef(raw: unknown): string | null {
  if (typeof raw !== 'string' || !BRIEF_REQUEST_REF_PATTERN.test(raw)) {
    return null;
  }
  if (raw === '.' || raw === '..' || containsAnySecretPattern(raw)) {
    return null;
  }
  return raw;
}

/** `path-<12 hex>` over the normalized path: the only way a path is ever named in an output. */
export function overlapPathCode(normalizedRepoPath: string, digestFn: DigestFn = pureSha256Hex): string {
  return `path-${digestFn(normalizedRepoPath).slice(0, 12)}`;
}

/** Exact match, or one path nested underneath the other; shared-append exemption applies only when both paths are the same file. */
export function pathsOverlap(leftNormalized: string, rightNormalized: string): boolean {
  if (leftNormalized === rightNormalized && isSharedAppendPath(leftNormalized)) {
    return false;
  }
  if (leftNormalized === rightNormalized) {
    return true;
  }
  return (
    leftNormalized.startsWith(`${rightNormalized}/`) ||
    rightNormalized.startsWith(`${leftNormalized}/`)
  );
}

/** The code of the first owned path (in caller order) that overlaps any candidate path; `null` when none does. */
export function findFirstOverlappingOwnedPathCode(
  ownedPaths: readonly string[],
  candidatePaths: readonly string[],
  digestFn: DigestFn = pureSha256Hex,
): string | null {
  for (const owned of ownedPaths) {
    if (candidatePaths.some((candidate) => pathsOverlap(owned, candidate))) {
      return overlapPathCode(owned, digestFn);
    }
  }
  return null;
}

/** `owner/repo` from a repository reference; `null` when it is not a plain GitHub coordinate. */
export function parseForgeRepositoryCoordinates(
  raw: string,
): { readonly owner: string; readonly repo: string } | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REPOSITORY_LENGTH) {
    return null;
  }
  if (CONTROL_OR_SPACE.test(trimmed) || /[?#]/.test(trimmed) || containsAnySecretPattern(trimmed)) {
    return null;
  }
  let rest = trimmed;
  if (rest.startsWith('https://github.com/')) {
    rest = rest.slice('https://github.com/'.length);
  } else if (rest.startsWith('github.com/')) {
    rest = rest.slice('github.com/'.length);
  } else if (rest.startsWith('git@github.com:')) {
    rest = rest.slice('git@github.com:'.length);
  }
  const parts = rest.split('/');
  if (parts.length !== 2) {
    return null;
  }
  const owner = parts[0];
  let repo = parts[1];
  if (repo.endsWith('.git')) {
    repo = repo.slice(0, -'.git'.length);
  }
  for (const part of [owner, repo]) {
    if (!COORDINATE_PART_PATTERN.test(part) || part === '.' || part === '..') {
      return null;
    }
  }
  return { owner, repo };
}

export type OverlapBlockerKind = 'active-work-order' | 'open-pr';
export type HeldWorkOrderStage = 'intent' | 'held';

export interface HeldWorkOrderRequestSnapshot {
  readonly projectId: string;
  readonly taskId: string;
  readonly laneId: string;
  readonly repository: string;
  readonly baseCommit: string;
  readonly ownedPaths: readonly string[];
  readonly policyRevision: string;
  readonly risk: WorkOrderRisk;
  readonly baseBranch: string;
  readonly prerequisiteWorkOrderIds: readonly string[];
  readonly planRef?: PlanRef;
  readonly supersedesWorkOrderId?: string;
  /** Optional pull-request title given at registration; absent when none was given. */
  readonly pullRequestTitle?: string;
  /**
   * Optional split waiver given at registration: the explicit reason why a
   * brief owning more files than the cap was not split. Absent when no waiver
   * was given.
   */
  readonly splitWaiver?: string;
}

export interface HeldWorkOrderRecord {
  readonly version: 1;
  readonly stage: HeldWorkOrderStage;
  readonly intentId: string;
  readonly workOrderId: string;
  readonly requestDigest: string;
  readonly briefRequestRef: string | null;
  readonly blockerKind: OverlapBlockerKind;
  readonly blockerId: string;
  readonly pathCode: string;
  readonly heldAtIso: string;
  readonly request?: HeldWorkOrderRequestSnapshot;
}

/**
 * The canonical SHA-256 of the whole registration request: a deterministic JSON
 * array, with neither the timestamp nor the intent id in it, so the same request
 * registered again later has exactly the same digest. The version tag names the
 * shape of the request, so two requests that differ only by an optional field
 * (a pull-request title, a split waiver) never share a digest.
 */
export function computeRegisterWorkOrderRequestDigest(
  workOrderId: string,
  request: HeldWorkOrderRequestSnapshot,
  briefRequestRef: string | null,
  digestFn: DigestFn = pureSha256Hex,
): string {
  const planRef = request.planRef;
  const title =
    request.pullRequestTitle === undefined ? undefined : parsePullRequestTitle(request.pullRequestTitle);
  const waiver = readSplitWaiver(request.splitWaiver);
  const versionTag = requestDigestVersionTag(title, waiver);
  const appended: string[] = [];
  if (title !== undefined && title.ok) {
    appended.push(title.title);
  }
  if (waiver.ok && waiver.waiver !== undefined) {
    appended.push(waiver.waiver);
  }
  const canonical = JSON.stringify([
    versionTag,
    workOrderId,
    request.projectId,
    request.taskId,
    request.laneId,
    request.repository,
    request.baseCommit,
    [...request.ownedPaths],
    request.policyRevision,
    request.risk,
    request.baseBranch,
    [...request.prerequisiteWorkOrderIds],
    planRef === undefined ? null : [planRef.planId, planRef.laneId, planRef.projectId],
    request.supersedesWorkOrderId ?? null,
    briefRequestRef ?? null,
    ...appended,
  ]);
  return digestFn(canonical);
}

/** The parsed pull-request title of a request snapshot, when it carries one. */
type RequestTitleParse = ReturnType<typeof parsePullRequestTitle>;

/**
 * The version tag of a registration request digest. `v1` is a request without
 * a title and without a waiver, `v2` adds a title, `v3` adds a waiver, `v4`
 * adds both; an unusable title or waiver has its own tag, so a refused value
 * never shares a digest with an accepted one.
 */
function requestDigestVersionTag(
  title: RequestTitleParse | undefined,
  waiver: SplitWaiverRead,
): string {
  if (title !== undefined && !title.ok) {
    return 'register-work-order-request/invalid-title';
  }
  if (!waiver.ok) {
    return 'register-work-order-request/invalid-waiver';
  }
  if (title !== undefined && waiver.waiver !== undefined) {
    return 'register-work-order-request/v4';
  }
  if (waiver.waiver !== undefined) {
    return 'register-work-order-request/v3';
  }
  if (title !== undefined) {
    return 'register-work-order-request/v2';
  }
  return 'register-work-order-request/v1';
}

const RECORD_KEYS = [
  'version',
  'stage',
  'intentId',
  'workOrderId',
  'requestDigest',
  'briefRequestRef',
  'blockerKind',
  'blockerId',
  'pathCode',
  'heldAtIso',
] as const;
const RECORD_OPTIONAL_KEYS = ['request'] as const;
const REQUEST_REQUIRED_KEYS = [
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'ownedPaths',
  'policyRevision',
  'risk',
  'baseBranch',
  'prerequisiteWorkOrderIds',
] as const;
const REQUEST_OPTIONAL_KEYS = ['planRef', 'supersedesWorkOrderId', 'pullRequestTitle', 'splitWaiver'] as const;
const PLAN_REF_KEYS = ['projectId', 'planId', 'laneId'] as const;

function isBoundedPlainString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= maxLength &&
    !CONTROL_CHARACTER.test(value) &&
    !containsAnySecretPattern(value)
  );
}

/**
 * A dense array of at most `max` elements, read through own data descriptors
 * only. Returns `null`, and never throws, when `value` is not an array,
 * `max` or `length` is not a non-negative safe integer, `length` exceeds
 * `max`, any index is missing or an accessor, or a Proxy trap throws
 * (including a revoked Proxy).
 */
export function readDenseUnknownArray(value: unknown, max: number): readonly unknown[] | null {
  try {
    if (!Number.isSafeInteger(max) || max < 0) {
      return null;
    }
    if (!Array.isArray(value)) {
      return null;
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    // Refuse an accessor before reading `.value`, so a throwing getter never runs.
    if (
      lengthDescriptor === undefined ||
      lengthDescriptor.get !== undefined ||
      lengthDescriptor.set !== undefined
    ) {
      return null;
    }
    const length: unknown = lengthDescriptor.value;
    if (typeof length !== 'number') {
      return null;
    }
    // `length <= max` bounds the walk. An enormous reported length is refused
    // here, before any index is read. Callers pass a small constant `max`.
    if (!Number.isSafeInteger(length) || length < 0 || length > max) {
      return null;
    }
    const out: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        return null;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
        return null;
      }
      out.push(descriptor.value);
    }
    return out;
  } catch {
    // A revoked Proxy, or a trap this walk actually reaches, is a refusal.
    return null;
  }
}

/** A snapshot object (never an array) whose own keys are all allowed and whose required keys are all present. */
function exactSnapshotObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((key) => required.includes(key) || optional.includes(key))) {
    return null;
  }
  return required.every((key) => Object.hasOwn(record, key)) ? record : null;
}

function screenedStringList(
  value: unknown,
  max: number,
  screen: (item: unknown) => string | null,
): string[] | null {
  if (!Array.isArray(value) || value.length > max) {
    return null;
  }
  const items: string[] = [];
  for (const item of value) {
    const screened = screen(item);
    if (screened === null) {
      return null;
    }
    items.push(screened);
  }
  return items;
}

/** A registration request snapshot read strictly from an already-snapshotted value; `null` when anything is off. */
function validateHeldWorkOrderRequestSnapshot(value: unknown): HeldWorkOrderRequestSnapshot | null {
  const request = exactSnapshotObject(value, REQUEST_REQUIRED_KEYS, REQUEST_OPTIONAL_KEYS);
  if (request === null) {
    return null;
  }
  const {
    projectId,
    taskId,
    laneId,
    repository,
    baseCommit,
    ownedPaths,
    policyRevision,
    risk,
    baseBranch,
    prerequisiteWorkOrderIds,
    planRef,
    supersedesWorkOrderId,
    pullRequestTitle,
    splitWaiver,
  } = request;
  if (
    !isBoundedPlainString(projectId, MAX_HELD_ID_LENGTH) ||
    !isBoundedPlainString(taskId, MAX_HELD_ID_LENGTH) ||
    !isBoundedPlainString(laneId, MAX_HELD_ID_LENGTH) ||
    !isBoundedPlainString(repository, MAX_REPOSITORY_LENGTH) ||
    !isBoundedPlainString(baseCommit, MAX_HELD_ID_LENGTH) ||
    !isBoundedPlainString(policyRevision, MAX_HELD_ID_LENGTH) ||
    !isBoundedPlainString(baseBranch, MAX_HELD_ID_LENGTH)
  ) {
    return null;
  }
  const screenedRisk = WORK_ORDER_RISKS.find((candidate) => candidate === risk);
  if (screenedRisk === undefined) {
    return null;
  }
  const paths = screenedStringList(ownedPaths, MAX_OWNED_PATHS, screenRepoRelativePath);
  const prerequisites = screenedStringList(prerequisiteWorkOrderIds, MAX_PREREQUISITE_WORK_ORDER_IDS, (item) =>
    isBoundedPlainString(item, MAX_HELD_ID_LENGTH) && ID_TOKEN_PATTERN.test(item) ? item : null,
  );
  if (paths === null || prerequisites === null) {
    return null;
  }
  let plan: PlanRef | undefined;
  if (planRef !== undefined) {
    const ref = exactSnapshotObject(planRef, PLAN_REF_KEYS, []);
    if (
      ref === null ||
      !isBoundedPlainString(ref.projectId, MAX_HELD_ID_LENGTH) ||
      !isBoundedPlainString(ref.planId, MAX_HELD_ID_LENGTH) ||
      !isBoundedPlainString(ref.laneId, MAX_HELD_ID_LENGTH)
    ) {
      return null;
    }
    plan = { projectId: ref.projectId, planId: ref.planId, laneId: ref.laneId };
  }
  let supersedes: string | undefined;
  if (supersedesWorkOrderId !== undefined) {
    if (!isBoundedPlainString(supersedesWorkOrderId, MAX_HELD_ID_LENGTH) || !ID_TOKEN_PATTERN.test(supersedesWorkOrderId)) {
      return null;
    }
    supersedes = supersedesWorkOrderId;
  }
  let title: string | undefined;
  if (pullRequestTitle !== undefined) {
    const parsedTitle = parsePullRequestTitle(pullRequestTitle);
    if (!parsedTitle.ok) {
      return null;
    }
    title = parsedTitle.title;
  }
  const waiverRead = readSplitWaiver(splitWaiver);
  if (!waiverRead.ok) {
    return null;
  }
  return {
    projectId,
    taskId,
    laneId,
    repository,
    baseCommit,
    ownedPaths: paths,
    policyRevision,
    risk: screenedRisk,
    baseBranch,
    prerequisiteWorkOrderIds: prerequisites,
    ...(plan === undefined ? {} : { planRef: plan }),
    ...(supersedes === undefined ? {} : { supersedesWorkOrderId: supersedes }),
    ...(title === undefined ? {} : { pullRequestTitle: title }),
    ...(waiverRead.waiver === undefined ? {} : { splitWaiver: waiverRead.waiver }),
  };
}

function isValidBlocker(kind: unknown, id: unknown): kind is OverlapBlockerKind {
  if (kind === 'active-work-order') {
    return isBoundedPlainString(id, MAX_HELD_ID_LENGTH) && ID_TOKEN_PATTERN.test(id);
  }
  if (kind === 'open-pr') {
    if (typeof id !== 'string' || !/^[1-9][0-9]{0,8}$/.test(id)) {
      return false;
    }
    return Number(id) <= MAX_PULL_REQUEST_NUMBER;
  }
  return false;
}

/**
 * A held record read strictly (screened paths and tokens, no secret shape
 * anywhere). The value is read ONCE through `snapshotPlainData` with `isProxy`
 * as the detector (production: `types.isProxy`; without it the detector is a
 * constant `false`), and every later read uses that snapshot. `request` is
 * optional: absent on legacy records, and when present it is validated strictly
 * (screened paths and ids, a known risk, a screened pull-request title) and kept,
 * so HLD1a1w and HLD1b can persist and re-register it. The request key present
 * with an `undefined` value is refused by the snapshot. `null` when anything is
 * off. Never throws.
 */
export function validateHeldWorkOrderRecord(
  value: unknown,
  isProxy?: (candidate: unknown) => boolean,
): HeldWorkOrderRecord | null {
  try {
    const snapshot = snapshotPlainData(value, isProxy ?? (() => false));
    if (!snapshot.ok) {
      return null;
    }
    const record = exactSnapshotObject(snapshot.value, RECORD_KEYS, RECORD_OPTIONAL_KEYS);
    if (record === null || record.version !== 1) {
      return null;
    }
    const stage = record.stage;
    if (stage !== 'intent' && stage !== 'held') {
      return null;
    }
    const { intentId, workOrderId, requestDigest, briefRequestRef, blockerKind, blockerId, pathCode, heldAtIso } =
      record;
    if (typeof intentId !== 'string' || !HOLD_INTENT_ID_PATTERN.test(intentId) || containsAnySecretPattern(intentId)) {
      return null;
    }
    if (!isBoundedPlainString(workOrderId, MAX_HELD_ID_LENGTH) || !ID_TOKEN_PATTERN.test(workOrderId)) {
      return null;
    }
    if (typeof requestDigest !== 'string' || !HEX_SHA256_PATTERN.test(requestDigest)) {
      return null;
    }
    if (typeof pathCode !== 'string' || !PATH_CODE_PATTERN.test(pathCode)) {
      return null;
    }
    if (!isCanonicalIso(heldAtIso)) {
      return null;
    }
    let screenedRef: string | null = null;
    if (briefRequestRef !== null) {
      screenedRef = screenBriefRequestRef(briefRequestRef);
      if (screenedRef === null) {
        return null;
      }
    }
    if (typeof blockerId !== 'string' || !isValidBlocker(blockerKind, blockerId)) {
      return null;
    }
    let request: HeldWorkOrderRequestSnapshot | undefined;
    if (Object.hasOwn(record, 'request')) {
      const parsedRequest = validateHeldWorkOrderRequestSnapshot(record.request);
      if (parsedRequest === null) {
        return null;
      }
      request = parsedRequest;
    }
    return {
      version: 1,
      stage,
      intentId,
      workOrderId,
      requestDigest,
      briefRequestRef: screenedRef,
      blockerKind: blockerKind as OverlapBlockerKind,
      blockerId,
      pathCode,
      heldAtIso,
      ...(request === undefined ? {} : { request }),
    };
  } catch {
    return null;
  }
}

/** Whole minutes since `heldAtIso` (never negative); `null` when the timestamp is not canonical. */
export function computeHeldAgeMinutes(heldAtIso: string, nowMs: number): number | null {
  if (!isCanonicalIso(heldAtIso) || !Number.isFinite(nowMs)) {
    return null;
  }
  const heldMs = Date.parse(heldAtIso);
  return Math.max(0, Math.floor((nowMs - heldMs) / 60_000));
}

/** Why a held record must stay held although its blocker ended: its lane has moved on since the hold. */
export type HeldSupersession =
  | 'none'
  | 'lane-merged-since-hold'
  | 'newer-lane-order'
  | 'newer-held-request'
  | 'unknown';

/** The fields of a held record that decide supersession. */
export interface HeldSupersessionKey {
  readonly workOrderId: string;
  readonly heldAtIso: unknown;
  readonly projectId: unknown;
  readonly laneId: unknown;
}

/**
 * Decides, from times only (ids are never parsed), whether the lane of a held request has moved on since
 * `heldAtIso`. For one project and lane only the LATEST held request, or a newer registered order, counts:
 * - another order of the lane merged after the hold (`updatedAtIso` later), or was registered after it (`createdAtIso`
 *   later, any state): `lane-merged-since-hold` / `newer-lane-order`;
 * - another held request of the lane was held later: `newer-held-request`. Two held at the same instant: the one whose
 *   work order id sorts later (plain string comparison, not parsing) is the latest, so exactly one of them is not superseded.
 * Orders and held requests of other projects or lanes are ignored; equal times do not count as later. Every doubt (an
 * unreadable hold time, or a same-lane order or held request whose times are not canonical) answers `unknown`, unless
 * another entry already proves the lane moved on. Pure; reads plain fields only.
 */
export function classifyHeldSupersession(
  held: HeldSupersessionKey,
  orders: readonly WorkOrderRecord[],
  otherHeld: readonly HeldSupersessionKey[] = [],
): HeldSupersession {
  if (!isCanonicalIso(held.heldAtIso) || typeof held.projectId !== 'string' || typeof held.laneId !== 'string') {
    return 'unknown';
  }
  const heldAt = Date.parse(held.heldAtIso);
  let doubt = false;
  let merged = false;
  let newerHeld = false;
  for (const order of orders) {
    if (order === null || typeof order !== 'object') {
      doubt = true;
      continue;
    }
    if (order.id === held.workOrderId || order.projectId !== held.projectId) {
      continue;
    }
    if (typeof order.laneId !== 'string') {
      doubt = true; // an order of the project whose lane cannot be read might be this lane's
      continue;
    }
    if (order.laneId !== held.laneId) {
      continue;
    }
    if (!isCanonicalIso(order.createdAtIso) || !isCanonicalIso(order.updatedAtIso)) {
      doubt = true;
      continue;
    }
    if (Date.parse(order.createdAtIso) > heldAt) {
      return 'newer-lane-order';
    }
    if (order.state === 'merged' && Date.parse(order.updatedAtIso) > heldAt) {
      merged = true;
    }
  }
  for (const other of otherHeld) {
    if (other === null || typeof other !== 'object') {
      doubt = true;
      continue;
    }
    if (other.workOrderId === held.workOrderId || other.projectId !== held.projectId) {
      continue;
    }
    if (typeof other.laneId !== 'string') {
      doubt = true;
      continue;
    }
    if (other.laneId !== held.laneId) {
      continue;
    }
    if (!isCanonicalIso(other.heldAtIso) || typeof other.workOrderId !== 'string') {
      doubt = true;
      continue;
    }
    const otherAt = Date.parse(other.heldAtIso);
    if (otherAt > heldAt || (otherAt === heldAt && other.workOrderId > held.workOrderId)) {
      newerHeld = true;
    }
  }
  if (newerHeld) {
    return 'newer-held-request';
  }
  if (merged) {
    return 'lane-merged-since-hold';
  }
  return doubt ? 'unknown' : 'none';
}
