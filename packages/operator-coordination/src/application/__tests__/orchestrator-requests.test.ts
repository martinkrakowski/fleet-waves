/**
 * Lane UI-O3-3a unit tests for OrchestratorRequestsUseCase: the web mailbox
 * over orchestrator requests — list, get, create and cancel. The repository
 * is an in-memory fake with revision-aware saves and injectable fault
 * outcomes; the clock is injected and advances where a test needs time to
 * move. Every failure path is a typed outcome; hostile inputs (throwing
 * getters, revoked Proxies, holes, extra keys) are refusals, never throws.
 */

import { describe, expect, it } from 'vitest';

import type { OrchestratorRequestsPort } from '@fleet/operator-coordination';
import {
  OrchestratorRequestsUseCase,
} from '@fleet/operator-coordination/use-cases';
import type { OrchestratorRequestRepositoryPort } from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import {
  MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT,
  type GetOrchestratorRequestResult,
  type ListOrchestratorRequestsResult,
  type OrchestratorRequestListQuery,
  type SaveOrchestratorRequestResult,
} from '../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import type { OrchestratorRequestRecord } from '../../domain/orchestrator-request-records.js';

const NOW_ISO = '2026-10-27T10:00:00.000Z';
const REQUEST_ID = '01JB0000000000000000000000';
const REQUEST_ID_2 = '01JB0000000000000000000001';
const SESSION = 'session-example-1';
const SESSION_2 = 'session-example-2';
const PROJECT = 'example-project';
const ATTEMPT_ID = '01JA0000000000000000000000';

function makeClock(at: string = NOW_ISO): { nowIso: () => string; advance: (minutes: number) => void } {
  let now = Date.parse(at);
  return {
    nowIso: () => new Date(now).toISOString(),
    advance(minutes: number) {
      now += minutes * 60_000;
    },
  };
}

function makeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: REQUEST_ID,
    kind: 'start-lane-run',
    projectId: PROJECT,
    target: { workOrderId: '01JW0000000000000000000000' },
    ...overrides,
  };
}

function makeRequestedBy(sessionId: string = SESSION): Record<string, unknown> {
  return { via: 'web', sessionId };
}

/**
 * A secret-shaped string assembled from inert pieces so this file never
 * contains a credential-shaped literal.
 */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

function makeThrowingGetterObject(key: string): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  Object.defineProperty(object, key, {
    enumerable: true,
    get() {
      throw new Error('getter must never run');
    },
  });
  return object;
}

function makeRevokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

class FakeRequestRepo implements OrchestratorRequestRepositoryPort {
  readonly records = new Map<string, OrchestratorRequestRecord>();
  saveCalls = 0;
  getOverride: GetOrchestratorRequestResult | null = null;
  saveOverride: SaveOrchestratorRequestResult | null = null;
  listOverride: ListOrchestratorRequestsResult | null = null;

  async get(requestId: string): Promise<GetOrchestratorRequestResult> {
    if (this.getOverride) {
      return this.getOverride;
    }
    const record = this.records.get(requestId);
    return record === undefined ? { outcome: 'missing' } : { outcome: 'found', request: record };
  }

  async save(record: OrchestratorRequestRecord, expectedRevision: number): Promise<SaveOrchestratorRequestResult> {
    if (this.saveOverride) {
      return this.saveOverride;
    }
    this.saveCalls += 1;
    const existing = this.records.get(record.requestId);
    if (existing === undefined) {
      if (expectedRevision !== 0) {
        return {
          outcome: 'refused',
          code: 'revision-conflict',
          requestId: record.requestId,
          attemptedRevision: expectedRevision,
        };
      }
      this.records.set(record.requestId, record);
      return { outcome: 'saved', request: record };
    }
    if (existing.revision !== expectedRevision) {
      return {
        outcome: 'refused',
        code: 'revision-conflict',
        requestId: record.requestId,
        currentRevision: existing.revision,
        attemptedRevision: expectedRevision,
      };
    }
    this.records.set(record.requestId, record);
    return { outcome: 'saved', request: record };
  }

