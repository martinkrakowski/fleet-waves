import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import { OrchestratorSession } from '../../domain/entities/OrchestratorSession.js';
import type { OrchestratorSessionRecord } from '../../domain/orchestrator-session-records.js';
import {
  OrchestratorSessionIdentityAlreadyActiveError,
  OrchestratorSessionRevisionConflictError,
  OrchestratorSessionRoleTakenError,
  OrchestratorSessionShadowCapError,
  type OrchestratorSessionListQuery,
  type OrchestratorSessionRepositoryPort,
  type RegisterOrAdoptSessionResult,
  type StoredOrchestratorSession,
} from '../ports/out/OrchestratorSessionRepositoryPort.out-port.js';
import { RegisterOrchestratorSessionUseCase } from './RegisterOrchestratorSessionUseCase.use-case.js';

const NOW = '2026-10-27T10:00:00.000Z';
const TOKEN = 'token-example-1';

const BODY = {
  orchestratorId: 'orch-example-1',
  cliKind: 'claude-code',
  model: 'example-provider/example-model',
  host: 'example-host',
  projects: ['proj-a'],
  claims: ['dispatch-attempt'],
};

function sessionRecord(overrides: Partial<OrchestratorSessionRecord> = {}): OrchestratorSessionRecord {
  const created = OrchestratorSession.create({
    orchestratorId: 'orch-existing',
    cliKind: 'claude-code',
    model: 'example-provider/example-model',
    host: 'example-host',
    projects: ['proj-a'],
    claims: ['dispatch-attempt'],
    scopes: ['message'],
    role: 'observer',
    topics: [],
    registeredByTokenId: TOKEN,
    startedAtIso: NOW,
    lastHeartbeatIso: NOW,
    leaseUntilIso: '2026-10-27T10:01:30.000Z',
    lastPolledRequestsAtIso: null,
    status: 'active',
    ...overrides,
  });
  if (!created.success) {
    throw created.error;
  }
  return created.value.toRecord();
}

class FakeRepository implements OrchestratorSessionRepositoryPort {
  readonly records = new Map<string, StoredOrchestratorSession>();
  saveCalls = 0;
  listCalls = 0;
  listError: Error | undefined;
  saveError: Error | undefined;

  async registerOrAdoptSession(): Promise<RegisterOrAdoptSessionResult> {
    return { outcome: 'refused', reason: 'not used by this double' };
  }

  async save(
    session: OrchestratorSessionRecord,
    expectedRevision: number,
  ): Promise<StoredOrchestratorSession> {
    this.saveCalls += 1;
    if (this.saveError !== undefined) {
      throw this.saveError;
    }
    const existing = this.records.get(session.orchestratorId);
    const revision = existing?.revision ?? 0;
    if (revision !== expectedRevision) {
      throw new OrchestratorSessionRevisionConflictError(
        session.orchestratorId,
        expectedRevision + 1,
        'conflict',
      );
    }
    const stored = { revision: expectedRevision + 1, session };
    this.records.set(session.orchestratorId, stored);
    return stored;
  }

  async get(orchestratorId: string): Promise<StoredOrchestratorSession | null> {
    return this.records.get(orchestratorId) ?? null;
  }

  async list(
    query?: OrchestratorSessionListQuery,
  ): Promise<readonly StoredOrchestratorSession[]> {
    this.listCalls += 1;
    if (this.listError !== undefined) {
      throw this.listError;
    }
    return [...this.records.values()]
      .filter((entry) => query?.status === undefined || entry.session.status === query.status)
      .map((entry) => ({ revision: entry.revision, session: entry.session }));
  }
}

function useCase(repo: FakeRepository): RegisterOrchestratorSessionUseCase {
  return new RegisterOrchestratorSessionUseCase({
    sessionRepo: repo,
    clock: { nowIso: () => NOW },
    isProxy: types.isProxy,
  });
}

