/**
 * OrchestratorRequestsUseCase implements OrchestratorRequestsPort. It lists,
 * reads, creates and cancels orchestrator requests over the request
 * repository. Every input is validated before the store is touched and every
 * failure is a typed outcome with a fixed reason: hostile input (a throwing
 * getter, a throwing or revoked Proxy) is a refusal, never an exception, and no
 * outcome echoes an input value. A create opens the request through the domain
 * (closed payload, secret scan, ULID, 30-minute expiry) and looks the id up
 * before it writes, so a repeat is `exists` regardless of the advancing clock;
 * when a concurrent duplicate wins the save race the loser re-reads the stored
 * record and answers from it rather than refusing on timestamps alone.
 * A cancel names the revision the caller read. A stored request grants nothing.
 * The clock is injected; a body never supplies "now".
 */

import {
  OrchestratorRequest,
  ORCHESTRATOR_REQUEST_ID_PATTERN,
} from '../../domain/entities/OrchestratorRequest.js';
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
import {
  plainArrayCopy,
  readPlainObject,
  readPlainObjectWithOptional,
} from '../../domain/record-input.js';
import { MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT } from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import type {
  OrchestratorRequestListQuery,
  OrchestratorRequestRepositoryPort,
} from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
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
const CANONICAL_POSITIVE_INTEGER = /^[1-9]\d*$/;

const INVALID_LIST_QUERY = 'invalid orchestrator request list query';
const INVALID_REQUEST_ID = 'requestId must be a ULID';
const INVALID_EXPECTED_REVISION = 'expectedRevision must be a positive integer';
const LOOKUP_REFUSED = 'orchestrator request lookup was refused';

function refusedListQuery(): ListOrchestratorRequestsPortResult {
  return { outcome: 'refused', code: 'invalid-input', reason: INVALID_LIST_QUERY };
}

function parseLimit(value: unknown): number | null {
  let limit: number;
  if (typeof value === 'number') {
    limit = value;
  } else if (typeof value === 'string' && CANONICAL_POSITIVE_INTEGER.test(value)) {
    limit = Number(value);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT) {
    return null;
  }
  return limit;
}

function parseStates(value: unknown): OrchestratorRequestState[] | null {
  let copy: unknown;
  try {
    copy = plainArrayCopy(value);
  } catch {
    return null;
  }
  if (!Array.isArray(copy)) {
    return null;
  }
  const states: OrchestratorRequestState[] = [];
  for (const entry of copy as unknown[]) {
    if (!(ORCHESTRATOR_REQUEST_STATES as readonly unknown[]).includes(entry)) {
      return null;
    }
    states.push(entry as OrchestratorRequestState);
  }
  return states;
}

/** The validated list query, or null for any malformed one. */
function parseListQuery(query: unknown): OrchestratorRequestListQuery | null {
  if (query === undefined) {
    return {};
  }
  const parsed = readPlainObjectWithOptional(query, [], LIST_QUERY_KEYS, {
    refuseOptionalAccessors: true,
  });
  if (parsed === null) {
    return null;
  }
  const out: {
    projectId?: string;
    state?: OrchestratorRequestState;
    states?: readonly OrchestratorRequestState[];
    kind?: OrchestratorRequestKind;
    limit?: number;
  } = {};
  if (parsed.projectId !== undefined) {
    if (typeof parsed.projectId !== 'string' || parsed.projectId.trim().length === 0) {
      return null;
    }
    out.projectId = parsed.projectId;
  }
  if (parsed.state !== undefined) {
    if (!(ORCHESTRATOR_REQUEST_STATES as readonly unknown[]).includes(parsed.state)) {
      return null;
    }
    out.state = parsed.state as OrchestratorRequestState;
  }
  if (parsed.states !== undefined) {
    const states = parseStates(parsed.states);
    if (states === null) {
      return null;
    }
    out.states = states;
  }
  if (parsed.kind !== undefined) {
    if (!(ORCHESTRATOR_REQUEST_KINDS as readonly unknown[]).includes(parsed.kind)) {
      return null;
    }
    out.kind = parsed.kind as OrchestratorRequestKind;
  }
  if (parsed.limit !== undefined) {
    const limit = parseLimit(parsed.limit);
    if (limit === null) {
      return null;
    }
    out.limit = limit;
  }
  return out;
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && ORCHESTRATOR_REQUEST_ID_PATTERN.test(value);
}

function targetId(record: OrchestratorRequestRecord): unknown {
  const key = ORCHESTRATOR_REQUEST_TARGET_KEY[record.kind];
  return (record.target as Record<string, unknown>)[key];
}

function sameRequest(stored: OrchestratorRequestRecord, opened: OrchestratorRequestRecord): boolean {
  return (
    stored.kind === opened.kind &&
    stored.projectId === opened.projectId &&
    targetId(stored) === targetId(opened) &&
    stored.requestedBy.sessionId === opened.requestedBy.sessionId
  );
}

export class OrchestratorRequestsUseCase implements OrchestratorRequestsPort {
  constructor(private readonly deps?: OrchestratorRequestsDependencies) {}

