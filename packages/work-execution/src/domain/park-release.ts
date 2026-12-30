/**
 * GCPARK1a: the pure rules of releasing a parked run's worktree. A parked run
 * keeps its worktree only for a grace period; after it, and only once the run's
 * commits are verified on the remote and any uncommitted edits are saved as a
 * patch, the worktree may be removed and a `worktree-released` fact recorded so
 * a later resume can rebuild it. No I/O, no clock, no node builtins: the
 * caller supplies the time and the proxy detector.
 *
 * Hostile input: a config is read ONCE through `snapshotPlainData`; every
 * refusal is a typed `{ ok: false, reason }`, never a throw.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { readActionJournalEntryRecord } from './execution-record-readers.js';

/** The grace a parked worktree is kept when the caller names none. */
export const PARK_RELEASE_DEFAULT_GRACE_MINUTES = 30;
export const PARK_RELEASE_MIN_GRACE_MINUTES = 1;
/** Seven days. */
export const PARK_RELEASE_MAX_GRACE_MINUTES = 10_080;
/** The most worktrees one sweep releases when the caller names no cap. */
export const PARK_RELEASE_DEFAULT_MAX_RELEASES = 8;
export const PARK_RELEASE_MAX_MAX_RELEASES = 256;
export const PARK_RELEASE_DEFAULT_MAX_EXAMINED = 256;
export const PARK_RELEASE_MAX_MAX_EXAMINED = 4096;

/** The version tag of the `worktree-released` journal detail. */
export const WORKTREE_RELEASED_DETAIL_VERSION = 'worktree-released/v1';
/**
 * The version tags of the two entries around a release that archives first: the intent, written before the worktree's
 * edits are taken out of it, and the entry that says they were put back. Both carry the fact the release would record.
 */
export const WORKTREE_RELEASE_INTENT_VERSION = 'worktree-release-intent/v1';
export const WORKTREE_RELEASE_UNDONE_VERSION = 'worktree-release-undone/v1';
type WorktreeReleaseDetailVersion =
  | typeof WORKTREE_RELEASED_DETAIL_VERSION
  | typeof WORKTREE_RELEASE_INTENT_VERSION
  | typeof WORKTREE_RELEASE_UNDONE_VERSION;

/** Why a parked run's worktree was kept. */
export type WorktreeReleaseRefusalReason =
  | 'invalid-input'
  | 'record-malformed'
  | 'store-unreadable'
  | 'timeout'
  | 'not-configured'
  | 'no-worktree'
  | 'detached'
  | 'branch-mismatch'
  | 'locked'
  | 'busy'
  | 'archive-refused'
  | 'archive-unknown'
  | 'push-failed'
  | 'origin-unverified'
  | 'remote-moved'
  | 'remote-unverified'
  | 'patch-failed'
  /** The configured lane archive refused, or did not answer: the worktree is still the only copy. */
  | 'lane-archive-refused'
  | 'lane-archive-unknown'
  | 'reset-failed'
  /** The intent of the release could not be journalled: nothing was touched. */
  | 'release-unrecorded'
  /** An earlier release was cut short; its edits are back in the worktree, and the next sweep may release it. */
  | 'release-put-back'
  /** A release was cut short and the worktree is not in a state it can be put back from: the owner decides. */
  | 'release-unfinished'
  | 'state-changed'
  | 'remove-refused'
  | 'remove-unknown'
  | 'journal-failed'
  | 'protected-branch'
  | 'stopped'
  /** The lane folder is a git repository of its own and stays; the part after the colon says why. */
  | `lane-repository:${string}`;

/** Why a parked run was left alone without a refusal. */
export type WorktreeReleaseSkipReason =
  | 'not-parked'
  | 'within-grace'
  | 'live-attempt'
  | 'already-gone'
  | 'dry-run'
  | 'release-cap';

/** The fact journalled once a parked worktree was removed. */
export interface WorktreeReleasedFact {
  readonly runId: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly headSha: string;
  /** The saved patch of uncommitted edits, or null when the worktree was clean. */
  readonly patchPath: string | null;
  readonly releasedAtIso: string;
}

export type ParkReleaseConfigRead =
  | {
      readonly ok: true;
      readonly graceMinutes: number;
      readonly nowIso: string | null;
      readonly dryRun: boolean;
      readonly maxReleases: number;
      /** Epoch milliseconds after which no further run is started; null for none. */
      readonly deadlineAtMs: number | null;
      /** Most parked runs examined in one call (released, refused or skipped alike). */
      readonly maxExamined: number;
    }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const CONFIG_KEYS: ReadonlySet<string> = new Set(['dryRun', 'graceMinutes', 'nowIso', 'maxReleases', 'deadlineAtMs', 'maxExamined']);
const INVALID = { ok: false, reason: 'invalid-input' } as const;

const ZONED_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** The days `month` of `year` has, leap years included. */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * True for a zoned ISO-8601 instant that names a day its month really has and
 * that parses: `2026-02-30` is refused, never carried into the next month by
 * `Date.parse`. Never throws.
 */
