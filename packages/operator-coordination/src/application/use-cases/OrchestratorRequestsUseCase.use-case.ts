/**
 * OrchestratorRequestsUseCase implements OrchestratorRequestsPort. It is the
 * web's mailbox over orchestrator requests: list, get, create and cancel.
 * Create is idempotent by `requestId` — a repeat with the same kind, project,
 * target and requesting session returns the stored request without writing,
 * while any difference (including the session) is refused
 * `immutable-field-changed`; the lookup happens before the save so an
 * advancing clock on a repeat never turns idempotency into a revision
 * conflict. The 30-minute expiry comes from the injected clock; a request
 * body never supplies "now". Cancel is a compare-and-swap on
 * `expectedRevision`: queued and deferred cancel outright, claimed becomes
 * cancel-requested, and an already cancel-requested request is unchanged.
 * Nothing here dispatches a request; every failure is a typed outcome and a
 * hostile input — a throwing getter, a revoked Proxy, an extra key — is a
 * refusal, never a throw.
 */

import { OrchestratorRequest, ORCHESTRATOR_REQUEST_ID_PATTERN } from '../../domain/entities/OrchestratorRequest.js';
import {
  ORCHESTRATOR_REQUEST_STATES,
  ORCHESTRATOR_REQUEST_TARGET_KEY,
} from '../../domain/orchestrator-request-records.js';
import type {
  OrchestratorRequestRecord,
  OrchestratorRequestState,
} from '../../domain/orchestrator-request-records.js';
import { ORCHESTRATOR_REQUEST_KINDS } from '../../domain/orchestrator-session-records.js';
import type { OrchestratorRequestKind } from '../../domain/orchestrator-session-records.js';
import { plainArrayCopy, readPlainObject, readPlainObjectWithOptional } from '../../domain/record-input.js';
import type {
  OrchestratorRequestRepositoryPort,
  OrchestratorRequestListQuery,
} from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import { MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT } from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import type {
  CancelOrchestratorRequestPortResult,
  CreateOrchestratorRequestPortResult,
  GetOrchestratorRequestPortResult,
  ListOrchestratorRequestsPortResult,
  OrchestratorRequestsPort,
} from '../ports/in/OrchestratorRequestsPort.in-port.js';

export interface OrchestratorRequestsDependencies {
  readonly requestRepo: OrchestratorRequestRepositoryPort;
  readonly clock: { readonly nowIso: () => string };
}

const LIST_QUERY_KEYS = ['projectId', 'state', 'states', 'kind', 'limit'] as const;
const MAX_LIST_LIMIT = MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT;
const CANCEL_BODY_KEYS = ['expectedRevision'] as const;

function isPositiveSafeIntegerLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function parseListLimit(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return isPositiveSafeIntegerLimit(raw) ? raw : null;
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw)) {
    const parsed = Number(raw);
    return isPositiveSafeIntegerLimit(parsed) ? parsed : null;
  }
  return null;
}

export class OrchestratorRequestsUseCase implements OrchestratorRequestsPort {
  constructor(private readonly deps?: OrchestratorRequestsDependencies) {}

