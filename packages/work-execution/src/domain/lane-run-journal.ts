/**
 * The keyed run journal (plan §3.5, §3.8, §3.9): one entry of the run
 * journal — an intent before an external action, its result after, or a
 * conduct entry naming the state the driver entered. Pure: no store, no
 * clock, no id minting; the caller supplies `entryId` and `recordedAtIso`.
 * The whole append decision lives here so both stores (K1b-3) run the same
 * rules under their own guard.
 */

import { isCalendarDateTime, readExactPlainRecord, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';
import {
  INITIAL_RECORD_SCHEMA_VERSION,
  isPlainRecordObject,
  readRecordSchemaVersion,
  type ReadRecordSchemaOptions,
  type RecordSchemaFailureReason,
  type VersionedRecordRead,
} from './record-schema-version.js';
import { containsSecretShape, snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { parseBaseBranch } from './base-branch.js';
import { readPremergeCarry } from './receipt-carry.js';
import type { PremergeCarry } from './receipt-carry.js';
import { parseLaneRunKey, REQUEST_ID_PATTERN } from './lane-run-keys.js';
import type { LaneRunStopKeyMode, ParsedLaneRunKey } from './lane-run-keys.js';
import { PARK_ESCALATION_MODES, SEAT_ESCALATION_MODE } from './park-escalation.js';
import type { ParkEscalationMode } from './park-escalation.js';
import { LANE_RUN_ID_PATTERN } from './lane-run-records.js';
import type { LaneRunKeyStep } from './lane-run-records.js';
import { LANE_RUN_STATES } from './value-objects/LaneRunState.vo.js';
import { isUncertainStep } from './lane-run-uncertain.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';

export const LANE_RUN_JOURNAL_ENTRY_VERSION = 1 as const;

/** Record schema version for run-journal entries on disk (Q5a, D6). */
export const LANE_RUN_JOURNAL_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;

/** intent: before an external action (or a stop, resume, request or reaper repair); result: after it; conduct: a state the driver entered. */
export const LANE_RUN_JOURNAL_ENTRY_KINDS = ['intent', 'result', 'conduct'] as const;
export type LaneRunJournalEntryKind = (typeof LANE_RUN_JOURNAL_ENTRY_KINDS)[number];

/**
 * A result's outcome. `ambiguous` and (UN1) `uncertain` are the non-final outcomes: a key may collect any
 * number of them, then at most one final result, and nothing after it. The request channel
 * (O2c) additionally treats `not-started` as non-final: it does not move the request, so a later
 * final result is still allowed there.
 *
 * UN1: `uncertain` extends `ambiguous` for interrupted side effects (dispatch, push,
 * merge-enqueue, premerge): it does not say *whether* the effect landed and forbids an automatic
 * retry. Everywhere `ambiguous` reads as non-final, `uncertain` reads the same; the pending intent
 * keeps `reconciliation: 'ambiguous'` so every existing consumer already handles it.
 */
export const LANE_RUN_JOURNAL_OUTCOMES = [
  'completed', 'refused', 'not-started', 'cancelled-unstarted', 'reconciled', 'overtaken', 'dry-run',
  'ambiguous', 'uncertain',
] as const;
export type LaneRunJournalOutcome = (typeof LANE_RUN_JOURNAL_OUTCOMES)[number];

/** A typed reason token on a result (a refusal kind, a park qualifier); never free text. */
export const LANE_RUN_JOURNAL_REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export interface LaneRunJournalEntryRecord {
  readonly version: typeof LANE_RUN_JOURNAL_ENTRY_VERSION;
  /** A ULID minted by the caller; unique in the journal. */
  readonly entryId: string;
  readonly kind: LaneRunJournalEntryKind;
  /** intent and result: a key parseLaneRunKey accepts; conduct: null. */
  readonly key: string | null;
  /** The run the entry belongs to: the key's run for step, stop and resume keys; null or a run id for request and reaper keys; required for conduct. */
  readonly runId: string | null;
  readonly recordedAtIso: string;
  /**
   * A stop intent: the mode its key names (§3.9.1).
   * An escalation conduct into `fixing`: `commit-pending` or `escalation-seat`, the once-per-run marker.
   * Every other entry: null. A mode on an intent is only a stop.
   */
  readonly mode: LaneRunStopKeyMode | ParkEscalationMode | typeof SEAT_ESCALATION_MODE | null;
  /** A stop or resume intent: the run revision the requester read (§3.8). Every other entry: null. */
  readonly expectedRevision: number | null;
  /** An intent: the id minted for its action before it runs (attempt id, review request id, question key; §3.2), or null. Other kinds: null. */
  readonly mintedId: string | null;
  /** A result: its outcome. Other kinds: null. */
  readonly outcome: LaneRunJournalOutcome | null;
  /** A result: an optional typed reason token. Other kinds: null. */
  readonly reasonCode: string | null;
  /**
   * A result: an optional fixed reason detail (KF-14a), validated against
   * `LANE_RUN_JOURNAL_REASON_CODE_PATTERN` when non-null — a free-text detail
   * is refused like a bad reason code. Other kinds: null.
   */
  readonly detail: string | null;
  /** A result: the policy grant the action consumed, if any (§3.9.1: a consumed grant is named, never reused). Other kinds: null. */
  readonly grantId: string | null;
  /** conduct: the state entered. Other kinds: null. */
  readonly state: LaneRunStateValue | null;
  /** Record schema version on disk (Q5a, D6); absent reads as 1. */
  readonly schemaVersion?: number;
  /** A request intent's request digest (O2c); only on an intent; absent reads as null. */
  readonly digest?: string | null;
  /**
   * A result: the typed reason kind its transition recorded (O2c recovery);
   * only on a result; absent reads as null.
   */
  readonly reasonKind?: string | null;
  /**
   * A result: the id its completed transition linked to (O2c recovery); only
   * on a result; absent reads as null.
   */
  readonly linkedId?: string | null;
  /**
   * A `premerge` intent at a carried head: the auditable fact that the Tier 2
   * release was carried from the reviewed head to this key's head after a
   * clean base merge (U6). Only on an intent whose key is a premerge key at the
   * carry's `toHeadSha`; absent reads as null.
   */
  readonly carry?: PremergeCarry | null;
  /**
   * A `completed` / `gate-failed` result: the first failing gate predicate as
   * structured, bounded data (GATEDETAIL); only on such a result, absent reads
   * as null. `detail` keeps its reason-code meaning.
   */
  readonly gateFailure?: LaneRunGateFailure | null;
}

/** The first failing gate predicate, journalled on a `gate-failed` result. */
export interface LaneRunGateFailure {
  /** The predicate id, e.g. `command 2: yarn test`. */
  readonly name: string;
  /** The command's exit code; null when it ran to no exit code. */
  readonly exitCode: number | null;
  /** The classified failure cause token, or null for the command's own failure. */
  readonly cause: string | null;
  readonly durationMs: number;
  /** The sha256 digest of the archived output tail, or null when none was archived. */
  readonly outputDigest: string | null;
  /** The redacted output tail, at most `LANE_RUN_GATE_FAILURE_TAIL_MAX_BYTES` bytes, or null. */
  readonly outputTail: string | null;
}

export const LANE_RUN_GATE_FAILURE_TAIL_MAX_BYTES = 512;
const GATE_FAILURE_NAME_MAX = 160;
const GATE_FAILURE_KEYS: readonly string[] = ['name', 'exitCode', 'cause', 'durationMs', 'outputDigest', 'outputTail'];

/** Read a stored gate failure back as typed data; null on any deviation. Exact keys, bounded fields. */
export function readLaneRunGateFailure(value: unknown): LaneRunGateFailure | null {
  try {
    const record = readExactPlainRecord(value, GATE_FAILURE_KEYS);
    if (record === null) {
      return null;
    }
    const { name, exitCode, cause, durationMs, outputDigest, outputTail } = record;
    if (
      typeof name !== 'string' || name.length === 0 || name.length > GATE_FAILURE_NAME_MAX ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/.test(name) || containsSecretShape(name) ||
      !(exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode))) ||
      !(cause === null || (typeof cause === 'string' && LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(cause))) ||
      typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 0 ||
      !(outputDigest === null || (typeof outputDigest === 'string' && ENTRY_DIGEST_PATTERN.test(outputDigest))) ||
      !(outputTail === null || (
        typeof outputTail === 'string' &&
        Buffer.byteLength(outputTail, 'utf8') <= LANE_RUN_GATE_FAILURE_TAIL_MAX_BYTES &&
        // eslint-disable-next-line no-control-regex
        !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(outputTail) &&
        !containsSecretShape(outputTail)
      ))
    ) {
      return null;
    }
    return Object.freeze({ name, exitCode, cause, durationMs, outputDigest, outputTail });
  } catch {
    return null;
  }
}

