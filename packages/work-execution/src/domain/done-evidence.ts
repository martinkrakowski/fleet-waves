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
  | 'merged-before-registration'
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
  readonly mergedAtIso: string | null;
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
    /** When the work order was registered. */
    readonly createdAtIso: string;
  };
  readonly candidates: readonly DoneEvidenceCandidate[];
  /** Pull requests carried by this work order's runs. */
  readonly boundNumbers: readonly number[];
  /** Pull requests carried by runs of other work orders of the same repository. */
  readonly claimedNumbers: readonly number[];
}

/** The longest text the judge reads. */
export const DONE_EVIDENCE_MAX_TEXT = 4096;

/** The bound on one candidate list; equal to the forge port's merged-listing bound. */
const MAX_CANDIDATES = 500;

const INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 8,
  maxArrayLength: MAX_PULL_REQUEST_CHANGED_FILES,
  maxNodes: (MAX_CANDIDATES + 1) * (MAX_PULL_REQUEST_CHANGED_FILES + 16),
  maxStringLength: DONE_EVIDENCE_MAX_TEXT,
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
/** Repository-relative and not empty. */
export const isOwnedPathText = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && !value.startsWith('/');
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
  ownedPaths: (value) => isListOf(value, isOwnedPathText),
  hasMergeEvidence: isFlag,
  createdAtIso: isText,
};

const isTextOrNull = (value: unknown): boolean => value === null || isText(value);

const CANDIDATE_SHAPE: Shape = {
  number: isNumber,
  state: isText,
  isCrossRepository: isFlag,
  mergeCommitSha: isTextOrNull,
  baseRef: isText,
  headRef: isText,
  mergedAtIso: isTextOrNull,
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

/** Merged, from the same repository, onto the work order's base, with a merge commit. */
export function isEligibleMerge(
  pullRequest: Pick<DoneEvidenceCandidate, 'state' | 'isCrossRepository' | 'mergeCommitSha' | 'baseRef'>,
  baseBranch: string,
): boolean {
  const { state, isCrossRepository, mergeCommitSha, baseRef } = pullRequest;
  return state === 'merged' && !isCrossRepository && mergeCommitSha !== null && mergeCommitSha.length > 0
    && baseRef === baseBranch;
}

/** An eligible merge tied to the lane or a run, with a change to read. */
function isBoundMerge(candidate: DoneEvidenceCandidate, input: DoneEvidenceInput, bound: ReadonlySet<number>): boolean {
  const { workOrder } = input;
  return isEligibleMerge(candidate, workOrder.baseBranch)
    && candidate.files.length > 0
    && (bound.has(candidate.number) || matchesLaneToken(workOrder.laneId, candidate.headRef));
}

/** A time that cannot be parsed is `NaN`. */
function timeOf(iso: string | null): number {
  return iso === null ? Number.NaN : Date.parse(iso);
}

interface Tally {
  readonly full: number;
  readonly partial: number;
  readonly claimedFull: number;
  readonly claimedPartial: number;
  /** Covering changes no run of this work order carries, merged before it was registered. */
  readonly early: number;
}

type Bucket = keyof Tally;

function bucketOf(candidate: DoneEvidenceCandidate, input: DoneEvidenceInput, covers: boolean): Bucket {
  if (input.claimedNumbers.includes(candidate.number)) {
    return covers ? 'claimedFull' : 'claimedPartial';
  }
  if (!covers) {
    return 'partial';
  }
  const early = !input.boundNumbers.includes(candidate.number)
    && timeOf(candidate.mergedAtIso) < timeOf(input.workOrder.createdAtIso);
  return early ? 'early' : 'full';
}

function tallyCandidates(input: DoneEvidenceInput, merges: readonly DoneEvidenceCandidate[], owned: ReadonlySet<string>): Tally {
  const tally = { full: 0, partial: 0, claimedFull: 0, claimedPartial: 0, early: 0 };
  for (const candidate of merges) {
    tally[bucketOf(candidate, input, coversExactly(candidate.files, owned))] += 1;
  }
  return tally;
}

/** A claimed change counts if it covers, or if it stands beside a change that would otherwise settle the order. */
function isClaimContested({ full, claimedFull, claimedPartial }: Tally): boolean {
  return claimedFull > 0 || (full > 0 && claimedPartial > 0);
}

/** First match wins. */
function verdictOf(tally: Tally, workOrder: DoneEvidenceInput['workOrder']): DoneEvidenceDecision {
  if (tally.full > 1) {
    return doneEvidenceDecision('needs-owner', 'several-matches');
  }
  if (tally.partial > 0) {
    return doneEvidenceDecision('needs-owner', 'partial-change');
  }
  if (isClaimContested(tally)) {
    return doneEvidenceDecision('needs-owner', 'claimed-elsewhere');
  }
  if (tally.early > 0) {
    return doneEvidenceDecision('needs-owner', 'merged-before-registration');
  }
  if (tally.full === 1) {
    return doneEvidenceDecision('done-evidence', 'covered');
  }
  if (workOrder.state === 'merged' || workOrder.hasMergeEvidence) {
    return doneEvidenceDecision('needs-owner', 'record-without-forge');
  }
  return doneEvidenceDecision('ready', 'not-done');
}

function decide(input: DoneEvidenceInput): DoneEvidenceDecision {
  const owned = new Set(input.workOrder.ownedPaths);
  if (owned.size === 0) {
    return doneEvidenceDecision('needs-owner', 'no-owned-paths');
  }
  const bound = new Set(input.boundNumbers);
  const merges = input.candidates.filter((entry) => isBoundMerge(entry, input, bound));
  const times = [input.workOrder.createdAtIso, ...merges.map((entry) => entry.mergedAtIso)];
  if (times.some((iso) => Number.isNaN(timeOf(iso)))) {
    return doneEvidenceDecision('unknown', 'evidence-unreadable');
  }
  return verdictOf(tallyCandidates(input, merges, owned), input.workOrder);
}

export function judgeDoneEvidence(input: unknown, isProxy: IsProxy): DoneEvidenceDecision {
  const snapshot = snapshotPlainData(input, isProxy, INPUT_LIMITS);
  if (!snapshot.ok || !hasShape(snapshot.value, INPUT_SHAPE)) {
    return doneEvidenceDecision('unknown', 'invalid-input');
  }
  return decide(snapshot.value as DoneEvidenceInput);
}
