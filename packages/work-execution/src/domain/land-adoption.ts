/**
 * Landing adoption (F223B1): the record that says a reviewed, non-conducted
 * pull request was taken into the landing path at a named reviewed head, and
 * the pure refusal rules that decide whether it may be.
 *
 * Pure and unwired: no I/O, no clock, no console, no caller yet. Every input is
 * untrusted and is read through own property descriptors only
 * (`snapshotPlainDataRecord`, `readBoundedDenseArray`, `readExactPlainRecord`),
 * inside `try/catch`; a getter, Proxy, hole, huge length or `__proto__` key
 * refuses with a typed result and nothing here throws. Cost: O(own keys + labels
 * + restricted entries + paths x path depth), every list capped.
 *
 * The restricted-path list is an INPUT. It is read from private configuration
 * by a later slice and is never named in this file.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { RECEIPT_CARRY_MAX_PATHS } from './receipt-carry.js';
import { isCalendarDateTime, readBoundedDenseArray, readExactPlainRecord } from './plain-record-reads.js';
import { isPlainRecordObject } from './record-schema-version.js';

export const LAND_ADOPTION_SCHEMA_VERSION = 1;
export const LAND_ADOPTION_MAX_PATHS = RECEIPT_CARRY_MAX_PATHS;
export const LAND_ADOPTION_MAX_LABELS = 32;
export const LAND_ADOPTION_MAX_RESTRICTED_ENTRIES = 1024;
export const LAND_ADOPTION_MAX_OWNER_OK = 8;
const MAX_TEXT = 256;
const MAX_PATH_CHARS = 4096;
/** One bounded snapshot per input; a Proxy (transparent or not) is refused by the injected detector. */
const SNAPSHOT_LIMITS = Object.freeze({
  maxKeys: 64,
  maxArrayLength: RECEIPT_CARRY_MAX_PATHS + 1,
  maxNodes: 16_000,
  maxStringLength: MAX_PATH_CHARS,
});
const SHA_40 = /^[0-9a-f]{40}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const TIER_LABEL_PREFIX = 'tier:';
const CONDUCTED_BRANCH_PREFIX = 'fleet/run-';

export const LAND_ADOPTION_STATUSES = ['adopted', 'review-stale'] as const;
export type LandAdoptionStatus = (typeof LAND_ADOPTION_STATUSES)[number];

/** Which fresh review a stale adoption needs. Recorded privately; never put into public text. */
export const LAND_RE_REVIEW_KINDS = ['luna-recheck', 'fable-pass'] as const;
export type LandReReviewKind = (typeof LAND_RE_REVIEW_KINDS)[number];

/** Whether an adoption is only observed (`shadow`) or acted on (`live`). Absent reads as not live. */
export const LAND_ADOPTION_MODES = ['shadow', 'live'] as const;
export type LandAdoptionMode = (typeof LAND_ADOPTION_MODES)[number];

export const LAND_OWNER_OK_FLAGS = ['one-way-door', 'restricted-area', 'security-scope', 'data-safety-scope'] as const;
export type LandOwnerOkFlag = (typeof LAND_OWNER_OK_FLAGS)[number];

export const LAND_ADOPTION_REFUSAL_CODES = [
  'invalid-input',
  'fork-pr',
  'tier-unlabelled',
  'tier-ambiguous',
  'tier-mismatch',
  'conducted-branch',
  'draft',
  'base-not-main',
  'halted',
  'already-adopted',
  'receipt-head-missing',
  'owner-ok-missing',
  'head-not-carryable',
] as const;
export type LandAdoptionRefusalCode = (typeof LAND_ADOPTION_REFUSAL_CODES)[number];

export type LandTier = 0 | 1 | 2;

export interface LandOwnerOk {
  readonly flag: LandOwnerOkFlag;
  /** A short reference to the owner's dated approval; never the approval's text. */
  readonly reference: string;
  readonly dateIso: string;
}

