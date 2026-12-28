/**
 * Pure salvage-resume request guard: reads a resume `StartLaneRunRequest` once
 * through `snapshotPlainData`, validates its exact shape — the request's own
 * fields and every field the brief contract declares required — computes the
 * canonical `start-resume/v1` request digest, and decides from already-read
 * run-journal entries whether a salvage-resume start is new, a retry of an
 * open one, a retry of a completed one, a conflict, or exhausted. No I/O, no
 * writes; every refusal is a typed result, never a thrown error.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { parseSeatTool } from '../../domain/execution-records.js';
import { laneRunStartResumeKey, parseLaneRunKey } from '../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { isSafeConductorBranch, LANE_RUN_ID_PATTERN, resumedRunIdFromBranch } from '../../domain/lane-run-records.js';
import type { LaneRunTier } from '../../domain/lane-run-records.js';
import { isCalendarDateTime } from '../../domain/plain-record-reads.js';
import { ATTEMPT_ID_PATTERN } from '../../domain/start-incomplete-fact.js';
import type {
  StartLaneRunRequest,
  StartLaneRunResumeHandover,
  StartLaneRunResumeRequest,
} from '../ports/in/StartLaneRunPort.in-port.js';
import { PROSE_MARKDOWN_MAX_BYTES } from './PrepareBriefPackageUseCase.use-case.js';

const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** 16 start-resume ordinals, 0 to 15; the journal scan never walks more. */
const START_RESUME_ORDINAL_COUNT = 16;

/** A commit id is either SHA-1 (40) or SHA-256 (64) lowercase hex. */
const COMMIT_HEX_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Non-final result outcomes: the key remains open until a final result lands. */
const NON_FINAL_OUTCOMES: readonly string[] = ['ambiguous', 'uncertain'];

/** Final outcomes a start-resume key may hold. */
const START_RESUME_FINAL_OUTCOMES: readonly string[] = [
  'completed', 'refused', 'not-started', 'cancelled-unstarted',
];

/** The exact own keys of a resume request (`StartLaneRunRequest` with its `resume`). */
const REQUEST_KEYS: readonly string[] = [
  'runId', 'attemptId', 'tier', 'runPolicyRevision', 'brief', 'nowIso', 'resume',
];

/**
 * The brief's required text fields (`PrepareBriefPackageRequest`): a brief
 * that misses one of them names no work order, lane, repository or policy
 * revision, so the resume it carries cannot be identified and is refused.
 */
const REQUIRED_BRIEF_STRINGS: readonly string[] = [
  'workOrderId',
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'policyRevision',
  'independentReviewer',
];

/** The brief's required arrays of strings that may be empty; `ownedPaths` may not and is checked on its own. */
const REQUIRED_BRIEF_STRING_ARRAYS: readonly string[] = [
  'permissions',
  'acceptanceChecks',
  'expectedArtifacts',
  'ownerDecisionReferences',
];

/** The brief's required positive whole limits (`PrepareBriefPackageRequest`). */
const REQUIRED_BRIEF_LIMITS: readonly string[] = ['stepLimit', 'timeLimitSeconds'];

/** The text fields of one context decision (`BriefContextDecision`). */
const CONTEXT_DECISION_TEXT_FIELDS: readonly string[] = [
  'proposalId',
  'knowledgeEntryId',
  'version',
  'proposedBecause',
  'decisionBecause',
];

/** The text fields of the frozen model assignment besides its model. */
const MODEL_ASSIGNMENT_TEXT_FIELDS: readonly string[] = ['variant', 'fallbackModel'];

/**
 * Whether the frozen snapshot carries a prototype-polluting key
 * (`__proto__`, `constructor`, `prototype`) anywhere. Walks only plain
 * objects and arrays returned by `snapshotPlainData`, using `Object.keys`;
 * no reflection calls. Never throws on snapshot output.
 */
export function hasReservedKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasReservedKey(item));
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (RESERVED_KEYS.includes(key) || hasReservedKey(record[key])) {
      return true;
    }
  }
  return false;
}

/** A plain object as `snapshotPlainData` produces it (null-prototype, frozen). */
function isSnapshotObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  if (keys.length !== expected.length) {
    return false;
  }
  const expectedKeys = new Set(expected);
  return keys.every((key) => expectedKeys.has(key));
}

