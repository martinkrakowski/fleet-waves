/**
 * ReadLaneHistoryUseCase: read one lane's ordered attempts and per-head review
 * rounds. Read-only: it never writes and never contacts a runner, a forge or a
 * git host. The raw request is read ONCE through `snapshotPlainData` before any
 * property is touched, so no getter or Proxy trap ever runs on caller input;
 * every later read uses the snapshot.
 *
 * A `plan` lane resolves to its work orders by `planRef`, including the
 * planned lane's aliases; a `work-order` lane must belong to the named
 * project. The attempts of every resolved work order are counted BEFORE the
 * first receipt read, so an over-cap lane is refused `too-large` without any
 * receipt port call.
 *
 * Every port answer is untrusted too: it is shown to `isProxy` and copied once
 * through the shared plain-data readers before a field is used. A repository
 * that throws is `unavailable`; an answer, row or nested record that is not
 * plain data, that lacks a field its type requires and this read uses, or that
 * names another record than the one asked for, is `unreadable-input`; a list
 * over its declared limit is `too-large`; a field value the derivation rejects
 * keeps the derivation's own reason. A receipt port that is absent, `unavailable`,
 * throwing or malformed in any way records the head as unavailable (read as
 * `unknown`), never `none`.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type {
  ReadLaneHistoryPort,
  ReadLaneHistoryRefusalReason,
  ReadLaneHistoryRequest,
  ReadLaneHistoryResult,
} from '../ports/in/ReadLaneHistoryPort.in-port.js';
import { LIST_WORK_ORDERS_MAX_RECORDS } from '../ports/in/ListWorkOrdersPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { AcceptanceReceiptReadPort } from '../ports/out/AcceptanceReceiptReadPort.out-port.js';
import type { LanePlanRepositoryPort } from '../ports/out/LanePlanRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import {
  LANE_HISTORY_MAX_ATTEMPTS,
  LANE_HISTORY_MAX_RECEIPTS_PER_ATTEMPT,
  deriveLaneHistory,
} from '../../domain/lane-history.js';
import {
  LANE_PLAN_LIMITS,
  PLAN_ID_PATTERN,
  PLAN_PROJECT_ID_PATTERN,
  PLANNED_LANE_MAX_ALIASES,
  PLANNED_LANE_ID_PATTERN,
} from '../../domain/lane-plan-records.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { parseStopReason } from '../../domain/value-objects/StopReason.vo.js';

/** The only request key a caller may carry; every other own key is refused. */
const REQUEST_KEYS: readonly string[] = ['lane'];

/** The lane's only own keys per kind, exact sets, nothing else. */
const PLAN_LANE_KEYS: readonly string[] = ['kind', 'projectId', 'planId', 'laneId'];
const WORK_ORDER_LANE_KEYS: readonly string[] = ['kind', 'projectId', 'workOrderId'];

/**
 * Request bounds: one lane object a few keys wide, no array anywhere (the
 * request carries no array field), depth 4. The cost of reading a request is
 * O(own keys of the request), one enumeration.
 */
const REQUEST_LIMITS = {
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 32,
  maxStringLength: 256,
} as const;

/** The read methods this use case depends on. */
export interface ReadLaneHistoryDependencies {
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder'>;
  /** Absent means a plan lane is `unavailable`: its former ids, and so its whole history, are not known. */
  readonly lanePlanRepo?: Pick<LanePlanRepositoryPort, 'findLanePlan'>;
  /** Absent means every head is recorded unavailable and reads `unknown`. */
  readonly receipts?: Pick<AcceptanceReceiptReadPort, 'readReceiptsForHead'>;
  /** The trusted, accurate, side-effect-free Proxy detector (production: `types.isProxy`). */
  readonly isProxy: IsProxy;
}

/** The validated lane both request shapes converge on. */
type ValidatedLane =
  | { readonly kind: 'plan'; readonly projectId: string; readonly planId: string; readonly laneId: string }
  | { readonly kind: 'work-order'; readonly projectId: string; readonly workOrderId: string };

/** A snapshotted value narrowed to a record; null when it is anything else. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/** Whether the own keys of a snapshotted record are exactly the allowed set. */
function hasExactlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(record);
  if (keys.length !== allowed.length) {
    return false;
  }
  return keys.every((key) => allowed.includes(key));
}

/** A non-empty string of at most 128 characters matching the plan id pattern. */
function isPlanId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && PLAN_ID_PATTERN.test(value);
}

