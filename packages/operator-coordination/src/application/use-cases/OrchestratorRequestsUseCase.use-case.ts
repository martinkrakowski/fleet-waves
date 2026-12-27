/**
 * OrchestratorRequestsUseCase implements OrchestratorRequestsPort: the web's
 * list, get, create and cancel over the orchestrator request store. Every input
 * is validated before any store call, so a hostile input is a typed refusal
 * with no store touch. Every store fault is a typed refusal or unknown, never a
 * success and never a throw. A request record grants nothing.
 */

import {
  OrchestratorRequest,
  ORCHESTRATOR_REQUEST_ID_PATTERN,
} from '../../domain/entities/OrchestratorRequest.js';
import type { OrchestratorRequestRefusalCode } from '../../domain/entities/OrchestratorRequest.js';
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
  OrchestratorRequestsCancelResult,
  OrchestratorRequestsCreateResult,
  OrchestratorRequestsGetResult,
  OrchestratorRequestsListResult,
  OrchestratorRequestsPort,
  OrchestratorRequestsRefusalCode,
} from '../ports/in/OrchestratorRequestsPort.in-port.js';
import type {
  GetOrchestratorRequestResult,
  ListOrchestratorRequestsResult,
  OrchestratorRequestListQuery,
  OrchestratorRequestRepositoryPort,
  OrchestratorRequestStoreUnknownCode,
  SaveOrchestratorRequestResult,
} from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import { MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT } from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';

export interface OrchestratorRequestsDependencies {
  readonly requestRepo: OrchestratorRequestRepositoryPort;
  readonly clock: { readonly nowIso: () => string };
}

type RefusedResult = {
  readonly outcome: 'refused';
  readonly code: OrchestratorRequestsRefusalCode;
  readonly reason: string;
};

type UnknownResult = {
  readonly outcome: 'unknown';
  readonly code: OrchestratorRequestStoreUnknownCode;
  readonly reason: string;
};

const LIST_QUERY_KEYS = ['projectId', 'state', 'states', 'kind', 'limit'];
const LIMIT_STRING_PATTERN = /^[1-9]\d*$/;

const INVALID_LIST = 'invalid orchestrator request list query';
const INVALID_ID = 'invalid orchestrator request id';
const INVALID_CANCEL = 'invalid orchestrator request cancel body';
const IMMUTABLE_CHANGED = 'orchestrator request id already exists with different immutable fields';
const STORE_REFUSED = 'orchestrator request store refused the request';
const STORE_UNAVAILABLE = 'orchestrator request store is unavailable';
const STORE_FAULT = 'orchestrator request store could not be reached';
const UNREADABLE_STORE = 'stored orchestrator request is unreadable';

function refusedResult(code: OrchestratorRequestsRefusalCode, reason: string): RefusedResult {
  return { outcome: 'refused', code, reason };
}

function unknownResult(code: OrchestratorRequestStoreUnknownCode, reason: string): UnknownResult {
  return { outcome: 'unknown', code, reason };
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && ORCHESTRATOR_REQUEST_ID_PATTERN.test(value);
}

/**
 * The `states` filter as a fresh array of known states. The length bound comes
 * before any copy, so a sparse or hostile array is refused without allocating
 * it; a throwing or revoked Proxy is refused rather than thrown.
 */
function parseStates(value: unknown): readonly OrchestratorRequestState[] | null {
  try {
    if (!Array.isArray(value) || value.length < 1 || value.length > ORCHESTRATOR_REQUEST_STATES.length) {
      return null;
    }
    const copy = plainArrayCopy(value) as unknown[];
    const states: OrchestratorRequestState[] = [];
    for (const element of copy) {
      if (!ORCHESTRATOR_REQUEST_STATES.includes(element as OrchestratorRequestState)) {
        return null;
      }
      states.push(element as OrchestratorRequestState);
    }
    return states;
  } catch {
    return null;
  }
}

function parseLimit(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 && value <= MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT ? value : null;
  }
  if (typeof value === 'string' && LIMIT_STRING_PATTERN.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT ? parsed : null;
  }
  return null;
}