export interface LandAdoptionRecord {
  readonly schemaVersion: typeof LAND_ADOPTION_SCHEMA_VERSION;
  readonly repositoryDigest: string;
  readonly pullRequest: number;
  readonly baseBranch: string;
  readonly tier: LandTier;
  readonly reviewedHeadOid: string;
  /** Null only below Tier 2 (a Tier 0 or 1 adoption needs no receipt). */
  readonly receiptDigest: string | null;
  readonly receiptKind: string | null;
  readonly receiptModelFamily: string | null;
  /** The reviewed head's changed paths. */
  readonly reviewedPaths: readonly string[];
  readonly ownerOk: readonly LandOwnerOk[];
  readonly adopter: string;
  readonly adoptedAtIso: string;
  readonly status: LandAdoptionStatus;
  /** Present only once the adoption is `review-stale`. */
  readonly reReviewKind?: LandReReviewKind;
  /** Absent means not live (B6/B10 read it that way). */
  readonly mode?: LandAdoptionMode;
}

export type LandAdoptionRead =
  | { readonly ok: true; readonly record: LandAdoptionRecord }
  | { readonly ok: false; readonly reason: 'invalid-input' };

const RECORD_REQUIRED = [
  'schemaVersion', 'repositoryDigest', 'pullRequest', 'baseBranch', 'tier', 'reviewedHeadOid', 'receiptDigest',
  'receiptKind', 'receiptModelFamily', 'reviewedPaths', 'ownerOk', 'adopter', 'adoptedAtIso', 'status',
] as const;
const RECORD_KEYS = [...RECORD_REQUIRED, 'reReviewKind', 'mode'] as const;
const OWNER_OK_KEYS = ['flag', 'reference', 'dateIso'] as const;

const INVALID_READ: LandAdoptionRead = Object.freeze({ ok: false, reason: 'invalid-input' });

/** A fresh plain copy of `value` (own descriptors only, Proxy refused), or null. Cost: O(nodes), capped. */
function snapshotOf(value: unknown, isProxy: IsProxy): unknown {
  const snapshot = snapshotPlainData(value, isProxy, SNAPSHOT_LIMITS);
  return snapshot.ok ? snapshot.value : null;
}

function snapshotRecord(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  const copy = snapshotOf(value, isProxy);
  return isPlainRecordObject(copy) ? copy : null;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}

function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) && isCalendarDateTime(value);
}

function isMember<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_40.test(value);
}

/** A dense array of non-empty bounded strings, or null. */
function stringList(value: unknown, cap: number, maxChars: number): readonly string[] | null {
  const read = readBoundedDenseArray(value, cap);
  if (read === null) {
    return null;
  }
  for (const entry of read.array) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > maxChars) {
      return null;
    }
  }
  return read.array as readonly string[];
}

function ownerOkList(value: unknown): readonly LandOwnerOk[] | null {
  const read = readBoundedDenseArray(value, LAND_ADOPTION_MAX_OWNER_OK);
  if (read === null) {
    return null;
  }
  const out: LandOwnerOk[] = [];
  for (const entry of read.array) {
    const item = readExactPlainRecord(entry, OWNER_OK_KEYS);
    if (item === null || !isMember(LAND_OWNER_OK_FLAGS, item.flag) || !isText(item.reference) || !isIso(item.dateIso)) {
      return null;
    }
    out.push(Object.freeze({ flag: item.flag, reference: item.reference, dateIso: item.dateIso }));
  }
  return Object.freeze(out);
}

/**
 * Read a stored or submitted adoption record. `isProxy` is required, never defaulted (infrastructure passes `types.isProxy`). Fails closed: a wrong schema
 * version, an unknown key, a Tier 2 record without a full receipt, a receipt
 * that is only partly present, a `review-stale` record without `reReviewKind`
 * or an `adopted` record with one all refuse `invalid-input`.
 */