export type LaneRunJournalEntryRead =
  | { readonly ok: true; readonly entry: LaneRunJournalEntryRecord }
  | { readonly ok: false; readonly error: string };

const JOURNAL_ENTRY_SNAPSHOT_LIMITS = {
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 64,
  maxNodes: 1024,
  maxStringLength: 4096,
} as const;

export function readLaneRunJournalEntry(input: unknown, isProxy?: IsProxy): LaneRunJournalEntryRead {
  try {
    const outcome = readJournalEntryWithVersion(input, LANE_RUN_JOURNAL_SCHEMA_VERSION, isProxy);
    if (!outcome.ok) {
      return { ok: false, error: outcome.error };
    }
    return { ok: true, entry: outcome.entry };
  } catch {
    return { ok: false, error: 'LaneRunJournal input could not be read' };
  }
}

/** The versioned stored-record read: `reason` for the schema layer, `error` for the body. */
type JournalEntryVersionedRead =
  | { readonly ok: true; readonly entry: LaneRunJournalEntryRecord; readonly schemaVersion: number }
  | { readonly ok: false; readonly reason: RecordSchemaFailureReason; readonly error: string };

function snapshotJournalEntryInput(input: unknown, isProxy: IsProxy | undefined): unknown {
  if (isProxy === undefined) {
    return input;
  }
  if (typeof isProxy !== 'function') {
    return null;
  }
  const snapshot = snapshotPlainData(input, isProxy, JOURNAL_ENTRY_SNAPSHOT_LIMITS);
  return snapshot.ok ? snapshot.value : null;
}