/** The `lane` field of the snapshot as a validated lane, or null when refused. */
function validateLane(raw: unknown): ValidatedLane | null {
  const lane = asRecord(raw);
  if (lane === null) {
    return null;
  }
  const kind = lane['kind'];
  if (kind === 'plan' && hasExactlyKeys(lane, PLAN_LANE_KEYS)) {
    const projectId = lane['projectId'];
    const planId = lane['planId'];
    const laneId = lane['laneId'];
    if (
      typeof projectId === 'string' &&
      PLAN_PROJECT_ID_PATTERN.test(projectId) &&
      isPlanId(planId) &&
      typeof laneId === 'string' &&
      PLANNED_LANE_ID_PATTERN.test(laneId)
    ) {
      return { kind: 'plan', projectId, planId, laneId };
    }
    return null;
  }
  if (kind === 'work-order' && hasExactlyKeys(lane, WORK_ORDER_LANE_KEYS)) {
    const projectId = lane['projectId'];
    const workOrderId = lane['workOrderId'];
    if (typeof projectId === 'string' && PLAN_PROJECT_ID_PATTERN.test(projectId) && isPlanId(workOrderId)) {
      return { kind: 'work-order', projectId, workOrderId };
    }
  }
  return null;
}

/**
 * Validate the raw request through `snapshotPlainData` first, so no getter or
 * Proxy trap ever runs; the request must be a plain record with exactly
 * `lane`, and the lane a plain record with exactly its kind's keys. Anything
 * else — a null, an array, an accessor, a Proxy, an array hole, a wrong
 * primitive, a polluting key — is `invalid-request`, and nothing is read.
 */
function validateRequest(value: unknown, isProxy: IsProxy): ValidatedLane | null {
  const snapshot = snapshotPlainData(value, isProxy, REQUEST_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const record = asRecord(snapshot.value);
  if (record === null || !hasExactlyKeys(record, REQUEST_KEYS)) {
    return null;
  }
  return validateLane(record['lane']);
}

/** One untrusted read: the value, or the reason the whole request is refused with. */
type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ReadLaneHistoryRefusalReason };

const UNAVAILABLE = { ok: false, reason: 'unavailable' } as const;
const UNREADABLE = { ok: false, reason: 'unreadable-input' } as const;
const TOO_LARGE = { ok: false, reason: 'too-large' } as const;

/** Ask one repository; a throw or a rejection is `unavailable`. */
async function ask(read: () => Promise<unknown>): Promise<Read<unknown>> {
  try {
    return { ok: true, value: await read() };
  } catch {
    return UNAVAILABLE;
  }
}

/** A copy of one plain data record of a port answer; null when it is anything else. */
function recordOf(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  try {
    return isProxy(value) === false ? snapshotPlainDataRecord(value) : null;
  } catch {
    return null;
  }
}

/** Whether a record has every field its type requires; `null` counts as present, `undefined` does not. */
function hasFields(record: Record<string, unknown>, required: readonly string[]): boolean {
  return required.every((key) => record[key] !== undefined);
}

/** `recordOf` for an optional field: an absent value is `null`; a malformed one, or one without a required field, is a refusal. */
function optionalRecordOf(
  value: unknown,
  isProxy: IsProxy,
  required: readonly string[],
): Read<Record<string, unknown> | null> {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  const record = recordOf(value, isProxy);
  return record === null || !hasFields(record, required) ? UNREADABLE : { ok: true, value: record };
}

/** The elements of a dense array of a port answer; more than `cap` is `too-large`. */
function rowsOf(value: unknown, isProxy: IsProxy, cap: number): Read<readonly unknown[]> {
  try {
    if (isProxy(value) !== false || !Array.isArray(value)) {
      return UNREADABLE;
    }
    if (value.length > cap) {
      return TOO_LARGE;
    }
    const rows = readBoundedDenseArray(value, cap);
    return rows === null ? UNREADABLE : { ok: true, value: rows.array };
  } catch {
    return UNREADABLE;
  }
}

/** The fields of a work order this read uses. */
interface WorkOrderRow {
  readonly id: string;
  readonly projectId: string;
  /** `null` when the work order belongs to no plan. */
  readonly planRef: Record<string, unknown> | null;
}

/** One work order of a repository answer; null when it is malformed. */
function workOrderRowOf(value: unknown, isProxy: IsProxy): WorkOrderRow | null {
  const record = recordOf(value, isProxy);
  if (record === null || typeof record.id !== 'string' || typeof record.projectId !== 'string') {
    return null;
  }
  const planRef = optionalRecordOf(record.planRef, isProxy, []);
  if (!planRef.ok) {
    return null;
  }
  const ref = planRef.value;
  if (ref !== null && ![ref.projectId, ref.planId, ref.laneId].every((id) => typeof id === 'string')) {
    return null;
  }
  return { id: record.id, projectId: record.projectId, planRef: ref };
}