export function readLandAdoption(input: unknown, isProxy: IsProxy): LandAdoptionRead {
  try {
    const snapshot = snapshotRecord(input, isProxy);
    if (snapshot === null) {
      return INVALID_READ;
    }
    const keys = Object.keys(snapshot);
    if (!keys.every((key) => (RECORD_KEYS as readonly string[]).includes(key)) ||
      !RECORD_REQUIRED.every((key) => Object.hasOwn(snapshot, key))) {
      return INVALID_READ;
    }
    const paths = stringList(snapshot.reviewedPaths, LAND_ADOPTION_MAX_PATHS, MAX_PATH_CHARS);
    const ownerOk = ownerOkList(snapshot.ownerOk);
    const tier = snapshot.tier;
    const receipt = [snapshot.receiptDigest, snapshot.receiptKind, snapshot.receiptModelFamily];
    const receiptNull = receipt.every((entry) => entry === null);
    const receiptFull = typeof snapshot.receiptDigest === 'string' && HEX_DIGEST.test(snapshot.receiptDigest) &&
      isText(snapshot.receiptKind) && isText(snapshot.receiptModelFamily);
    const hasKind = Object.hasOwn(snapshot, 'reReviewKind');
    const hasMode = Object.hasOwn(snapshot, 'mode');
    const status = snapshot.status;
    if (
      snapshot.schemaVersion !== LAND_ADOPTION_SCHEMA_VERSION ||
      typeof snapshot.repositoryDigest !== 'string' || !HEX_DIGEST.test(snapshot.repositoryDigest) ||
      typeof snapshot.pullRequest !== 'number' || !Number.isSafeInteger(snapshot.pullRequest) || snapshot.pullRequest < 1 ||
      !isText(snapshot.baseBranch) ||
      (tier !== 0 && tier !== 1 && tier !== 2) ||
      !isSha(snapshot.reviewedHeadOid) ||
      !(receiptNull || receiptFull) ||
      (tier === 2 && !receiptFull) ||
      paths === null || ownerOk === null ||
      !isText(snapshot.adopter) || !isIso(snapshot.adoptedAtIso) ||
      !isMember(LAND_ADOPTION_STATUSES, status) ||
      (status === 'review-stale') !== hasKind ||
      (hasKind && !isMember(LAND_RE_REVIEW_KINDS, snapshot.reReviewKind)) ||
      (hasMode && !isMember(LAND_ADOPTION_MODES, snapshot.mode))
    ) {
      return INVALID_READ;
    }
    const record: LandAdoptionRecord = {
      schemaVersion: LAND_ADOPTION_SCHEMA_VERSION,
      repositoryDigest: snapshot.repositoryDigest,
      pullRequest: snapshot.pullRequest,
      baseBranch: snapshot.baseBranch,
      tier,
      reviewedHeadOid: snapshot.reviewedHeadOid,
      receiptDigest: snapshot.receiptDigest as string | null,
      receiptKind: snapshot.receiptKind as string | null,
      receiptModelFamily: snapshot.receiptModelFamily as string | null,
      reviewedPaths: Object.freeze([...paths]),
      ownerOk,
      adopter: snapshot.adopter,
      adoptedAtIso: snapshot.adoptedAtIso,
      status,
      ...(hasKind ? { reReviewKind: snapshot.reReviewKind as LandReReviewKind } : {}),
      ...(hasMode ? { mode: snapshot.mode as LandAdoptionMode } : {}),
    };
    return Object.freeze({ ok: true, record: Object.freeze(record) });
  } catch {
    return INVALID_READ;
  }
}

/** What the adopter learned about the pull request; every field is a fact the caller read, never a claim. */
export interface LandAdoptionFacts {
  readonly isForkPullRequest: boolean | 'unknown';
  /** The pull request's labels. */
  readonly labels: readonly string[];
  /** The tier the adopter declared. */
  readonly declaredTier: LandTier;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly isDraft: boolean | 'unknown';
  /** The conductor halt and the merge pause; `unknown` fails closed. */
  readonly halted: boolean | 'unknown';
  readonly alreadyAdopted: boolean | 'unknown';
  /** Whether the receipt holds an exact `Head:` line for the reviewed head. Required from Tier 2. */
  readonly receiptHeadLinePresent: boolean;
  /** The reviewed head's changed paths. */
  readonly changedPaths: readonly string[];
  /** The owner-OK flags the adopter presented. */
  readonly ownerOkFlags: readonly LandOwnerOkFlag[];
  /** Whether the current head is the reviewed head or a verified carry of it. */
  readonly headCarryable: 'reviewed-head' | 'carried' | 'not-carryable' | 'unknown';
}