  async list(query?: OrchestratorRequestListQuery): Promise<ListOrchestratorRequestsResult> {
    if (this.listOverride) {
      return this.listOverride;
    }
    const safeQuery: OrchestratorRequestListQuery = query ?? {};
    let requests = [...this.records.values()];
    if (safeQuery.projectId !== undefined) {
      requests = requests.filter((record) => record.projectId === safeQuery.projectId);
    }
    if (safeQuery.state !== undefined) {
      requests = requests.filter((record) => record.state === safeQuery.state);
    }
    if (safeQuery.states !== undefined) {
      requests = requests.filter((record) => safeQuery.states?.includes(record.state));
    }
    if (safeQuery.kind !== undefined) {
      requests = requests.filter((record) => record.kind === safeQuery.kind);
    }
    const limit = safeQuery.limit;
    if (limit !== undefined) {
      const truncated = requests.length > limit;
      return { outcome: 'ok', requests: requests.slice(0, limit), truncated };
    }
    return { outcome: 'ok', requests, truncated: false };
  }
}

function makeUseCase(clock = makeClock()): { useCase: OrchestratorRequestsUseCase; repo: FakeRequestRepo } {
  const repo = new FakeRequestRepo();
  const useCase = new OrchestratorRequestsUseCase({ requestRepo: repo, clock });
  return { useCase, repo };
}

const NOT_IMPLEMENTED = 'Not implemented: OrchestratorRequestsUseCase';

async function expectNotImplemented(useCase: OrchestratorRequestsUseCase): Promise<void> {
  await expect(useCase.list()).rejects.toThrow(NOT_IMPLEMENTED);
  await expect(useCase.get(REQUEST_ID)).rejects.toThrow(NOT_IMPLEMENTED);
  await expect(useCase.create(makeBody(), makeRequestedBy())).rejects.toThrow(NOT_IMPLEMENTED);
  await expect(useCase.cancel(REQUEST_ID, { expectedRevision: 1 })).rejects.toThrow(NOT_IMPLEMENTED);
}