/** Every id of one planned lane of a stored plan: its own, then its former ones. */
function plannedLaneIdsOf(value: unknown, isProxy: IsProxy): Read<readonly unknown[]> {
  const record = recordOf(value, isProxy);
  if (record === null) {
    return UNREADABLE;
  }
  const aliases = rowsOf(record.aliases, isProxy, PLANNED_LANE_MAX_ALIASES);
  if (!aliases.ok) {
    return aliases;
  }
  const ids = [record.laneId, ...aliases.value];
  return ids.every((id) => typeof id === 'string') ? { ok: true, value: ids } : UNREADABLE;
}

/**
 * Every id of the planned lane that has `laneId` now or had it before; null when
 * there is none. An id that occurs twice names no single lane and is refused.
 */
function laneIdsIn(lanes: readonly unknown[], laneId: string, isProxy: IsProxy): Read<readonly unknown[] | null> {
  const seen = new Set<unknown>();
  let found: readonly unknown[] | null = null;
  for (const value of lanes) {
    const ids = plannedLaneIdsOf(value, isProxy);
    if (!ids.ok) {
      return ids;
    }
    for (const id of ids.value) {
      if (seen.has(id)) {
        return UNREADABLE;
      }
      seen.add(id);
    }
    if (ids.value.includes(laneId)) {
      found = ids.value;
    }
  }
  return { ok: true, value: found };
}

/** The attempt fields this read uses whose type requires them; `runner`, `seatSelection`, `usage` and `stopReason` are optional. */
const ATTEMPT_FIELDS: readonly string[] = [
  'id', 'kind', 'fixNumber', 'priorAttemptId', 'state', 'createdAtIso', 'artifacts',
];
const USAGE_FIELDS: readonly string[] = ['source', 'costUsd', 'steps', 'tokensInput', 'tokensOutput'];

/** The usage fields the derivation reads; a number that is not known stays `null`. */
function usageInputOf(usage: Record<string, unknown>): Record<string, unknown> {
  return {
    source: usage.source,
    costUsd: usage.costUsd,
    steps: usage.steps,
    tokensInput: usage.tokensInput,
    tokensOutput: usage.tokensOutput,
    // Not on records written before the field existed.
    runnerMinutes: usage.runnerMinutes ?? null,
  };
}

/**
 * One attempt as `deriveLaneHistory` reads it, built field by field: exactly
 * the fields the derivation parses, so no worktree path, brief digest or other
 * stored text is copied over. The values stay unjudged here, the derivation
 * validates them. Null when the row is no plain record, lacks a required
 * field, belongs to another work order, or holds a malformed nested record.
 */
function attemptInputOf(value: unknown, workOrderId: string, isProxy: IsProxy): Record<string, unknown> | null {
  const record = recordOf(value, isProxy);
  if (record?.workOrderId !== workOrderId || !hasFields(record, ATTEMPT_FIELDS)) {
    return null;
  }
  const artifacts = optionalRecordOf(record.artifacts, isProxy, ['headCommit']);
  const seat = optionalRecordOf(record.seatSelection, isProxy, ['role', 'model']);
  const runner = optionalRecordOf(record.runner, isProxy, ['model']);
  const usage = optionalRecordOf(record.usage, isProxy, USAGE_FIELDS);
  if (!artifacts.ok || !seat.ok || !runner.ok || !usage.ok) {
    return null;
  }
  return {
    id: record.id,
    kind: record.kind,
    fixNumber: record.fixNumber,
    priorAttemptId: record.priorAttemptId,
    state: record.state,
    createdAtIso: record.createdAtIso,
    stopReason: parseStopReason(record.stopReason),
    seatSelection: seat.value && { role: seat.value.role, model: seat.value.model },
    runner: runner.value && { model: runner.value.model },
    artifacts: artifacts.value && { headCommit: artifacts.value.headCommit },
    usage: usage.value && usageInputOf(usage.value),
  };
}

/**
 * One review row copied field by field, never a spread: `receiptId` is an
 * opaque hash input and must not leave the port. Null when it is malformed.
 */
function reviewRowOf(value: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  const receipt = recordOf(value, isProxy);
  const findings = receipt && recordOf(receipt.findings, isProxy);
  if (receipt === null || findings === null) {
    return null;
  }
  return {
    kind: receipt.kind,
    result: receipt.result,
    findings: {
      blocker: findings.blocker,
      major: findings.major,
      minor: findings.minor,
      nit: findings.nit,
    },
    completedAtIso: receipt.completedAtIso,
  };
}