export function isZonedInstant(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) {
    return false;
  }
  const parts = ZONED_INSTANT_PATTERN.exec(value);
  if (parts === null) {
    return false;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Read a release request once. `dryRun` is required and boolean; `graceMinutes`
 * (default 30, whole minutes 1 to 10080), `nowIso` (zoned instant) and
 * `maxReleases` (1 to 256, default 8) `deadlineAtMs` (a positive safe integer: no run is examined after it) and `maxExamined` (1 to 4096, default 256: parked runs examined per call, whatever their outcome) are optional; any other key, a Proxy, an
 * accessor, a non-plain object, `null` or `undefined` is refused.
 */
export function parseParkReleaseConfig(input: unknown, isProxy: IsProxy): ParkReleaseConfigRead {
  const snap = snapshotPlainData(input, isProxy);
  if (!snap.ok) {
    return INVALID;
  }
  const value = snap.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return INVALID;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!CONFIG_KEYS.has(key)) {
      return INVALID;
    }
  }
  if (typeof record['dryRun'] !== 'boolean') {
    return INVALID;
  }
  let graceMinutes = PARK_RELEASE_DEFAULT_GRACE_MINUTES;
  if (Object.hasOwn(record, 'graceMinutes')) {
    if (!boundedInteger(record['graceMinutes'], PARK_RELEASE_MIN_GRACE_MINUTES, PARK_RELEASE_MAX_GRACE_MINUTES)) {
      return INVALID;
    }
    graceMinutes = record['graceMinutes'];
  }
  let nowIso: string | null = null;
  if (Object.hasOwn(record, 'nowIso')) {
    if (!isZonedInstant(record['nowIso'])) {
      return INVALID;
    }
    nowIso = record['nowIso'];
  }
  let maxReleases = PARK_RELEASE_DEFAULT_MAX_RELEASES;
  if (Object.hasOwn(record, 'maxReleases')) {
    if (!boundedInteger(record['maxReleases'], 1, PARK_RELEASE_MAX_MAX_RELEASES)) {
      return INVALID;
    }
    maxReleases = record['maxReleases'];
  }
  let deadlineAtMs: number | null = null;
  if (Object.hasOwn(record, 'deadlineAtMs')) {
    if (!boundedInteger(record['deadlineAtMs'], 1, Number.MAX_SAFE_INTEGER)) {
      return INVALID;
    }
    deadlineAtMs = record['deadlineAtMs'];
  }
  let maxExamined = PARK_RELEASE_DEFAULT_MAX_EXAMINED;
  if (Object.hasOwn(record, 'maxExamined')) {
    if (!boundedInteger(record['maxExamined'], 1, PARK_RELEASE_MAX_MAX_EXAMINED)) {
      return INVALID;
    }
    maxExamined = record['maxExamined'];
  }
  return { ok: true, graceMinutes, nowIso, dryRun: record['dryRun'], maxReleases, deadlineAtMs, maxExamined };
}

/**
 * Whether the grace period since `parkedAtIso` has elapsed at `nowIso`. A
 * malformed instant or grace is refused, never read as elapsed.
 */
export function checkParkReleaseGrace(
  parkedAtIso: unknown,
  nowIso: unknown,
  graceMinutes: unknown,
): { readonly ok: true; readonly elapsed: boolean } | { readonly ok: false; readonly reason: 'invalid-input' } {
  if (
    !isZonedInstant(parkedAtIso) ||
    !isZonedInstant(nowIso) ||
    !boundedInteger(graceMinutes, PARK_RELEASE_MIN_GRACE_MINUTES, PARK_RELEASE_MAX_GRACE_MINUTES)
  ) {
    return INVALID;
  }
  return { ok: true, elapsed: Date.parse(nowIso) - Date.parse(parkedAtIso) >= graceMinutes * 60_000 };
}

const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** A branch name safe to hand to git as `refs/heads/<name>`: no `..`, no `.lock` part, bounded. */
export function isSafeParkBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 200 &&
    BRANCH_PATTERN.test(value) &&
    !value.includes('..') &&
    !value.split('/').some((part) => part.endsWith('.lock') || part.endsWith('.'))
  );
}

const PROTECTED_PARK_BRANCHES: readonly string[] = ['main', 'master', 'HEAD', 'trunk', 'release'];

/**
 * A branch a release must never push to: the protected names, `release/*`,
 * `releases/*`, any `refs/` spelling, and the project's own default branch
 * (the same set `SweepChainsUseCase` protects, plus the profile's default).
 */
export function isProtectedParkBranchName(branchName: string, defaultBranch?: string | null): boolean {
  return (
    PROTECTED_PARK_BRANCHES.includes(branchName) ||
    branchName.startsWith('release/') ||
    branchName.startsWith('releases/') ||
    branchName.startsWith('refs/') ||
    (typeof defaultBranch === 'string' && defaultBranch !== '' && branchName === defaultBranch)
  );
}

/**
 * The run branch a parked worktree is pushed to: the recorded branch, else
 * `fleet/<runId>`. Only a safe branch name is accepted.
 */
