/**
 * STRAND-2: decide whether a merged pull request satisfies a stopped prerequisite.
 *
 * Pure and unwired. The caller supplies one work-order record, the forge's pull-request facts
 * `{ number, merged, baseBranch, body }`, the order's base branch and an injected Proxy detector.
 * The verdict is `satisfied` with the pull request number only when the order is `stopped` and a
 * merged pull request into that base branch carries a body line that is exactly
 * `Work order: <order id>` (the whole line, after one trailing CR is removed). Every other
 * well-formed input is `not-satisfied`; a malformed or hostile input is a typed refusal.
 *
 * The body is untrusted text: it is compared line by line and never parsed, echoed or used as a
 * key. A prefix, a suffix, leading or trailing whitespace, a quoted (`> `) line and an id that
 * merely contains the order id all fail the whole-line comparison.
 *
 * Each caller value is copied once through `snapshotPlainData`; only the frozen copy is read
 * afterwards, so no getter or Proxy trap ever runs. `isProxy` is the injected, trusted detector
 * (production: `types.isProxy` from infrastructure); it is required and never defaulted, because
 * a detector that trusts objects would let a hostile Proxy run its traps during the snapshot.
 * Every failure path returns a typed result and none throws.
 *
 * Cost bound: O(own keys), one enumeration per record, plus O(items), with the list capped at
 * `MERGED_PREREQUISITE_MAX_PULL_REQUESTS`, each body at `MERGED_PREREQUISITE_MAX_BODY_LENGTH`
 * and the node budget fixed by the snapshot limits below. The bound is checked before any loop.
 */

import {
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
} from '@fleet/shared';

import { WORK_ORDER_RISKS } from './execution-records.js';
import { WORK_ORDER_STATES, type WorkOrderStateValue } from './value-objects/WorkOrderState.vo.js';

/** The list bound: more than this many pull requests is `over-bound`. */
export const MERGED_PREREQUISITE_MAX_PULL_REQUESTS = 1000;
/** The body bound: a body longer than this is `over-bound`. */
export const MERGED_PREREQUISITE_MAX_BODY_LENGTH = 65536;
/** An order id longer than this is malformed rather than a usable exact line. */
export const MERGED_PREREQUISITE_MAX_ORDER_ID_LENGTH = 1024;

export type MergedPrerequisiteRefusal = 'invalid-input' | 'over-bound';

export type MergedPrerequisiteResult =
  | { readonly outcome: 'satisfied'; readonly pullRequestNumber: number }
  | { readonly outcome: 'not-satisfied' }
  | { readonly outcome: 'refused'; readonly reason: MergedPrerequisiteRefusal };

const NOT_SATISFIED: MergedPrerequisiteResult = Object.freeze({ outcome: 'not-satisfied' });
const INVALID_INPUT: MergedPrerequisiteResult = Object.freeze({ outcome: 'refused', reason: 'invalid-input' });
const OVER_BOUND: MergedPrerequisiteResult = Object.freeze({ outcome: 'refused', reason: 'over-bound' });

/**
 * The work-order snapshot accepts the full record shape and the validator checks every required
 * and optional field. A hostile or oversized structure is refused before any field is used.
 */
const ORDER_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 32,
  maxArrayLength: MERGED_PREREQUISITE_MAX_PULL_REQUESTS,
  maxNodes: 512,
  maxStringLength: MERGED_PREREQUISITE_MAX_BODY_LENGTH,
});

/** 1000 facts x (one record + four values) + the list itself stay under this node budget. */
const PULL_REQUEST_LIST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 4,
  maxArrayLength: MERGED_PREREQUISITE_MAX_PULL_REQUESTS,
  maxNodes: 6000,
  maxStringLength: MERGED_PREREQUISITE_MAX_BODY_LENGTH,
});

const BASE_BRANCH_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 1,
  maxKeys: 1,
  maxArrayLength: 1,
  maxNodes: 1,
  maxStringLength: 1024,
});