const FACT_KEYS = [
  'isForkPullRequest', 'labels', 'declaredTier', 'headBranch', 'baseBranch', 'isDraft', 'halted', 'alreadyAdopted',
  'receiptHeadLinePresent', 'changedPaths', 'ownerOkFlags', 'headCarryable',
] as const;
const CARRY_STATES = ['reviewed-head', 'carried', 'not-carryable', 'unknown'] as const;

export type LandAdoptionVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly LandAdoptionRefusalCode[] };

const INVALID_VERDICT: LandAdoptionVerdict = Object.freeze({ ok: false, reasons: Object.freeze(['invalid-input'] as const) });

/** `a/b/` and `a//b` normalise to `a/b`; an entry that is empty, relative-escaping or a glob (`*`, `?`, `[`) is unusable: roots are literal. */
function normaliseRestricted(entry: string): string | null {
  const parts = entry.split('/').filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..') || /[*?[]/.test(entry)) {
    return null;
  }
  return parts.join('/');
}

function touchesRestricted(path: string, restricted: ReadonlySet<string>): boolean {
  let end = path.indexOf('/');
  while (end !== -1) {
    if (restricted.has(path.slice(0, end))) {
      return true;
    }
    end = path.indexOf('/', end + 1);
  }
  return restricted.has(path);
}

/** Every label with the `tier:` prefix counts, canonical or not; one label must be exactly `tier:<declared>`. */
function tierLabelCodes(labels: readonly string[], declared: LandTier): LandAdoptionRefusalCode[] {
  const tierLabels = labels.filter((label) => label.startsWith(TIER_LABEL_PREFIX));
  if (tierLabels.length === 0) {
    return ['tier-unlabelled'];
  }
  if (tierLabels.length > 1) {
    return ['tier-ambiguous'];
  }
  return tierLabels[0] === `${TIER_LABEL_PREFIX}${declared}` ? [] : ['tier-mismatch'];
}

interface ParsedFacts {
  readonly raw: Record<string, unknown>;
  readonly labels: readonly string[];
  readonly paths: readonly string[];
  readonly flags: readonly string[];
  readonly restricted: ReadonlySet<string>;
  readonly tier: LandTier;
  readonly headBranch: string;
}

const isTri = (value: unknown): value is boolean | 'unknown' => typeof value === 'boolean' || value === 'unknown';

/** The scalar facts have their declared types; every one is checked, none is trusted. */
function scalarFactsValid(raw: Record<string, unknown>): boolean {
  return (
    isText(raw.headBranch) && isText(raw.baseBranch) &&
    isTri(raw.isForkPullRequest) && isTri(raw.isDraft) && isTri(raw.halted) && isTri(raw.alreadyAdopted) &&
    typeof raw.receiptHeadLinePresent === 'boolean' &&
    isMember(CARRY_STATES, raw.headCarryable)
  );
}

/** The restricted roots as a normalised set, or null when any entry is unusable. */
function restrictedSet(entries: readonly string[]): ReadonlySet<string> | null {
  const restricted = new Set<string>();
  for (const entry of entries) {
    const normal = normaliseRestricted(entry);
    if (normal === null) {
      return null;
    }
    restricted.add(normal);
  }
  return restricted;
}