function listQueryFrom(input: Record<string, unknown>): OrchestratorRequestListQuery | null {
  const query: {
    projectId?: string;
    state?: OrchestratorRequestState;
    states?: readonly OrchestratorRequestState[];
    kind?: OrchestratorRequestKind;
    limit?: number;
  } = {};
  if (input.projectId !== undefined) {
    if (typeof input.projectId !== 'string' || input.projectId.trim().length === 0) {
      return null;
    }
    query.projectId = input.projectId;
  }
  if (input.state !== undefined) {
    if (!ORCHESTRATOR_REQUEST_STATES.includes(input.state as OrchestratorRequestState)) {
      return null;
    }
    query.state = input.state as OrchestratorRequestState;
  }
  if (input.states !== undefined) {
    const states = parseStates(input.states);
    if (states === null) {
      return null;
    }
    query.states = states;
  }
  if (input.kind !== undefined) {
    if (!ORCHESTRATOR_REQUEST_KINDS.includes(input.kind as OrchestratorRequestKind)) {
      return null;
    }
    query.kind = input.kind as OrchestratorRequestKind;
  }
  if (input.limit !== undefined) {
    const limit = parseLimit(input.limit);
    if (limit === null) {
      return null;
    }
    query.limit = limit;
  }
  return query;
}

function readExpectedRevision(body: unknown): number | null {
  try {
    const input = readPlainObject(body, ['expectedRevision']);
    if (input === null) {
      return null;
    }
    const expectedRevision = input.expectedRevision;
    return Number.isSafeInteger(expectedRevision) && (expectedRevision as number) >= 1
      ? (expectedRevision as number)
      : null;
  } catch {
    return null;
  }
}

/** Kind, project, target id and requesting session must match for an idempotent retry. */
function hasSameImmutableFields(stored: OrchestratorRequestRecord, next: OrchestratorRequestRecord): boolean {
  const targetKey = ORCHESTRATOR_REQUEST_TARGET_KEY[next.kind];
  const storedTarget = stored.target as Record<string, unknown>;
  const nextTarget = next.target as Record<string, unknown>;
  return (
    stored.kind === next.kind &&
    stored.projectId === next.projectId &&
    stored.requestedBy.sessionId === next.requestedBy.sessionId &&
    storedTarget[targetKey] === nextTarget[targetKey]
  );
}

function cancelRefusalCode(code: OrchestratorRequestRefusalCode): OrchestratorRequestsRefusalCode {
  if (code === 'revision') {
    return 'revision-conflict';
  }
  if (code === 'invalid') {
    return 'invalid-input';
  }
  return 'state';
}

export class OrchestratorRequestsUseCase implements OrchestratorRequestsPort {
  constructor(private readonly deps: OrchestratorRequestsDependencies) {}