export type ReadStartLaneRunResumeRefusal =
  | 'invalid-request'
  | 'handover-unreadable'
  | 'branch-not-conductor';

export type ReadStartLaneRunResumeResult =
  | {
      readonly ok: true;
      readonly request: StartLaneRunRequest;
      readonly resume: StartLaneRunResumeRequest;
      readonly handoverMarkdown: string;
    }
  | { readonly ok: false; readonly reason: ReadStartLaneRunResumeRefusal };

const INVALID_REQUEST: { readonly ok: false; readonly reason: 'invalid-request' } = Object.freeze({
  ok: false,
  reason: 'invalid-request',
});

const HANDOVER_UNREADABLE: { readonly ok: false; readonly reason: 'handover-unreadable' } = Object
  .freeze({ ok: false, reason: 'handover-unreadable' });

/**
 * Read a resume `StartLaneRunRequest` once. The raw value is touched by
 * exactly one call — `snapshotPlainData` with the trusted `isProxy` detector —
 * and every later read uses the frozen snapshot. Any hostile, malformed,
 * prototype-polluting or oversized input is a typed refusal; never throws.
 */
export function readStartLaneRunResumeRequest(
  requested: unknown,
  isProxy: IsProxy,
): ReadStartLaneRunResumeResult {
  if (typeof isProxy !== 'function') {
    return INVALID_REQUEST;
  }
  const snap = snapshotPlainData(requested, isProxy, {
    maxStringLength: PROSE_MARKDOWN_MAX_BYTES,
  });
  if (!snap.ok) {
    if (snap.reason === 'too-long' && snap.path === 'resume.handover.markdown') {
      return HANDOVER_UNREADABLE;
    }
    return INVALID_REQUEST;
  }
  if (!isSnapshotObject(snap.value) || hasReservedKey(snap.value)) {
    return INVALID_REQUEST;
  }
  const request = snap.value;
  if (!isValidRequestFields(request)) {
    return INVALID_REQUEST;
  }
  const resumeRead = readResume(request);
  if (!resumeRead.ok) {
    return resumeRead;
  }
  return {
    ok: true,
    request: request as unknown as StartLaneRunRequest,
    resume: {
      fromBranch: resumeRead.fromBranch,
      fromHead: resumeRead.fromHead,
      handover: resumeRead.handover,
    },
    handoverMarkdown: resumeRead.handoverMarkdown,
  };
}

type ReadResumeResult =
  | {
      readonly ok: true;
      readonly fromBranch: string;
      readonly fromHead: string;
      readonly handover: StartLaneRunResumeHandover;
      readonly handoverMarkdown: string;
    }
  | { readonly ok: false; readonly reason: ReadStartLaneRunResumeRefusal };

function isValidRequestFields(request: Record<string, unknown>): boolean {
  if (!hasExactKeys(request, REQUEST_KEYS)) {
    return false;
  }
  if (typeof request.runId !== 'string' || !LANE_RUN_ID_PATTERN.test(request.runId)) {
    return false;
  }
  if (typeof request.attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(request.attemptId)) {
    return false;
  }
  if (request.tier !== 1 && request.tier !== 2) {
    return false;
  }
  if (
    typeof request.runPolicyRevision !== 'string'
    || request.runPolicyRevision.trim().length === 0
  ) {
    return false;
  }
  if (typeof request.nowIso !== 'string' || !isCalendarDateTime(request.nowIso)) {
    return false;
  }
  return isValidBriefShape(request.brief);
}

function readResume(request: Record<string, unknown>): ReadResumeResult {
  const resume = request.resume;
  if (
    !isSnapshotObject(resume)
    || !hasExactKeys(resume, ['fromBranch', 'fromHead', 'handover'])
  ) {
    return INVALID_REQUEST;
  }
  const fromBranch = resume.fromBranch;
  if (typeof fromBranch !== 'string') {
    return INVALID_REQUEST;
  }
  if (!isSafeConductorBranch(fromBranch)) {
    return { ok: false, reason: 'branch-not-conductor' };
  }
  if (
    typeof request.runId === 'string'
    && resumedRunIdFromBranch(fromBranch) === request.runId
  ) {
    return INVALID_REQUEST;
  }
  if (typeof resume.fromHead !== 'string' || !COMMIT_HEX_PATTERN.test(resume.fromHead)) {
    return INVALID_REQUEST;
  }
  return readHandover(resume.handover, fromBranch, resume.fromHead);
}

