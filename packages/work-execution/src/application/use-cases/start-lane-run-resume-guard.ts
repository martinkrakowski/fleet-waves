/**
 * Pure salvage-resume request guard: reads a resume `StartLaneRunRequest` once
 * through `snapshotPlainData`, validates its exact shape, computes the
 * canonical `start-resume/v1` request digest, and decides from already-read
 * run-journal entries whether a salvage-resume start is new, a retry of an
 * open one, a retry of a completed one, a conflict, or exhausted. No I/O, no
 * writes; every refusal is a typed result, never a thrown error.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import { laneRunStartResumeKey, parseLaneRunKey } from '../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import { isSafeConductorBranch, resumedRunIdFromBranch } from '../../domain/lane-run-records.js';
import type { LaneRunTier } from '../../domain/lane-run-records.js';
import type {
  StartLaneRunRequest,
  StartLaneRunResumeHandover,
  StartLaneRunResumeRequest,
} from '../ports/in/StartLaneRunPort.in-port.js';
import { PROSE_MARKDOWN_MAX_BYTES } from './PrepareBriefPackageUseCase.use-case.js';

const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** 16 start-resume ordinals, 0 to 15; the journal scan never walks more. */
const START_RESUME_ORDINAL_COUNT = 16;

const SHA1_HEX_40 = /^[0-9a-f]{40}$/;

/** Closed outcomes a salvage-resume start may pass over and try the next ordinal. */
const PASS_OVER_OUTCOMES: readonly string[] = ['refused', 'not-started', 'cancelled-unstarted'];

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
  const tier = request.tier;
  if (tier !== undefined && (typeof tier !== 'number' || (tier !== 1 && tier !== 2))) {
    return INVALID_REQUEST;
  }
  const resumeRead = readResume(request);
  if (!resumeRead.ok) {
    return resumeRead;
  }
  if (!isValidBriefShape(request.brief)) {
    return INVALID_REQUEST;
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
  if (typeof resume.fromHead !== 'string' || !SHA1_HEX_40.test(resume.fromHead)) {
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
    return {
      ok: true,
      fromBranch,
      fromHead,
      handover: { status: 'unreadable' },
      handoverMarkdown: '',
    };
  }
  if (status === 'read') {
    if (
      !hasExactKeys(handover, ['status', 'markdown'])
      || typeof handover.markdown !== 'string'
    ) {
      return INVALID_REQUEST;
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

function isValidBriefShape(brief: unknown): boolean {
  if (!isSnapshotObject(brief) || typeof brief.proseMarkdown !== 'string') {
    return false;
  }
  const ownedPaths = brief.ownedPaths;
  if (ownedPaths !== undefined && !Array.isArray(ownedPaths)) {
    return false;
  }
  const acceptanceChecks = brief.acceptanceChecks;
  return acceptanceChecks === undefined || Array.isArray(acceptanceChecks);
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
  readonly results: readonly LaneRunJournalEntryRecord[];
  readonly damaged: boolean;
}

function classifyEntries(entries: readonly LaneRunJournalEntryRecord[]): KeyEntryClassification {
  const intents: LaneRunJournalEntryRecord[] = [];
  const results: LaneRunJournalEntryRecord[] = [];
  let damaged = false;
  for (const entry of entries) {
    if (entry.kind === 'intent') {
      intents.push(entry);
      if (typeof entry.mintedId !== 'string') {
        damaged = true;
      }
    } else if (entry.kind === 'result') {
      results.push(entry);
    } else {
      damaged = true;
    }
  }
  if (intents.length > 1 || (results.length > 0 && intents.length === 0)) {
    damaged = true;
  }
  return { intents, results, damaged };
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
  const groups = new Map<string, KeyEntryClassification>();
  for (const entry of input.runEntries) {
    if (entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'start-resume') {
      continue;
    }
    const group = groups.get(entry.key) ?? { intents: [], results: [], damaged: false };
    const merged = classifyEntries([...group.intents, ...group.results, entry]);
    groups.set(entry.key, merged);
    if (merged.damaged) {
      return true;
    }
    if (merged.results.length > 0) {
      continue;
    }
    const intent = merged.intents[0];
    const forRequestedHead = parsed.branchDigest12 === input.branchDigest12
      && parsed.head12 === input.head12;
    if (intent === undefined || !forRequestedHead || intent.mintedId !== expectedMintedId) {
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
    return group.results.length === 0 ? 'free' : 'conflict';
  }
  const intent = group.intents[0]!;
  const expectedMintedId = 'req:' + input.requestDigest;
  const mintedMatches = intent.mintedId === expectedMintedId;
  const runMatches = intent.runId === input.runId;
  if (group.results.length === 0) {
    return mintedMatches && runMatches ? 'same-open' : 'conflict';
  }
  const result = group.results[0]!;
  if (result.outcome === 'completed') {
    return mintedMatches && runMatches ? 'same-completed' : 'conflict';
  }
  if (PASS_OVER_OUTCOMES.includes(result.outcome as string)) {
    return 'pass-over';
  }
  return 'conflict';
}

/**
 * Decide a salvage-resume start from already-read journal entries: `new`
 * (first free ordinal), `same-open` (retry of this exact open request),
 * `same-completed` (retry of this exact completed request), `conflict`
 * (another run or request holds or held the branch, or a record is damaged),
 * or `exhausted` (all 16 ordinals used by closed intents). Pure; skips
 * unrelated journal keys.
 */
export function decideStartResumeJournalState(
  input: StartResumeJournalStateInput,
): StartResumeJournalDecision {
  if (runEntriesConflict(input)) {
    return CONFLICT;
  }
  let free: { key: string; ordinal: number } | null = null;
  for (let ordinal = 0; ordinal < START_RESUME_ORDINAL_COUNT; ordinal += 1) {
    const built = laneRunStartResumeKey(input.branchDigest12, input.head12, ordinal);
    if (!built.ok) {
      return CONFLICT;
    }
    const outcome = decideOrdinal(input.entriesForKey(built.key), input);
    if (outcome === 'free' && free === null) {
      free = { key: built.key, ordinal };
    } else if (outcome !== 'free' && outcome !== 'pass-over') {
      if (outcome === 'conflict') {
        return CONFLICT;
      }
      return { decision: outcome, key: built.key, ordinal };
    }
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
  const hasResult = new Set<string>();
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
    } else if (entry.kind === 'result') {
      hasResult.add(entry.key);
    }
  }
  const openKeys: string[] = [];
  for (const key of hasIntent) {
    if (!hasResult.has(key)) {
      openKeys.push(key);
    }
  }
  return openKeys;
}