function readJournalEntryWithVersion(
  input: unknown,
  currentVersion: number,
  isProxy?: IsProxy,
): JournalEntryVersionedRead {
  const candidate = snapshotJournalEntryInput(input, isProxy);
  if (!isPlainRecordObject(candidate)) {
    return journalEntryBodyError('LaneRunJournal entry must be a record with exactly the entry keys');
  }
  const versionRead = readRecordSchemaVersion(candidate, currentVersion);
  if (!versionRead.ok) {
    return { ok: false, reason: versionRead.reason, error: 'LaneRunJournal schemaVersion is not supported' };
  }
  const snapshot = readPlainRecordWithOptionalKeys(candidate, LEGACY_ENTRY_KEYS, [
    'detail',
    'schemaVersion',
    'digest',
    'reasonKind',
    'linkedId',
    'carry',
    'gateFailure',
  ]);
  if (snapshot === null) {
    return journalEntryBodyError('LaneRunJournal entry must be a record with exactly the entry keys');
  }
  const hasDetail = Object.hasOwn(snapshot, 'detail');
  const hasDigest = Object.hasOwn(snapshot, 'digest');
  const hasReasonKind = Object.hasOwn(snapshot, 'reasonKind');
  const hasLinkedId = Object.hasOwn(snapshot, 'linkedId');
  const hasCarry = Object.hasOwn(snapshot, 'carry');
  const hasGateFailure = Object.hasOwn(snapshot, 'gateFailure');
  const headError = entryHeadError(snapshot);
  if (headError !== null) {
    return journalEntryBodyError(headError);
  }
  const detailError = entryDetailError(snapshot, hasDetail);
  if (detailError !== null) {
    return journalEntryBodyError(detailError);
  }
  const digestError = entryDigestError(snapshot, hasDigest);
  if (digestError !== null) {
    return journalEntryBodyError(digestError);
  }
  const reasonKindError = entryReasonKindError(snapshot, hasReasonKind);
  if (reasonKindError !== null) {
    return journalEntryBodyError(reasonKindError);
  }
  const linkedIdError = entryLinkedIdError(snapshot, hasLinkedId);
  if (linkedIdError !== null) {
    return journalEntryBodyError(linkedIdError);
  }
  const kind = snapshot.kind as LaneRunJournalEntryKind;
  const parsedKey = kind === 'conduct' ? null : parseLaneRunKey(snapshot.key);
  const carryError = entryCarryError(snapshot, hasCarry, parsedKey);
  if (carryError !== null) {
    return journalEntryBodyError(carryError);
  }
  const identityError = entryIdentityError(kind, snapshot);
  if (identityError !== null) {
    return journalEntryBodyError(identityError);
  }
  const payloadError = entryPayloadError(kind, parsedKey, snapshot);
  if (payloadError !== null) {
    return journalEntryBodyError(payloadError);
  }
  const gateFailureError = entryGateFailureError(snapshot, hasGateFailure);
  if (gateFailureError !== null) {
    return journalEntryBodyError(gateFailureError);
  }
  const entry = buildJournalEntry(
    snapshot,
    hasDetail,
    hasDigest,
    hasReasonKind,
    hasLinkedId,
    hasCarry,
    hasGateFailure,
    versionRead.explicit ? versionRead.schemaVersion : null,
  );
  return { ok: true, entry, schemaVersion: versionRead.schemaVersion };
}

/** A body failure after the schema read passed: always the `'malformed'` reason. */
function journalEntryBodyError(error: string): JournalEntryVersionedRead {
  return { ok: false, reason: 'malformed', error };
}

/** The entry object used by `readLaneRunJournalEntry`; `schemaVersion` only when the input carried it. */
function buildJournalEntry(
  snapshot: Record<string, unknown>,
  hasDetail: boolean,
  hasDigest: boolean,
  hasReasonKind: boolean,
  hasLinkedId: boolean,
  hasCarry: boolean,
  hasGateFailure: boolean,
  schemaVersion: number | null,
): LaneRunJournalEntryRecord {
  return Object.freeze({
    version: LANE_RUN_JOURNAL_ENTRY_VERSION,
    entryId: snapshot.entryId as string,
    kind: snapshot.kind as LaneRunJournalEntryKind,
    key: snapshot.key as string | null,
    runId: snapshot.runId as string | null,
    recordedAtIso: new Date(snapshot.recordedAtIso as string).toISOString(),
    mode: snapshot.mode as LaneRunStopKeyMode | ParkEscalationMode | typeof SEAT_ESCALATION_MODE | null,
    expectedRevision: snapshot.expectedRevision as number | null,
    mintedId: snapshot.mintedId as string | null,
    outcome: snapshot.outcome as LaneRunJournalOutcome | null,
    reasonCode: snapshot.reasonCode as string | null,
    detail: hasDetail ? (snapshot.detail as string | null) : null,
    grantId: snapshot.grantId as string | null,
    state: snapshot.state as LaneRunStateValue | null,
    ...(schemaVersion === null ? {} : { schemaVersion }),
    ...(hasDigest ? { digest: snapshot.digest as string | null } : {}),
    ...(hasReasonKind ? { reasonKind: snapshot.reasonKind as string | null } : {}),
    ...(hasLinkedId ? { linkedId: snapshot.linkedId as string | null } : {}),
    ...(hasCarry ? { carry: snapshot.carry === null ? null : readPremergeCarry(snapshot.carry) } : {}),
    ...(hasGateFailure
      ? { gateFailure: snapshot.gateFailure === null ? null : readLaneRunGateFailure(snapshot.gateFailure) }
      : {}),
  });
}

/** The entry's identity: its key and runId against the parsed key (§3.5). */
function entryIdentityError(kind: LaneRunJournalEntryKind, snapshot: Record<string, unknown>): string | null {
  const keyError = entryKeyError(kind, snapshot.key);
  if (keyError !== null) {
    return keyError;
  }
  const parsedKey = kind === 'conduct' ? null : parseLaneRunKey(snapshot.key);
  const runIdError = entryRunIdError(kind, parsedKey, snapshot.runId);
  if (runIdError !== null) {
    return runIdError;
  }
  return null;
}

/** The kind-specific payload fields, in the order their helpers pin. */
function entryPayloadError(
  kind: LaneRunJournalEntryKind,
  parsedKey: ParsedLaneRunKey | null,
  snapshot: Record<string, unknown>,
): string | null {
  const modeError = entryModeError(kind, parsedKey, snapshot.mode, snapshot.state);
  if (modeError !== null) {
    return modeError;
  }
  const expectedRevisionError = entryExpectedRevisionError(kind, parsedKey, snapshot.expectedRevision);
  if (expectedRevisionError !== null) {
    return expectedRevisionError;
  }
  const mintedIdError = entryMintedIdError(kind, snapshot.mintedId);
  if (mintedIdError !== null) {
    return mintedIdError;
  }
  const outcomeError = entryOutcomeError(kind, snapshot.outcome);
  if (outcomeError !== null) {
    return outcomeError;
  }
  const reasonCodeError = entryReasonCodeError(kind, snapshot.reasonCode);
  if (reasonCodeError !== null) {
    return reasonCodeError;
  }
  const grantIdError = entryGrantIdError(kind, snapshot.grantId);
  if (grantIdError !== null) {
    return grantIdError;
  }
  const stateError = entryStateError(kind, snapshot.state);
  if (stateError !== null) {
    return stateError;
  }
  return null;
}