  async list(query?: unknown): Promise<ListOrchestratorRequestsPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    const parsedQuery = parseListQuery(query);
    if (parsedQuery === null) {
      return refusedListQuery();
    }
    const res = await this.deps.requestRepo.list(parsedQuery);
    if (res.outcome === 'ok') {
      return { outcome: 'ok', requests: res.requests, truncated: res.truncated };
    }
    if (res.outcome === 'refused') {
      return {
        outcome: 'refused',
        code: res.code,
        reason:
          res.code === 'invalid-store-config'
            ? 'orchestrator request store configuration is invalid'
            : 'orchestrator request list query was refused',
      };
    }
    return { outcome: 'unknown', code: res.code, errorCode: res.errorCode };
  }

  async get(requestId: unknown): Promise<GetOrchestratorRequestPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    if (!isRequestId(requestId)) {
      return { outcome: 'refused', code: 'invalid-input', reason: INVALID_REQUEST_ID };
    }
    const got = await this.deps.requestRepo.get(requestId);
    switch (got.outcome) {
      case 'found':
        return { outcome: 'found', request: got.request };
      case 'missing':
        return { outcome: 'not-found' };
      case 'refused':
        return { outcome: 'refused', code: got.code, reason: LOOKUP_REFUSED };
      default:
        return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
    }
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
    const got = await this.deps.requestRepo.get(opened.value.getId());
    switch (got.outcome) {
      case 'refused':
        return { outcome: 'refused', code: got.code, reason: LOOKUP_REFUSED };
      case 'unknown':
        return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
      case 'found':
        if (sameRequest(got.request, record)) {
          return { outcome: 'exists', request: got.request };
        }
        return {
          outcome: 'refused',
          code: 'immutable-field-changed',
          reason: 'orchestrator requestId already exists with different payload or session',
        };
      case 'missing':
        break;
    }
    const saved = await this.deps.requestRepo.save(record, 0);
    switch (saved.outcome) {
      case 'saved':
        return { outcome: 'created', request: saved.request };
      case 'unchanged':
        return { outcome: 'exists', request: saved.request };
      case 'refused':
        // A concurrent duplicate create can lose the save race: both callers
        // read `missing`, the first writes, and this record — opened under a
        // later clock — differs only in timestamps, so the repository refuses
        // it as revision-conflict (expected revision 0, stored 1) or, for a
        // store that checks fields first, immutable-field-changed. Re-read the
        // winner and answer from it.
        if (saved.code === 'revision-conflict' || saved.code === 'immutable-field-changed') {
          const raced = await this.deps.requestRepo.get(record.requestId);
          if (raced.outcome === 'found' && sameRequest(raced.request, record)) {
            return { outcome: 'exists', request: raced.request };
          }
        }
        return { outcome: 'refused', code: saved.code, reason: 'orchestrator request save was refused' };
      default:
        return { outcome: 'unknown', code: saved.code, errorCode: saved.errorCode };
    }
  }

  async cancel(requestId: unknown, body: unknown): Promise<CancelOrchestratorRequestPortResult> {
    if (!this.deps) {
      throw new Error('Not implemented: OrchestratorRequestsUseCase');
    }
    if (!isRequestId(requestId)) {
      return { outcome: 'refused', code: 'invalid-input', reason: INVALID_REQUEST_ID };
    }
    let parsed: Record<string, unknown> | null;
    try {
      parsed = readPlainObject(body, ['expectedRevision']);
    } catch {
      parsed = null;
    }
    if (
      parsed === null ||
      typeof parsed.expectedRevision !== 'number' ||
      !Number.isSafeInteger(parsed.expectedRevision) ||
      parsed.expectedRevision < 1
    ) {
      return { outcome: 'refused', code: 'invalid-input', reason: INVALID_EXPECTED_REVISION };
    }
    const expectedRevision = parsed.expectedRevision;

    const got = await this.deps.requestRepo.get(requestId);
    switch (got.outcome) {
      case 'missing':
        return { outcome: 'not-found' };
      case 'refused':
        return { outcome: 'refused', code: got.code, reason: LOOKUP_REFUSED };
      case 'unknown':
        return { outcome: 'unknown', code: got.code, errorCode: got.errorCode };
      case 'found':
        break;
    }
    const loaded = OrchestratorRequest.create(got.request);
    if (!loaded.success) {
      return { outcome: 'unknown', code: 'unreadable-store' };
    }
    const cancelled = loaded.value.requestCancel(expectedRevision, this.deps.clock.nowIso());
    if (!cancelled.success) {
      const code =
        cancelled.code === 'revision'
          ? 'revision-conflict'
          : cancelled.code === 'state'
            ? 'state'
            : 'invalid-input';
      return { outcome: 'refused', code, reason: cancelled.error.message };
    }
    if (cancelled.value === loaded.value) {
      return { outcome: 'unchanged', request: got.request };
    }
    const saved = await this.deps.requestRepo.save(cancelled.value.toRecord(), expectedRevision);
    switch (saved.outcome) {
      case 'saved':
        return { outcome: 'cancelled', request: saved.request };
      case 'unchanged':
        return { outcome: 'unchanged', request: saved.request };
      case 'refused':
        return {
          outcome: 'refused',
          code: saved.code,
          reason: 'orchestrator request cancel save was refused',
        };
      default:
        return { outcome: 'unknown', code: saved.code, errorCode: saved.errorCode };
    }
  }
}