export function parkReleaseBranchFor(
  runId: unknown,
  recordedBranchName: unknown,
): { readonly ok: true; readonly branchName: string } | { readonly ok: false; readonly reason: 'invalid-input' } {
  if (typeof runId !== 'string') {
    return INVALID;
  }
  const branchName = recordedBranchName === undefined ? 'fleet/' + runId : recordedBranchName;
  return isSafeParkBranchName(branchName) ? { ok: true, branchName } : INVALID;
}

const HEX_SHA = /^[0-9a-f]{40,64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const NONE = 'none';

function safeText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function factIsValid(fact: WorktreeReleasedFact): boolean {
  return (
    SAFE_ID.test(fact.runId) &&
    SAFE_ID.test(fact.attemptId) &&
    safeText(fact.worktreePath, 4096) &&
    fact.worktreePath.startsWith('/') &&
    isSafeParkBranchName(fact.branchName) &&
    HEX_SHA.test(fact.headSha) &&
    (fact.patchPath === null || (safeText(fact.patchPath, 4096) && fact.patchPath.startsWith('/'))) &&
    isZonedInstant(fact.releasedAtIso)
  );
}

/**
 * The versioned journal detail of a release: the version tag, then
 * `key=value` fields, each value percent-encoded. `null` when a field is
 * invalid, so a malformed fact is never journalled.
 */
export function formatWorktreeReleasedDetail(
  fact: WorktreeReleasedFact,
  version: WorktreeReleaseDetailVersion = WORKTREE_RELEASED_DETAIL_VERSION,
): string | null {
  if (!factIsValid(fact)) {
    return null;
  }
  const fields: readonly (readonly [string, string])[] = [
    ['runId', fact.runId],
    ['attemptId', fact.attemptId],
    ['worktreePath', fact.worktreePath],
    ['branchName', fact.branchName],
    ['headSha', fact.headSha],
    ['patchPath', fact.patchPath ?? NONE],
    ['releasedAt', fact.releasedAtIso],
  ];
  return version + ' ' + fields.map(([k, v]) => k + '=' + encodeURIComponent(v)).join(' ');
}

const DETAIL_KEYS = ['runId', 'attemptId', 'worktreePath', 'branchName', 'headSha', 'patchPath', 'releasedAt'] as const;

/**
 * Read a journal detail back. Anything that is not exactly the current
 * version, with every field present once, in order and valid, is `null`: an
 * unreadable fact is never guessed.
 */
export function parseWorktreeReleasedDetail(
  raw: unknown,
  version: WorktreeReleaseDetailVersion = WORKTREE_RELEASED_DETAIL_VERSION,
): WorktreeReleasedFact | null {
  if (typeof raw !== 'string' || raw.length > 20_000) {
    return null;
  }
  const parts = raw.split(' ');
  if (parts.length !== DETAIL_KEYS.length + 1 || parts[0] !== version) {
    return null;
  }
  const values: string[] = [];
  for (let index = 0; index < DETAIL_KEYS.length; index += 1) {
    const part = parts[index + 1] ?? '';
    const prefix = DETAIL_KEYS[index] + '=';
    if (!part.startsWith(prefix)) {
      return null;
    }
    try {
      values.push(decodeURIComponent(part.slice(prefix.length)));
    } catch {
      return null;
    }
  }
  const [runId, attemptId, worktreePath, branchName, headSha, patch, releasedAtIso] = values as [
    string, string, string, string, string, string, string,
  ];
  const fact: WorktreeReleasedFact = {
    runId,
    attemptId,
    worktreePath,
    branchName,
    headSha,
    patchPath: patch === NONE ? null : patch,
    releasedAtIso,
  };
  return factIsValid(fact) ? fact : null;
}

/** Why a parked run's released worktree could not be recreated for a resume or a fix round. */
export type WorktreeRecreateRefusalReason =
  | 'not-configured'
  | 'record-malformed'
  | 'store-unreadable'
  | 'timeout'
  | 'ref-missing'
  | 'head-mismatch'
  | 'patch-apply-failed'
  | 'install-failed'
  | 'recreate-failed'
  | 'recreate-intent-unfinished'
  /** A release of this worktree was begun and has not ended: the next clean-up sweep settles it. */
  | 'release-unfinished'
  /** A lane folder with a repository of its own is not what the record names, or cannot be made again: the reason. */
  | `lane-repository:${string}`;

/** The version tag of the `worktree-recreate/v1` journal detail (the intent and the completion). */
export const WORKTREE_RECREATE_DETAIL_VERSION = 'worktree-recreate/v1';
/** The detail tag prefix of every recreate record version. */
const WORKTREE_RECREATE_DETAIL_PREFIX = 'worktree-recreate/';
/** The tag of a finish claim detail, whatever its version, and the version written here. */
const FINISH_DETAIL_TAG = 'worktree-recreate-finish';
export const WORKTREE_RECREATE_FINISH_DETAIL_VERSION = `${FINISH_DETAIL_TAG}/v1`;
/** How old an intent must be before another resume may finish it, and the spacing between finish claims. */
export const WORKTREE_RECREATE_FINISH_MIN_AGE_MINUTES = 60;
export const WORKTREE_RECREATE_FINISH_MIN_AGE_MS = WORKTREE_RECREATE_FINISH_MIN_AGE_MINUTES * 60_000;
/** How many finishing passes one intent may take. */
export const WORKTREE_RECREATE_FINISH_MAX_TRIES = 3;
/** The highest numbered sibling a park or release patch may take (`<worktree>.<attempt>.<n>.park.patch`). */
export const PARK_RELEASE_MAX_PATCH_SIBLINGS = 8;
/** The most journal entries one read takes into account. */
export const WORKTREE_RECREATE_MAX_ENTRIES = 4096;
const JOURNAL_SNAPSHOT_MAX_NODES = 2_000_000;

export type WorktreeRecreatePhase = 'intent' | 'completed';

/** A parsed `worktree-recreate/v1` detail: the identity of the release fact it consumed, and its phase. */
export interface WorktreeRecreateRecord {
  readonly phase: WorktreeRecreatePhase;
  readonly runId: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly headSha: string;
  readonly releasedAtIso: string;
}

/**
 * The `worktree-recreate/v1` detail of an intent or a completion for `fact`.
 * `null` when the fact is invalid, so a recreate is never journalled against a
 * malformed fact.
 */
export function formatWorktreeRecreateDetail(phase: WorktreeRecreatePhase, fact: WorktreeReleasedFact): string | null {
  if (!factIsValid(fact)) {
    return null;
  }
  const fields: readonly (readonly [string, string])[] = [
    ['phase', phase],
    ['runId', fact.runId],
    ['attemptId', fact.attemptId],
    ['worktreePath', fact.worktreePath],
    ['headSha', fact.headSha],
    ['releasedAt', fact.releasedAtIso],
  ];
  return WORKTREE_RECREATE_DETAIL_VERSION + ' ' + fields.map(([k, v]) => k + '=' + encodeURIComponent(v)).join(' ');
}

const RECREATE_KEYS = ['phase', 'runId', 'attemptId', 'worktreePath', 'headSha', 'releasedAt'] as const;
const FINISH_KEYS = ['try', 'runId', 'attemptId', 'worktreePath', 'headSha', 'releasedAt'] as const;

/** The claim that one finishing pass tries to append for an open recreate intent. */
export interface WorktreeRecreateFinishRecord {
  readonly tryNumber: number;
  readonly runId: string;
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly headSha: string;
  readonly releasedAtIso: string;
}

/** The `worktree-recreate-finish/v1` detail of claim `tryNumber` for `fact`, or null when either is invalid. */
export function formatWorktreeRecreateFinishDetail(tryNumber: number, fact: WorktreeReleasedFact): string | null {
  if (!boundedInteger(tryNumber, 1, WORKTREE_RECREATE_FINISH_MAX_TRIES) || !factIsValid(fact)) {
    return null;
  }
  const fields: readonly (readonly [string, string])[] = [
    ['try', String(tryNumber)],
    ['runId', fact.runId],
    ['attemptId', fact.attemptId],
    ['worktreePath', fact.worktreePath],
    ['headSha', fact.headSha],
    ['releasedAt', fact.releasedAtIso],
  ];
  return WORKTREE_RECREATE_FINISH_DETAIL_VERSION + ' ' + fields.map(([k, v]) => k + '=' + encodeURIComponent(v)).join(' ');
}

/** Decode the fixed key=value fields of a journal detail, or null when the shape or an escape is corrupt. */
function parseDetailFields(raw: unknown, version: string, keys: readonly string[]): string[] | null {
  if (typeof raw !== 'string' || raw.length > 20_000) {
    return null;
  }
  const parts = raw.split(' ');
  if (parts.length !== keys.length + 1 || parts[0] !== version) {
    return null;
  }
  const values: string[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const part = parts[index + 1] ?? '';
    const prefix = keys[index] + '=';
    if (!part.startsWith(prefix)) {
      return null;
    }
    try {
      values.push(decodeURIComponent(part.slice(prefix.length)));
    } catch {
      return null;
    }
  }
  return values;
}

/** The identity fields shared by a recreate intent, its completion and a finish claim. */
function validIdentity(runId: string, attemptId: string, worktreePath: string, headSha: string, releasedAtIso: string): boolean {
  return (
    SAFE_ID.test(runId) &&
    SAFE_ID.test(attemptId) &&
    safeText(worktreePath, 4096) &&
    worktreePath.startsWith('/') &&
    HEX_SHA.test(headSha) &&
    isZonedInstant(releasedAtIso)
  );
}

/** A `worktree-recreate/v1` detail read back; anything else, or any invalid field, is `null`. */
export function parseWorktreeRecreateDetail(raw: unknown): WorktreeRecreateRecord | null {
  const values = parseDetailFields(raw, WORKTREE_RECREATE_DETAIL_VERSION, RECREATE_KEYS);
  if (values === null) {
    return null;
  }
  const [phase, runId, attemptId, worktreePath, headSha, releasedAtIso] = values as [
    string, string, string, string, string, string,
  ];
  if ((phase !== 'intent' && phase !== 'completed') || !validIdentity(runId, attemptId, worktreePath, headSha, releasedAtIso)) {
    return null;
  }
  return { phase, runId, attemptId, worktreePath, headSha, releasedAtIso };
}

/** A `worktree-recreate-finish/v1` detail read back; anything else, or any invalid field, is `null`. */
export function parseWorktreeRecreateFinishDetail(raw: unknown): WorktreeRecreateFinishRecord | null {
  const values = parseDetailFields(raw, WORKTREE_RECREATE_FINISH_DETAIL_VERSION, FINISH_KEYS);
  if (values === null) {
    return null;
  }
  const [rawTry, runId, attemptId, worktreePath, headSha, releasedAtIso] = values as [
    string, string, string, string, string, string,
  ];
  const tryNumber = Number(rawTry);
  if (
    !boundedInteger(tryNumber, 1, WORKTREE_RECREATE_FINISH_MAX_TRIES) ||
    String(tryNumber) !== rawTry ||
    !validIdentity(runId, attemptId, worktreePath, headSha, releasedAtIso)
  ) {
    return null;
  }
  return { tryNumber, runId, attemptId, worktreePath, headSha, releasedAtIso };
}

export type WorktreeReleasedFactIdentity = Pick<WorktreeReleasedFact, 'runId' | 'attemptId' | 'worktreePath' | 'headSha' | 'releasedAtIso'>;

/** Whether a recreate record or finish claim names the release fact `fact` (its identity, not its branch or patch). */
export function worktreeRecreateNamesFact(record: Omit<WorktreeRecreateRecord, 'phase'>, fact: WorktreeReleasedFactIdentity): boolean {
  return (
    record.runId === fact.runId &&
    record.attemptId === fact.attemptId &&
    record.worktreePath === fact.worktreePath &&
    record.headSha === fact.headSha &&
    record.releasedAtIso === fact.releasedAtIso
  );
}

export type LatestWorktreeReleasedFact =
  | { readonly kind: 'none' }
  | { readonly kind: 'found'; readonly fact: WorktreeReleasedFact }
  | { readonly kind: 'refused'; readonly reason: 'record-malformed' };

type JournalDetail =
  | { readonly kind: 'skip' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'detail'; readonly detail: string };

/**
 * One journal entry's detail, for a collect entry with one of `statuses`. A
 * non-record entry, or one whose `action` or `status` is not a string, is
 * malformed; a different action or status, or a `detail` that is not a string
 * (including `null`), is skipped.
 */
function collectDetailOf(entry: unknown, statuses: readonly string[]): JournalDetail {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { kind: 'malformed' };
  }
  const record = entry as Record<string, unknown>;
  if (typeof record['action'] !== 'string' || typeof record['status'] !== 'string') {
    return { kind: 'malformed' };
  }
  if (record['action'] !== 'collect' || !statuses.includes(record['status'])) {
    return { kind: 'skip' };
  }
  const detail = record['detail'];
  return typeof detail === 'string' ? { kind: 'detail', detail } : { kind: 'skip' };
}