  async list(query?: unknown): Promise<ListOrchestratorRequestsPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    let parsedQuery: OrchestratorRequestListQuery;
    if (query === undefined) {
      parsedQuery = {};
    } else {
      const parsed = readPlainObjectWithOptional(query, [], [...LIST_QUERY_KEYS], {
        refuseOptionalAccessors: true,
      });
      if (parsed === null) {
        return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      }
      let limit: number | undefined;
      if (parsed.limit !== undefined) {
        const parsedLimit = parseListLimit(parsed.limit);
        if (parsedLimit === null || parsedLimit > MAX_LIST_LIMIT) {
          return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
        }
        limit = parsedLimit;
      }
      if (parsed.state !== undefined && !isState(parsed.state)) {
        return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      }
      if (parsed.kind !== undefined && !isKind(parsed.kind)) {
        return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      }
      let states: OrchestratorRequestState[] | undefined;
      if (parsed.states !== undefined) {
        // plainArrayCopy has no try/catch of its own: a throwing or revoked
        // Proxy must become a refusal, never a throw out of the use case.
        try {
          const copy = plainArrayCopy(parsed.states);
          if (!Array.isArray(copy)) {
            return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
          }
          const checked: OrchestratorRequestState[] = [];
          for (const element of copy) {
            if (!isState(element)) {
              return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
            }
            checked.push(element);
          }
          states = checked;
        } catch {
          return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
        }
      }
      if (parsed.projectId !== undefined && typeof parsed.projectId !== 'string') {
        return { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      }
      parsedQuery = {
        projectId: parsed.projectId as string | undefined,
        state: parsed.state as OrchestratorRequestState | undefined,
        states,
        kind: parsed.kind as OrchestratorRequestKind | undefined,
        limit,
      };
    }
    const listed = await this.deps.requestRepo.list(parsedQuery);
    if (listed.outcome === 'ok') {
      return { outcome: 'ok', requests: listed.requests, truncated: listed.truncated };
    }
    if (listed.outcome === 'refused') {
      return { outcome: 'refused', code: listed.code, reason: 'orchestrator request list was refused' };
    }
    return { outcome: 'unknown', code: listed.code, errorCode: listed.errorCode };
  }

