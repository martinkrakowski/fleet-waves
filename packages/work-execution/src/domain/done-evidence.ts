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
  const token = laneId.replace(/^lane-/i, '').toLowerCase();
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

/** The owned paths as a tree of segments, so one file is matched in a single walk of its own text. */
interface OwnedNode {
  readonly children: Map<string, OwnedNode>;
  owned: boolean;
  /** Owned only with a trailing slash: it holds what is inside it, never a file of that name. */
  folderOnly: boolean;
}

interface OwnedTree {
  readonly root: OwnedNode;
  /** The distinct owned nodes, each of which a covering change must reach. */
  readonly size: number;
}

const emptyNode = (): OwnedNode => ({ children: new Map(), owned: false, folderOnly: true });

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') {
    end -= 1;
  }
  return path.slice(0, end);
}

function nodeAt(root: OwnedNode, path: string): OwnedNode {
  let node = root;
  for (const segment of path.split('/')) {
    const child = node.children.get(segment) ?? emptyNode();
    node.children.set(segment, child);
    node = child;
  }
  return node;
}

function ownedTree(ownedPaths: readonly string[]): OwnedTree {
  const root = emptyNode();
  let size = 0;
  for (const path of ownedPaths) {
    const trimmed = withoutTrailingSlashes(path);
    const node = nodeAt(root, trimmed);
    size += node.owned ? 0 : 1;
    node.owned = true;
    node.folderOnly &&= trimmed !== path;
  }
  return { root, size };
}

/** The owned nodes that hold one file: the file itself or any of its folders. */
function ownersOf(file: string, root: OwnedNode): readonly OwnedNode[] {
  if (isTraversal(file)) {
    return [];
  }
  const segments = file.split('/');
  const owners: OwnedNode[] = [];
  let node: OwnedNode | undefined = root;
  for (let index = 0; index < segments.length && node !== undefined; index += 1) {
    node = node.children.get(segments[index] as string);
    if (node?.owned === true && (!node.folderOnly || index < segments.length - 1)) {
      owners.push(node);
    }
  }
  return owners;
}

/** Every file inside an owned path, and every owned path holding a file. */
function coversExactly(files: readonly string[], owned: OwnedTree): boolean {
  const hit = new Set<OwnedNode>();
  for (const file of files) {
    const owners = ownersOf(file, owned.root);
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
  /** Partial changes carried both by a run of this work order and by another's. */
  readonly contestedOwn: number;
  /** Covering changes no run of this work order carries, merged before it was registered. */
  readonly early: number;
}

type Bucket = keyof Tally;

function bucketOf(candidate: DoneEvidenceCandidate, input: DoneEvidenceInput, covers: boolean): Bucket {
  const own = input.boundNumbers.includes(candidate.number);
  if (input.claimedNumbers.includes(candidate.number)) {
    if (covers) {
      return 'claimedFull';
    }
    return own ? 'contestedOwn' : 'claimedPartial';
  }
  if (!covers) {
    return 'partial';
  }
  const early = !own
    && timeOf(candidate.mergedAtIso) < timeOf(input.workOrder.createdAtIso);
  return early ? 'early' : 'full';
}

function tallyCandidates(input: DoneEvidenceInput, merges: readonly DoneEvidenceCandidate[], owned: OwnedTree): Tally {
  const tally = { full: 0, partial: 0, claimedFull: 0, claimedPartial: 0, contestedOwn: 0, early: 0 };
  for (const candidate of merges) {
    tally[bucketOf(candidate, input, coversExactly(candidate.files, owned))] += 1;
  }
  return tally;
}

/**
 * A claimed change counts if it covers, if a run of this work order carries it too, or if it stands beside a change
 * that would otherwise settle the order.
 */
function isClaimContested({ full, claimedFull, claimedPartial, contestedOwn }: Tally): boolean {
  return claimedFull > 0 || contestedOwn > 0 || (full > 0 && claimedPartial > 0);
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
  const owned = ownedTree(input.workOrder.ownedPaths);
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
