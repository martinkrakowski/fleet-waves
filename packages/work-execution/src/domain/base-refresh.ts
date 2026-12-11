/**
 * BASE1a: whether a lane branch may be refreshed from `origin/main` (its own commits replayed onto the fetched
 * main tip, never a merge, rebase or force-push) without consuming a fix round.
 * Pure: no I/O, no clock, never throws. Every refusal is a typed result.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataSnapshot } from '@fleet/shared';
import { isOwnedPath, parkClassOf } from './park-class.js';
import { readPlainRecordWithOptionalKeys } from './plain-record-reads.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { LANE_RUN_ID_PATTERN, LANE_RUN_MAX_ROUND } from './lane-run-records.js';
import { isPlainRecordObject } from './record-schema-version.js';

export const BASE_REFRESH_REASON_CODE = 'base-refreshed-from-main' as const;
export const BASE_REFRESH_HISTORY_MAX = 256;
export const BASE_REFRESH_PATHS_MAX = 256;

export type BaseRefreshTrigger = 'gate-failed' | 'resume';

export type BaseRefreshRefusalReason =
  | 'malformed-input'
  | 'hostile-input'
  | 'missing-base-sha'
  | 'main-not-moved'
  | 'missing-owned-paths'
  | 'failing-files-truncated'
  | 'no-failing-files'
  | 'failing-file-owned'
  | 'park-class-not-eligible'
  | 'history-too-long'
  | 'already-refreshed-this-round';

export type BaseRefreshDecision =
  | {
      readonly kind: 'refresh';
      readonly strategy: 'redispatch-from-main';
      readonly fromBaseSha: string;
      readonly toMainSha: string;
      readonly journalReasonCode: typeof BASE_REFRESH_REASON_CODE;
      readonly consumeFixRound: false;
    }
  | { readonly kind: 'no-refresh'; readonly reason: BaseRefreshRefusalReason };

const REQUIRED_KEYS: readonly string[] = ['trigger', 'runId', 'round', 'history'];
const OPTIONAL_KEYS: readonly string[] = [
  'runBaseSha',
  'currentMainSha',
  'failingFiles',
  'failingFilesTruncated',
  'ownedPaths',
  'parked',
];
const PARK_REQUIRED_KEYS: readonly string[] = ['reason', 'qualifier', 'parkedFrom', 'questionId'];
const PARK_OPTIONAL_KEYS: readonly string[] = ['findings', 'class'];
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const HOSTILE_SNAPSHOT_REASONS: ReadonlySet<string> = new Set([
  'proxy',
  'accessor',
  'hostile',
  'detector-threw',
  'sparse-array',
  'symbol-key',
  'not-enumerable',
  'not-plain',
  'too-many-keys',
  'too-many-items',
  'too-many-nodes',
  'too-deep',
  'too-long',
  'cycle',
]);

type PathList =
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'too-long' };

function refuse(reason: BaseRefreshRefusalReason): BaseRefreshDecision {
  return { kind: 'no-refresh', reason };
}

function refuseSnapshot(snap: Extract<PlainDataSnapshot, { ok: false }>): BaseRefreshDecision {
  if (snap.path === null && (snap.reason === 'unsupported-type' || snap.reason === 'not-plain')) {
    return refuse('malformed-input');
  }
  return refuse(HOSTILE_SNAPSHOT_REASONS.has(snap.reason) ? 'hostile-input' : 'malformed-input');
}

function refuseRecord(value: unknown): BaseRefreshDecision {
  if (!isPlainRecordObject(value)) {
    return refuse('malformed-input');
  }
  const allowed = [...REQUIRED_KEYS, ...OPTIONAL_KEYS];
  return refuse(Object.keys(value).some((key) => !allowed.includes(key)) ? 'hostile-input' : 'malformed-input');
}

function isRound(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= LANE_RUN_MAX_ROUND;
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

const PATH_PATTERN = /^[^/\\\p{Cc}][^\\\p{Cc}]*$/u;

/**
 * A failing file or owned path is comparable only as a normal repo-relative
 * path. A leading `./` is stripped (the gate and the work order may each spell
 * the same file differently); anything else that is not repo-relative — a
 * leading slash, a backslash, or an empty, `.`, `..` or empty segment — is
 * rejected rather than compared, so an owned failure can never read as
 * outside-owned.
 */