describe('RegisterOrchestratorSessionUseCase', () => {
  it('registration omits role and topics and stores an observer', async () => {
    const repo = new FakeRepository();
    const result = await useCase(repo).registerOrchestratorSession(BODY, ['message'], TOKEN);
    expect(result).toMatchObject({
      outcome: 'registered',
      session: { role: 'observer', topics: [] },
    });
    expect(repo.saveCalls).toBe(1);
    expect(repo.listCalls).toBe(1);
  });

  it('an unknown registration key is still refused', async () => {
    const repo = new FakeRepository();
    const withStatus = await useCase(repo).registerOrchestratorSession(
      { ...BODY, status: 'retired' },
      ['message'],
      TOKEN,
    );
    expect(withStatus).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration has an unknown key',
    });
    expect(repo.saveCalls).toBe(0);

    const missingModel = { ...BODY };
    delete (missingModel as Partial<typeof BODY>).model;
    expect(await useCase(repo).registerOrchestratorSession(missingModel, ['message'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration is missing the key model',
    });

    expect(await useCase(repo).registerOrchestratorSession(null, ['message'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration requires a record',
    });

    const throwingBody = new Proxy({ ...BODY }, {
      getPrototypeOf() {
        throw new Error('prototype exploded');
      },
    });
    expect(await useCase(repo).registerOrchestratorSession(throwingBody, ['message'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration requires a record',
    });

    let roleGetterCalls = 0;
    const accessorBody = { ...BODY } as Record<string, unknown>;
    Object.defineProperty(accessorBody, 'role', {
      configurable: true,
      enumerable: true,
      get() {
        roleGetterCalls += 1;
        throw new Error('role getter exploded');
      },
    });
    expect(await useCase(repo).registerOrchestratorSession(accessorBody, ['message'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration requires a record',
    });
    expect(roleGetterCalls).toBe(0);
    expect(repo.saveCalls).toBe(0);

    const throwingTopics = new Proxy([], {
      get(target, property, receiver) {
        if (property === 'length') {
          throw new Error('length exploded');
        }
        return Reflect.get(target, property, receiver);
      },
    });
    expect(
      await useCase(repo).registerOrchestratorSession(
        { ...BODY, topics: throwingTopics },
        ['message'],
        TOKEN,
      ),
    ).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession registration requires a record',
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('registration refuses a second live primary with role-taken and writes nothing', async () => {
    const repo = new FakeRepository();
    repo.records.set('orch-existing', {
      revision: 1,
      session: sessionRecord({ orchestratorId: 'orch-existing', role: 'primary' }),
    });
    const result = await useCase(repo).registerOrchestratorSession(
      { ...BODY, role: 'primary' },
      ['message'],
      TOKEN,
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'role-taken' });
    expect(repo.saveCalls).toBe(0);
    expect(repo.records.size).toBe(1);

    repo.saveError = new OrchestratorSessionRoleTakenError();
    const withoutConflict = new FakeRepository();
    withoutConflict.saveError = repo.saveError;
    expect(await useCase(withoutConflict).registerOrchestratorSession(BODY, ['message'], TOKEN)).toEqual({
      outcome: 'refused',
      reason: 'role-taken',
    });
  });

  it('registration refuses the fifth live shadow with shadow-cap', async () => {
    const repo = new FakeRepository();
    for (let index = 0; index < 4; index += 1) {
      repo.records.set(`orch-shadow-${index}`, {
        revision: 1,
        session: sessionRecord({
          orchestratorId: `orch-shadow-${index}`,
          role: 'shadow',
        }),
      });
    }
    const result = await useCase(repo).registerOrchestratorSession(
      { ...BODY, orchestratorId: 'orch-shadow-new', role: 'shadow' },
      ['message'],
      TOKEN,
    );
    expect(result).toEqual({ outcome: 'refused', reason: 'shadow-cap' });
    expect(repo.saveCalls).toBe(0);

    const throwingRepo = new FakeRepository();
    throwingRepo.saveError = new OrchestratorSessionShadowCapError();
    expect(
      await useCase(throwingRepo).registerOrchestratorSession(
        { ...BODY, role: 'shadow' },
        ['message'],
        TOKEN,
      ),
    ).toEqual({ outcome: 'refused', reason: 'shadow-cap' });

    const tooManyTopics = new FakeRepository();
    const invalidTopics = await useCase(tooManyTopics).registerOrchestratorSession(
      { ...BODY, role: 'shadow', topics: Array.from({ length: 9 }, () => 'gate-failed') },
      ['message'],
      TOKEN,
    );
    expect(invalidTopics).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession topics must be distinct trigger codes',
    });
    expect(tooManyTopics.saveCalls).toBe(0);
  });

  it('registration refuses a duplicated topic and writes nothing', async () => {
    const repo = new FakeRepository();
    const result = await useCase(repo).registerOrchestratorSession(
      {
        ...BODY,
        topics: ['gate-failed', 'gate-failed'],
      },
      ['message'],
      TOKEN,
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession topics must be distinct trigger codes',
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('registration refuses too many topics and writes nothing', async () => {
    const repo = new FakeRepository();
    const result = await useCase(repo).registerOrchestratorSession(
      { ...BODY, topics: Array.from({ length: 9 }, () => 'gate-failed') },
      ['message'],
      TOKEN,
    );
    expect(result).toEqual({
      outcome: 'refused',
      reason: 'OrchestratorSession topics must be distinct trigger codes',
    });
    expect(repo.saveCalls).toBe(0);
  });

  it('unexpected repository failures propagate', async () => {
    const repo = new FakeRepository();
    repo.listError = new Error('list exploded');
    await expect(useCase(repo).registerOrchestratorSession(BODY, ['message'], TOKEN)).rejects.toThrow(
      'list exploded',
    );
    expect(repo.saveCalls).toBe(0);

    const saveRepo = new FakeRepository();
    saveRepo.saveError = new OrchestratorSessionIdentityAlreadyActiveError();
    await expect(
      useCase(saveRepo).registerOrchestratorSession(BODY, ['message'], TOKEN),
    ).resolves.toEqual({
      outcome: 'refused',
      reason: 'an active orchestrator session already exists for this conductor identity',
    });
  });
});