function readHandover(
  handover: unknown,
  fromBranch: string,
  fromHead: string,
): ReadResumeResult {
  if (!isSnapshotObject(handover)) {
    return INVALID_REQUEST;
  }
  const status = handover.status;
  if (status === 'unreadable') {
    if (!hasExactKeys(handover, ['status'])) {
      return INVALID_REQUEST;
    }
    return HANDOVER_UNREADABLE;
  }
  if (status === 'read') {
    if (
      !hasExactKeys(handover, ['status', 'markdown'])
      || typeof handover.markdown !== 'string'
    ) {
      return INVALID_REQUEST;
    }
    if (Buffer.byteLength(handover.markdown, 'utf8') > PROSE_MARKDOWN_MAX_BYTES) {
      return HANDOVER_UNREADABLE;
    }
    return {
      ok: true,
      fromBranch,
      fromHead,
      handover: { status: 'read', markdown: handover.markdown },
      handoverMarkdown: handover.markdown,
    };
  }
  return INVALID_REQUEST;
}

/**
 * The brief of a resume request: a plain object whose prose is a string and
 * which carries every field `PrepareBriefPackageRequest` declares required.
 * A brief that misses one of them — `workOrderId` above all — cannot name
 * the work, the lane or the policy the resumed attempt runs under, so the
 * guard refuses it instead of starting from an unidentified brief.
 */
function isValidBriefShape(brief: unknown): boolean {
  if (!isSnapshotObject(brief) || typeof brief.proseMarkdown !== 'string') {
    return false;
  }
  if (!REQUIRED_BRIEF_STRINGS.every((field) => isNonEmptyText(brief[field]))) {
    return false;
  }
  if (!REQUIRED_BRIEF_STRING_ARRAYS.every((field) => isStringArray(brief[field]))) {
    return false;
  }
  if (!REQUIRED_BRIEF_LIMITS.every((field) => isPositiveLimit(brief[field]))) {
    return false;
  }
  // A brief owns at least one path: the lane's diff check has nothing to
  // check otherwise, and the prepare step refuses such a brief too.
  if (!isStringArray(brief.ownedPaths) || brief.ownedPaths.length === 0) {
    return false;
  }
  if (!isModelAssignment(brief.modelAssignment)) {
    return false;
  }
  if (!isStringRecord(brief.resourceBounds)) {
    return false;
  }
  return isContextDecisions(brief.contextDecisions);
}

/** A non-empty string: the blank value of a required text field is refused. */
function isNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * A dense array of strings. The snapshot refuses a sparse array before this
 * runs, so every index of the array is present and `every` reads all of it.
 */
function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** A positive whole number: the brief's step and time limits. */
function isPositiveLimit(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** A plain object whose every value is a string: the brief's resource bounds. */
function isStringRecord(value: unknown): boolean {
  return isSnapshotObject(value) && Object.keys(value).every((key) => typeof value[key] === 'string');
}

/** The frozen model assignment: a model, its variant, its fallback and a declared seat tool. */
function isModelAssignment(value: unknown): boolean {
  if (!isSnapshotObject(value) || !isNonEmptyText(value.model)) {
    return false;
  }
  if (!MODEL_ASSIGNMENT_TEXT_FIELDS.every((field) => typeof value[field] === 'string')) {
    return false;
  }
  if (parseSeatTool(value.seatTool) === undefined) {
    return false;
  }
  return value.agent === undefined || typeof value.agent === 'string';
}

/** The brief's context decisions: an array whose every entry names its answer. */
function isContextDecisions(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => isContextDecision(item));
}

function isContextDecision(value: unknown): boolean {
  if (!isSnapshotObject(value) || typeof value.accepted !== 'boolean') {
    return false;
  }
  return CONTEXT_DECISION_TEXT_FIELDS.every((field) => typeof value[field] === 'string');
}

/** The fields the `start-resume/v1` request digest covers. */
export interface StartResumeDigestInput {
  readonly runId: string;
  readonly attemptId: string;
  readonly tier: LaneRunTier;
  readonly runPolicyRevision: string;
  readonly fromBranch: string;
  readonly fromHead: string;
  /** The composed handover text (status and markdown) as frozen for the run. */
  readonly composedHandover: string;
  readonly canonicalBriefDigest: string;
}

