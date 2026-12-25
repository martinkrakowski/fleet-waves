/**
 * Whether one work order's merged forge evidence covers its owned paths, decided from facts already read. Pure: no
 * I/O, no clock, never throws, never mutates its input.
 *
 * The input is read exactly once, through `snapshotPlainData`; every later read is of that snapshot. Cost: one
 * bounded snapshot, then one pass over at most `MAX_MERGED_PULL_REQUESTS` candidates, each with at most
 * `MAX_PULL_REQUEST_CHANGED_FILES` files. No input text is echoed. `isProxy` is injected (production:
 * `types.isProxy` from `node:util`).
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';
import type { AdmissionVerdict } from './brief-admission.js';
import { MAX_PULL_REQUEST_CHANGED_FILES } from './held-work-order.js';

export type DoneEvidenceReason =
  | 'covered'
  | 'several-matches'
  | 'partial-change'
  | 'claimed-elsewhere'
  | 'record-without-forge'
  | 'not-done'
  | 'no-owned-paths'
  | 'evidence-unreadable'
  | 'invalid-input';

export interface DoneEvidenceDecision {
  readonly verdict: AdmissionVerdict;
  readonly reason: DoneEvidenceReason;
}

export interface DoneEvidenceCandidate {
  readonly number: number;
  readonly state: string;
  readonly isCrossRepository: boolean;
  readonly mergeCommitSha: string | null;
  readonly baseRef: string;
  readonly headRef: string;
  readonly files: readonly string[];
}

export interface DoneEvidenceInput {
  readonly workOrder: {
    readonly laneId: string;
    readonly state: string;
    /** The resolved base branch of the work order. */
    readonly baseBranch: string;
    readonly ownedPaths: readonly string[];
    readonly hasMergeEvidence: boolean;
  };
  readonly candidates: readonly DoneEvidenceCandidate[];
  /** Pull requests carried by this work order's runs. */
  readonly boundNumbers: readonly number[];
  /** Pull requests carried by runs of other work orders. */
  readonly claimedNumbers: readonly number[];
}

/** The bound on one candidate list; equal to the forge port's merged-listing bound. */
const MAX_CANDIDATES = 500;

const INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 8,
  maxArrayLength: MAX_PULL_REQUEST_CHANGED_FILES,
  maxNodes: (MAX_CANDIDATES + 1) * (MAX_PULL_REQUEST_CHANGED_FILES + 16),
  maxStringLength: 4096,
});

export function doneEvidenceDecision(verdict: AdmissionVerdict, reason: DoneEvidenceReason): DoneEvidenceDecision {
  return Object.freeze({ verdict, reason });
}

/** The lane token on a boundary of the head branch: `lane-x` matches `helper/x-fix`. */
export function matchesLaneToken(laneId: string, headRef: string): boolean {
  const token = laneId.replace(/^lane-/, '').toLowerCase();
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return token.length > 0 && new RegExp(`(^|[/_-])${escaped}($|[/_-])`).test(headRef.toLowerCase());
}

type Shape = Readonly<Record<string, (value: unknown) => boolean>>;

const isText = (value: unknown): boolean => typeof value === 'string';
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
const isNumber = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) > 0;
const isListOf = (value: unknown, item: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.every(item);
const isTextList = (value: unknown): boolean => isListOf(value, isText);
const isNumberList = (value: unknown): boolean => isListOf(value, isNumber);

/** Exactly the declared keys, each of its declared type. */
function hasShape(value: unknown, shape: Shape): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === Object.keys(shape).length
    && keys.every((key) => Object.hasOwn(shape, key) && shape[key]?.(record[key]) === true);
}

const WORK_ORDER_SHAPE: Shape = {
  laneId: isText,
  state: isText,
  baseBranch: isText,
  ownedPaths: isTextList,
  hasMergeEvidence: isFlag,
};

const CANDIDATE_SHAPE: Shape = {
  number: isNumber,
  state: isText,
  isCrossRepository: isFlag,
  mergeCommitSha: (value) => value === null || isText(value),
  baseRef: isText,
  headRef: isText,
  files: isTextList,
};

