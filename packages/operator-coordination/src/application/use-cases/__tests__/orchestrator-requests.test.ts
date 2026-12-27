/**
 * Unit tests for OrchestratorRequestsUseCase: the web's list, get, create and
 * cancel over the orchestrator request store. The store is an in-memory fake
 * that counts calls, so a refusal that must not touch the store is asserted
 * as zero calls. The clock is always injected.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { OrchestratorRequest } from '../../../domain/entities/OrchestratorRequest.js';
import type { OrchestratorRequestResult } from '../../../domain/entities/OrchestratorRequest.js';
import type { OrchestratorRequestRecord } from '../../../domain/orchestrator-request-records.js';
import type {
  GetOrchestratorRequestResult,
  ListOrchestratorRequestsResult,
  OrchestratorRequestListQuery,
  OrchestratorRequestRepositoryPort,
  SaveOrchestratorRequestResult,
} from '../../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import { OrchestratorRequestsUseCase } from '../OrchestratorRequestsUseCase.use-case.js';

const NOW_ISO = '2026-10-27T10:00:00.000Z';
const LATER_ISO = '2026-10-27T10:05:00.000Z';
const ID = '01JB0000000000000000000000';
const ID2 = '01JB0000000000000000000001';
const UNKNOWN_ID = '01JB0000000000000000000009';
const ORCH = 'orch-example-1';
const PROJECT = 'example-project';
const SESSION = 'session-example-1';
const WORK_ORDER = 'work-order-example-1';

const LIST_LIMIT_MAX = 1000;
const INVALID_LIST = 'invalid orchestrator request list query';

/**
 * Secret-shaped fakes are assembled at runtime from inert pieces so this file
 * never contains a credential-shaped literal.
 */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
}

function mustSucceed(result: OrchestratorRequestResult): OrchestratorRequest {
  if (!result.success) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function makeClock(at: string = NOW_ISO): { nowIso: () => string; set: (iso: string) => void } {
  let now = at;
  return {
    nowIso: () => now,
    set(iso: string) {
      now = iso;
    },
  };
}

function bodyFor(requestId: string = ID, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId,
    kind: 'start-lane-run',
    projectId: PROJECT,
    target: { workOrderId: WORK_ORDER },
    ...overrides,
  };
}

const REQUESTED_BY = { via: 'web', sessionId: SESSION };

function queuedRecord(requestId: string = ID): OrchestratorRequestRecord {
  return mustSucceed(OrchestratorRequest.open(bodyFor(requestId), REQUESTED_BY, NOW_ISO)).toRecord();
}

class FakeRequestRepo implements OrchestratorRequestRepositoryPort {
  readonly records = new Map<string, OrchestratorRequestRecord>();
  readonly calls = { get: 0, list: 0, save: 0 };
  readonly listQueries: OrchestratorRequestListQuery[] = [];
  throwOn: 'get' | 'list' | 'save' | null = null;
  override: {
    get?: GetOrchestratorRequestResult;
    list?: ListOrchestratorRequestsResult;
    save?: SaveOrchestratorRequestResult;
  } = {};

  seed(record: OrchestratorRequestRecord): void {
    this.records.set(record.requestId, record);
  }

  total(): number {
    return this.calls.get + this.calls.list + this.calls.save;
  }

  async get(requestId: string): Promise<GetOrchestratorRequestResult> {
    this.calls.get += 1;
    if (this.throwOn === 'get') {
      throw new Error('store exploded');
    }
    if (this.override.get !== undefined) {
      return this.override.get;
    }
    const record = this.records.get(requestId);
    return record === undefined ? { outcome: 'missing' } : { outcome: 'found', request: record };
  }

  async list(query?: OrchestratorRequestListQuery): Promise<ListOrchestratorRequestsResult> {
    this.calls.list += 1;
    this.listQueries.push(query ?? {});
    if (this.throwOn === 'list') {
      throw new Error('store exploded');
    }
    if (this.override.list !== undefined) {
      return this.override.list;
    }
    const requests = [...this.records.values()].filter(
      (record) => query?.projectId === undefined || record.projectId === query.projectId,
    );
    return { outcome: 'ok', requests, truncated: false };
  }