/** The journal entries read ONCE through `snapshotPlainData`: a dense plain array of at most 4096 entries, or null. */
export function snapshotWorktreeJournal(entries: unknown, isProxy: IsProxy): readonly unknown[] | null {
  const snap = snapshotPlainData(entries, isProxy, {
    maxArrayLength: WORKTREE_RECREATE_MAX_ENTRIES,
    maxNodes: JOURNAL_SNAPSHOT_MAX_NODES,
  });
  return snap.ok && Array.isArray(snap.value) ? (snap.value as readonly unknown[]) : null;
}

/**
 * The newest `worktree-released/v1` fact of `runId` (by `releasedAtIso`, a
 * later entry winning a tie). Refused `record-malformed` for a non-array or
 * unreadable entries list, a non-record entry, a non-string `action` or
 * `status`, a non-string `runId`, or a corrupt `worktree-released/v1` detail.
 * A fact that already has a `worktree-recreate/v1` intent (finished or not) is `none`. The
 * recreate use case reads `latestWorktreeReleasedFactOf` instead, so it can tell an unfinished
 * intent (a refusal) from no release at all.
 */
export function findLatestWorktreeReleasedFact(entries: unknown, runId: unknown, isProxy: IsProxy): LatestWorktreeReleasedFact {
  const items = snapshotWorktreeJournal(entries, isProxy);
  if (items === null) {
    return { kind: 'refused', reason: 'record-malformed' };
  }
  const latest = latestWorktreeReleasedFactOf(items, runId);
  if (latest.kind !== 'found') {
    return latest;
  }
  const state = worktreeRecreateStateOfItems(items, latest.fact);
  if (state === 'refused') {
    return { kind: 'refused', reason: 'record-malformed' };
  }
  // A fact with a recreate intent (finished or not) is never offered again.
  return state === 'none' ? latest : { kind: 'none' };
}

