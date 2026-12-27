/**
 * ForgeObservation is the value the fleet keeps after reading a forge once: one
 * record per project and repository, with its open, merged and closed pull
 * requests, or the fact that the read was unavailable (work-board plan §3.4).
 *
 * Untrusted input is read ONCE through `snapshotPlainData`, whose exported
 * limits bound keys, nodes and array length; every later read uses that frozen
 * snapshot. Validation returns a typed result and never throws, and refusals
 * never echo an untrusted value.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { CANONICAL_ISO_PATTERN, PLAN_PROJECT_ID_PATTERN } from '../lane-plan-records.js';
import {
  isControlCodePoint,
  isForbiddenTextCodePoint,
  isPlanSecretShaped,
  pullRequestRefError,
} from '../lane-plan-sidecar.js';

export const FORGE_OBSERVATION_SCHEMA_VERSION = 1 as const;
export const FORGE_OBSERVATION_OUTCOMES = ['read', 'unavailable'] as const;
export type ForgeObservationOutcome = (typeof FORGE_OBSERVATION_OUTCOMES)[number];
export const FORGE_OBSERVATION_PR_STATES = ['open', 'merged', 'closed'] as const;
export type ForgeObservationPrState = (typeof FORGE_OBSERVATION_PR_STATES)[number];
export const FORGE_OBSERVATION_CI_STATES = ['pending', 'passed', 'failed', 'unknown'] as const;
export type ForgeObservationCiState = (typeof FORGE_OBSERVATION_CI_STATES)[number];

export const FORGE_OBSERVATION_LIMITS = {
  maxPullRequests: 500,
  maxTitleLength: 200,
  maxRefLength: 256,
  maxReasonLength: 160,
} as const;

export interface ForgeObservationPullRequestRecord {
  readonly number: number;
  readonly state: ForgeObservationPrState;
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly title: string | null;
  readonly mergedAtIso: string | null;
  readonly closedAtIso: string | null;
  readonly ciState: ForgeObservationCiState;
}

export interface ForgeObservationRecord {
  readonly schemaVersion: typeof FORGE_OBSERVATION_SCHEMA_VERSION;
  readonly projectId: string;
  readonly repository: string;
  readonly readAtIso: string;
  readonly outcome: ForgeObservationOutcome;
  readonly reason?: string;
  readonly pullRequests: readonly ForgeObservationPullRequestRecord[];
}

export type ForgeObservationResult =
  | { readonly success: true; readonly value: ForgeObservation }
  | { readonly success: false; readonly code: 'invalid'; readonly error: Error };

/** Raised above the 4096 default so a full 500-entry record (about 5007 nodes) fits. */
const SNAPSHOT_LIMITS = Object.freeze({ maxNodes: 8192, maxArrayLength: 500 });

const HEAD_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WITHHELD_TITLE = 'title withheld';

const RECORD_REQUIRED_KEYS: readonly string[] = [
  'schemaVersion',
  'projectId',
  'repository',
  'readAtIso',
  'outcome',
  'pullRequests',
];
const RECORD_OPTIONAL_KEYS: readonly string[] = ['reason'];
const ENTRY_REQUIRED_KEYS: readonly string[] = [
  'number',
  'state',
  'headSha',
  'headRef',
  'baseRef',
  'title',
  'mergedAtIso',
  'closedAtIso',
  'ciState',
];

export class ForgeObservation {
  private constructor(private readonly record: ForgeObservationRecord) {
    // Invariants are validated in readRecord; the record is deep-frozen on the way in.
    Object.freeze(this);
  }

  /** The only way in for a new record; never throws. */
  static create(input: unknown, isProxy: IsProxy): ForgeObservationResult {
    try {
      const read = readRecord(input, isProxy);
      return read.ok ? { success: true, value: new ForgeObservation(read.record) } : invalid(read.message);
    } catch {
      return invalid('ForgeObservation input could not be read');
    }
  }

  /** A stored record passes the same strict validation as a new one; never throws. */
  static fromStored(input: unknown, isProxy: IsProxy): ForgeObservationResult {
    return ForgeObservation.create(input, isProxy);
  }