describe('OrchestratorRequestsUseCase', () => {
  describe('unconfigured', () => {
    it('throws Not implemented on every method', async () => {
      await expectNotImplemented(new OrchestratorRequestsUseCase());
    });
  });

  describe('create', () => {
    it('creates a queued request with a 30-minute expiry from the injected clock', async () => {
      const { useCase } = makeUseCase();
      const result = await useCase.create(makeBody(), makeRequestedBy());
      expect(result).toMatchObject({ outcome: 'created' });
      if (result.outcome !== 'created') {
        return;
      }
      expect(result.request.state).toBe('queued');
      expect(result.request.revision).toBe(1);
      expect(result.request.createdAtIso).toBe(NOW_ISO);
      expect(result.request.expiresAtIso).toBe('2026-10-27T10:30:00.000Z');
    });

    it('returns exists with the original createdAtIso on an identical repeat under an advancing clock, without saving', async () => {
      const clock = makeClock();
      const { useCase, repo } = makeUseCase(clock);
      const first = await useCase.create(makeBody(), makeRequestedBy());
      expect(first.outcome).toBe('created');
      const savedCalls = repo.saveCalls;
      clock.advance(5);
      const second = await useCase.create(makeBody(), makeRequestedBy());
      expect(second).toMatchObject({ outcome: 'exists' });
      if (second.outcome !== 'exists') {
        return;
      }
      expect(second.request.createdAtIso).toBe(NOW_ISO);
      expect(repo.saveCalls).toBe(savedCalls);
    });

    it('refuses immutable-field-changed when kind, projectId or target differs for the same requestId', async () => {
      const { useCase } = makeUseCase();
      await useCase.create(makeBody(), makeRequestedBy());
      const kindResult = await useCase.create(
        makeBody({ kind: 'prepare-fix', target: { attemptId: ATTEMPT_ID } }),
        makeRequestedBy(),
      );
      expect(kindResult).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
      const projectResult = await useCase.create(makeBody({ projectId: 'other-project' }), makeRequestedBy());
      expect(projectResult).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
      const targetResult = await useCase.create(
        makeBody({ target: { workOrderId: '01JW0000000000000000000001' } }),
        makeRequestedBy(),
      );
      expect(targetResult).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
    });

    it('refuses immutable-field-changed when the requesting session differs for the same requestId', async () => {
      const { useCase } = makeUseCase();
      await useCase.create(makeBody(), makeRequestedBy());
      const result = await useCase.create(makeBody(), makeRequestedBy(SESSION_2));
      expect(result).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
    });

    it('refuses extra body keys and secret-shaped ids as invalid-input', async () => {
      const { useCase } = makeUseCase();
      const note = await useCase.create(makeBody({ note: 'hello' }), makeRequestedBy());
      expect(note).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      const nowIso = await useCase.create(makeBody({ nowIso: NOW_ISO }), makeRequestedBy());
      expect(nowIso).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      const requestedBy = await useCase.create(makeBody({ requestedBy: makeRequestedBy() }), makeRequestedBy());
      expect(requestedBy).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      const secretProject = await useCase.create(makeBody({ projectId: fakeSecretShape() }), makeRequestedBy());
      expect(secretProject).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      const secretTarget = await useCase.create(
        makeBody({ target: { workOrderId: fakeSecretShape() } }),
        makeRequestedBy(),
      );
      expect(secretTarget).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
    });

    it('propagates a store refusal on the pre-save lookup and on the save', async () => {
      const clock = makeClock();
      const { useCase, repo } = makeUseCase(clock);
      repo.getOverride = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.create(makeBody(), makeRequestedBy())).toMatchObject({
        outcome: 'refused',
        code: 'invalid-store-config',
      });
      repo.getOverride = { outcome: 'unknown', code: 'io-error', errorCode: 'EIO' };
      expect(await useCase.create(makeBody(), makeRequestedBy())).toMatchObject({
        outcome: 'unknown',
        code: 'io-error',
      });
      repo.getOverride = null;
      repo.saveOverride = { outcome: 'refused', code: 'read-only', requestId: REQUEST_ID };
      expect(await useCase.create(makeBody(), makeRequestedBy())).toMatchObject({
        outcome: 'refused',
        code: 'read-only',
      });
      repo.saveOverride = { outcome: 'unknown', code: 'unreadable-store' };
      expect(await useCase.create(makeBody(), makeRequestedBy())).toMatchObject({
        outcome: 'unknown',
        code: 'unreadable-store',
      });
    });
  });

  describe('list', () => {
    async function seedTwo(useCase: OrchestratorRequestsPort): Promise<void> {
      const created = await useCase.create(
        makeBody(),
        makeRequestedBy(),
      );
      expect(created.outcome).toBe('created');
      const second = await useCase.create(
        makeBody({ requestId: REQUEST_ID_2, kind: 'prepare-fix', projectId: 'other-project', target: { attemptId: ATTEMPT_ID } }),
        makeRequestedBy(),
      );
      expect(second.outcome).toBe('created');
    }

    it('lists every request when no query is given', async () => {
      const { useCase } = makeUseCase();
      await seedTwo(useCase);
      const result = await useCase.list();
      expect(result).toMatchObject({ outcome: 'ok', truncated: false });
      if (result.outcome === 'ok') {
        expect(result.requests).toHaveLength(2);
      }
    });

    it('filters by projectId, state, states and kind', async () => {
      const { useCase } = makeUseCase();
      await seedTwo(useCase);
      const byProject = await useCase.list({ projectId: 'other-project' });
      expect(byProject.outcome === 'ok' && byProject.requests).toHaveLength(1);
      expect(byProject.outcome === 'ok' && byProject.requests[0]?.projectId).toBe('other-project');
      const byState = await useCase.list({ state: 'queued' });
      expect(byState.outcome === 'ok' && byState.requests).toHaveLength(2);
      const byStates = await useCase.list({ states: ['queued'] });
      expect(byStates.outcome === 'ok' && byStates.requests).toHaveLength(2);
      const byKind = await useCase.list({ kind: 'prepare-fix' });
      expect(byKind.outcome === 'ok' && byKind.requests).toHaveLength(1);
      const noMatch = await useCase.list({ state: 'cancelled' });
      expect(noMatch.outcome === 'ok' && noMatch.requests).toHaveLength(0);
    });

    it('accepts a string limit and a number limit, and reports truncation', async () => {
      const { useCase } = makeUseCase();
      await seedTwo(useCase);
      const stringLimit = await useCase.list({ limit: '2' });
      expect(stringLimit).toMatchObject({ outcome: 'ok', truncated: false });
      expect(stringLimit.outcome === 'ok' && stringLimit.requests).toHaveLength(2);
      const numberLimit = await useCase.list({ limit: 1 });
      expect(numberLimit).toMatchObject({ outcome: 'ok', truncated: true });
      expect(numberLimit.outcome === 'ok' && numberLimit.requests).toHaveLength(1);
    });

    it('refuses invalid limits, states, kinds, extra keys and accessors', async () => {
      const { useCase } = makeUseCase();
      const invalid = { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      expect(await useCase.list({ limit: '0' })).toMatchObject(invalid);
      expect(await useCase.list({ limit: '-1' })).toMatchObject(invalid);
      expect(await useCase.list({ limit: 'abc' })).toMatchObject(invalid);
      expect(await useCase.list({ limit: '1.5' })).toMatchObject(invalid);
      expect(await useCase.list({ limit: MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT + 1 })).toMatchObject(invalid);
      expect(await useCase.list({ state: 'nope' })).toMatchObject(invalid);
      expect(await useCase.list({ kind: 'nope' })).toMatchObject(invalid);
      expect(await useCase.list({ note: 'extra' })).toMatchObject(invalid);
      expect(await useCase.list(makeThrowingGetterObject('state'))).toMatchObject(invalid);
    });

    it('refuses a non-array states, an array hole and an element outside the states', async () => {
      const { useCase } = makeUseCase();
      const invalid = { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      expect(await useCase.list({ states: 'queued' })).toMatchObject(invalid);
      expect(await useCase.list({ states: ['queued', undefined, 'cancelled'] })).toMatchObject(invalid);
      expect(await useCase.list({ states: ['queued', 'nope'] })).toMatchObject(invalid);
    });

    it('refuses a throwing or revoked Proxy in the query or in query.states without throwing', async () => {
      const { useCase } = makeUseCase();
      const invalid = { outcome: 'refused', code: 'invalid-input', reason: 'invalid orchestrator request list query' };
      expect(await useCase.list(makeRevokedProxy())).toMatchObject(invalid);
      expect(await useCase.list({ states: makeRevokedProxy() })).toMatchObject(invalid);
      expect(await useCase.list({ states: [makeRevokedProxy()] })).toMatchObject(invalid);
    });

    it('maps a store refusal and a store unknown without throwing', async () => {
      const { useCase, repo } = makeUseCase();
      repo.listOverride = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.list()).toMatchObject({ outcome: 'refused', code: 'invalid-store-config' });
      repo.listOverride = { outcome: 'unknown', code: 'unknown-schema-version' };
      expect(await useCase.list()).toMatchObject({ outcome: 'unknown', code: 'unknown-schema-version' });
    });
  });

  describe('get', () => {
    it('returns found for an existing ULID and not-found for a missing one', async () => {
      const { useCase } = makeUseCase();
      expect(await useCase.get(REQUEST_ID)).toMatchObject({ outcome: 'not-found' });
      await useCase.create(makeBody(), makeRequestedBy());
      const result = await useCase.get(REQUEST_ID);
      expect(result).toMatchObject({ outcome: 'found' });
      expect(result.outcome === 'found' && result.request.requestId).toBe(REQUEST_ID);
      expect(await useCase.get(REQUEST_ID_2)).toMatchObject({ outcome: 'not-found' });
    });

    it('refuses a non-string or non-ULID requestId', async () => {
      const { useCase } = makeUseCase();
      expect(await useCase.get('not-a-ulid')).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      expect(await useCase.get(123)).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      expect(await useCase.get(null)).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
    });

    it('maps a store unknown without throwing', async () => {
      const { useCase, repo } = makeUseCase();
      repo.getOverride = { outcome: 'unknown', code: 'io-error', errorCode: 'EIO' };
      expect(await useCase.get(REQUEST_ID)).toMatchObject({ outcome: 'unknown', code: 'io-error', errorCode: 'EIO' });
    });
  });

  describe('cancel', () => {
    it('cancels a queued request and persists the new state', async () => {
      const { useCase } = makeUseCase();
      await useCase.create(makeBody(), makeRequestedBy());
      const result = await useCase.cancel(REQUEST_ID, { expectedRevision: 1 });
      expect(result).toMatchObject({ outcome: 'cancelled' });
      expect(result.outcome === 'cancelled' && result.request.state).toBe('cancelled');
      expect(result.outcome === 'cancelled' && result.request.revision).toBe(2);
    });

    it('marks a claimed request cancel-requested', async () => {
      const clock = makeClock();
      const { useCase, repo } = makeUseCase(clock);
      await useCase.create(makeBody(), makeRequestedBy());
      const stored = repo.records.get(REQUEST_ID);
      expect(stored).toBeDefined();
      if (!stored) {
        return;
      }
      repo.records.set(REQUEST_ID, {
        ...stored,
        state: 'claimed',
        fence: 1,
        claim: { orchestratorId: 'orch-1', fence: 1, leaseUntilIso: '2030-01-01T00:00:00.000Z' },
      });
      const result = await useCase.cancel(REQUEST_ID, { expectedRevision: 1 });
      expect(result).toMatchObject({ outcome: 'cancelled' });
      expect(result.outcome === 'cancelled' && result.request.state).toBe('cancel-requested');
    });

    it('returns unchanged without writing for an already cancel-requested request', async () => {
      const clock = makeClock();
      const { useCase, repo } = makeUseCase(clock);
      await useCase.create(makeBody(), makeRequestedBy());
      const stored = repo.records.get(REQUEST_ID);
      expect(stored).toBeDefined();
      if (!stored) {
        return;
      }
      repo.records.set(REQUEST_ID, {
        ...stored,
        state: 'cancel-requested',
        fence: 1,
        claim: { orchestratorId: 'orch-1', fence: 1, leaseUntilIso: '2030-01-01T00:00:00.000Z' },
      });
      const savesBefore = repo.saveCalls;
      const result = await useCase.cancel(REQUEST_ID, { expectedRevision: 1 });
      expect(result).toMatchObject({ outcome: 'unchanged' });
      expect(repo.saveCalls).toBe(savesBefore);
    });

    it('refuses a terminal state with code state', async () => {
      const { useCase } = makeUseCase();
      await useCase.create(makeBody(), makeRequestedBy());
      await useCase.cancel(REQUEST_ID, { expectedRevision: 1 });
      const result = await useCase.cancel(REQUEST_ID, { expectedRevision: 2 });
      expect(result).toMatchObject({ outcome: 'refused', code: 'state' });
    });

    it('refuses a stale expectedRevision with revision-conflict', async () => {
      const { useCase } = makeUseCase();
      await useCase.create(makeBody(), makeRequestedBy());
      const result = await useCase.cancel(REQUEST_ID, { expectedRevision: 2 });
      expect(result).toMatchObject({ outcome: 'refused', code: 'revision-conflict' });
    });

    it('returns not-found for a missing requestId', async () => {
      const { useCase } = makeUseCase();
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1 })).toMatchObject({ outcome: 'not-found' });
    });

    it('refuses an invalid ULID and an invalid expectedRevision', async () => {
      const { useCase } = makeUseCase();
      expect(await useCase.cancel('not-a-ulid', { expectedRevision: 1 })).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
        reason: 'requestId must be a ULID',
      });
      const revision = { outcome: 'refused', code: 'invalid-input', reason: 'expectedRevision must be a positive integer' };
      expect(await useCase.cancel(REQUEST_ID, {})).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 0 })).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: -1 })).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: '1' })).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1.5 })).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1, note: 'extra' })).toMatchObject(revision);
    });

    it('refuses hostile bodies — null, arrays, throwing getters, revoked Proxies — without throwing', async () => {
      const { useCase } = makeUseCase();
      const revision = { outcome: 'refused', code: 'invalid-input', reason: 'expectedRevision must be a positive integer' };
      expect(await useCase.cancel(REQUEST_ID, null)).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, [1])).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, makeThrowingGetterObject('expectedRevision'))).toMatchObject(revision);
      expect(await useCase.cancel(REQUEST_ID, makeRevokedProxy())).toMatchObject(revision);
    });

    it('maps a store refusal and a store unknown without throwing', async () => {
      const { useCase, repo } = makeUseCase();
      repo.getOverride = { outcome: 'refused', code: 'invalid-input' };
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
      });
      repo.getOverride = { outcome: 'unknown', code: 'io-error' };
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'io-error',
      });
      repo.getOverride = null;
      repo.records.set(REQUEST_ID, {
        requestId: REQUEST_ID,
        revision: 1,
        kind: 'start-lane-run',
        projectId: PROJECT,
        target: { workOrderId: '01JW0000000000000000000000' },
        requestedBy: { via: 'web', sessionId: SESSION },
        createdAtIso: NOW_ISO,
        expiresAtIso: '2026-10-27T10:30:00.000Z',
        updatedAtIso: NOW_ISO,
        state: 'bogus',
        fence: 0,
        claimCount: 0,
        claim: null,
        deferredUntilIso: null,
        reason: null,
        linked: null,
      } as unknown as OrchestratorRequestRecord);
      expect(await useCase.cancel(REQUEST_ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'unreadable-store',
      });
    });
  });
});