/** Options for the versioned entry read; the Proxy detector may be supplied here or positionally. */
export interface ReadLaneRunJournalEntryRecordOptions extends ReadRecordSchemaOptions {
  readonly isProxy?: IsProxy;
}

function resolveJournalReadOptions(
  options: ReadLaneRunJournalEntryRecordOptions | IsProxy | undefined,
  extraDetector: IsProxy | undefined,
): { readonly currentVersion: number; readonly isProxy: IsProxy | undefined } {
  if (typeof options === 'function') {
    return { currentVersion: LANE_RUN_JOURNAL_SCHEMA_VERSION, isProxy: extraDetector ?? options };
  }
  const objectOptions = typeof options === 'object' && options !== null
    ? (options as ReadLaneRunJournalEntryRecordOptions)
    : undefined;
  return {
    currentVersion: objectOptions?.currentVersion ?? LANE_RUN_JOURNAL_SCHEMA_VERSION,
    isProxy: extraDetector ?? objectOptions?.isProxy,
  };
}

/** The versioned stored-record read of a run-journal entry; always stamps `schemaVersion` (absent → 1). */
export function readLaneRunJournalEntryRecord(
  input: unknown,
  options?: ReadLaneRunJournalEntryRecordOptions | IsProxy,
  extraDetector?: IsProxy,
): VersionedRecordRead<LaneRunJournalEntryRecord> {
  try {
    const resolved = resolveJournalReadOptions(options, extraDetector);
    const outcome = readJournalEntryWithVersion(input, resolved.currentVersion, resolved.isProxy);
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason };
    }
    return { ok: true, record: Object.freeze({ ...outcome.entry, schemaVersion: outcome.schemaVersion }) };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}

const ENTRY_KEYS: readonly string[] = [
  'version',
  'entryId',
  'kind',
  'key',
  'runId',
  'recordedAtIso',
  'mode',
  'expectedRevision',
  'mintedId',
  'outcome',
  'reasonCode',
  'detail',
  'grantId',
  'state',
];

/** The stored shape before KF-14a (no `detail`); still read as `detail: null`. */
const LEGACY_ENTRY_KEYS: readonly string[] = ENTRY_KEYS.filter((key) => key !== 'detail');

const ID_MAX_BYTES = 256;
const LEASE_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function entryHeadError(snapshot: Record<string, unknown>): string | null {
  if (snapshot.version !== LANE_RUN_JOURNAL_ENTRY_VERSION) {
    return 'LaneRunJournal version must be 1';
  }
  if (typeof snapshot.entryId !== 'string' || !REQUEST_ID_PATTERN.test(snapshot.entryId)) {
    return 'LaneRunJournal entryId must be a ULID';
  }
  if (!LANE_RUN_JOURNAL_ENTRY_KINDS.includes(snapshot.kind as LaneRunJournalEntryKind)) {
    return 'LaneRunJournal kind must be intent, result or conduct';
  }
  if (
    typeof snapshot.recordedAtIso !== 'string' ||
    !LEASE_ISO_PATTERN.test(snapshot.recordedAtIso) ||
    !isCalendarDateTime(snapshot.recordedAtIso) ||
    Number.isNaN(Date.parse(snapshot.recordedAtIso))
  ) {
    return 'LaneRunJournal recordedAtIso must be an ISO-8601 time with a zone';
  }
  return null;
}

function entryKeyError(kind: LaneRunJournalEntryKind, key: unknown): string | null {
  if (kind === 'conduct') {
    if (key !== null) {
      return 'LaneRunJournal key must be a run journal key for intents and results and null for conduct';
    }
    return null;
  }
  if (parseLaneRunKey(key) === null) {
    return 'LaneRunJournal key must be a run journal key for intents and results and null for conduct';
  }
  return null;
}

function entryRunIdError(
  kind: LaneRunJournalEntryKind,
  parsedKey: ParsedLaneRunKey | null,
  runId: unknown,
): string | null {
  if (parsedKey !== null) {
    if (
      parsedKey.kind === 'step' ||
      parsedKey.kind === 'stop' ||
      parsedKey.kind === 'resume' ||
      parsedKey.kind === 'premerge' ||
      parsedKey.kind === 'merge-enqueue' ||
      parsedKey.kind === 'park-label' ||
      parsedKey.kind === 'claim'
    ) {
      if (runId !== parsedKey.runId) {
        return 'LaneRunJournal runId does not match its key';
      }
      return null;
    }
    if (parsedKey.kind === 'start-resume') {
      if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
        return 'LaneRunJournal runId does not match its key';
      }
      return null;
    }
    if (runId !== null && (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId))) {
      return 'LaneRunJournal runId does not match its key';
    }
    return null;
  }
  if (kind === 'conduct' && (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId))) {
    return 'LaneRunJournal runId does not match its key';
  }
  return null;
}

function entryModeError(
  kind: LaneRunJournalEntryKind,
  parsedKey: ParsedLaneRunKey | null,
  mode: unknown,
  state: unknown,
): string | null {
  if (kind === 'intent' && parsedKey !== null && parsedKey.kind === 'stop') {
    if (mode !== parsedKey.mode) {
      return 'LaneRunJournal mode does not match its key';
    }
    return null;
  }
  // The once-per-run escalation marker is only this conduct shape. A mode on
  // any intent is a stop, so the marker never rides an intent.
  if (
    kind === 'conduct' &&
    state === 'fixing' &&
    ((PARK_ESCALATION_MODES as readonly unknown[]).includes(mode) || mode === SEAT_ESCALATION_MODE)
  ) {
    return null;
  }
  if (mode !== null) {
    return 'LaneRunJournal mode does not match its key';
  }
  return null;
}