/** `findLatestWorktreeReleasedFact` over entries already read once as a plain array (no length cap here). */
export function latestWorktreeReleasedFactOf(items: readonly unknown[], runId: unknown): LatestWorktreeReleasedFact {
  const refused = { kind: 'refused', reason: 'record-malformed' } as const;
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) {
    return refused;
  }
  const released = WORKTREE_RELEASED_DETAIL_VERSION + ' ';
  let latest: WorktreeReleasedFact | null = null;
  for (const entry of items) {
    const read = collectDetailOf(entry, ['completed']);
    if (read.kind === 'malformed') {
      return refused;
    }
    if (read.kind === 'skip' || !read.detail.startsWith(released)) {
      continue;
    }
    const fact = parseWorktreeReleasedDetail(read.detail);
    if (fact === null) {
      return refused;
    }
    if (fact.runId === runId && (latest === null || Date.parse(fact.releasedAtIso) >= Date.parse(latest.releasedAtIso))) {
      latest = fact;
    }
  }
  return latest === null ? { kind: 'none' } : { kind: 'found', fact: latest };
}

/**
 * The newest release of `runId` that was begun and neither recorded nor undone, or null. While there is one, the
 * worktree may stand without its uncommitted edits (they are in the saved patch and the archive), or be gone with no
 * fact, so nothing may be run on it. `refused` for a malformed entry or a corrupt detail.
 */
