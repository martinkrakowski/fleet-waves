/**
 * The input reading of AdoptLandingUseCase: the request and every port answer
 * are copied once through the bounded plain-data snapshot (the injected
 * `isProxy` is asked before any reflection), then read by exact key set. A
 * value that does not read cleanly is `null`, which the use case maps to an
 * unknown fact; nothing here throws and no input is echoed.
 */
import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import {
  LAND_ADOPTION_MAX_LABELS,
  LAND_ADOPTION_MAX_OWNER_OK,
  LAND_ADOPTION_MAX_PATHS,
  LAND_OWNER_OK_FLAGS,
  readLandAdoption,
  type LandAdoptionRecord,
  type LandOwnerOk,
  type LandOwnerOkFlag,
  type LandTier,
} from '../../domain/land-adoption.js';
import { isCalendarDateTime, readBoundedDenseArray, readExactPlainRecord } from '../../domain/plain-record-reads.js';
import { ADOPT_LANDING_MODES, type AdoptLandingMode } from '../ports/in/AdoptLandingPort.in-port.js';
import type { LandAdoptionWriteRefusalReason } from '../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { LandCarryState } from '../ports/out/LandCarryVerdictPort.out-port.js';

const MAX_TEXT = 256;
const MAX_PATH_CHARS = 4096;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const SHA_40 = /^[0-9a-f]{40}$/;
const CARRY_STATES: readonly LandCarryState[] = ['reviewed-head', 'carried', 'not-carryable', 'unknown'];
const SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: LAND_ADOPTION_MAX_PATHS,
  maxNodes: LAND_ADOPTION_MAX_PATHS + 1_000,
  maxStringLength: MAX_PATH_CHARS,
});

const REQUEST_KEYS = ['repositoryDigest', 'pullRequest', 'mode', 'tier', 'ownerOk', 'adopter', 'nowIso', 'deadlineIso'];
const OWNER_OK_KEYS = ['flag', 'reference', 'dateIso'];

export interface ParsedAdoptLandingRequest {
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  readonly mode: AdoptLandingMode;
  readonly tier: LandTier;
  readonly ownerOk: readonly LandOwnerOk[];
  readonly ownerOkFlags: readonly LandOwnerOkFlag[];
  readonly adopter: string;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly deadlineIso: string;
  readonly deadlineMs: number;
}

function plain(raw: unknown, isProxy: IsProxy): unknown {
  const snapshot = snapshotPlainData(raw, isProxy, SNAPSHOT_LIMITS);
  return snapshot.ok ? snapshot.value : null;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}

/** The domain's own rule for stored times: `Z` form, a real calendar time. */
function isZIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) && isCalendarDateTime(value);
}

function strings(value: unknown, cap: number, maxChars: number): readonly string[] | null {
  const read = readBoundedDenseArray(value, cap);
  if (read === null) return null;
  for (const entry of read.array) {
    if (typeof entry !== 'string' || entry.length > maxChars) return null;
  }
  return read.array as readonly string[];
}

function ownerOkList(value: unknown): readonly LandOwnerOk[] | null {
  const read = readBoundedDenseArray(value, LAND_ADOPTION_MAX_OWNER_OK);
  if (read === null) return null;
  const out: LandOwnerOk[] = [];
  for (const entry of read.array) {
    const item = readExactPlainRecord(entry, OWNER_OK_KEYS);
    if (item === null || typeof item.flag !== 'string' || !(LAND_OWNER_OK_FLAGS as readonly string[]).includes(item.flag) ||
      !isText(item.reference) || !isZIso(item.dateIso)) {
      return null;
    }
    out.push({ flag: item.flag as LandOwnerOkFlag, reference: item.reference, dateIso: item.dateIso });
  }
  return out;
}

/** The request as a closed, validated value, or null. No port has been touched yet. */
export function parseAdoptLandingRequest(raw: unknown, isProxy: IsProxy): ParsedAdoptLandingRequest | null {
  const record = readExactPlainRecord(plain(raw, isProxy), REQUEST_KEYS);
  if (record === null) return null;
  const { repositoryDigest, pullRequest, mode, tier, adopter, nowIso, deadlineIso } = record;
  const ownerOk = ownerOkList(record.ownerOk);
  if (
    typeof repositoryDigest !== 'string' || !HEX_DIGEST.test(repositoryDigest) ||
    typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest < 1 ||
    typeof mode !== 'string' || !(ADOPT_LANDING_MODES as readonly string[]).includes(mode) ||
    (tier !== 0 && tier !== 1 && tier !== 2) ||
    ownerOk === null || !isText(adopter) ||
    !isZonedIsoDateTime(nowIso) || !isZonedIsoDateTime(deadlineIso)
  ) {
    return null;
  }
  return {
    repositoryDigest, pullRequest, mode: mode as AdoptLandingMode, tier, ownerOk,
    ownerOkFlags: ownerOk.map((entry) => entry.flag), adopter,
    nowIso, nowMs: Date.parse(nowIso), deadlineIso, deadlineMs: Date.parse(deadlineIso),
  };
}

export interface MetaFacts {
  readonly labels: readonly string[];
  readonly isDraft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isForkPullRequest: boolean;
}

function exactAnswer(raw: unknown, outcome: string, keys: readonly string[], isProxy: IsProxy): Record<string, unknown> | null {
  const record = readExactPlainRecord(plain(raw, isProxy), ['outcome', ...keys]);
  return record !== null && record.outcome === outcome ? record : null;
}

