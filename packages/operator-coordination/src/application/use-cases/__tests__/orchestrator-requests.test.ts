/**
 * Unit tests for OrchestratorRequestsUseCase: list, get, create and cancel over
 * an in-memory OrchestratorRequestRepositoryPort fake, so every store outcome
 * and every save call can be injected and counted. The clock is always
 * injected; no body ever supplies "now".
 */

import { describe, expect, it } from 'vitest';

import { OrchestratorRequest } from '../../../domain/entities/OrchestratorRequest.js';
import type {
  OrchestratorRequestRecord,
  OrchestratorRequestState,
} from '../../../domain/orchestrator-request-records.js';
import type { OrchestratorRequestsPort } from '../../ports/in/OrchestratorRequestsPort.in-port.js';
import {
  MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT,
  type GetOrchestratorRequestResult,
  type ListOrchestratorRequestsResult,
  type OrchestratorRequestListQuery,
  type OrchestratorRequestRepositoryPort,
  type SaveOrchestratorRequestResult,
} from '../../ports/out/OrchestratorRequestRepositoryPort.out-port.js';
import { OrchestratorRequestsUseCase } from '../OrchestratorRequestsUseCase.use-case.js';

const NOW_ISO = '2026-12-08T10:00:00.000Z';
const LATER_ISO = '2026-12-08T10:10:00.000Z';
const SESSION = { via: 'web', sessionId: 'session-example-1' };
const OTHER_SESSION = { via: 'web', sessionId: 'session-example-2' };
const PROJECT = 'example-project';

function ulid(n: number): string {
  return `01JB${String(n).padStart(22, '0')}`;
}

/** Assembled at runtime so this file never contains a credential-shaped literal. */
function fakeSecretShape(): string {
  return `gh${'p_'}${'A'.repeat(30)}`;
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

function body(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: ulid(n),
    kind: 'dispatch-attempt',
    projectId: PROJECT,
    target: { attemptId: 'attempt-example-1' },
    ...overrides,
  };
}

function openRecord(
  n: number,
  overrides: Record<string, unknown> = {},
  at: string = NOW_ISO,
): OrchestratorRequestRecord {
  const opened = OrchestratorRequest.open(body(n, overrides), SESSION, at);
  if (!opened.success) {
    throw new Error(opened.error.message);
  }
  return opened.value.toRecord();
}

function recordInState(n: number, state: OrchestratorRequestState): OrchestratorRequestRecord {
  const step = (result: ReturnType<typeof OrchestratorRequest.create>): OrchestratorRequest => {
    if (!result.success) {
      throw new Error(result.error.message);
    }
    return result.value;
  };
  let current = step(OrchestratorRequest.create(openRecord(n)));
  if (state === 'queued') {
    return current.toRecord();
  }
  if (state === 'cancelled') {
    return step(current.requestCancel(current.getRevision(), NOW_ISO)).toRecord();
  }
  current = step(current.claim({ orchestratorId: 'orch-example-1', expectedRevision: current.getRevision() }, NOW_ISO));
  if (state === 'claimed') {
    return current.toRecord();
  }
  if (state === 'cancel-requested') {
    return step(current.requestCancel(current.getRevision(), NOW_ISO)).toRecord();
  }
  throw new Error(`unsupported seed state ${state}`);
}

class FakeRequestRepo implements OrchestratorRequestRepositoryPort {
  readonly records = new Map<string, OrchestratorRequestRecord>();
  readonly saveCalls: Array<{ record: OrchestratorRequestRecord; expectedRevision: number }> = [];
  readonly listQueries: Array<OrchestratorRequestListQuery | undefined> = [];
  getResult: GetOrchestratorRequestResult | null = null;
  listResult: ListOrchestratorRequestsResult | null = null;
  saveResult: SaveOrchestratorRequestResult | null = null;

  seed(record: OrchestratorRequestRecord): void {
    this.records.set(record.requestId, record);
  }

  async get(requestId: string): Promise<GetOrchestratorRequestResult> {
    if (this.getResult !== null) {
      return this.getResult;
    }
    const record = this.records.get(requestId);
    return record === undefined ? { outcome: 'missing' } : { outcome: 'found', request: record };
  }