export function unfinishedWorktreeReleaseOf(items: readonly unknown[], runId: string): WorktreeReleasedFact | null | 'refused' {
  const begun = new Map<string, WorktreeReleasedFact>();
  const ended = new Set<string>();
  for (const entry of items) {
    const read = collectDetailOf(entry, ['completed']);
    if (read.kind === 'malformed') {
      return 'refused';
    }
    if (read.kind === 'skip') {
      continue;
    }
    // The fields after the tag are the release's identity: the three entries of one release share them exactly.
    const cut = read.detail.indexOf(' ');
    const version = read.detail.slice(0, cut);
    const identity = read.detail.slice(cut + 1);
    if (version === WORKTREE_RELEASED_DETAIL_VERSION || version === WORKTREE_RELEASE_UNDONE_VERSION) {
      ended.add(identity);
    } else if (version === WORKTREE_RELEASE_INTENT_VERSION) {
      const fact = parseWorktreeReleasedDetail(read.detail, WORKTREE_RELEASE_INTENT_VERSION);
      if (fact === null) {
        return 'refused';
      }
      if (fact.runId === runId) {
        begun.set(identity, fact);
      }
    }
  }
  const open = [...begun].filter(([identity]) => !ended.has(identity)).map(([, fact]) => fact);
  open.sort((a, b) => Date.parse(a.releasedAtIso) - Date.parse(b.releasedAtIso));
  return open[open.length - 1] ?? null;
}

export type WorktreeRecreateState = 'none' | 'intent' | 'completed' | 'refused';

/** The identity of the release fact a recreate record names. */
function recreateRecordKey(record: WorktreeRecreateRecord): string {
  return [record.runId, record.attemptId, record.worktreePath, record.headSha, record.releasedAtIso].join('\u0000');
}

interface RecreateDetailEntry {
  readonly record: WorktreeRecreateRecord;
  readonly entryId: unknown;
  readonly recordedAtIso: unknown;
}

/** One completed `collect` entry read for recreate state: skip, malformed, or its string detail. */
type RecreateEntryRead =
  | { readonly kind: 'skip' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'detail'; readonly detail: string; readonly isCompletionId: boolean };

/**
 * One entry's recreate reading. A non-record entry, or one whose `action` or
 * `status` is not a string, is malformed; a different action or status is
 * skipped. A non-string, non-null `detail` is malformed (the real producer
 * writes `detail: string | null`, or omits it on legacy entries). A recreate
 * completion id always pairs with a `worktree-recreate/` detail; without one,
 * or with a corrupt one, the entry is malformed. Any other completed entry is
 * skipped, whatever its `detail`.
 */
function recreateEntryRead(entry: unknown): RecreateEntryRead {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { kind: 'malformed' };
  }
  const record = entry as Record<string, unknown>;
  if (typeof record['action'] !== 'string' || typeof record['status'] !== 'string') {
    return { kind: 'malformed' };
  }
  if (record['action'] !== 'collect' || record['status'] !== 'completed') {
    return { kind: 'skip' };
  }
  const detail = record['detail'];
  if (detail !== undefined && detail !== null && typeof detail !== 'string') {
    return { kind: 'malformed' };
  }
  const id = record['id'];
  const isCompletionId = typeof id === 'string' && id.includes(':collect:worktree-recreate:completed:');
  if (typeof detail !== 'string' || !detail.startsWith(WORKTREE_RECREATE_DETAIL_PREFIX)) {
    return isCompletionId ? { kind: 'malformed' } : { kind: 'skip' };
  }
  return { kind: 'detail', detail, isCompletionId };
}