/** The pull request's facts from a `found` answer; anything else is null (unknown). */
export function readMetaAnswer(raw: unknown, isProxy: IsProxy): MetaFacts | null {
  const found = exactAnswer(raw, 'found', ['meta'], isProxy);
  const meta = found === null ? null : readExactPlainRecord(found.meta, ['labels', 'isDraft', 'headBranch', 'baseBranch', 'isForkPullRequest']);
  if (meta === null) return null;
  const labels = strings(meta.labels, LAND_ADOPTION_MAX_LABELS, MAX_TEXT);
  if (labels === null || typeof meta.isDraft !== 'boolean' || typeof meta.isForkPullRequest !== 'boolean' ||
    !isText(meta.headBranch) || !isText(meta.baseBranch)) {
    return null;
  }
  return { labels, isDraft: meta.isDraft, headBranch: meta.headBranch, baseBranch: meta.baseBranch, isForkPullRequest: meta.isForkPullRequest };
}

export interface CarryFacts {
  readonly reviewedHeadOid: string;
  readonly carry: LandCarryState;
  readonly reviewedPaths: readonly string[];
}

export function readCarryAnswer(raw: unknown, isProxy: IsProxy): CarryFacts | null {
  const found = exactAnswer(raw, 'found', ['reviewedHeadOid', 'carry', 'reviewedPaths'], isProxy);
  if (found === null) return null;
  const paths = strings(found.reviewedPaths, LAND_ADOPTION_MAX_PATHS, MAX_PATH_CHARS);
  if (typeof found.reviewedHeadOid !== 'string' || !SHA_40.test(found.reviewedHeadOid) || paths === null ||
    typeof found.carry !== 'string' || !(CARRY_STATES as readonly string[]).includes(found.carry)) {
    return null;
  }
  return { reviewedHeadOid: found.reviewedHeadOid, carry: found.carry as LandCarryState, reviewedPaths: paths };
}

export interface ReceiptFacts {
  readonly headLinePresent: boolean;
  /** All three set and well formed, or all null. */
  readonly receipt: { readonly digest: string; readonly kind: string; readonly modelFamily: string } | null;
}

export function readReceiptAnswer(raw: unknown, isProxy: IsProxy): ReceiptFacts | null {
  const found = exactAnswer(raw, 'found', ['headLinePresent', 'receiptDigest', 'receiptKind', 'receiptModelFamily'], isProxy);
  if (found === null || typeof found.headLinePresent !== 'boolean') return null;
  const { receiptDigest, receiptKind, receiptModelFamily } = found;
  const full = typeof receiptDigest === 'string' && HEX_DIGEST.test(receiptDigest) && isText(receiptKind) && isText(receiptModelFamily);
  return {
    headLinePresent: found.headLinePresent,
    receipt: full ? { digest: receiptDigest as string, kind: receiptKind as string, modelFamily: receiptModelFamily as string } : null,
  };
}

/** The restricted roots as a bounded list of strings, or null. */
export function readRestrictedList(raw: unknown, isProxy: IsProxy, cap: number): readonly string[] | null {
  return strings(plain(raw, isProxy), cap, MAX_PATH_CHARS);
}

const WRITE_REFUSALS: readonly LandAdoptionWriteRefusalReason[] = [
  'invalid-request', 'invalid-record', 'record-too-large', 'unknown-version', 'unreadable', 'read-only',
  'lock-timeout', 'deadline-exceeded', 'live-not-permitted',
];

/** What the adoption store said about one key: a validated stored record, `missing`, or `other` (anything unreadable). Null is off-contract. */
export type StoreReadFact = 'ok' | 'missing' | 'other';

export function readStoreReadAnswer(raw: unknown, isProxy: IsProxy): StoreReadFact | null {
  const snapshot = plain(raw, isProxy);
  const status = snapshot !== null && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>).status : undefined;
  if (status === 'missing' || status === 'unknown-version' || status === 'unreadable') {
    return readExactPlainRecord(snapshot, ['status']) === null ? null : status === 'missing' ? 'missing' : 'other';
  }
  if (status !== 'ok') return null;
  const exact = readExactPlainRecord(snapshot, ['status', 'record']);
  return exact !== null && readLandAdoption(exact.record, isProxy).ok ? 'ok' : null;
}

export type PutFact =
  | { readonly outcome: 'saved'; readonly record: LandAdoptionRecord }
  | { readonly outcome: 'exists'; readonly record: LandAdoptionRecord }
  | { readonly outcome: 'refused'; readonly reason: LandAdoptionWriteRefusalReason };

/** The store's answer to a put, copied and validated: a record must read cleanly and carry the requested key. */
export function readPutAnswer(raw: unknown, isProxy: IsProxy, key: { readonly repositoryDigest: string; readonly pullRequest: number }): PutFact | null {
  const snapshot = plain(raw, isProxy);
  const outcome = snapshot !== null && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>).outcome : undefined;
  if (outcome === 'refused') {
    const exact = readExactPlainRecord(snapshot, ['outcome', 'reason']);
    const reason = exact === null ? null : exact.reason;
    return typeof reason === 'string' && (WRITE_REFUSALS as readonly string[]).includes(reason)
      ? { outcome: 'refused', reason: reason as LandAdoptionWriteRefusalReason }
      : null;
  }
  if (outcome !== 'saved' && outcome !== 'exists') return null;
  const exact = readExactPlainRecord(snapshot, ['outcome', 'record']);
  const read = exact === null ? null : readLandAdoption(exact.record, isProxy);
  if (read === null || !read.ok || read.record.repositoryDigest !== key.repositoryDigest || read.record.pullRequest !== key.pullRequest) {
    return null;
  }
  return outcome === 'saved' ? { outcome: 'saved', record: read.record } : { outcome: 'exists', record: read.record };
}