function entryExpectedRevisionError(
  kind: LaneRunJournalEntryKind,
  parsedKey: ParsedLaneRunKey | null,
  expectedRevision: unknown,
): string | null {
  if (kind === 'intent' && parsedKey !== null && (parsedKey.kind === 'stop' || parsedKey.kind === 'resume')) {
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) {
      return 'LaneRunJournal expectedRevision must be a positive integer on stop and resume intents and null elsewhere';
    }
    return null;
  }
  if (expectedRevision !== null) {
    return 'LaneRunJournal expectedRevision must be a positive integer on stop and resume intents and null elsewhere';
  }
  return null;
}

function entryMintedIdError(kind: LaneRunJournalEntryKind, mintedId: unknown): string | null {
  if (kind === 'intent') {
    if (mintedId !== null) {
      return idError('mintedId', mintedId);
    }
    return null;
  }
  if (mintedId !== null) {
    return 'LaneRunJournal mintedId must be null except on an intent';
  }
  return null;
}

function entryOutcomeError(kind: LaneRunJournalEntryKind, outcome: unknown): string | null {
  if (kind === 'result') {
    if (!LANE_RUN_JOURNAL_OUTCOMES.includes(outcome as LaneRunJournalOutcome)) {
      return 'LaneRunJournal outcome must be a known outcome on a result and null elsewhere';
    }
    return null;
  }
  if (outcome !== null) {
    return 'LaneRunJournal outcome must be a known outcome on a result and null elsewhere';
  }
  return null;
}

function entryReasonCodeError(kind: LaneRunJournalEntryKind, reasonCode: unknown): string | null {
  if (kind === 'result') {
    if (reasonCode !== null && (typeof reasonCode !== 'string' || !LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(reasonCode))) {
      return 'LaneRunJournal reasonCode must be null or a lowercase token on a result';
    }
    return null;
  }
  if (reasonCode !== null) {
    return 'LaneRunJournal reasonCode must be null or a lowercase token on a result';
  }
  return null;
}

function entryDetailError(snapshot: Record<string, unknown>, present: boolean): string | null {
  if (!present) {
    return null;
  }
  const detail = snapshot.detail;
  if (detail === null) {
    return null;
  }
  // Only a result carries a detail, like a reason code (KF-14a, review).
  if (snapshot.kind !== 'result') {
    return 'LaneRunJournal detail must be null on an intent or conduct entry';
  }
  // The existing token pattern or a declared base branch (`main` or
  // `chain/<lowercase-dashes>`, CB-D2) is accepted; anything else is refused
  // with the unchanged error string.
  if (
    typeof detail !== 'string' ||
    (!LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(detail) && parseBaseBranch(detail) === undefined)
  ) {
    return 'LaneRunJournal detail must be null or a lowercase token';
  }
  return null;
}

/** A request intent's digest (O2c): only on an intent, null or a 64-hex string. */
const ENTRY_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

function entryDigestError(snapshot: Record<string, unknown>, present: boolean): string | null {
  if (!present) {
    return null;
  }
  if (snapshot.kind !== 'intent') {
    return 'LaneRunJournal digest must be null or a 64-hex string on an intent and null elsewhere';
  }
  const digest = snapshot.digest;
  if (digest === null) {
    return null;
  }
  if (typeof digest !== 'string' || !ENTRY_DIGEST_PATTERN.test(digest)) {
    return 'LaneRunJournal digest must be null or a 64-hex string on an intent and null elsewhere';
  }
  return null;
}

/** A result's recorded transition data (O2c): only on a result, null or a valid value. */
function entryReasonKindError(snapshot: Record<string, unknown>, present: boolean): string | null {
  if (!present) {
    return null;
  }
  if (snapshot.kind !== 'result') {
    return 'LaneRunJournal reasonKind must be null or a lowercase token on a result and null elsewhere';
  }
  const reasonKind = snapshot.reasonKind;
  if (reasonKind === null) {
    return null;
  }
  if (typeof reasonKind !== 'string' || !LANE_RUN_JOURNAL_REASON_CODE_PATTERN.test(reasonKind)) {
    return 'LaneRunJournal reasonKind must be null or a lowercase token on a result and null elsewhere';
  }
  return null;
}

/**
 * A premerge carry (U6): only on an intent whose key is the premerge key at the
 * carry's own `toHeadSha`; null or a record `readPremergeCarry` accepts exactly.
 */
function entryCarryError(
  snapshot: Record<string, unknown>,
  present: boolean,
  parsedKey: ParsedLaneRunKey | null,
): string | null {
  if (!present || snapshot.carry === null) {
    return null;
  }
  const message = 'LaneRunJournal carry must be null or a valid carry record on a premerge intent at the carried head';
  if (snapshot.kind !== 'intent' || parsedKey === null || parsedKey.kind !== 'premerge') {
    return message;
  }
  const carry = readPremergeCarry(snapshot.carry);
  if (carry === null || carry.toHeadSha.slice(0, 12) !== parsedKey.head12) {
    return message;
  }
  return null;
}

/** A gate failure (GATEDETAIL): null, or a valid record on a `completed` / `gate-failed` result only. */
function entryGateFailureError(snapshot: Record<string, unknown>, present: boolean): string | null {
  if (!present || snapshot.gateFailure === null) {
    return null;
  }
  const message = 'LaneRunJournal gateFailure must be null or a valid record on a completed gate-failed result';
  if (snapshot.kind !== 'result' || snapshot.outcome !== 'completed' || snapshot.reasonCode !== 'gate-failed') {
    return message;
  }
  return readLaneRunGateFailure(snapshot.gateFailure) === null ? message : null;
}

function entryLinkedIdError(snapshot: Record<string, unknown>, present: boolean): string | null {
  if (!present) {
    return null;
  }
  if (snapshot.kind !== 'result') {
    return 'LaneRunJournal linkedId must be null except on a result';
  }
  const linkedId = snapshot.linkedId;
  if (linkedId === null) {
    return null;
  }
  return idError('linkedId', linkedId);
}