  /** Fresh plain record, decoupled from the frozen internal record. */
  toRecord(): ForgeObservationRecord {
    const record = this.record;
    return {
      schemaVersion: record.schemaVersion,
      projectId: record.projectId,
      repository: record.repository,
      readAtIso: record.readAtIso,
      outcome: record.outcome,
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      pullRequests: record.pullRequests.map((entry) => ({ ...entry })),
    };
  }

  /** `<projectId>:<lower-cased repository>`: the key of one project's one repository. */
  getKey(): string {
    return `${this.record.projectId}:${this.record.repository.toLowerCase()}`;
  }

  getProjectId(): string {
    return this.record.projectId;
  }

  getRepository(): string {
    return this.record.repository;
  }

  getReadAtIso(): string {
    return this.record.readAtIso;
  }

  getOutcome(): ForgeObservationOutcome {
    return this.record.outcome;
  }

  getReason(): string | undefined {
    return this.record.reason;
  }

  getPullRequests(): readonly ForgeObservationPullRequestRecord[] {
    return this.record.pullRequests;
  }
}

type RecordRead =
  | { readonly ok: true; readonly record: ForgeObservationRecord }
  | { readonly ok: false; readonly message: string };

function readRecord(input: unknown, isProxy: IsProxy): RecordRead {
  const snapshot = snapshotPlainData(input, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return fail('ForgeObservation input could not be read');
  }
  const fields = exactKeys(snapshot.value, RECORD_REQUIRED_KEYS, RECORD_OPTIONAL_KEYS);
  if (fields === null) {
    return fail('ForgeObservation has a missing or unknown key');
  }
  if (fields.schemaVersion !== FORGE_OBSERVATION_SCHEMA_VERSION) {
    return fail('ForgeObservation schemaVersion must be 1');
  }

  const projectId = fields.projectId;
  if (
    typeof projectId !== 'string' ||
    !PLAN_PROJECT_ID_PATTERN.test(projectId) ||
    isPlanSecretShaped(projectId)
  ) {
    return fail('ForgeObservation projectId: must be a plain project id');
  }

  const repository = fields.repository;
  // Checked once with number 1 so the repository is validated even when pullRequests is empty.
  if (pullRequestRefError('repository', { repository, number: 1 }) !== null || typeof repository !== 'string') {
    return fail('ForgeObservation repository: must be a repository name');
  }

  if (!isCanonicalIsoTimestamp(fields.readAtIso)) {
    return fail('ForgeObservation readAtIso: must be a canonical UTC timestamp');
  }
  const readAtIso = fields.readAtIso;

  const outcome = fields.outcome;
  if (outcome !== 'read' && outcome !== 'unavailable') {
    return fail('ForgeObservation outcome: must be one of read, unavailable');
  }

  let reason: string | undefined;
  if (Object.hasOwn(fields, 'reason')) {
    const candidate = fields.reason;
    if (!isPlainText(candidate, FORGE_OBSERVATION_LIMITS.maxReasonLength) || candidate.trim().length === 0) {
      return fail('ForgeObservation reason: must be plain text');
    }
    if (isPlanSecretShaped(candidate)) {
      return fail('ForgeObservation reason: contains a secret-shaped value and was refused');
    }
    reason = candidate;
  }

  if (outcome === 'unavailable' && (reason === undefined || !Array.isArray(fields.pullRequests) || fields.pullRequests.length > 0)) {
    return fail('ForgeObservation unavailable requires a reason and no pull requests');
  }
  if (outcome === 'read' && reason !== undefined) {
    return fail('ForgeObservation read has no reason');
  }

  const items = fields.pullRequests;
  if (!Array.isArray(items) || items.length > FORGE_OBSERVATION_LIMITS.maxPullRequests) {
    return fail('ForgeObservation pullRequests: must be an array within the limit');
  }

  const numbers = new Set<number>();
  const entries: ForgeObservationPullRequestRecord[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const entry = readPullRequest(items[index], repository, numbers);
    if (entry === null) {
      return fail('ForgeObservation pullRequests: invalid entry');
    }
    entries.push(entry);
  }

  const record: ForgeObservationRecord = {
    schemaVersion: FORGE_OBSERVATION_SCHEMA_VERSION,
    projectId,
    repository,
    readAtIso,
    outcome,
    ...(reason !== undefined ? { reason } : {}),
    pullRequests: Object.freeze(entries),
  };
  return { ok: true, record: Object.freeze(record) };
}

