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

/** The grace a parked worktree is kept when the caller names none. */
export const PARK_RELEASE_DEFAULT_GRACE_MINUTES = 30;
export const PARK_RELEASE_MIN_GRACE_MINUTES = 1;
/** Seven days. */
export const PARK_RELEASE_MAX_GRACE_MINUTES = 10_080;
/** The most worktrees one sweep releases when the caller names no cap. */
export const PARK_RELEASE_DEFAULT_MAX_RELEASES = 8;
export const PARK_RELEASE_MAX_MAX_RELEASES = 256;

/** The version tag of the `worktree-released` journal detail. */
export const WORKTREE_RELEASED_DETAIL_VERSION = 'worktree-released/v1';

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
  | 'reset-failed'
  | 'state-changed'
  | 'remove-refused'
  | 'remove-unknown'
  | 'journal-failed';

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
    }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const CONFIG_KEYS: ReadonlySet<string> = new Set(['dryRun', 'graceMinutes', 'nowIso', 'maxReleases']);
const INVALID = { ok: false, reason: 'invalid-input' } as const;

/** True for a zoned ISO-8601 instant that parses. Never throws. */
function isZonedInstant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 40 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Read a release request once. `dryRun` is required and boolean; `graceMinutes`
 * (default 30, whole minutes 1 to 10080), `nowIso` (zoned instant) and
 * `maxReleases` (1 to 256, default 8) are optional; any other key, a Proxy, an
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
  return { ok: true, graceMinutes, nowIso, dryRun: record['dryRun'], maxReleases };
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
export function formatWorktreeReleasedDetail(fact: WorktreeReleasedFact): string | null {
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
  return WORKTREE_RELEASED_DETAIL_VERSION + ' ' + fields.map(([k, v]) => k + '=' + encodeURIComponent(v)).join(' ');
}

const DETAIL_KEYS = ['runId', 'attemptId', 'worktreePath', 'branchName', 'headSha', 'patchPath', 'releasedAt'] as const;

/**
 * Read a journal detail back. Anything that is not exactly the current
 * version, with every field present once, in order and valid, is `null`: an
 * unreadable fact is never guessed.
 */
export function parseWorktreeReleasedDetail(raw: unknown): WorktreeReleasedFact | null {
  if (typeof raw !== 'string' || raw.length > 20_000) {
    return null;
  }
  const parts = raw.split(' ');
  if (parts.length !== DETAIL_KEYS.length + 1 || parts[0] !== WORKTREE_RELEASED_DETAIL_VERSION) {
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