export interface StartResumeRequestDigest {
  readonly requestDigest: string;
  readonly branchDigest12: string;
  readonly head12: string;
}

/** The canonical `start-resume/v1` digests of one salvage-resume request. */
export function computeStartResumeRequestDigest(
  input: StartResumeDigestInput,
  computeDigest: (content: string) => string,
): StartResumeRequestDigest {
  const requestDigest = computeDigest(JSON.stringify([
    'start-resume/v1',
    input.runId,
    input.attemptId,
    input.tier,
    input.runPolicyRevision,
    input.fromBranch,
    input.fromHead,
    computeDigest(input.composedHandover),
    input.canonicalBriefDigest,
  ]));
  return {
    requestDigest,
    branchDigest12: computeDigest(input.fromBranch).slice(0, 12),
    head12: input.fromHead.slice(0, 12),
  };
}

export type StartResumeJournalDecision =
  | { readonly decision: 'new'; readonly key: string; readonly ordinal: number }
  | { readonly decision: 'same-open'; readonly key: string; readonly ordinal: number }
  | { readonly decision: 'same-completed'; readonly key: string; readonly ordinal: number }
  | { readonly decision: 'conflict' }
  | { readonly decision: 'exhausted' };

export interface StartResumeJournalStateInput {
  readonly runId: string;
  readonly requestDigest: string;
  readonly branchDigest12: string;
  readonly head12: string;
  readonly runEntries: readonly LaneRunJournalEntryRecord[];
  readonly entriesForKey: (key: string) => readonly LaneRunJournalEntryRecord[];
}

const CONFLICT: { readonly decision: 'conflict' } = Object.freeze({ decision: 'conflict' });

interface KeyEntryClassification {
  readonly intents: readonly LaneRunJournalEntryRecord[];
  readonly finalResult: LaneRunJournalEntryRecord | null;
  readonly damaged: boolean;
}

function classifyResult(
  entry: LaneRunJournalEntryRecord,
  hasFinal: boolean,
): { damaged: boolean; isFinal: boolean } {
  const outcome: unknown = entry.outcome;
  if (typeof outcome !== 'string') {
    return { damaged: true, isFinal: false };
  }
  if (NON_FINAL_OUTCOMES.includes(outcome)) {
    return { damaged: hasFinal, isFinal: false };
  }
  if (!START_RESUME_FINAL_OUTCOMES.includes(outcome)) {
    return { damaged: true, isFinal: false };
  }
  if (hasFinal) {
    return { damaged: true, isFinal: false };
  }
  return { damaged: false, isFinal: true };
}

function classifyEntries(entries: readonly LaneRunJournalEntryRecord[]): KeyEntryClassification {
  const intents: LaneRunJournalEntryRecord[] = [];
  let resultCount = 0;
  let finalResult: LaneRunJournalEntryRecord | null = null;
  let damaged = false;
  for (const entry of entries) {
    if (entry.kind === 'intent') {
      intents.push(entry);
      if (typeof entry.mintedId !== 'string' || !entry.mintedId.startsWith('req:')) {
        damaged = true;
      }
      continue;
    }
    if (entry.kind !== 'result') {
      damaged = true;
      continue;
    }
    resultCount += 1;
    const classified = classifyResult(entry, finalResult !== null);
    if (classified.damaged) {
      damaged = true;
    } else if (classified.isFinal) {
      finalResult = entry;
    }
  }
  if (intents.length > 1 || (resultCount > 0 && intents.length === 0)) {
    damaged = true;
  }
  return { intents, finalResult, damaged };
}

/**
 * Whether one run's already-read journal entries make a salvage-resume start
 * impossible before any ordinal is scanned: a damaged `start-resume` record,
 * or an open `start-resume` intent of this run that is not exactly the
 * request being retried. Unrelated journal keys are skipped.
 */