function entryGrantIdError(kind: LaneRunJournalEntryKind, grantId: unknown): string | null {
  if (kind === 'result') {
    if (grantId !== null) {
      return idError('grantId', grantId);
    }
    return null;
  }
  if (grantId !== null) {
    return 'LaneRunJournal grantId must be null except on a result';
  }
  return null;
}

function entryStateError(kind: LaneRunJournalEntryKind, state: unknown): string | null {
  if (kind === 'conduct') {
    if (typeof state !== 'string' || !LANE_RUN_STATES.includes(state as LaneRunStateValue)) {
      return 'LaneRunJournal state must be a lane run state on conduct and null elsewhere';
    }
    return null;
  }
  if (state !== null) {
    return 'LaneRunJournal state must be a lane run state on conduct and null elsewhere';
  }
  return null;
}

export const LANE_RUN_JOURNAL_REFUSALS = [
  'stop-mode-mismatch', 'invalid-entry', 'duplicate-entry-id', 'stop-already-requested',
  'stop-already-forced', 'duplicate-key', 'result-without-intent', 'result-after-final',
  // FT2: a fenced append whose token is stale, malformed or unverifiable.
  'stale-fence',
  // A fenced append whose token is good, but the store has no room left for the marks of unfinished runs.
  'fence-mark-full',
  // CRI C8: an append whose caller-supplied precondition did not hold on the journal under the guard.
  'precondition-failed',
] as const;
export type LaneRunJournalRefusal = (typeof LANE_RUN_JOURNAL_REFUSALS)[number];

export type LaneRunJournalAppendDecision =
  | { readonly ok: true; readonly entry: LaneRunJournalEntryRecord }
  | { readonly ok: false; readonly reason: LaneRunJournalRefusal; readonly detail: string | null };

/** Pure: `existing` is the whole journal in append order (already validated). Never throws. */
export function prepareLaneRunJournalAppend(
  existing: readonly LaneRunJournalEntryRecord[],
  input: unknown,
): LaneRunJournalAppendDecision {
  // 1. Stop mode first, before validation, so a mismatched stop gets its typed reason.
  if (stopModeMismatchOf(input)) {
    return { ok: false, reason: 'stop-mode-mismatch', detail: null };
  }

  // 2. Validation.
  const read = readLaneRunJournalEntry(input);
  if (!read.ok) {
    return { ok: false, reason: 'invalid-entry', detail: read.error };
  }
  const entry = read.entry;

  // 3. Keyed refusals, in check order: entry id, stop intents, duplicate intent key, result.
  const refusal = appendRefusal(existing, entry);
  if (refusal !== null) {
    return refusal;
  }

  // 4. Conduct: no further check. 5. Append.
  return { ok: true, entry };
}

type LaneRunJournalAppendRefusal =
  | { readonly ok: false; readonly reason: LaneRunJournalRefusal; readonly detail: string | null }
  | null;

function appendRefusal(
  existing: readonly LaneRunJournalEntryRecord[],
  entry: LaneRunJournalEntryRecord,
): LaneRunJournalAppendRefusal {
  // Entry id uniqueness.
  if (hasDuplicateEntryId(existing, entry.entryId)) {
    return { ok: false, reason: 'duplicate-entry-id', detail: null };
  }

  // Stop intents: the per-run strongest-stop refusal, before the key check.
  if (entry.kind === 'intent' && entry.mode !== null) {
    const reason = stopIntentRefusal(existing, entry);
    if (reason !== null) {
      return { ok: false, reason, detail: null };
    }
    return null;
  }

  // Any other intent: the same key already present.
  if (entry.kind === 'intent' && entry.mode === null && hasDuplicateIntentKey(existing, entry.key)) {
    return { ok: false, reason: 'duplicate-key', detail: null };
  }

  // Result: needs its intent, the same run, and nothing after a final result.
  if (entry.kind === 'result') {
    return resultRefusal(existing, entry);
  }

  return null;
}

function hasDuplicateEntryId(
  existing: readonly LaneRunJournalEntryRecord[],
  entryId: string,
): boolean {
  for (const existingEntry of existing) {
    if (existingEntry.entryId === entryId) {
      return true;
    }
  }
  return false;
}

function hasDuplicateIntentKey(
  existing: readonly LaneRunJournalEntryRecord[],
  key: string | null,
): boolean {
  for (const existingEntry of existing) {
    if (existingEntry.kind === 'intent' && existingEntry.key === key) {
      return true;
    }
  }
  return false;
}

function stopModeMismatchOf(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) {
    return false;
  }
  let kind: unknown;
  let key: unknown;
  let mode: unknown;
  try {
    const readField = (name: string): unknown => {
      const descriptor = Reflect.getOwnPropertyDescriptor(input, name);
      return descriptor?.value;
    };
    kind = readField('kind');
    key = readField('key');
    mode = readField('mode');
  } catch {
    return false;
  }
  if (kind !== 'intent' || typeof key !== 'string') {
    return false;
  }
  const parsed = parseLaneRunKey(key);
  return parsed !== null && parsed.kind === 'stop' && mode !== parsed.mode;
}

function strongestStopMode(existing: readonly LaneRunJournalEntryRecord[], runId: string | null): LaneRunStopKeyMode | null {
  let strongest: LaneRunStopKeyMode | null = null;
  for (const existingEntry of existing) {
    if (existingEntry.kind === 'intent' && existingEntry.mode !== null && existingEntry.runId === runId) {
      if (existingEntry.mode === 'force') {
        strongest = 'force';
      } else if (strongest !== 'force') {
        strongest = 'graceful';
      }
    }
  }
  return strongest;
}

function stopIntentRefusal(
  existing: readonly LaneRunJournalEntryRecord[],
  entry: LaneRunJournalEntryRecord,
): LaneRunJournalRefusal | null {
  const strongest = strongestStopMode(existing, entry.runId);
  if (entry.mode === 'force') {
    return strongest === 'force' ? 'stop-already-requested' : null;
  }
  if (entry.mode === 'graceful') {
    if (strongest === 'force') {
      return 'stop-already-forced';
    }
    if (strongest === 'graceful') {
      return 'stop-already-requested';
    }
  }
  return null;
}