  async save(record: OrchestratorRequestRecord, expectedRevision: number): Promise<SaveOrchestratorRequestResult> {
    this.saveCalls.push({ record, expectedRevision });
    if (this.saveResult !== null) {
      return this.saveResult;
    }
    const current = this.records.get(record.requestId);
    const currentRevision = current === undefined ? 0 : current.revision;
    if (currentRevision !== expectedRevision) {
      return { outcome: 'refused', code: 'revision-conflict', requestId: record.requestId };
    }
    this.records.set(record.requestId, record);
    return { outcome: 'saved', request: record };
  }

  async list(query?: OrchestratorRequestListQuery): Promise<ListOrchestratorRequestsResult> {
    this.listQueries.push(query);
    if (this.listResult !== null) {
      return this.listResult;
    }
    const wanted = query?.states ?? (query?.state === undefined ? null : [query.state]);
    const matches = [...this.records.values()].filter(
      (record) =>
        (query?.projectId === undefined || record.projectId === query.projectId) &&
        (wanted === null || wanted.includes(record.state)) &&
        (query?.kind === undefined || record.kind === query.kind),
    );
    const limit = query?.limit ?? MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT;
    return { outcome: 'ok', requests: matches.slice(0, limit), truncated: matches.length > limit };
  }
}

function setup(): {
  repo: FakeRequestRepo;
  clock: ReturnType<typeof makeClock>;
  useCase: OrchestratorRequestsUseCase;
} {
  const repo = new FakeRequestRepo();
  const clock = makeClock();
  return { repo, clock, useCase: new OrchestratorRequestsUseCase({ requestRepo: repo, clock }) };
}

function useCaseOf(repo: FakeRequestRepo): OrchestratorRequestsUseCase {
  return new OrchestratorRequestsUseCase({ requestRepo: repo, clock: makeClock() });
}

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function throwingProxy(target: object): object {
  const fail = (): never => {
    throw new Error('hostile trap');
  };
  return new Proxy(target, {
    ownKeys: fail,
    getOwnPropertyDescriptor: fail,
    getPrototypeOf: fail,
    get: fail,
  });
}