const INPUT_SHAPE: Shape = {
  workOrder: (value) => hasShape(value, WORK_ORDER_SHAPE),
  candidates: (value) => isListOf(value, (entry) => hasShape(entry, CANDIDATE_SHAPE))
    && (value as readonly unknown[]).length <= MAX_CANDIDATES,
  boundNumbers: isNumberList,
  claimedNumbers: isNumberList,
};

function isTraversal(path: string): boolean {
  return path === '..' || path.startsWith('../') || path.endsWith('/..') || path.includes('/../') || path.includes('\\');
}

/** The owned paths that hold one file: the file itself or any of its folders. */
function ownersOf(file: string, owned: ReadonlySet<string>): readonly string[] {
  if (isTraversal(file)) {
    return [];
  }
  const parts = file.split('/');
  return parts.map((_part, index) => parts.slice(0, index + 1).join('/')).filter((prefix) => owned.has(prefix));
}

/** Every file inside an owned path, and every owned path holding a file. */
function coversExactly(files: readonly string[], owned: ReadonlySet<string>): boolean {
  const hit = new Set<string>();
  for (const file of files) {
    const owners = ownersOf(file, owned);
    if (owners.length === 0) {
      return false;
    }
    for (const owner of owners) {
      hit.add(owner);
    }
  }
  return hit.size === owned.size;
}

/** Merged, same repository, onto the work order's base, tied to the lane or a run, with a readable change. */
function isBoundMerge(candidate: DoneEvidenceCandidate, input: DoneEvidenceInput, bound: ReadonlySet<number>): boolean {
  const { workOrder } = input;
  const merged = candidate.state === 'merged' && !candidate.isCrossRepository
    && candidate.mergeCommitSha !== null && candidate.mergeCommitSha.length > 0;
  return merged
    && candidate.baseRef === workOrder.baseBranch
    && candidate.files.length > 0
    && (bound.has(candidate.number) || matchesLaneToken(workOrder.laneId, candidate.headRef));
}

interface Tally {
  readonly full: number;
  readonly partial: number;
  readonly claimed: number;
}

function tallyCandidates(input: DoneEvidenceInput, owned: ReadonlySet<string>): Tally {
  const bound = new Set(input.boundNumbers);
  const claimedNumbers = new Set(input.claimedNumbers);
  let full = 0;
  let partial = 0;
  let claimed = 0;
  for (const candidate of input.candidates.filter((entry) => isBoundMerge(entry, input, bound))) {
    const covers = coversExactly(candidate.files, owned);
    if (claimedNumbers.has(candidate.number)) {
      claimed += covers ? 1 : 0;
    } else if (covers) {
      full += 1;
    } else {
      partial += 1;
    }
  }
  return { full, partial, claimed };
}

/** First match wins. */
function decide(input: DoneEvidenceInput): DoneEvidenceDecision {
  const owned = new Set(input.workOrder.ownedPaths);
  if (owned.size === 0) {
    return doneEvidenceDecision('needs-owner', 'no-owned-paths');
  }
  const { full, partial, claimed } = tallyCandidates(input, owned);
  if (full > 1) {
    return doneEvidenceDecision('needs-owner', 'several-matches');
  }
  if (full === 1) {
    return doneEvidenceDecision('done-evidence', 'covered');
  }
  if (partial > 0) {
    return doneEvidenceDecision('needs-owner', 'partial-change');
  }
  if (claimed > 0) {
    return doneEvidenceDecision('needs-owner', 'claimed-elsewhere');
  }
  if (input.workOrder.state === 'merged' || input.workOrder.hasMergeEvidence) {
    return doneEvidenceDecision('needs-owner', 'record-without-forge');
  }
  return doneEvidenceDecision('ready', 'not-done');
}

export function judgeDoneEvidence(input: unknown, isProxy: IsProxy): DoneEvidenceDecision {
  const snapshot = snapshotPlainData(input, isProxy, INPUT_LIMITS);
  if (!snapshot.ok || !hasShape(snapshot.value, INPUT_SHAPE)) {
    return doneEvidenceDecision('unknown', 'invalid-input');
  }
  return decide(snapshot.value as DoneEvidenceInput);
}