function parseFacts(snapshot: Record<string, unknown> | null, restrictedPaths: unknown, isProxy: IsProxy): ParsedFacts | null {
  if (snapshot === null || Object.keys(snapshot).length !== FACT_KEYS.length ||
    !FACT_KEYS.every((key) => Object.hasOwn(snapshot, key))) {
    return null;
  }
  const labels = stringList(snapshot.labels, LAND_ADOPTION_MAX_LABELS, MAX_TEXT);
  const paths = stringList(snapshot.changedPaths, LAND_ADOPTION_MAX_PATHS, MAX_PATH_CHARS);
  const flags = stringList(snapshot.ownerOkFlags, LAND_ADOPTION_MAX_OWNER_OK, MAX_TEXT);
  const restrictedRead = stringList(snapshotOf(restrictedPaths, isProxy), LAND_ADOPTION_MAX_RESTRICTED_ENTRIES, MAX_PATH_CHARS);
  const tier = snapshot.declaredTier;
  if (
    labels === null || paths === null || flags === null || restrictedRead === null ||
    (tier !== 0 && tier !== 1 && tier !== 2) ||
    !scalarFactsValid(snapshot) ||
    !flags.every((flag) => isMember(LAND_OWNER_OK_FLAGS, flag))
  ) {
    return null;
  }
  const restricted = restrictedSet(restrictedRead);
  if (restricted === null) {
    return null;
  }
  return { raw: snapshot, labels, paths, flags, restricted, tier, headBranch: snapshot.headBranch as string };
}

/** Refusals about where the pull request comes from and where it is going. */
function originCodes(facts: ParsedFacts): LandAdoptionRefusalCode[] {
  const codes: LandAdoptionRefusalCode[] = [];
  if (facts.raw.isForkPullRequest !== false) codes.push('fork-pr');
  codes.push(...tierLabelCodes(facts.labels, facts.tier));
  if (facts.headBranch.startsWith(CONDUCTED_BRANCH_PREFIX)) codes.push('conducted-branch');
  if (facts.raw.isDraft !== false) codes.push('draft');
  if (facts.raw.baseBranch !== 'main') codes.push('base-not-main');
  return codes;
}

/** Refusals about the landing state, the receipt, the owner's approval and the head. */
function stateCodes(facts: ParsedFacts): LandAdoptionRefusalCode[] {
  const codes: LandAdoptionRefusalCode[] = [];
  if (facts.raw.halted !== false) codes.push('halted');
  if (facts.raw.alreadyAdopted !== false) codes.push('already-adopted');
  if (facts.tier === 2 && !facts.raw.receiptHeadLinePresent) codes.push('receipt-head-missing');
  const touchesRoot = facts.paths.some((path) =>
    touchesRestricted(path.split('/').filter((part) => part !== '').join('/'), facts.restricted));
  if (touchesRoot && !facts.flags.includes('restricted-area')) codes.push('owner-ok-missing');
  if (facts.raw.headCarryable !== 'reviewed-head' && facts.raw.headCarryable !== 'carried') codes.push('head-not-carryable');
  return codes;
}

/**
 * Every reason the adoption is refused, in the closed order of
 * `LAND_ADOPTION_REFUSAL_CODES`; `{ ok: true }` only when there is none. A
 * fact that is `unknown`, missing or malformed refuses (never adopts).
 * `restrictedPaths` is the private list of path roots that demand an
 * owner-OK flag; a root matches itself and anything below it on a `/` boundary.
 */
export function evaluateAdoptionRefusals(facts: unknown, restrictedPaths: unknown, isProxy: IsProxy): LandAdoptionVerdict {
  try {
    const parsed = parseFacts(snapshotRecord(facts, isProxy), restrictedPaths, isProxy);
    if (parsed === null) {
      return INVALID_VERDICT;
    }
    const reasons = new Set<LandAdoptionRefusalCode>([...originCodes(parsed), ...stateCodes(parsed)]);
    if (reasons.size === 0) {
      return Object.freeze({ ok: true });
    }
    const ordered = LAND_ADOPTION_REFUSAL_CODES.filter((code) => reasons.has(code));
    return Object.freeze({ ok: false, reasons: Object.freeze(ordered) });
  } catch {
    return INVALID_VERDICT;
  }
}