/** One receipt reading for the derivation: `review` is empty unless `found`. */
interface ReceiptReading {
  readonly attemptId: string;
  readonly outcome: 'found' | 'none' | 'unavailable';
  readonly review: readonly Record<string, unknown>[];
}

/**
 * Read one attempt's receipts. An absent port, an `unavailable` answer, a
 * throw or an answer malformed at any depth is `unavailable`, so the head reads
 * `unknown` and never `none`. The derivation itself judges the row values. Only
 * more rows than it accepts refuse the request, as `too-large`.
 */
async function readReceipts(
  deps: ReadLaneHistoryDependencies,
  attemptId: string,
  headCommit: string,
): Promise<Read<ReceiptReading>> {
  const unavailable: Read<ReceiptReading> = {
    ok: true,
    value: { attemptId, outcome: 'unavailable', review: [] },
  };
  const receipts = deps.receipts;
  if (receipts === undefined) {
    return unavailable;
  }
  const answer = await ask(() => receipts.readReceiptsForHead(attemptId, headCommit));
  const record = answer.ok ? recordOf(answer.value, deps.isProxy) : null;
  if (record?.outcome === 'none') {
    return { ok: true, value: { attemptId, outcome: 'none', review: [] } };
  }
  if (record?.outcome !== 'found') {
    return unavailable;
  }
  const rows = rowsOf(record.review, deps.isProxy, LANE_HISTORY_MAX_RECEIPTS_PER_ATTEMPT);
  if (!rows.ok) {
    return rows.reason === 'too-large' ? rows : unavailable;
  }
  const review: Record<string, unknown>[] = [];
  for (const row of rows.value) {
    const copied = reviewRowOf(row, deps.isProxy);
    if (copied === null) {
      return unavailable;
    }
    review.push(copied);
  }
  const reading: ReceiptReading = { attemptId, outcome: 'found', review };
  return deriveLaneHistory([], [reading], deps.isProxy).ok ? { ok: true, value: reading } : unavailable;
}

export class ReadLaneHistoryUseCase implements ReadLaneHistoryPort {
  constructor(private readonly deps?: ReadLaneHistoryDependencies) {}

  async execute(request: unknown): Promise<ReadLaneHistoryResult> {
    return this.readLaneHistory(request as ReadLaneHistoryRequest);
  }