function fail(message: string): RecordRead {
  return { ok: false, message };
}

function readPullRequest(
  input: unknown,
  repository: string,
  numbers: Set<number>,
): ForgeObservationPullRequestRecord | null {
  const fields = exactKeys(input, ENTRY_REQUIRED_KEYS);
  if (fields === null) {
    return null;
  }
  if (pullRequestRefError('pullRequests', { repository, number: fields.number }) !== null) {
    return null;
  }
  const number = fields.number;
  if (typeof number !== 'number' || numbers.has(number)) {
    return null;
  }
  const state = fields.state;
  if (state !== 'open' && state !== 'merged' && state !== 'closed') {
    return null;
  }
  const headSha = fields.headSha;
  if (typeof headSha !== 'string' || !HEAD_SHA_PATTERN.test(headSha)) {
    return null;
  }
  const headRef = readRef(fields.headRef);
  const baseRef = readRef(fields.baseRef);
  if (headRef === null || baseRef === null) {
    return null;
  }
  const title = readTitle(fields.title);
  if (title === undefined) {
    return null;
  }
  if (!isOptionalIso(fields.mergedAtIso) || !isOptionalIso(fields.closedAtIso)) {
    return null;
  }
  const mergedAtIso = fields.mergedAtIso;
  const closedAtIso = fields.closedAtIso;
  const ciState = fields.ciState;
  if (ciState !== 'pending' && ciState !== 'passed' && ciState !== 'failed' && ciState !== 'unknown') {
    return null;
  }
  if ((state === 'merged') !== (mergedAtIso !== null)) {
    return null;
  }

  numbers.add(number);
  return Object.freeze({
    number,
    state,
    headSha,
    headRef,
    baseRef,
    title,
    mergedAtIso,
    closedAtIso,
    ciState,
  });
}

/** Refuses a ref that is secret-shaped, over the limit or not plain text, without echoing it. */
function readRef(value: unknown): string | null {
  if (!isPlainText(value, FORGE_OBSERVATION_LIMITS.maxRefLength) || isPlanSecretShaped(value)) {
    return null;
  }
  return value;
}

/**
 * null stays null; a control character or an over-limit title refuses the
 * record. Other people write titles, so one that is secret-shaped or holds a
 * separator or direction mark is withheld and the rest of the record is kept.
 */
function readTitle(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isBoundedText(value, FORGE_OBSERVATION_LIMITS.maxTitleLength) || hasCodePoint(value, isControlCodePoint)) {
    return undefined;
  }
  return isPlanSecretShaped(value) || hasCodePoint(value, isForbiddenTextCodePoint) ? WITHHELD_TITLE : value;
}

function isOptionalIso(value: unknown): value is string | null {
  return value === null || isCanonicalIsoTimestamp(value);
}

function isCanonicalIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_ISO_PATTERN.test(value)) {
    return false;
  }
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/** Bounded text without any character the plan text rule forbids. */
function isPlainText(value: unknown, maxLength: number): value is string {
  return isBoundedText(value, maxLength) && !hasCodePoint(value, isForbiddenTextCodePoint);
}

function hasCodePoint(text: string, matches: (codePoint: number) => boolean): boolean {
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && matches(codePoint)) {
      return true;
    }
  }
  return false;
}

/** Exact own enumerable string keys on a frozen snapshot; extra keys include polluting ones. */
function exactKeys(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return null;
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      return null;
    }
  }
  return record;
}

function invalid(message: string): ForgeObservationResult {
  return { success: false, error: new Error(message), code: 'invalid' };
}