describe('OrchestratorRequestsUseCase', () => {
  describe('unconfigured', () => {
    it('throws on every method', async () => {
      const useCase: OrchestratorRequestsPort = new OrchestratorRequestsUseCase();
      const message = 'Not implemented: OrchestratorRequestsUseCase';
      await expect(useCase.list()).rejects.toThrow(message);
      await expect(useCase.get(ulid(1))).rejects.toThrow(message);
      await expect(useCase.create(body(1), SESSION)).rejects.toThrow(message);
      await expect(useCase.cancel(ulid(1), { expectedRevision: 1 })).rejects.toThrow(message);
    });
  });

  describe('create', () => {
    it('creates a queued request with a 30 minute expiry from the injected clock', async () => {
      const { repo, useCase } = setup();
      const result = await useCase.create(body(1), SESSION);
      expect(result.outcome).toBe('created');
      if (result.outcome !== 'created') {
        return;
      }
      expect(result.request.state).toBe('queued');
      expect(result.request.revision).toBe(1);
      expect(result.request.createdAtIso).toBe(NOW_ISO);
      expect(result.request.expiresAtIso).toBe('2026-12-08T10:30:00.000Z');
      expect(result.request.requestedBy).toEqual(SESSION);
      expect(repo.saveCalls).toHaveLength(1);
      expect(repo.saveCalls[0]?.expectedRevision).toBe(0);
    });

    it('returns exists with the original record under an advancing clock and does not save', async () => {
      const { repo, clock, useCase } = setup();
      await useCase.create(body(1), SESSION);
      clock.set(LATER_ISO);
      const repeat = await useCase.create(body(1), SESSION);
      expect(repeat.outcome).toBe('exists');
      if (repeat.outcome !== 'exists') {
        return;
      }
      expect(repeat.request.createdAtIso).toBe(NOW_ISO);
      expect(repo.saveCalls).toHaveLength(1);
    });

    it.each(['revision-conflict', 'immutable-field-changed'] as const)(
      'answers exists from the stored record when a concurrent duplicate wins the save race (%s)',
      async (refusalCode) => {
        const { repo } = setup();
        await useCaseOf(repo).create(body(1), SESSION);
        // Interleaving under an advancing clock: both callers read `missing`,
        // the first writes, and the loser's save is refused. The real repository
        // checks the revision first (expected 0, stored 1) and answers
        // revision-conflict; a field-first store answers immutable-field-changed.
        class RacyRepo extends FakeRequestRepo {
          private preSaveLookup = true;
          async get(requestId: string): Promise<GetOrchestratorRequestResult> {
            if (this.preSaveLookup) {
              this.preSaveLookup = false;
              return { outcome: 'missing' };
            }
            return super.get(requestId);
          }
          async save(record: OrchestratorRequestRecord, expectedRevision: number): Promise<SaveOrchestratorRequestResult> {
            this.saveCalls.push({ record, expectedRevision });
            if (this.records.has(record.requestId)) {
              return { outcome: 'refused', code: refusalCode, requestId: record.requestId };
            }
            return super.save(record, expectedRevision);
          }
        }
        const racy = new RacyRepo();
        racy.seed(repo.records.get(ulid(1))!);
        const repeat = await useCaseOf(racy).create(body(1), SESSION);
        expect(repeat.outcome).toBe('exists');
        if (repeat.outcome !== 'exists') {
          return;
        }
        expect(repeat.request.createdAtIso).toBe(NOW_ISO);
        expect(racy.saveCalls).toHaveLength(1);
      },
    );

    it.each(['revision-conflict', 'immutable-field-changed'] as const)(
      'still refuses when the save race reveals a record with a different payload or session (%s)',
      async (refusalCode) => {
        const { repo } = setup();
        await useCaseOf(repo).create(body(1), SESSION);
        class RacyRepo extends FakeRequestRepo {
          private preSaveLookup = true;
          async get(requestId: string): Promise<GetOrchestratorRequestResult> {
            if (this.preSaveLookup) {
              this.preSaveLookup = false;
              return { outcome: 'missing' };
            }
            return super.get(requestId);
          }
          async save(record: OrchestratorRequestRecord): Promise<SaveOrchestratorRequestResult> {
            return { outcome: 'refused', code: refusalCode, requestId: record.requestId };
          }
        }
        const racy = new RacyRepo();
        racy.seed(openRecord(1, {}, NOW_ISO)); // same id, different session
        const result = await useCaseOf(racy).create(body(1), OTHER_SESSION);
        expect(result).toMatchObject({ outcome: 'refused', code: refusalCode });
      },
    );

    it('refuses the same requestId with a different kind, project, target or session', async () => {
      const { repo, useCase } = setup();
      await useCase.create(body(1), SESSION);
      const conflicts: Array<[Record<string, unknown>, unknown]> = [
        [body(1, { kind: 'start-lane-run', target: { workOrderId: 'work-order-example-1' } }), SESSION],
        [body(1, { projectId: 'other-project' }), SESSION],
        [body(1, { target: { attemptId: 'attempt-example-2' } }), SESSION],
        [body(1), OTHER_SESSION],
      ];
      for (const [conflicting, requestedBy] of conflicts) {
        const result = await useCase.create(conflicting, requestedBy);
        expect(result).toMatchObject({ outcome: 'refused', code: 'immutable-field-changed' });
      }
      expect(repo.saveCalls).toHaveLength(1);
    });

    it('refuses extra keys and secret-shaped ids without touching the store', async () => {
      const { repo, useCase } = setup();
      const hostile: unknown[] = [
        body(1, { note: 'hello' }),
        body(1, { nowIso: LATER_ISO }),
        body(1, { requestedBy: OTHER_SESSION }),
        body(1, { projectId: fakeSecretShape() }),
        body(1, { target: { attemptId: fakeSecretShape() } }),
        body(1, { requestId: 'not-a-ulid' }),
        null,
        [],
        revokedProxy({}),
        throwingProxy({}),
      ];
      for (const candidate of hostile) {
        const result = await useCase.create(candidate, SESSION);
        expect(result).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      }
      const noSession = await useCase.create(body(1), { via: 'web' });
      expect(noSession).toMatchObject({ outcome: 'refused', code: 'invalid-input' });
      expect(repo.saveCalls).toHaveLength(0);
    });

    it('propagates store lookup and save outcomes as fixed results', async () => {
      const { repo, useCase } = setup();
      repo.getResult = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.create(body(1), SESSION)).toEqual({
        outcome: 'refused',
        code: 'invalid-store-config',
        reason: 'orchestrator request lookup was refused',
      });
      repo.getResult = { outcome: 'unknown', code: 'unreadable-store', errorCode: 'EIO' };
      expect(await useCase.create(body(1), SESSION)).toEqual({
        outcome: 'unknown',
        code: 'unreadable-store',
        errorCode: 'EIO',
      });
      repo.getResult = null;
      repo.saveResult = { outcome: 'refused', code: 'lock-timeout', requestId: ulid(1) };
      expect(await useCase.create(body(1), SESSION)).toEqual({
        outcome: 'refused',
        code: 'lock-timeout',
        reason: 'orchestrator request save was refused',
      });
      repo.saveResult = { outcome: 'unknown', code: 'io-error' };
      expect(await useCase.create(body(1), SESSION)).toMatchObject({ outcome: 'unknown', code: 'io-error' });
      repo.saveResult = { outcome: 'unchanged', request: openRecord(1) };
      expect(await useCase.create(body(1), SESSION)).toMatchObject({ outcome: 'exists' });
    });
  });

  describe('list', () => {
    function seeded(): { useCase: OrchestratorRequestsUseCase; repo: FakeRequestRepo } {
      const { repo, useCase } = setup();
      repo.seed(openRecord(1));
      repo.seed(openRecord(2, { projectId: 'other-project' }));
      repo.seed(openRecord(3, { kind: 'start-lane-run', target: { workOrderId: 'work-order-example-1' } }));
      repo.seed(recordInState(4, 'cancelled'));
      repo.seed(recordInState(5, 'claimed'));
      return { useCase, repo };
    }

    async function ids(useCase: OrchestratorRequestsUseCase, query?: unknown): Promise<string[] | string> {
      const result = await useCase.list(query);
      return result.outcome === 'ok' ? result.requests.map((record) => record.requestId) : result.outcome;
    }

    it('lists everything for no query', async () => {
      const { useCase } = seeded();
      expect(await ids(useCase)).toHaveLength(5);
      expect(await ids(useCase, {})).toHaveLength(5);
    });

    it('filters by projectId, state, states and kind', async () => {
      const { useCase } = seeded();
      expect(await ids(useCase, { projectId: 'other-project' })).toEqual([ulid(2)]);
      expect(await ids(useCase, { state: 'cancelled' })).toEqual([ulid(4)]);
      expect(await ids(useCase, { states: ['claimed', 'cancelled'] })).toEqual([ulid(4), ulid(5)]);
      expect(await ids(useCase, { kind: 'start-lane-run' })).toEqual([ulid(3)]);
    });

    it('accepts a string or number limit and reports truncation', async () => {
      const { useCase, repo } = seeded();
      for (const limit of ['2', 2]) {
        const result = await useCase.list({ limit });
        expect(result).toMatchObject({ outcome: 'ok', truncated: true });
        if (result.outcome === 'ok') {
          expect(result.requests).toHaveLength(2);
        }
      }
      expect(repo.listQueries.at(-1)?.limit).toBe(2);
      expect(repo.listQueries.at(-2)?.limit).toBe(2);
      expect(await useCase.list({ limit: String(MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT) })).toMatchObject({
        outcome: 'ok',
        truncated: false,
      });
    });

    it('refuses malformed queries', async () => {
      const { useCase, repo } = seeded();
      const calls = repo.listQueries.length;
      let getterRan = false;
      const accessor = {};
      Object.defineProperty(accessor, 'projectId', {
        enumerable: true,
        get() {
          getterRan = true;
          throw new Error('getter ran');
        },
      });
      const states = new Proxy(['queued'], {
        getOwnPropertyDescriptor() {
          throw new Error('hostile trap');
        },
      });
      const sparse: unknown[] = [];
      sparse.length = 1;
      const malformed: unknown[] = [
        null,
        'projectId=x',
        [],
        { projectId: 7 },
        { projectId: '' },
        { projectId: '   ' },
        { state: 'unknown-state' },
        { kind: 'unknown-kind' },
        { limit: 0 },
        { limit: -1 },
        { limit: 1.5 },
        { limit: '0' },
        { limit: '-1' },
        { limit: '01' },
        { limit: '1.5' },
        { limit: 'abc' },
        { limit: '' },
        { limit: MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT + 1 },
        { limit: String(MAX_ORCHESTRATOR_REQUEST_LIST_LIMIT + 1) },
        { limit: '9'.repeat(30) },
        { limit: Number.MAX_SAFE_INTEGER + 1 },
        { states: 'queued' },
        { states: { 0: 'queued', length: 1 } },
        { states: ['queued', 'bogus'] },
        { states: sparse },
        { states: [{ toString: () => 'queued' }] },
        { extra: 1 },
        { projectId: PROJECT, note: 'x' },
        accessor,
        throwingProxy({}),
        revokedProxy({}),
        { states: throwingProxy([]) },
        { states: revokedProxy([]) },
        { states },
      ];
      for (const query of malformed) {
        expect(await useCase.list(query)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: 'invalid orchestrator request list query',
        });
      }
      expect(getterRan).toBe(false);
      expect(repo.listQueries).toHaveLength(calls);
    });

    it('maps store outcomes without throwing', async () => {
      const { useCase, repo } = seeded();
      repo.listResult = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.list()).toEqual({
        outcome: 'refused',
        code: 'invalid-store-config',
        reason: 'orchestrator request store configuration is invalid',
      });
      repo.listResult = { outcome: 'refused', code: 'invalid-input' };
      expect(await useCase.list()).toEqual({
        outcome: 'refused',
        code: 'invalid-input',
        reason: 'orchestrator request list query was refused',
      });
      repo.listResult = { outcome: 'unknown', code: 'unknown-schema-version' };
      expect(await useCase.list()).toMatchObject({ outcome: 'unknown', code: 'unknown-schema-version' });
    });
  });

  describe('get', () => {
    it('returns found, not-found, refused and unknown', async () => {
      const { useCase, repo } = setup();
      repo.seed(openRecord(1));
      const found = await useCase.get(ulid(1));
      expect(found).toMatchObject({ outcome: 'found', request: { requestId: ulid(1) } });
      expect(await useCase.get(ulid(2))).toEqual({ outcome: 'not-found' });
      for (const bad of ['not-a-ulid', ulid(1).toLowerCase(), '', 7, null, undefined, {}, [ulid(1)]]) {
        expect(await useCase.get(bad)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: 'requestId must be a ULID',
        });
      }
      repo.getResult = { outcome: 'unknown', code: 'unreadable-store', errorCode: 'EIO' };
      expect(await useCase.get(ulid(1))).toEqual({
        outcome: 'unknown',
        code: 'unreadable-store',
        errorCode: 'EIO',
      });
      repo.getResult = { outcome: 'refused', code: 'invalid-store-config' };
      expect(await useCase.get(ulid(1))).toEqual({
        outcome: 'refused',
        code: 'invalid-store-config',
        reason: 'orchestrator request lookup was refused',
      });
    });
  });

  describe('cancel', () => {
    it('cancels a queued request outright', async () => {
      const { useCase, repo, clock } = setup();
      repo.seed(recordInState(1, 'queued'));
      clock.set(LATER_ISO);
      const result = await useCase.cancel(ulid(1), { expectedRevision: 1 });
      expect(result).toMatchObject({ outcome: 'cancelled', request: { state: 'cancelled', revision: 2 } });
      expect(repo.saveCalls).toHaveLength(1);
      expect(repo.saveCalls[0]?.expectedRevision).toBe(1);
    });

    it('moves a claimed request to cancel-requested', async () => {
      const { useCase, repo } = setup();
      const claimed = recordInState(1, 'claimed');
      repo.seed(claimed);
      const result = await useCase.cancel(ulid(1), { expectedRevision: claimed.revision });
      expect(result).toMatchObject({ outcome: 'cancelled', request: { state: 'cancel-requested' } });
      expect(repo.saveCalls).toHaveLength(1);
    });

    it('returns unchanged without writing for a cancel-requested request', async () => {
      const { useCase, repo } = setup();
      const pending = recordInState(1, 'cancel-requested');
      repo.seed(pending);
      const result = await useCase.cancel(ulid(1), { expectedRevision: pending.revision });
      expect(result).toEqual({ outcome: 'unchanged', request: pending });
      expect(repo.saveCalls).toHaveLength(0);
    });

    it('refuses a terminal state', async () => {
      const { useCase, repo } = setup();
      const done = recordInState(1, 'cancelled');
      repo.seed(done);
      const result = await useCase.cancel(ulid(1), { expectedRevision: done.revision });
      expect(result).toMatchObject({ outcome: 'refused', code: 'state' });
      expect(repo.saveCalls).toHaveLength(0);
    });

    it('refuses a stale expectedRevision', async () => {
      const { useCase, repo } = setup();
      repo.seed(recordInState(1, 'queued'));
      const result = await useCase.cancel(ulid(1), { expectedRevision: 2 });
      expect(result).toMatchObject({ outcome: 'refused', code: 'revision-conflict' });
      expect(repo.saveCalls).toHaveLength(0);
    });

    it('returns not-found for a missing id', async () => {
      const { useCase, repo } = setup();
      expect(await useCase.cancel(ulid(9), { expectedRevision: 1 })).toEqual({ outcome: 'not-found' });
      expect(repo.saveCalls).toHaveLength(0);
    });

    it('refuses an invalid id, expectedRevision or hostile body', async () => {
      const { useCase, repo } = setup();
      repo.seed(recordInState(1, 'queued'));
      for (const badId of ['not-a-ulid', 7, null, undefined]) {
        expect(await useCase.cancel(badId, { expectedRevision: 1 })).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: 'requestId must be a ULID',
        });
      }
      let getterRan = false;
      const accessor = {};
      Object.defineProperty(accessor, 'expectedRevision', {
        enumerable: true,
        get() {
          getterRan = true;
          return 1;
        },
      });
      const badBodies: unknown[] = [
        undefined,
        null,
        [],
        [1],
        'expectedRevision',
        {},
        { expectedRevision: 0 },
        { expectedRevision: -1 },
        { expectedRevision: 1.5 },
        { expectedRevision: '1' },
        { expectedRevision: Number.NaN },
        { expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
        { expectedRevision: 1, note: 'x' },
        accessor,
        throwingProxy({}),
        revokedProxy({}),
      ];
      for (const bad of badBodies) {
        expect(await useCase.cancel(ulid(1), bad)).toEqual({
          outcome: 'refused',
          code: 'invalid-input',
          reason: 'expectedRevision must be a positive integer',
        });
      }
      expect(getterRan).toBe(false);
      expect(repo.saveCalls).toHaveLength(0);
      expect(repo.records.get(ulid(1))?.state).toBe('queued');
    });

    it('maps store outcomes without throwing', async () => {
      const { useCase, repo } = setup();
      repo.seed(recordInState(1, 'queued'));
      repo.getResult = { outcome: 'refused', code: 'invalid-input' };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toEqual({
        outcome: 'refused',
        code: 'invalid-input',
        reason: 'orchestrator request lookup was refused',
      });
      repo.getResult = { outcome: 'unknown', code: 'io-error' };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'io-error',
      });
      repo.getResult = {
        outcome: 'found',
        request: { ...recordInState(1, 'queued'), kind: 'not-a-kind' } as unknown as OrchestratorRequestRecord,
      };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toEqual({
        outcome: 'unknown',
        code: 'unreadable-store',
      });
      repo.getResult = null;
      repo.saveResult = { outcome: 'refused', code: 'read-only', requestId: ulid(1) };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toEqual({
        outcome: 'refused',
        code: 'read-only',
        reason: 'orchestrator request cancel save was refused',
      });
      repo.saveResult = { outcome: 'unknown', code: 'unreadable-store' };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toMatchObject({
        outcome: 'unknown',
        code: 'unreadable-store',
      });
      repo.saveResult = { outcome: 'unchanged', request: recordInState(1, 'cancelled') };
      expect(await useCase.cancel(ulid(1), { expectedRevision: 1 })).toMatchObject({ outcome: 'unchanged' });
    });
  });
});