const FACT_KEYS: readonly string[] = Object.freeze(['number', 'merged', 'baseBranch', 'body']);
const PLAN_REF_KEYS: readonly string[] = Object.freeze(['projectId', 'planId', 'laneId']);
const MERGE_EVIDENCE_KEYS: readonly string[] = Object.freeze([
  'pullRequestNumber',
  'mergeCommitSha',
  'repository',
  'source',
]);
const POLLUTING_KEYS: readonly string[] = Object.freeze(['__proto__', 'constructor', 'prototype']);
const WORK_ORDER_STATE_SET: ReadonlySet<string> = new Set(WORK_ORDER_STATES);
const WORK_ORDER_RISK_SET: ReadonlySet<string> = new Set(WORK_ORDER_RISKS);
const MERGE_EVIDENCE_SOURCE_SET: ReadonlySet<string> = new Set([
  'operator-pr-reference',
  'operator-external-binding',
]);
const MERGE_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const REQUIRED_ORDER_KEYS: readonly string[] = Object.freeze([
  'id',
  'projectId',
  'taskId',
  'laneId',
  'repository',
  'baseCommit',
  'ownedPaths',
  'policyRevision',
  'prerequisiteWorkOrderIds',
  'state',
  'revision',
  'createdAtIso',
  'updatedAtIso',
]);
const OPTIONAL_ORDER_KEYS: readonly string[] = Object.freeze([
  'risk',
  'planRef',
  'supersedesWorkOrderId',
  'baseBranch',
  'pullRequestTitle',
  'expiredAtIso',
  'mergeEvidence',
]);
const OPTIONAL_STRING_ORDER_KEYS: readonly string[] = Object.freeze([
  'supersedesWorkOrderId',
  'baseBranch',
  'pullRequestTitle',
  'expiredAtIso',
]);
const ORDER_KEY_SET: ReadonlySet<string> = new Set([...REQUIRED_ORDER_KEYS, ...OPTIONAL_ORDER_KEYS]);

interface ParsedOrder {
  readonly id: string;
  readonly state: WorkOrderStateValue;
}

interface PullRequestFact {
  readonly number: number;
  readonly merged: boolean;
  readonly baseBranch: string;
  readonly body: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasPollutingKey(value: Readonly<Record<string, unknown>>): boolean {
  return POLLUTING_KEYS.some((key) => Object.hasOwn(value, key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isValidPlanRef(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, PLAN_REF_KEYS)) {
    return false;
  }
  return (
    isNonEmptyString(value['projectId']) &&
    isNonEmptyString(value['planId']) &&
    isNonEmptyString(value['laneId'])
  );
}

function isValidMergeEvidence(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, MERGE_EVIDENCE_KEYS)) {
    return false;
  }
  const pullRequestNumber = value['pullRequestNumber'];
  const source = value['source'];
  return (
    typeof pullRequestNumber === 'number' &&
    Number.isSafeInteger(pullRequestNumber) &&
    pullRequestNumber > 0 &&
    typeof value['mergeCommitSha'] === 'string' &&
    MERGE_COMMIT_SHA_PATTERN.test(value['mergeCommitSha']) &&
    isNonEmptyString(value['repository']) &&
    typeof source === 'string' &&
    MERGE_EVIDENCE_SOURCE_SET.has(source)
  );
}

function hasValidOptionalOrderFields(value: Readonly<Record<string, unknown>>): boolean {
  if (Object.hasOwn(value, 'risk')) {
    const risk = value['risk'];
    if (typeof risk !== 'string' || !WORK_ORDER_RISK_SET.has(risk)) {
      return false;
    }
  }
  if (Object.hasOwn(value, 'planRef') && !isValidPlanRef(value['planRef'])) {
    return false;
  }
  if (Object.hasOwn(value, 'mergeEvidence') && !isValidMergeEvidence(value['mergeEvidence'])) {
    return false;
  }
  return OPTIONAL_STRING_ORDER_KEYS.every(
    (key) => !Object.hasOwn(value, key) || isNonEmptyString(value[key]),
  );
}

function hasRequiredOrderKeys(value: Readonly<Record<string, unknown>>): boolean {
  const own = Object.keys(value);
  return (
    REQUIRED_ORDER_KEYS.every((key) => Object.hasOwn(value, key)) &&
    own.every((key) => ORDER_KEY_SET.has(key))
  );
}

function hasValidOrderFields(value: Readonly<Record<string, unknown>>): boolean {
  if (!hasValidOptionalOrderFields(value)) {
    return false;
  }
  if (
    !isNonEmptyString(value['id']) ||
    !isNonEmptyString(value['projectId']) ||
    !isNonEmptyString(value['taskId']) ||
    !isNonEmptyString(value['laneId']) ||
    !isNonEmptyString(value['repository']) ||
    !isNonEmptyString(value['baseCommit']) ||
    !isNonEmptyString(value['policyRevision']) ||
    !isNonEmptyString(value['createdAtIso']) ||
    !isNonEmptyString(value['updatedAtIso'])
  ) {
    return false;
  }
  if (!isStringList(value['ownedPaths']) || !isStringList(value['prerequisiteWorkOrderIds'])) {
    return false;
  }
  if (typeof value['state'] !== 'string' || !WORK_ORDER_STATE_SET.has(value['state'])) {
    return false;
  }
  const revision = value['revision'];
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0;
}