/** The `worktree-recreate/v1` entries of `items` for `runId` (null: of every run), or null when an entry or detail is corrupt. */
function recreateDetailEntriesOf(items: readonly unknown[], runId: string | null): readonly RecreateDetailEntry[] | null {
  const entries: RecreateDetailEntry[] = [];
  for (const entry of items) {
    const read = recreateEntryRead(entry);
    if (read.kind === 'malformed') {
      return null;
    }
    if (read.kind === 'skip') {
      continue;
    }
    const record = parseWorktreeRecreateDetail(read.detail);
    if (record === null || (read.isCompletionId && record.phase !== 'completed')) {
      return null;
    }
    if (runId === null || record.runId === runId) {
      const fields = entry as Record<string, unknown>;
      entries.push({ record, entryId: fields['id'], recordedAtIso: fields['recordedAtIso'] });
    }
  }
  return entries;
}

/**
 * The `worktree-recreate/v1` records of `items` (already a plain array) for `runId`, or null when
 * an entry is malformed or a recreate detail is corrupt.
 */
function recreateRecordsOf(items: readonly unknown[], runId: string): readonly WorktreeRecreateRecord[] | null {
  const entries = recreateDetailEntriesOf(items, runId);
  return entries === null ? null : entries.map((entry) => entry.record);
}

/** One open recreate intent, with its journal entry id and time; `none`, or `refused`. */
export interface WorktreeRecreateIntentEntry {
  readonly record: WorktreeRecreateRecord;
  readonly entryId: string;
  readonly recordedAtIso: string;
}

export type OpenWorktreeRecreateIntentRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'found'; readonly intent: WorktreeRecreateIntentEntry }
  | { readonly kind: 'refused'; readonly reason: 'record-malformed' | 'two-open' | 'unreadable-time' };

/**
 * The one open recreate intent of `runId`, or `none`, or `refused` for two open intents, a missing entry id
 * or an unreadable entry time. A corrupt entry or recreate detail keeps the answer `record-malformed`.
 */
export function openWorktreeRecreateIntentOf(items: readonly unknown[], runId: string): OpenWorktreeRecreateIntentRead {
  const entries = recreateDetailEntriesOf(items, runId);
  if (entries === null) {
    return { kind: 'refused', reason: 'record-malformed' };
  }
  const completed = new Set(entries.filter((e) => e.record.phase === 'completed').map((e) => recreateRecordKey(e.record)));
  const open = entries.filter((e) => e.record.phase === 'intent' && !completed.has(recreateRecordKey(e.record)));
  if (open.length === 0) {
    return { kind: 'none' };
  }
  if (open.length > 1) {
    return { kind: 'refused', reason: 'two-open' };
  }
  const only = open[0]!;
  if (typeof only.entryId !== 'string' || only.entryId === '') {
    return { kind: 'refused', reason: 'record-malformed' };
  }
  if (!isZonedInstant(only.recordedAtIso)) {
    return { kind: 'refused', reason: 'unreadable-time' };
  }
  return { kind: 'found', intent: { record: only.record, entryId: only.entryId, recordedAtIso: only.recordedAtIso } };
}

/** One finish claim of an intent, in try order. */
export interface WorktreeRecreateFinishClaim {
  readonly tryNumber: number;
  readonly entryId: string;
  readonly recordedAtIso: string;
}

export type WorktreeRecreateFinishClaimsRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'found'; readonly claims: readonly WorktreeRecreateFinishClaim[] }
  | { readonly kind: 'refused'; readonly reason: 'record-malformed' | 'unreadable-time' };

type FinishClaimDecision =
  | { readonly kind: 'count'; readonly claim: WorktreeRecreateFinishClaim }
  | { readonly kind: 'skip' }
  | { readonly kind: 'refused'; readonly reason: 'record-malformed' | 'unreadable-time' };

const FINISH_ID_PART = ':finish:';
const SKIP_ENTRY = { kind: 'skip' } as const;
const DAMAGED_CLAIM = { kind: 'refused', reason: 'record-malformed' } as const;

/** Whether an entry presents itself as a finish claim: by the tag of its detail, or by an id under `intentId`. */
function looksLikeFinishClaim(fields: Record<string, unknown>, intentId: string): boolean {
  const { id, detail } = fields;
  return (
    (typeof detail === 'string' && detail.startsWith(FINISH_DETAIL_TAG)) ||
    (typeof id === 'string' && id.startsWith(intentId + FINISH_ID_PART))
  );
}

/**
 * The one decision about a journal entry. Counted: a claim of `intent`, whole and as a finishing pass writes it.
 * Skipped: an entry that is no finish claim, or a whole claim of another recreate, whose intent is in `recreates`
 * under the id the claim names. Anything else is refused, never skipped: a try that is not counted would be repeated.
 */