function runEntriesConflict(
  input: StartResumeJournalStateInput,
): boolean {
  const expectedMintedId = 'req:' + input.requestDigest;
  const grouped = new Map<string, { readonly entries: LaneRunJournalEntryRecord[]; readonly parsed: NonNullable<ReturnType<typeof parseLaneRunKey>> }>();
  for (const entry of input.runEntries) {
    if (entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'start-resume') {
      continue;
    }
    const group = grouped.get(entry.key) ?? { entries: [], parsed };
    group.entries.push(entry);
    grouped.set(entry.key, group);
  }
  for (const { entries, parsed } of grouped.values()) {
    const group = classifyEntries(entries);
    if (group.damaged) {
      return true;
    }
    if (group.intents.length === 0 || group.finalResult !== null) {
      continue;
    }
    const intent = group.intents[0]!;
    const forRequestedHead = parsed.kind === 'start-resume'
      && parsed.branchDigest12 === input.branchDigest12
      && parsed.head12 === input.head12;
    if (
      !forRequestedHead
      || intent.mintedId !== expectedMintedId
      || intent.runId !== input.runId
    ) {
      return true;
    }
  }
  return false;
}

function decideOrdinal(
  entries: readonly LaneRunJournalEntryRecord[],
  input: StartResumeJournalStateInput,
): 'free' | 'pass-over' | 'same-open' | 'same-completed' | 'conflict' {
  const group = classifyEntries(entries);
  if (group.damaged) {
    return 'conflict';
  }
  if (group.intents.length === 0) {
    return 'free';
  }
  const intent = group.intents[0]!;
  const expectedMintedId = 'req:' + input.requestDigest;
  const matches = intent.mintedId === expectedMintedId && intent.runId === input.runId;
  if (group.finalResult === null) {
    return matches ? 'same-open' : 'conflict';
  }
  if (group.finalResult.outcome === 'completed') {
    return matches ? 'same-completed' : 'conflict';
  }
  return 'pass-over';
}

/**
 * Decide a salvage-resume start from already-read journal entries: `new`
 * (first free ordinal), `same-open` (retry of this exact open request),
 * `same-completed` (retry of this exact completed request), `conflict`
 * (another run or request holds or held the branch, or a record is damaged),
 * or `exhausted` (all 16 ordinals used by closed intents). Pure; skips
 * unrelated journal keys.
 *
 * Every ordinal is read before a decision is accepted: a conflict or a
 * damaged record on a higher ordinal is never missed by accepting the first
 * match. The first ordinal that holds this exact request decides `same-open`
 * or `same-completed`; a free ordinal decides `new` only when no ordinal
 * holds it, and a conflict on any ordinal decides `conflict`.
 */
export function decideStartResumeJournalState(
  input: StartResumeJournalStateInput,
): StartResumeJournalDecision {
  if (runEntriesConflict(input)) {
    return CONFLICT;
  }
  let free: { key: string; ordinal: number } | null = null;
  let match: {
    readonly decision: 'same-open' | 'same-completed';
    readonly key: string;
    readonly ordinal: number;
  } | null = null;
  for (let ordinal = 0; ordinal < START_RESUME_ORDINAL_COUNT; ordinal += 1) {
    const built = laneRunStartResumeKey(input.branchDigest12, input.head12, ordinal);
    if (!built.ok) {
      return CONFLICT;
    }
    const outcome = decideOrdinal(input.entriesForKey(built.key), input);
    if (outcome === 'conflict') {
      return CONFLICT;
    }
    if (outcome === 'same-open' || outcome === 'same-completed') {
      match ??= { decision: outcome, key: built.key, ordinal };
      continue;
    }
    if (outcome === 'free' && free === null) {
      free = { key: built.key, ordinal };
    }
  }
  if (match !== null) {
    return { decision: match.decision, key: match.key, ordinal: match.ordinal };
  }
  if (free !== null) {
    return { decision: 'new', key: free.key, ordinal: free.ordinal };
  }
  return { decision: 'exhausted' };
}

/**
 * The open `start-resume` keys of one run (an intent entry, no result entry),
 * in stable append order, so `abandonStart` can close them. Skips every other
 * journal key.
 */
export function findOpenStartResumeKeysForRun(
  runEntries: readonly LaneRunJournalEntryRecord[],
): readonly string[] {
  const hasIntent = new Set<string>();
  const hasFinalResult = new Set<string>();
  for (const entry of runEntries) {
    if (entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'start-resume') {
      continue;
    }
    if (entry.kind === 'intent') {
      hasIntent.add(entry.key);
    } else if (entry.kind === 'result' && !NON_FINAL_OUTCOMES.includes(entry.outcome as string)) {
      hasFinalResult.add(entry.key);
    }
  }
  const openKeys: string[] = [];
  for (const key of hasIntent) {
    if (!hasFinalResult.has(key)) {
      openKeys.push(key);
    }
  }
  return openKeys;
}