function resultRefusal(
  existing: readonly LaneRunJournalEntryRecord[],
  entry: LaneRunJournalEntryRecord,
): LaneRunJournalAppendRefusal {
  let intent: LaneRunJournalEntryRecord | null = null;
  for (const existingEntry of existing) {
    if (existingEntry.kind === 'intent' && existingEntry.key === entry.key) {
      intent = existingEntry;
      break;
    }
  }
  if (intent === null) {
    return { ok: false, reason: 'result-without-intent', detail: null };
  }
  if (intent.runId !== entry.runId) {
    return { ok: false, reason: 'invalid-entry', detail: 'LaneRunJournal result runId must equal its intent\'s' };
  }
  // UN1: `uncertain` is only a result on an uncertain step (dispatch, push, merge-enqueue,
  // premerge); on any other declared step — e.g. `gate`, which keeps its own automatic retry —
  // the entry is invalid.
  if (entry.outcome === 'uncertain') {
    const parsed = parseLaneRunKey(entry.key);
    const step = parsed?.kind === 'step'
      ? parsed.step
      : (parsed?.kind === 'premerge' || parsed?.kind === 'merge-enqueue') ? parsed.kind : null;
    if (!isUncertainStep(step)) {
      return { ok: false, reason: 'invalid-entry', detail: 'LaneRunJournal uncertain result requires an uncertain step (dispatch, push, merge-enqueue, premerge)' };
    }
  }
  for (const existingEntry of existing) {
    if (existingEntry.kind === 'result' && existingEntry.key === entry.key && isClosedByFinalResult(existingEntry)) {
      return { ok: false, reason: 'result-after-final', detail: null };
    }
  }
  return null;
}

/** Whether an existing result closes its key: every outcome except `ambiguous` and `uncertain`
 *  (UN1: `uncertain` extends `ambiguous` for interrupted side effects), and except `not-started`
 *  on the request channel (O2c), where a not-started result does not move the request and a later
 *  final result is still allowed. */
function isClosedByFinalResult(entry: LaneRunJournalEntryRecord): boolean {
  if (entry.outcome === 'ambiguous' || entry.outcome === 'uncertain') {
    return false;
  }
  if (entry.outcome === 'not-started') {
    const parsed = parseLaneRunKey(entry.key);
    return parsed?.kind !== 'request';
  }
  return true;
}

export interface LaneRunJournalStopFacts {
  readonly stopMode: LaneRunStopKeyMode | null;     // strongest over the run's stop intents; null when none
  readonly stopRequestedAtIso: string | null;       // recordedAtIso of the run's first stop intent
}

export function laneRunJournalStopFacts(entries: readonly LaneRunJournalEntryRecord[], runId: string): LaneRunJournalStopFacts {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return { stopMode: null, stopRequestedAtIso: null };
  }
  let stopMode: LaneRunStopKeyMode | null = null;
  let stopRequestedAtIso: string | null = null;
  for (const entry of entries) {
    if (entry.kind === 'intent' && entry.mode !== null && entry.runId === runId) {
      stopRequestedAtIso ??= entry.recordedAtIso;
      if (entry.mode === 'force') {
        stopMode = 'force';
      } else if (stopMode !== 'force') {
        stopMode = 'graceful';
      }
    }
  }
  return { stopMode, stopRequestedAtIso };
}

/** Upper bound on the journal entries `pendingStopIntentKeys` reads in one call. */
export const LANE_RUN_STOP_INTENT_SCAN_MAX = 10_000;

/**
 * The unique stop-intent keys of `runId` that have no final result, in append order.
 * Untrusted `entries` is read ONCE through `snapshotPlainData` and every later read is of
 * that snapshot; two linear passes bounded by `LANE_RUN_STOP_INTENT_SCAN_MAX`. Never throws:
 * an invalid `runId`, a missing or invalid Proxy detector, non-array or refused snapshot, and
 * a sparse or over-bound array all return `[]`. Without a trusted detector no object is
 * reflected, so a Proxy cannot run a trap. Dense-array holes are refused by the snapshot
 * without invoking any getter.
 */
export function pendingStopIntentKeys(
  entries: unknown,
  runId: unknown,
  isProxy?: IsProxy,
): readonly string[] {
  if (typeof isProxy !== 'function') {
    return [];
  }
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return [];
  }
  const snapshot = snapshotPlainData(entries, isProxy, {
    maxDepth: 4,
    maxKeys: 32,
    maxArrayLength: LANE_RUN_STOP_INTENT_SCAN_MAX,
    maxNodes: LANE_RUN_STOP_INTENT_SCAN_MAX * 20,
    maxStringLength: 4096,
  });
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return [];
  }
  const items = snapshot.value;
  const closed = collectClosedResultKeys(items);
  return collectPendingStopIntentKeys(items, runId, closed);
}

function snapshotRecord(item: unknown): Record<string, unknown> | null {
  return typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : null;
}

function collectClosedResultKeys(items: readonly unknown[]): Set<string> {
  const closed = new Set<string>();
  for (const item of items) {
    const entry = snapshotRecord(item);
    if (
      entry !== null &&
      entry.kind === 'result' &&
      typeof entry.key === 'string' &&
      isKnownFinalStopResultOutcome(entry.outcome)
    ) {
      closed.add(entry.key);
    }
  }
  return closed;
}

/**
 * Whether one result outcome is a known final outcome for a stop key. A
 * malformed outcome is not evidence that the intent closed, so it leaves the
 * stop intent pending.
 */
function isKnownFinalStopResultOutcome(outcome: unknown): boolean {
  return typeof outcome === 'string'
    && (LANE_RUN_JOURNAL_OUTCOMES as readonly string[]).includes(outcome)
    && !isNonFinalLaneRunOutcome(outcome);
}