function readOrder(value: unknown): ParsedOrder | null {
  if (!isRecord(value) || hasPollutingKey(value) || !hasRequiredOrderKeys(value)) {
    return null;
  }
  if (!hasValidOrderFields(value)) {
    return null;
  }
  const id = value['id'] as string;
  if (id.length > MERGED_PREREQUISITE_MAX_ORDER_ID_LENGTH) {
    return null;
  }
  return Object.freeze({ id, state: value['state'] as WorkOrderStateValue });
}

function readPullRequests(value: unknown): readonly PullRequestFact[] | null {
  if (!Array.isArray(value) || value.length > MERGED_PREREQUISITE_MAX_PULL_REQUESTS) {
    return null;
  }
  const facts: PullRequestFact[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !hasExactKeys(entry, FACT_KEYS)) {
      return null;
    }
    const { number, merged, baseBranch, body } = entry;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
      return null;
    }
    if (typeof merged !== 'boolean' || typeof baseBranch !== 'string' || baseBranch.length === 0) {
      return null;
    }
    if (typeof body !== 'string' || body.length > MERGED_PREREQUISITE_MAX_BODY_LENGTH) {
      return null;
    }
    facts.push(Object.freeze({ number, merged, baseBranch, body }));
  }
  return Object.freeze(facts);
}

/** Whole-line comparison: one trailing CR is ignored, nothing else is trimmed. */
function hasExactLine(body: string, expectedLine: string): boolean {
  for (const line of body.split('\n')) {
    const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (withoutCr === expectedLine) {
      return true;
    }
  }
  return false;
}

function satisfyingPullRequestNumber(
  facts: readonly PullRequestFact[],
  orderId: string,
  baseBranch: string,
): number | null {
  const expectedLine = `Work order: ${orderId}`;
  for (const fact of facts) {
    if (!fact.merged || fact.baseBranch !== baseBranch) {
      continue;
    }
    if (hasExactLine(fact.body, expectedLine)) {
      return fact.number;
    }
  }
  return null;
}

/**
 * The verdict for `order`. A malformed order, list or base branch is `invalid-input`; an
 * over-long list or body is `over-bound`; a well-formed order that is not `stopped`, or has no
 * exact merged-line match, is `not-satisfied`. Nothing is ever thrown or echoed.
 */
export function decideMergedPrerequisite(
  order: unknown,
  pullRequests: unknown,
  baseBranch: unknown,
  isProxy?: IsProxy,
): MergedPrerequisiteResult {
  try {
    if (typeof isProxy !== 'function') {
      return INVALID_INPUT;
    }
    const orderSnapshot = snapshotPlainData(order, isProxy, ORDER_LIMITS);
    if (!orderSnapshot.ok) {
      return INVALID_INPUT;
    }
    const listSnapshot = snapshotPlainData(pullRequests, isProxy, PULL_REQUEST_LIST_LIMITS);
    if (!listSnapshot.ok) {
      return listSnapshot.reason === 'too-many-items' || listSnapshot.reason === 'too-long'
        ? OVER_BOUND
        : INVALID_INPUT;
    }
    const branchSnapshot = snapshotPlainData(baseBranch, isProxy, BASE_BRANCH_LIMITS);
    if (!branchSnapshot.ok || typeof branchSnapshot.value !== 'string' || branchSnapshot.value.length === 0) {
      return INVALID_INPUT;
    }
    const parsedOrder = readOrder(orderSnapshot.value);
    if (parsedOrder === null) {
      return INVALID_INPUT;
    }
    const facts = readPullRequests(listSnapshot.value);
    if (facts === null) {
      return INVALID_INPUT;
    }
    if (parsedOrder.state !== 'stopped') {
      return NOT_SATISFIED;
    }
    const number = satisfyingPullRequestNumber(facts, parsedOrder.id, branchSnapshot.value);
    return number === null ? NOT_SATISFIED : Object.freeze({ outcome: 'satisfied', pullRequestNumber: number });
  } catch {
    return INVALID_INPUT;
  }
}