  async get(requestId: unknown): Promise<GetOrchestratorRequestPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    if (typeof requestId !== 'string' || !ORCHESTRATOR_REQUEST_ID_PATTERN.test(requestId)) {
      return { outcome: 'refused', code: 'invalid-input', reason: 'requestId must be a ULID' };
    }
    const got = await this.deps.requestRepo.get(requestId);
    if (got.outcome === 'found') {
      return { outcome: 'found', request: got.request };
    }
    if (got.outcome === 'missing') {
      return { outcome: 'not-found' };
    }
    if (got.outcome === 'refused') {
      return { outcome: 'refused', code: got.code, reason: 'orchestrator request lookup was refused' };
    }
    return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
  }

  async create(body: unknown, requestedBy: unknown): Promise<CreateOrchestratorRequestPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    const opened = OrchestratorRequest.open(body, requestedBy, this.deps.clock.nowIso());
    if (!opened.success) {
      return { outcome: 'refused', code: 'invalid-input', reason: opened.error.message };
    }
    const record = opened.value.toRecord();
    // Look up before saving: a repeat with an advancing clock must stay
    // idempotent rather than fail as a createdAtIso revision conflict.
    const got = await this.deps.requestRepo.get(opened.value.getId());
    if (got.outcome === 'refused') {
      return { outcome: 'refused', code: got.code, reason: 'orchestrator request lookup was refused' };
    }
    if (got.outcome === 'unknown') {
      return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
    }
    if (got.outcome === 'found') {
      const stored = got.request;
      const samePayload =
        stored.kind === record.kind &&
        stored.projectId === record.projectId &&
        targetEquals(stored, record) &&
        stored.requestedBy.sessionId === record.requestedBy.sessionId;
      if (samePayload) {
        return { outcome: 'exists', request: stored };
      }
      return {
        outcome: 'refused',
        code: 'immutable-field-changed',
        reason: 'orchestrator requestId already exists with different payload or session',
      };
    }
    const saved = await this.deps.requestRepo.save(record, 0);
    if (saved.outcome === 'saved') {
      return { outcome: 'created', request: saved.request };
    }
    if (saved.outcome === 'unchanged') {
      return { outcome: 'exists', request: saved.request };
    }
    if (saved.outcome === 'refused') {
      return { outcome: 'refused', code: saved.code, reason: 'orchestrator request save was refused' };
    }
    return { outcome: 'unknown', code: saved.code, errorCode: saved.errorCode };
  }

  async cancel(requestId: unknown, body: unknown): Promise<CancelOrchestratorRequestPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    if (typeof requestId !== 'string' || !ORCHESTRATOR_REQUEST_ID_PATTERN.test(requestId)) {
      return { outcome: 'refused', code: 'invalid-input', reason: 'requestId must be a ULID' };
    }
    let expectedRevision: number;
    // readPlainObject has no try/catch of its own: a throwing or revoked
    // Proxy must become a refusal, never a throw out of the use case.
    try {
      const parsed = readPlainObject(body, [...CANCEL_BODY_KEYS]);
      if (
        parsed === null ||
        !Number.isSafeInteger(parsed.expectedRevision) ||
        (parsed.expectedRevision as number) < 1
      ) {
        return { outcome: 'refused', code: 'invalid-input', reason: 'expectedRevision must be a positive integer' };
      }
      expectedRevision = parsed.expectedRevision as number;
    } catch {
      return { outcome: 'refused', code: 'invalid-input', reason: 'expectedRevision must be a positive integer' };
    }
    const got = await this.deps.requestRepo.get(requestId);
    if (got.outcome === 'missing') {
      return { outcome: 'not-found' };
    }
    if (got.outcome === 'refused') {
      return { outcome: 'refused', code: got.code, reason: 'orchestrator request lookup was refused' };
    }
    if (got.outcome === 'unknown') {
      return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
    }
    const loaded = OrchestratorRequest.create(got.request);
    if (!loaded.success) {
      return { outcome: 'unknown', code: 'unreadable-store' };
    }
    const cancelled = loaded.value.requestCancel(expectedRevision, this.deps.clock.nowIso());
    if (!cancelled.success) {
      const code = cancelled.code === 'revision' ? 'revision-conflict' : cancelled.code === 'state' ? 'state' : 'invalid-input';
      return { outcome: 'refused', code, reason: cancelled.error.message };
    }
    if (cancelled.value === loaded.value) {
      // Already cancel-requested: unchanged, and nothing is written.
      return { outcome: 'unchanged', request: got.request };
    }
    const saved = await this.deps.requestRepo.save(cancelled.value.toRecord(), expectedRevision);
    if (saved.outcome === 'saved') {
      return { outcome: 'cancelled', request: saved.request };
    }
    if (saved.outcome === 'unchanged') {
      return { outcome: 'unchanged', request: saved.request };
    }
    if (saved.outcome === 'refused') {
      return { outcome: 'refused', code: saved.code, reason: 'orchestrator request save was refused' };
    }
    return { outcome: 'unknown', code: saved.code, errorCode: saved.errorCode };
  }
}

function isState(value: unknown): value is OrchestratorRequestState {
  return typeof value === 'string' && (ORCHESTRATOR_REQUEST_STATES as readonly string[]).includes(value);
}

function isKind(value: unknown): value is OrchestratorRequestKind {
  return typeof value === 'string' && (ORCHESTRATOR_REQUEST_KINDS as readonly string[]).includes(value);
}

/** Targets compare by their kind's single target key. */
function targetEquals(left: OrchestratorRequestRecord, right: OrchestratorRequestRecord): boolean {
  if (ORCHESTRATOR_REQUEST_TARGET_KEY[left.kind] !== ORCHESTRATOR_REQUEST_TARGET_KEY[right.kind]) {
    return false;
  }
  const leftTarget = left.target;
  const rightTarget = right.target;
  if ('attemptId' in leftTarget && 'attemptId' in rightTarget) {
    return leftTarget.attemptId === rightTarget.attemptId;
  }
  if ('workOrderId' in leftTarget && 'workOrderId' in rightTarget) {
    return leftTarget.workOrderId === rightTarget.workOrderId;
  }
  if ('runId' in leftTarget && 'runId' in rightTarget) {
    return leftTarget.runId === rightTarget.runId;
  }
  return false;
}
