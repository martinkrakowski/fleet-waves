import { describe, expect, it } from 'vitest';

import type { WorkOrderRecord } from '../../../domain/execution-records.js';
import type { RegisterWorkOrderRequest } from '../../ports/in/RegisterWorkOrderPort.in-port.js';
import type { WorkOrderRepositoryPort } from '../../ports/out/WorkOrderRepositoryPort.out-port.js';
import { RegisterWorkOrderUseCase } from '../RegisterWorkOrderUseCase.use-case.js';

function makeRepo(): WorkOrderRepositoryPort & { readonly saves: WorkOrderRecord[] } {
  const saves: WorkOrderRecord[] = [];
  return {
    saves,
    async saveWorkOrder(record) {
      saves.push(record);
    },
    async findWorkOrderById() {
      return null;
    },
    async listWorkOrdersByProject() {
      return [];
    },
  };
}

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workOrderId: 'wo-invalid-field-1',
    projectId: 'example-project',
    taskId: 'task-1',
    laneId: 'lane-1',
    repository: 'https://example.com/example.git',
    baseCommit: 'abc123',
    ownedPaths: ['packages/example/**'],
    policyRevision: 'pol-1',
    nowIso: '2026-10-15T08:00:00.000Z',
    ...overrides,
  };
}

function asRequest(value: unknown): RegisterWorkOrderRequest {
  return value as RegisterWorkOrderRequest;
}

describe('RegisterWorkOrderUseCase invalid-request field', () => {
  it('an invalid request names the first failing field: an owned path, a risk, a plan field, a prerequisite list', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const secret = ['gh', 'p', '_', 'x'.repeat(36)].join('');
    const cases = [
      {
        overrides: { ownedPaths: ['../escape'] },
        field: 'ownedPaths',
      },
      {
        overrides: { risk: 'low' },
        field: 'risk',
      },
      {
        overrides: { planId: secret },
        field: 'planId',
      },
      {
        overrides: { prerequisiteWorkOrderIds: ['not/an/id'] },
        field: 'prerequisiteWorkOrderIds',
      },
      {
        overrides: { taskId: 5, laneId: 7, risk: 'low' },
        field: 'taskId',
      },
    ] as const;

    for (const testCase of cases) {
      const result = await useCase.registerWorkOrder(
        asRequest(validRequest(testCase.overrides)),
      );
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
        field: testCase.field,
      });
    }
    expect(repo.saves).toEqual([]);
  });

  it('a secret-shaped value gets the same reason as any other invalid value and the answer names only the field', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const ordinary = await useCase.registerWorkOrder(asRequest(validRequest({ taskId: 5 })));
    const secret = ['gh', 'p', '_', 'x'.repeat(36)].join('');
    const secretShaped = await useCase.registerWorkOrder(
      asRequest(validRequest({ taskId: secret })),
    );

    expect(ordinary).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'taskId',
    });
    expect(secretShaped).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'taskId',
    });
    expect(secretShaped).toEqual(ordinary);
    expect(repo.saves).toEqual([]);
  });

  it('the answer never contains the offending value or any part of it', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const valueBody = 'S'.repeat(36);
    const secret = ['gh', 'p', '_', valueBody].join('');
    const result = await useCase.registerWorkOrder(
      asRequest(validRequest({ briefRequestRef: secret })),
    );

    expect(result).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
      field: 'briefRequestRef',
    });
    const answer = JSON.stringify(result);
    expect(answer).not.toContain(secret);
    expect(answer).not.toContain(valueBody);
    expect(repo.saves).toEqual([]);
  });

  it('an unknown key or a non-record request names request and never echoes the caller\'s key', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const callerKey = ['caller', 'Owned', 'Key'].join('');
    const callerValue = ['caller', 'Value'].join('');
    const inputs: unknown[] = [
      null,
      undefined,
      7,
      'text',
      [],
      { ...validRequest(), [callerKey]: callerValue },
    ];

    for (const input of inputs) {
      const result = await useCase.registerWorkOrder(input as never);
      expect(result).toEqual({
        outcome: 'refused',
        reason: 'invalid-request',
        field: 'request',
      });
      const answer = JSON.stringify(result);
      expect(answer).not.toContain(callerKey);
      expect(answer).not.toContain(callerValue);
    }
    expect(repo.saves).toEqual([]);
  });
  it('a secret-shaped owned path names ownedPaths like any other bad path, and the answer holds no part of the value', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const body = 'T'.repeat(36);
    const secret = ['gh', 'p', '_', body].join('');
    const secretResult = await useCase.registerWorkOrder(
      asRequest(validRequest({ ownedPaths: [`packages/${secret}/**`] })),
    );
    const ordinaryResult = await useCase.registerWorkOrder(
      asRequest(validRequest({ ownedPaths: ['../escape'] })),
    );
    expect(secretResult).toEqual({ outcome: 'refused', reason: 'invalid-request', field: 'ownedPaths' });
    expect(secretResult).toEqual(ordinaryResult);
    expect(JSON.stringify(secretResult)).not.toContain(body);
    expect(repo.saves).toEqual([]);
  });

  it('hostile owned-path and request shapes are refused with the field or request, never a throw', async () => {
    const repo = makeRepo();
    const useCase = new RegisterWorkOrderUseCase({ workOrderRepo: repo });
    const sparse = new Array<unknown>(2);
    sparse[0] = 'packages/example/**';
    const getterRequest = validRequest();
    Object.defineProperty(getterRequest, 'taskId', {
      enumerable: true,
      get() {
        throw new Error('getter ran');
      },
    });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const polluted = JSON.parse(
      JSON.stringify(validRequest()).replace('{', '{"__proto__":{"x":1},'),
    ) as unknown;
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [validRequest({ ownedPaths: sparse }), 'ownedPaths'],
      [validRequest({ ownedPaths: { length: 1_000_000_000 } }), 'ownedPaths'],
      [validRequest({ ownedPaths: 'packages/example/**' }), 'ownedPaths'],
      [validRequest({ ownedPaths: [5] }), 'ownedPaths'],
      [getterRequest, 'request'],
      [revoked.proxy, 'request'],
      [polluted, 'request'],
    ];
    for (const [input, field] of cases) {
      const result = await useCase.registerWorkOrder(asRequest(input));
      expect(result).toEqual({ outcome: 'refused', reason: 'invalid-request', field });
    }
    expect(repo.saves).toEqual([]);
  });
});