function normalizePathElement(item: string): string | null {
  let path = item;
  while (path.startsWith('./')) {
    path = path.slice(2);
  }
  if (path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  if (path.length === 0 || !PATH_PATTERN.test(path)) {
    return null;
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return path;
}

function readPathList(value: unknown): PathList {
  if (!Array.isArray(value)) {
    return { kind: 'invalid' };
  }
  const items: readonly unknown[] = value;
  if (items.length > BASE_REFRESH_PATHS_MAX) {
    return { kind: 'too-long' };
  }
  if (items.length === 0 || items.some((item) => typeof item !== 'string' || item.length === 0)) {
    return { kind: 'invalid' };
  }
  const paths: string[] = [];
  for (const item of items as readonly string[]) {
    const normalized = normalizePathElement(item);
    if (normalized === null) {
      return { kind: 'invalid' };
    }
    paths.push(normalized);
  }
  return { kind: 'paths', paths };
}

function gateFailedRefusal(record: Record<string, unknown>): BaseRefreshRefusalReason | null {
  const owned = readPathList(record.ownedPaths);
  if (owned.kind === 'too-long') {
    return 'malformed-input';
  }
  if (owned.kind === 'invalid') {
    return 'missing-owned-paths';
  }
  const truncated = record.failingFilesTruncated;
  if (truncated === true) {
    return 'failing-files-truncated';
  }
  if (truncated !== undefined && truncated !== false) {
    return 'malformed-input';
  }
  const failing = readPathList(record.failingFiles);
  if (failing.kind === 'too-long') {
    return 'malformed-input';
  }
  if (failing.kind === 'invalid') {
    return 'no-failing-files';
  }
  return failing.paths.some((file) => isOwnedPath(file, owned.paths)) ? 'failing-file-owned' : null;
}

function isResumableGateParkRecord(parkedValue: unknown): boolean {
  const parked = readPlainRecordWithOptionalKeys(parkedValue, PARK_REQUIRED_KEYS, PARK_OPTIONAL_KEYS);
  if (parked === null) {
    return false;
  }
  return parked.reason === 'blocker-after-round-2'
    && parked.parkedFrom === 'gating'
    && parkClassOf(parked) === 'gate-outside-owned';
}

function hasBaseRefreshInRound(entries: readonly unknown[], runId: string, round: number): boolean {
  return entries.some((entry) => {
    if (!isPlainRecordObject(entry) || entry.kind !== 'result' || entry.reasonCode !== BASE_REFRESH_REASON_CODE) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed !== null && 'round' in parsed && parsed.runId === runId && parsed.round === round;
  });
}

export function decideBaseRefresh(input: unknown, isProxy: IsProxy): BaseRefreshDecision {
  if (typeof isProxy !== 'function') {
    return refuse('hostile-input');
  }
  const snap = snapshotPlainData(input, isProxy);
  if (!snap.ok) {
    return refuseSnapshot(snap);
  }
  const record = readPlainRecordWithOptionalKeys(snap.value, REQUIRED_KEYS, OPTIONAL_KEYS);
  if (record === null) {
    return refuseRecord(snap.value);
  }
  const { trigger, runId, round, runBaseSha, currentMainSha, history } = record;
  if (trigger !== 'gate-failed' && trigger !== 'resume') {
    return refuse('malformed-input');
  }
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || !isRound(round)) {
    return refuse('malformed-input');
  }
  if (!Array.isArray(history)) {
    return refuse('malformed-input');
  }
  const entries: readonly unknown[] = history;
  if (entries.length > BASE_REFRESH_HISTORY_MAX) {
    return refuse('history-too-long');
  }
  if (!isSha(runBaseSha) || !isSha(currentMainSha)) {
    return refuse('missing-base-sha');
  }
  if (runBaseSha === currentMainSha) {
    return refuse('main-not-moved');
  }
  if (trigger === 'gate-failed') {
    const reason = gateFailedRefusal(record);
    if (reason !== null) {
      return refuse(reason);
    }
  } else if (!isResumableGateParkRecord(record.parked)) {
    return refuse('park-class-not-eligible');
  }
  if (hasBaseRefreshInRound(entries, runId, round)) {
    return refuse('already-refreshed-this-round');
  }
  return {
    kind: 'refresh',
    strategy: 'redispatch-from-main',
    fromBaseSha: runBaseSha,
    toMainSha: currentMainSha,
    journalReasonCode: BASE_REFRESH_REASON_CODE,
    consumeFixRound: false,
  };
}