  async save(record: OrchestratorRequestRecord, expectedRevision: number): Promise<SaveOrchestratorRequestResult> {
    this.calls.save += 1;
    if (this.throwOn === 'save') {
      throw new Error('store exploded');
    }
    if (this.override.save !== undefined) {
      return this.override.save;
    }
    const current = this.records.get(record.requestId);
    const conflict = current === undefined ? expectedRevision !== 0 : current.revision !== expectedRevision;
    if (conflict) {
      return { outcome: 'refused', code: 'revision-conflict', requestId: record.requestId };
    }
    this.records.set(record.requestId, record);
    return { outcome: 'saved', request: record };
  }
}

describe('OrchestratorRequestsUseCase', () => {
  let repo: FakeRequestRepo;
  let clock: ReturnType<typeof makeClock>;
  let useCase: OrchestratorRequestsUseCase;

  beforeEach(() => {
    repo = new FakeRequestRepo();
    clock = makeClock();
    useCase = new OrchestratorRequestsUseCase({ requestRepo: repo, clock });
  });

  describe('list', () => {
    it('returns the stored requests for a project', async () => {
      repo.seed(queuedRecord(ID));
      repo.seed(queuedRecord(ID2));

      const result = await useCase.list({ projectId: PROJECT });

      expect(result.outcome).toBe('ok');
      if (result.outcome === 'ok') {
        expect(result.requests.map((request) => request.requestId).sort()).toEqual([ID, ID2]);
        expect(result.truncated).toBe(false);
      }
      expect(repo.listQueries).toEqual([{ projectId: PROJECT }]);
    });

    it('treats an absent query as an empty filter and passes valid states and limit through', async () => {
      await useCase.list();
      await useCase.list({ states: ['queued', 'claimed'], limit: '5', kind: 'start-lane-run', state: 'queued' });

      expect(repo.listQueries).toEqual([
        {},
        { states: ['queued', 'claimed'], limit: 5, kind: 'start-lane-run', state: 'queued' },
      ]);
    });

    it('accepts the maximum limit as a number and as a string', async () => {
      const numeric = await useCase.list({ limit: LIST_LIMIT_MAX });
      const text = await useCase.list({ limit: String(LIST_LIMIT_MAX) });

      expect(numeric.outcome).toBe('ok');
      expect(text.outcome).toBe('ok');
      expect(repo.listQueries).toEqual([{ limit: LIST_LIMIT_MAX }, { limit: LIST_LIMIT_MAX }]);
    });

    it('list refuses non-plain query, unknown keys, and accessor getters', async () => {
      class QueryInstance {
        projectId = PROJECT;
      }
      const accessor = {
        get projectId(): string {
          return PROJECT;
        },
      };
      const cases: unknown[] = [
        null,
        [],
        'projectId',
        7,
        new QueryInstance(),
        { projectId: PROJECT, bogus: true },
        accessor,
      ];

      for (const query of cases) {
        expect(await useCase.list(query)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: INVALID_LIST,
        });
      }
      expect(repo.total()).toBe(0);
    });

    it('list refuses invalid projectId, state, kind, and out-of-bounds limit', async () => {
      const cases: Record<string, unknown>[] = [
        { projectId: '' },
        { projectId: '   ' },
        { projectId: 7 },
        { state: 'bogus' },
        { kind: 'bogus' },
        { limit: 0 },
        { limit: 1.5 },
        { limit: LIST_LIMIT_MAX + 1 },
        { limit: '0' },
        { limit: '01' },
        { limit: 'abc' },
        { limit: String(LIST_LIMIT_MAX + 1) },
      ];

      for (const query of cases) {
        expect(await useCase.list(query)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: INVALID_LIST,
        });
      }
      expect(repo.total()).toBe(0);
    });

    it('list refuses sparse array states of length 1_000_000_000 immediately with zero store calls', async () => {
      const result = await useCase.list({ states: new Array(1_000_000_000) });

      expect(result).toEqual({ outcome: 'refused', code: 'invalid-input', reason: INVALID_LIST });
      expect(repo.total()).toBe(0);
    });

    it('list refuses non-array, empty, invalid-element, revoked-proxy, and throwing-proxy states', async () => {
      const revocable = Proxy.revocable([] as unknown[], {});
      revocable.revoke();
      const sparseWithHole = new Array<unknown>(2);
      sparseWithHole[1] = 'queued';
      // A live Proxy whose `length` read throws, and one whose indexed-element
      // read throws: both must be refused, not propagated.
      const throwingLength = new Proxy(['queued'] as unknown[], {
        get(_target, property) {
          if (property === 'length') {
            throw new Error('length trap exploded');
          }
          return Reflect.get(_target, property);
        },
      });
      const throwingElement = new Proxy(['queued'] as unknown[], {
        getOwnPropertyDescriptor() {
          throw new Error('element trap exploded');
        },
      });
      const cases: unknown[] = [
        'queued',
        [],
        ['bogus'],
        ['queued', 3],
        sparseWithHole,
        revocable.proxy,
        throwingLength,
        throwingElement,
      ];

      for (const states of cases) {
        expect(await useCase.list({ states })).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: INVALID_LIST,
        });
      }
      expect(repo.total()).toBe(0);
    });

    it('propagates repository refused and unknown outcomes without throwing', async () => {
      repo.override.list = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.list({ projectId: PROJECT })).toMatchObject({
        outcome: 'refused',
        code: 'invalid-store-config',
      });

      repo.override.list = { outcome: 'unknown', code: 'unknown-schema-version' };
      expect(await useCase.list({ projectId: PROJECT })).toMatchObject({
        outcome: 'unknown',
        code: 'unknown-schema-version',
      });

      repo.override.list = undefined;
      repo.throwOn = 'list';
      expect(await useCase.list({ projectId: PROJECT })).toMatchObject({ outcome: 'unknown', code: 'io-error' });
    });
  });

  describe('get', () => {
    it('returns the stored request when found', async () => {
      repo.seed(queuedRecord(ID));

      const result = await useCase.get(ID);

      expect(result.outcome).toBe('found');
      if (result.outcome === 'found') {
        expect(result.request.requestId).toBe(ID);
        expect(result.request.state).toBe('queued');
      }
    });

    it('get refuses non-ULID requestId', async () => {
      for (const requestId of ['not-a-ulid', 42, null, 'Z1JB0000000000000000000000']) {
        expect(await useCase.get(requestId)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: 'invalid orchestrator request id',
        });
      }
      expect(repo.total()).toBe(0);
    });

    it('get returns not-found when missing', async () => {
      expect(await useCase.get(UNKNOWN_ID)).toEqual({ outcome: 'not-found', requestId: UNKNOWN_ID });
    });

    it('maps repository refused and unknown outcomes without throwing', async () => {
      repo.override.get = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.get(ID)).toMatchObject({ outcome: 'refused', code: 'invalid-store-config' });

      repo.override.get = { outcome: 'unknown', code: 'unreadable-store' };
      expect(await useCase.get(ID)).toMatchObject({ outcome: 'unknown', code: 'unreadable-store' });

      repo.override.get = undefined;
      repo.throwOn = 'get';
      expect(await useCase.get(ID)).toMatchObject({ outcome: 'unknown', code: 'io-error' });
    });
  });

  describe('create', () => {
    it('creates a queued request from the caller session', async () => {
      const result = await useCase.create(bodyFor(ID), REQUESTED_BY);

      expect(result.outcome).toBe('created');
      if (result.outcome === 'created') {
        expect(result.request.requestId).toBe(ID);
        expect(result.request.state).toBe('queued');
        expect(result.request.revision).toBe(1);
        expect(result.request.requestedBy).toEqual(REQUESTED_BY);
      }
      expect(repo.calls.save).toBe(1);
      expect(repo.records.get(ID)?.state).toBe('queued');
    });

    it('create refuses malformed body, throwing getter, and secret-shaped input', async () => {
      const throwingProxy = new Proxy(bodyFor(ID), {
        ownKeys() {
          throw new Error('trap exploded');
        },
      });
      const cases: unknown[] = [
        bodyFor(ID, { kind: 'bogus' }),
        bodyFor(ID, { target: { workOrderId: '' } }),
        bodyFor('not-a-ulid'),
        bodyFor(ID, { projectId: fakeSecretShape() }),
        null,
        throwingProxy,
      ];

      for (const body of cases) {
        const result = await useCase.create(body, REQUESTED_BY);
        expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      }
      const getter = {
        ...bodyFor(ID),
        get projectId(): string {
          throw new Error('getter exploded');
        },
      };
      expect(await useCase.create(getter, REQUESTED_BY)).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
      });
      expect(await useCase.create(bodyFor(ID), { via: 'web', sessionId: fakeSecretShape() })).toMatchObject({
        outcome: 'refused',
        code: 'invalid-input',
      });
      expect(repo.total()).toBe(0);
    });

    it('returns exists for an idempotent retry even after the clock advanced', async () => {
      const first = await useCase.create(bodyFor(ID), REQUESTED_BY);
      clock.set(LATER_ISO);
      const retry = await useCase.create(bodyFor(ID), REQUESTED_BY);

      expect(first.outcome).toBe('created');
      expect(retry.outcome).toBe('exists');
      if (first.outcome === 'created' && retry.outcome === 'exists') {
        expect(retry.request).toEqual(first.request);
        expect(retry.request.createdAtIso).toBe(NOW_ISO);
      }
      expect(repo.calls.save).toBe(1);
    });

    it('create refuses idempotent retry when immutable fields differ', async () => {
      repo.seed(queuedRecord(ID));

      const otherWorkOrder = await useCase.create(
        bodyFor(ID, { target: { workOrderId: 'work-order-other' } }),
        REQUESTED_BY,
      );
      const otherProject = await useCase.create(bodyFor(ID, { projectId: 'other-project' }), REQUESTED_BY);
      const otherSession = await useCase.create(bodyFor(ID), { via: 'web', sessionId: 'session-other' });

      for (const result of [otherWorkOrder, otherProject, otherSession]) {
        expect(result).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
      }
      expect(repo.calls.save).toBe(0);
    });

    it('create refuses control characters in projectId and target with zero store calls', async () => {
      for (const overrides of [{ projectId: 'a\nb' }, { target: { workOrderId: 'a\u001bb' } }]) {
        expect(await useCase.create(bodyFor(ID, overrides), REQUESTED_BY)).toMatchObject({
          outcome: 'refused',
          code: 'invalid-input',
        });
      }
      expect(repo.total()).toBe(0);
    });

    it('answers exists to the later of two creates that both found the id free', async () => {
      const [first, second] = await Promise.all([
        useCase.create(bodyFor(ID), REQUESTED_BY),
        useCase.create(bodyFor(ID), REQUESTED_BY),
      ]);

      expect(first.outcome).toBe('created');
      expect(second).toEqual({ outcome: 'exists', request: repo.records.get(ID) });
      expect(repo.calls.save).toBe(2);
    });

    it('refuses the later of two creates at once when their immutable fields differ', async () => {
      const [first, second] = await Promise.all([
        useCase.create(bodyFor(ID), REQUESTED_BY),
        useCase.create(bodyFor(ID, { projectId: 'other-project' }), REQUESTED_BY),
      ]);

      expect(first.outcome).toBe('created');
      expect(second).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
      expect(repo.records.get(ID)?.projectId).toBe(PROJECT);
    });

    it('maps preflight get refusals, unknowns, and throws without calling save', async () => {
      repo.override.get = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({
        outcome: 'refused',
        code: 'invalid-store-config',
      });

      repo.override.get = { outcome: 'unknown', code: 'unreadable-store' };
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({
        outcome: 'unknown',
        code: 'unreadable-store',
      });

      repo.override.get = undefined;
      repo.throwOn = 'get';
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({ outcome: 'unknown', code: 'io-error' });

      expect(repo.calls.save).toBe(0);
    });

    it('maps repository save refusals and unknowns without throwing', async () => {
      repo.override.save = { outcome: 'refused', code: 'lock-timeout', requestId: ID };
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({
        outcome: 'refused',
        code: 'lock-timeout',
      });

      repo.override.save = { outcome: 'unknown', code: 'io-error' };
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({ outcome: 'unknown', code: 'io-error' });

      repo.override.save = undefined;
      repo.throwOn = 'save';
      expect(await useCase.create(bodyFor(ID), REQUESTED_BY)).toMatchObject({ outcome: 'unknown', code: 'io-error' });
    });
  });

  describe('cancel', () => {
    it('cancels a queued request under its revision', async () => {
      repo.seed(queuedRecord(ID));

      const result = await useCase.cancel(ID, { expectedRevision: 1 });

      expect(result.outcome).toBe('cancelled');
      if (result.outcome === 'cancelled') {
        expect(result.request.state).toBe('cancelled');
        expect(result.request.revision).toBe(2);
      }
      expect(repo.records.get(ID)?.state).toBe('cancelled');
    });

    it('moves a claimed request to cancel-requested, then returns unchanged without saving again', async () => {
      const claimed = mustSucceed(
        mustSucceed(OrchestratorRequest.open(bodyFor(ID), REQUESTED_BY, NOW_ISO)).claim(
          { orchestratorId: ORCH, expectedRevision: 1 },
          NOW_ISO,
        ),
      ).toRecord();
      repo.seed(claimed);

      const first = await useCase.cancel(ID, { expectedRevision: 2 });
      expect(first.outcome).toBe('cancelled');
      if (first.outcome === 'cancelled') {
        expect(first.request.state).toBe('cancel-requested');
        expect(first.request.revision).toBe(3);
      }
      expect(repo.calls.save).toBe(1);

      const retry = await useCase.cancel(ID, { expectedRevision: 3 });
      expect(retry.outcome).toBe('unchanged');
      if (retry.outcome === 'unchanged') {
        expect(retry.request.state).toBe('cancel-requested');
      }
      expect(repo.calls.save).toBe(1);
    });

    it('cancel refuses invalid id, invalid body, and throwing proxy', async () => {
      const throwingBody = new Proxy({ expectedRevision: 1 }, {
        ownKeys() {
          throw new Error('trap exploded');
        },
      });
      const invalidBodies: unknown[] = [
        { expectedRevision: 0 },
        { expectedRevision: -1 },
        { expectedRevision: 1.5 },
        { expectedRevision: '1' },
        {},
        { expectedRevision: 1, extra: true },
        null,
        [],
        throwingBody,
      ];

      expect(await useCase.cancel('not-a-ulid', { expectedRevision: 1 })).toEqual({
        outcome: 'refused',
        code: 'invalid-input',
        reason: 'invalid orchestrator request id',
      });
      for (const body of invalidBodies) {
        expect(await useCase.cancel(ID, body)).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      }
      expect(repo.total()).toBe(0);
    });

    it('cancel returns not-found when missing', async () => {
      expect(await useCase.cancel(UNKNOWN_ID, { expectedRevision: 1 })).toEqual({
        outcome: 'not-found',
        requestId: UNKNOWN_ID,
      });
      expect(repo.calls.save).toBe(0);
    });

    it('cancel refuses revision-conflict and terminal states', async () => {
      repo.seed(queuedRecord(ID));
      expect(await useCase.cancel(ID, { expectedRevision: 2 })).toMatchObject({
        outcome: 'refused',
        code: 'revision-conflict',
      });

      const cancelled = mustSucceed(
        mustSucceed(OrchestratorRequest.open(bodyFor(ID2), REQUESTED_BY, NOW_ISO)).requestCancel(1, NOW_ISO),
      ).toRecord();
      repo.seed(cancelled);
      expect(await useCase.cancel(ID2, { expectedRevision: cancelled.revision })).toMatchObject({
        outcome: 'refused',
        code: 'state',
      });
      expect(repo.calls.save).toBe(0);
    });

    it('cancel returns unknown unreadable-store for a stored record that fails validation', async () => {
      repo.seed({ ...queuedRecord(ID), state: 'bogus' } as unknown as OrchestratorRequestRecord);

      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'unreadable-store',
      });
      expect(repo.calls.save).toBe(0);
    });

    it('maps repository get refusals, unknowns, and throws without throwing', async () => {
      repo.override.get = { outcome: 'unknown', code: 'unknown-schema-version' };
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'unknown-schema-version',
      });

      repo.override.get = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({
        outcome: 'refused',
        code: 'invalid-store-config',
      });

      repo.override.get = undefined;
      repo.throwOn = 'get';
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({ outcome: 'unknown', code: 'io-error' });
    });

    it('maps repository save refusals and unknowns without throwing', async () => {
      repo.seed(queuedRecord(ID));
      repo.override.save = { outcome: 'refused', code: 'read-only', requestId: ID };
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({ outcome: 'refused', code: 'read-only' });

      repo.override.save = { outcome: 'unknown', code: 'io-error' };
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({ outcome: 'unknown', code: 'io-error' });

      repo.override.save = undefined;
      repo.throwOn = 'save';
      expect(await useCase.cancel(ID, { expectedRevision: 1 })).toMatchObject({ outcome: 'unknown', code: 'io-error' });
    });
  });
});