  async readLaneHistory(request: ReadLaneHistoryRequest): Promise<ReadLaneHistoryResult> {
    const deps = this.deps;
    if (!deps) {
      throw new Error('Not implemented: ReadLaneHistoryUseCase');
    }
    const lane = validateRequest(request, deps.isProxy);
    if (lane === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const workOrderIds =
      lane.kind === 'work-order'
        ? await this.resolveWorkOrderLane(deps, lane)
        : await this.resolvePlanLane(deps, lane);
    if (!workOrderIds.ok) {
      return { outcome: 'refused', reason: workOrderIds.reason };
    }
    if (workOrderIds.value === null) {
      return { outcome: 'not-found' };
    }
    const attempts = await this.readAttempts(deps, workOrderIds.value);
    if (!attempts.ok) {
      return { outcome: 'refused', reason: attempts.reason };
    }
    return this.derive(deps, attempts.value);
  }

  /** The lane's one work order; null when it is unknown or belongs to another project. */
  private async resolveWorkOrderLane(
    deps: ReadLaneHistoryDependencies,
    lane: ValidatedLane & { kind: 'work-order' },
  ): Promise<Read<readonly string[] | null>> {
    const answer = await ask(() => deps.workOrderRepo.findWorkOrderById(lane.workOrderId));
    if (!answer.ok) {
      return answer;
    }
    if (answer.value === null) {
      return { ok: true, value: null };
    }
    const row = workOrderRowOf(answer.value, deps.isProxy);
    if (row?.id !== lane.workOrderId) {
      return UNREADABLE;
    }
    return { ok: true, value: row.projectId === lane.projectId ? [row.id] : null };
  }

  /**
   * The work orders of a plan lane, by `planRef` and every id of the lane; null
   * when there is neither a plan entry nor a work order. The store's narrowing
   * to the project is checked again on every row. A malformed or repeated row
   * refuses the read: it could be a work order of this very lane. A lane with
   * more work orders than a history may hold attempts is `too-large`.
   */
  private async resolvePlanLane(
    deps: ReadLaneHistoryDependencies,
    lane: ValidatedLane & { kind: 'plan' },
  ): Promise<Read<readonly string[] | null>> {
    const entry = await this.readPlanEntry(deps, lane);
    if (!entry.ok) {
      return entry;
    }
    const answer = await ask(() => deps.workOrderRepo.listWorkOrdersByProject(lane.projectId));
    if (!answer.ok) {
      return answer;
    }
    const rows = rowsOf(answer.value, deps.isProxy, LIST_WORK_ORDERS_MAX_RECORDS);
    if (!rows.ok) {
      return rows;
    }
    const laneIds = new Set<unknown>(entry.value ?? [lane.laneId]);
    const seen = new Set<string>();
    const workOrderIds: string[] = [];
    for (const value of rows.value) {
      const row = workOrderRowOf(value, deps.isProxy);
      if (row === null || seen.has(row.id)) {
        return UNREADABLE;
      }
      seen.add(row.id);
      const ref = row.planRef;
      if (
        ref !== null &&
        row.projectId === lane.projectId &&
        ref.projectId === lane.projectId &&
        ref.planId === lane.planId &&
        laneIds.has(ref.laneId)
      ) {
        workOrderIds.push(row.id);
      }
    }
    if (workOrderIds.length > LANE_HISTORY_MAX_ATTEMPTS) {
      return TOO_LARGE;
    }
    const unknownLane = workOrderIds.length === 0 && entry.value === null;
    return { ok: true, value: unknownLane ? null : workOrderIds };
  }

  /**
   * Every id of the planned lane the request names, or null when there is no
   * such plan or the plan has no such lane.
   */
  private async readPlanEntry(
    deps: ReadLaneHistoryDependencies,
    lane: ValidatedLane & { kind: 'plan' },
  ): Promise<Read<readonly unknown[] | null>> {
    const lanePlanRepo = deps.lanePlanRepo;
    if (lanePlanRepo === undefined) {
      return UNAVAILABLE;
    }
    const answer = await ask(() => lanePlanRepo.findLanePlan(lane.projectId, lane.planId));
    if (!answer.ok) {
      return answer;
    }
    if (answer.value === null) {
      return { ok: true, value: null };
    }
    const plan = recordOf(answer.value, deps.isProxy);
    if (plan?.projectId !== lane.projectId || plan.planId !== lane.planId) {
      return UNREADABLE;
    }
    const lanes = rowsOf(plan.lanes, deps.isProxy, LANE_PLAN_LIMITS.lanes);
    return lanes.ok ? laneIdsIn(lanes.value, lane.laneId, deps.isProxy) : lanes;
  }

  /** The attempts of every work order; the cap counts all of them together. */
  private async readAttempts(
    deps: ReadLaneHistoryDependencies,
    workOrderIds: readonly string[],
  ): Promise<Read<readonly Record<string, unknown>[]>> {
    const attempts: Record<string, unknown>[] = [];
    for (const workOrderId of workOrderIds) {
      const answer = await ask(() => deps.attemptRepo.listAttemptsByWorkOrder(workOrderId));
      if (!answer.ok) {
        return answer;
      }
      const rows = rowsOf(answer.value, deps.isProxy, LANE_HISTORY_MAX_ATTEMPTS - attempts.length);
      if (!rows.ok) {
        return rows;
      }
      for (const row of rows.value) {
        const attempt = attemptInputOf(row, workOrderId, deps.isProxy);
        if (attempt === null) {
          return UNREADABLE;
        }
        attempts.push(attempt);
      }
    }
    return { ok: true, value: attempts };
  }

  /**
   * Let the derivation validate the attempts first, so a malformed id or head
   * never reaches the receipt port; then read one receipt set per attempt that
   * has a head, and derive the history from both.
   */
  private async derive(
    deps: ReadLaneHistoryDependencies,
    attempts: readonly Record<string, unknown>[],
  ): Promise<ReadLaneHistoryResult> {
    const checked = deriveLaneHistory(attempts, [], deps.isProxy);
    if (!checked.ok) {
      return { outcome: 'refused', reason: checked.reason };
    }
    const readings: ReceiptReading[] = [];
    for (const { attemptId, headCommit } of checked.history.attempts) {
      if (headCommit === null) {
        continue;
      }
      const reading = await readReceipts(deps, attemptId, headCommit);
      if (!reading.ok) {
        return { outcome: 'refused', reason: reading.reason };
      }
      readings.push(reading.value);
    }
    const derived = deriveLaneHistory(attempts, readings, deps.isProxy);
    if (!derived.ok) {
      return { outcome: 'refused', reason: derived.reason };
    }
    return { outcome: 'found', history: derived.history };
  }
}