  async list(query?: unknown): Promise<OrchestratorRequestsListResult> {
    const input = readPlainObjectWithOptional(query === undefined ? {} : query, [], LIST_QUERY_KEYS, {
      refuseOptionalAccessors: true,
    });
    if (input === null) {
      return refusedResult('invalid-input', INVALID_LIST);
    }
    const listQuery = listQueryFrom(input);
    if (listQuery === null) {
      return refusedResult('invalid-input', INVALID_LIST);
    }
    let result: ListOrchestratorRequestsResult;
    try {
      result = await this.deps.requestRepo.list(listQuery);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    switch (result.outcome) {
      case 'ok':
        return { outcome: 'ok', requests: result.requests, truncated: result.truncated };
      case 'refused':
        return refusedResult(result.code, STORE_REFUSED);
      case 'unknown':
        return unknownResult(result.code, STORE_UNAVAILABLE);
    }
  }

  async get(requestId: unknown): Promise<OrchestratorRequestsGetResult> {
    if (!isRequestId(requestId)) {
      return refusedResult('invalid-input', INVALID_ID);
    }
    let load: GetOrchestratorRequestResult;
    try {
      load = await this.deps.requestRepo.get(requestId);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    switch (load.outcome) {
      case 'found':
        return { outcome: 'found', request: load.request };
      case 'missing':
        return { outcome: 'not-found', requestId };
      case 'refused':
        return refusedResult(load.code, STORE_REFUSED);
      case 'unknown':
        return unknownResult(load.code, STORE_UNAVAILABLE);
    }
  }

  async create(body: unknown, requestedBy: unknown): Promise<OrchestratorRequestsCreateResult> {
    const opened = OrchestratorRequest.open(body, requestedBy, this.deps.clock.nowIso());
    if (!opened.success) {
      return refusedResult('invalid-input', opened.error.message);
    }
    const record = opened.value.toRecord();

    const existing = await this.answerFromStored(record);
    if (existing !== null) {
      return existing;
    }

    let saved: SaveOrchestratorRequestResult;
    try {
      saved = await this.deps.requestRepo.save(record, 0);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    switch (saved.outcome) {
      case 'saved':
        return { outcome: 'created', request: saved.request };
      case 'unchanged':
        return { outcome: 'exists', request: saved.request };
      case 'refused': {
        // The id was free a moment ago, so a conflict means another create stored it first.
        const winner = saved.code === 'revision-conflict' ? await this.answerFromStored(record) : null;
        return winner ?? refusedResult(saved.code, STORE_REFUSED);
      }
      case 'unknown':
        return unknownResult(saved.code, STORE_UNAVAILABLE);
    }
  }

  /** What the store already answers for a new request's id, or null while the id is free. */
  private async answerFromStored(record: OrchestratorRequestRecord): Promise<OrchestratorRequestsCreateResult | null> {
    let stored: GetOrchestratorRequestResult;
    try {
      stored = await this.deps.requestRepo.get(record.requestId);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    switch (stored.outcome) {
      case 'found':
        return hasSameImmutableFields(stored.request, record)
          ? { outcome: 'exists', request: stored.request }
          : refusedResult('immutable-field-changed', IMMUTABLE_CHANGED);
      case 'missing':
        return null;
      case 'refused':
        return refusedResult(stored.code, STORE_REFUSED);
      case 'unknown':
        return unknownResult(stored.code, STORE_UNAVAILABLE);
    }
  }

  async cancel(requestId: unknown, body: unknown): Promise<OrchestratorRequestsCancelResult> {
    if (!isRequestId(requestId)) {
      return refusedResult('invalid-input', INVALID_ID);
    }
    const expectedRevision = readExpectedRevision(body);
    if (expectedRevision === null) {
      return refusedResult('invalid-input', INVALID_CANCEL);
    }

    let load: GetOrchestratorRequestResult;
    try {
      load = await this.deps.requestRepo.get(requestId);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    if (load.outcome === 'missing') {
      return { outcome: 'not-found', requestId };
    }
    if (load.outcome === 'refused') {
      return refusedResult(load.code, STORE_REFUSED);
    }
    if (load.outcome === 'unknown') {
      return unknownResult(load.code, STORE_UNAVAILABLE);
    }

    const current = OrchestratorRequest.create(load.request);
    if (!current.success) {
      return unknownResult('unreadable-store', UNREADABLE_STORE);
    }
    const transition = current.value.requestCancel(expectedRevision, this.deps.clock.nowIso());
    if (!transition.success) {
      return refusedResult(cancelRefusalCode(transition.code), transition.error.message);
    }
    if (transition.value === current.value) {
      return { outcome: 'unchanged', request: current.value.toRecord() };
    }

    let saved: SaveOrchestratorRequestResult;
    try {
      saved = await this.deps.requestRepo.save(transition.value.toRecord(), expectedRevision);
    } catch {
      return unknownResult('io-error', STORE_FAULT);
    }
    switch (saved.outcome) {
      case 'saved':
        return { outcome: 'cancelled', request: saved.request };
      case 'unchanged':
        return { outcome: 'unchanged', request: saved.request };
      case 'refused':
        return refusedResult(saved.code, STORE_REFUSED);
      case 'unknown':
        return unknownResult(saved.code, STORE_UNAVAILABLE);
    }
  }
}