function collectPendingStopIntentKeys(
  items: readonly unknown[],
  runId: string,
  closed: ReadonlySet<string>,
): readonly string[] {
  const pending: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const entry = snapshotRecord(item);
    if (
      entry === null ||
      entry.kind !== 'intent' ||
      entry.runId !== runId ||
      typeof entry.key !== 'string'
    ) {
      continue;
    }
    if (seen.has(entry.key) || closed.has(entry.key) || parseLaneRunKey(entry.key)?.kind !== 'stop') {
      continue;
    }
    seen.add(entry.key);
    pending.push(entry.key);
  }
  return pending;
}

export interface LaneRunJournalPendingIntent {
  readonly key: string;
  readonly step: LaneRunKeyStep;
  readonly reconciliation: 'unread' | 'ambiguous';
  /**
   * UN1: present and `true` only when the key's latest result is `uncertain`, so a consumer can tell an
   * interrupted side effect from a plain `ambiguous` result. Absent otherwise.
   */
  readonly uncertain?: true;
}

/**
 * §3.5: the run's last step-key intent with no final result: `unread` when it has no result,
 * `ambiguous` when its results are all `ambiguous`; null when every step intent has a final result.
 * Control keys (stop, resume, request, reaper) are never pending: they are not external actions.
 */
export function laneRunJournalPendingIntent(entries: readonly LaneRunJournalEntryRecord[], runId: string): LaneRunJournalPendingIntent | null {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }
  let pending: LaneRunJournalPendingIntent | null = null;
  for (const entry of entries) {
    const stepIntent = pendingStepIntent(entries, entry, runId);
    if (stepIntent !== null) {
      pending = stepIntent;
    }
  }
  return pending;
}

function pendingStepIntent(
  entries: readonly LaneRunJournalEntryRecord[],
  entry: LaneRunJournalEntryRecord,
  runId: string,
): LaneRunJournalPendingIntent | null {
  if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
    return null;
  }
  const parsed = parseLaneRunKey(entry.key);
  if (parsed?.kind === 'premerge' || parsed?.kind === 'merge-enqueue') {
    if (entryHasFinalResult(entries, entry.key)) {
      return null;
    }
    return {
      key: entry.key,
      step: parsed.kind,
      reconciliation: entryHasAnyResult(entries, entry.key) ? 'ambiguous' : 'unread',
      ...uncertainMark(entries, entry.key),
    };
  }
  if (parsed?.kind !== 'step') {
    return null;
  }
  if (entryHasFinalResult(entries, entry.key)) {
    return null;
  }
  return {
    key: entry.key,
    step: parsed.step,
    reconciliation: entryHasAnyResult(entries, entry.key) ? 'ambiguous' : 'unread',
    ...uncertainMark(entries, entry.key),
  };
}

/** `{ uncertain: true }` when the key's latest result is `uncertain`, else nothing. */
function uncertainMark(entries: readonly LaneRunJournalEntryRecord[], key: string): { readonly uncertain?: true } {
  let latest: unknown = null;
  for (const other of entries) {
    if (other.kind === 'result' && other.key === key) {
      latest = other.outcome;
    }
  }
  return latest === 'uncertain' ? { uncertain: true } : {};
}

function entryHasFinalResult(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  for (const other of entries) {
    if (other.kind === 'result' && other.key === key && isNonFinalLaneRunOutcome(other.outcome) === false) {
      return true;
    }
  }
  return false;
}

/**
 * UN1: whether a result outcome leaves its key open for a later final result —
 * true for `ambiguous` and for `uncertain` (an interrupted side effect whose
 * landing is unproven). Every site that would treat an `uncertain` result as
 * final must read through this predicate instead of an inline `!== 'ambiguous'`.
 */
export function isNonFinalLaneRunOutcome(outcome: unknown): boolean {
  return outcome === 'ambiguous' || outcome === 'uncertain';
}

function entryHasAnyResult(entries: readonly LaneRunJournalEntryRecord[], key: string): boolean {
  for (const other of entries) {
    if (other.kind === 'result' && other.key === key) {
      return true;
    }
  }
  return false;
}

/** The state of the run's last conduct entry; 'ready' when it has none. */
export function laneRunJournalState(entries: readonly LaneRunJournalEntryRecord[], runId: string): LaneRunStateValue {
  if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) {
    return 'ready';
  }
  let state: LaneRunStateValue = 'ready';
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.runId === runId && entry.state !== null) {
      state = entry.state;
    }
  }
  return state;
}

/**
 * §3.9.1 dispatchResult for one dispatch key: 'none' with no intent; 'not-started' when its final
 * result is 'not-started', 'refused' or 'dry-run'; 'started' otherwise (no result, ambiguous, or any
 * other final outcome).
 */
export function laneRunJournalDispatchResult(entries: readonly LaneRunJournalEntryRecord[], dispatchKey: string): 'none' | 'not-started' | 'started' {
  if (typeof dispatchKey !== 'string' || parseLaneRunKey(dispatchKey) === null) {
    return 'none';
  }
  let hasIntent = false;
  let finalOutcome: LaneRunJournalOutcome | null = null;
  for (const entry of entries) {
    if (entry.key !== dispatchKey) {
      continue;
    }
    if (entry.kind === 'intent') {
      hasIntent = true;
    } else if (entry.kind === 'result' && !isNonFinalLaneRunOutcome(entry.outcome)) {
      finalOutcome = entry.outcome;
    }
  }
  if (!hasIntent) {
    return 'none';
  }
  if (finalOutcome === 'not-started' || finalOutcome === 'refused' || finalOutcome === 'dry-run') {
    return 'not-started';
  }
  return 'started';
}

function idError(field: string, value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    new TextEncoder().encode(value).byteLength > ID_MAX_BYTES
  ) {
    return 'LaneRunJournal ' + field + ' must be a non-empty id of at most 256 bytes';
  }
  if (containsSecretShape(value)) {
    return 'LaneRunJournal ' + field + ' contains a secret-shaped value and was refused';
  }
  return null;
}