function decideFinishClaim(
  entry: unknown,
  intent: WorktreeRecreateIntentEntry,
  recreates: readonly RecreateDetailEntry[],
): FinishClaimDecision {
  if (collectDetailOf(entry, ['completed']).kind === 'malformed') {
    return DAMAGED_CLAIM;
  }
  if (!looksLikeFinishClaim(entry as Record<string, unknown>, intent.entryId)) {
    return SKIP_ENTRY;
  }
  const read = readActionJournalEntryRecord(entry);
  const claim = read.ok ? parseWorktreeRecreateFinishDetail(read.record.detail) : null;
  if (!read.ok || claim === null) {
    return DAMAGED_CLAIM;
  }
  const { id, action, status, attemptId, recordedAtIso } = read.record;
  const suffix = FINISH_ID_PART + String(claim.tryNumber);
  if (action !== 'collect' || status !== 'completed' || attemptId !== claim.attemptId || !id.endsWith(suffix)) {
    return DAMAGED_CLAIM;
  }
  const intentId = id.slice(0, -suffix.length);
  if (intentId !== intent.entryId) {
    const ofAnother =
      !worktreeRecreateNamesFact(claim, intent.record) &&
      recreates.some((other) => other.record.phase === 'intent' && other.entryId === intentId && worktreeRecreateNamesFact(claim, other.record));
    return ofAnother ? SKIP_ENTRY : DAMAGED_CLAIM;
  }
  if (!worktreeRecreateNamesFact(claim, intent.record)) {
    return DAMAGED_CLAIM;
  }
  return isZonedInstant(recordedAtIso)
    ? { kind: 'count', claim: { tryNumber: claim.tryNumber, entryId: id, recordedAtIso } }
    : { kind: 'refused', reason: 'unreadable-time' };
}

/** Whether sorted claims are tries 1, 2, 3 without a gap or a repeat, each at least the minimum age after the one before. */
function claimsFollowEachOther(claims: readonly WorktreeRecreateFinishClaim[], intent: WorktreeRecreateIntentEntry): boolean {
  return claims.every((claim, index) => {
    const previousIso = claims[index - 1]?.recordedAtIso ?? intent.recordedAtIso;
    return claim.tryNumber === index + 1 && Date.parse(claim.recordedAtIso) - Date.parse(previousIso) >= WORKTREE_RECREATE_FINISH_MIN_AGE_MS;
  });
}

/**
 * The `worktree-recreate-finish/v1` claims of one intent, in try order. Refused when `decideFinishClaim` refuses an
 * entry, or when the claims together are not a sequence that finishing passes can have written.
 */
export function worktreeRecreateFinishClaimsOf(
  items: readonly unknown[],
  intent: WorktreeRecreateIntentEntry,
): WorktreeRecreateFinishClaimsRead {
  const recreates = recreateDetailEntriesOf(items, null);
  if (recreates === null) {
    return DAMAGED_CLAIM;
  }
  const claims: WorktreeRecreateFinishClaim[] = [];
  for (const entry of items) {
    const decision = decideFinishClaim(entry, intent, recreates);
    if (decision.kind === 'refused') {
      return decision;
    }
    if (decision.kind === 'count') {
      claims.push(decision.claim);
    }
  }
  claims.sort((a, b) => a.tryNumber - b.tryNumber);
  if (!claimsFollowEachOther(claims, intent)) {
    return DAMAGED_CLAIM;
  }
  return claims.length === 0 ? { kind: 'none' } : { kind: 'found', claims };
}

/**
 * Whether `fact` has a recreate intent and/or completion among `items`. A completion means the fact
 * was consumed; an intent without a completion means an earlier recreate started and did not
 * finish. A corrupt `worktree-recreate/v1` detail is `refused`.
 */
export function worktreeRecreateStateOfItems(items: readonly unknown[], fact: WorktreeReleasedFact): WorktreeRecreateState {
  const records = recreateRecordsOf(items, fact.runId);
  if (records === null) {
    return 'refused';
  }
  let intent = false;
  for (const record of records) {
    if (!worktreeRecreateNamesFact(record, fact)) {
      continue;
    }
    if (record.phase === 'completed') {
      return 'completed';
    }
    intent = true;
  }
  return intent ? 'intent' : 'none';
}

/**
 * Whether ANY recreate intent of `runId` lacks a completion, whichever release fact it names: an
 * earlier recreate that started and did not finish may have left saved edits that a newer release
 * fact (possibly with no patch) would silently drop. `refused` for a corrupt recreate detail or a
 * malformed entry.
 */
export function unfinishedWorktreeRecreateOf(items: readonly unknown[], runId: string): boolean | 'refused' {
  const records = recreateRecordsOf(items, runId);
  if (records === null) {
    return 'refused';
  }
  const completed = new Set(records.filter((r) => r.phase === 'completed').map(recreateRecordKey));
  return records.some((r) => r.phase === 'intent' && !completed.has(recreateRecordKey(r)));
}

/** `worktreeRecreateStateOfItems` over untrusted entries, read ONCE through `snapshotPlainData`. */
export function worktreeRecreateStateOf(entries: unknown, fact: WorktreeReleasedFact, isProxy: IsProxy): WorktreeRecreateState {
  const items = snapshotWorktreeJournal(entries, isProxy);
  return items === null ? 'refused' : worktreeRecreateStateOfItems(items, fact);
}
