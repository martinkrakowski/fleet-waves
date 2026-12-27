import { describe, expect, it } from 'vitest';

import type { ReadUsageRequest, ReadUsageResult, UsagePort } from '../../../application/ports/out/UsagePort.out-port.js';
import type { AttemptRecord, AttemptUsageRecord } from '../../../domain/execution-records.js';
import { AgyRunUsageAdapter } from '../AgyRunUsageAdapter.adapter.js';

const READ_AT_ISO = '2026-12-19T00:00:00.000Z';

const EMPTY_USAGE = {
  readAtIso: READ_AT_ISO,
  steps: null,
  wallSeconds: null,
  runnerMinutes: null,
  tokensInput: null,
  tokensOutput: null,
  tokensTotal: null,
  tokensReasoning: null,
  tokensCacheRead: null,
  tokensCacheWrite: null,
  costUsd: null,
  model: null,
  agent: null,
} as const;

const INNER_RESULT: ReadUsageResult = {
  outcome: 'read',
  usage: { ...EMPTY_USAGE, source: 'opencode-api', sessionId: 'ses-1', steps: 2, costUsd: 0.5, reason: null },
};

const UNAVAILABLE_USAGE: AttemptUsageRecord = {
  ...EMPTY_USAGE,
  source: 'unavailable',
  sessionId: 'agy-att-1',
  reason: 'no agy-run usage recorded',
};

function runnerOf(kind: 'agy' | 'opencode') {
  return { kind, remotePort: null, host: null, agent: null, model: 'model-a', variant: null };
}

function makeAttempt(overrides: Record<string, unknown> = {}): AttemptRecord {
  return {
    id: 'att-1',
    workOrderId: 'wo-1',
    sessionId: 'agy-att-1',
    runner: runnerOf('agy'),
    agyRunUsage: { tokensTotal: 120, wallSeconds: 90 },
    ...overrides,
  } as unknown as AttemptRecord;
}

function setup() {
  const requests: ReadUsageRequest[] = [];
  const inner: UsagePort = {
    async readUsage(request) {
      requests.push(request);
      return INNER_RESULT;
    },
  };
  return { adapter: new AgyRunUsageAdapter(inner, () => new Date(READ_AT_ISO)), requests };
}

/** Put a counting, throwing getter on `target[key]`. */
function trap(target: object, key: string, calls: string[]): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    get: () => {
      calls.push(key);
      throw new Error('getter ran');
    },
  });
}

describe('AgyRunUsageAdapter', () => {
  it('an agy attempt returns agy-run usage and does not call opencode', async () => {
    const { adapter, requests } = setup();

    await expect(adapter.readUsage({ attempt: makeAttempt() })).resolves.toStrictEqual({
      outcome: 'read',
      usage: {
        ...EMPTY_USAGE,
        source: 'agy-run',
        sessionId: 'agy-att-1',
        wallSeconds: 90,
        runnerMinutes: 2,
        tokensTotal: 120,
        reason: null,
      },
    });
    for (const agyRunUsage of [{ tokensTotal: null, wallSeconds: null }, { tokensTotal: -1, wallSeconds: 'x' }]) {
      await expect(adapter.readUsage({ attempt: makeAttempt({ agyRunUsage }) })).resolves.toMatchObject({
        outcome: 'read',
        usage: { source: 'agy-run', tokensTotal: null, wallSeconds: null, runnerMinutes: null },
      });
    }
    expect(requests).toEqual([]);
  });

  it('an agy attempt with no agyRunUsage is unavailable', async () => {
    const { adapter, requests } = setup();

    for (const agyRunUsage of [undefined, null, 'text', [1, 2]]) {
      await expect(adapter.readUsage({ attempt: makeAttempt({ agyRunUsage }) })).resolves.toStrictEqual({
        outcome: 'unavailable',
        usage: UNAVAILABLE_USAGE,
      });
    }
    expect(requests).toEqual([]);
  });

  it('an accessor on the attempt is not invoked', async () => {
    const { adapter, requests } = setup();
    const calls: string[] = [];

    const accessorRunner = makeAttempt();
    trap(accessorRunner, 'runner', calls);
    const accessorKind = makeAttempt();
    trap(accessorKind.runner as object, 'kind', calls);
    const inheritedRunner = Object.assign(Object.create({ runner: runnerOf('agy') }), {
      sessionId: 'agy-att-1',
      agyRunUsage: { tokensTotal: 1, wallSeconds: 1 },
    }) as AttemptRecord;
    const accessorUsage = makeAttempt();
    trap(accessorUsage, 'agyRunUsage', calls);
    const inheritedUsage = Object.assign(Object.create({ agyRunUsage: { tokensTotal: 1, wallSeconds: 1 } }), {
      sessionId: 'agy-att-1',
      runner: runnerOf('agy'),
    }) as AttemptRecord;

    for (const attempt of [accessorRunner, accessorKind, inheritedRunner, accessorUsage, inheritedUsage]) {
      await expect(adapter.readUsage({ attempt })).resolves.toMatchObject({
        outcome: 'unavailable',
        usage: { reason: 'no agy-run usage recorded' },
      });
    }

    const accessorSession = makeAttempt({ agyRunUsage: { tokensTotal: 1, wallSeconds: 1 } });
    trap(accessorSession, 'sessionId', calls);
    const inheritedSession = Object.assign(Object.create({ sessionId: 'inherited' }), {
      runner: runnerOf('agy'),
      agyRunUsage: { tokensTotal: 1, wallSeconds: 1 },
    }) as AttemptRecord;
    for (const attempt of [accessorSession, inheritedSession]) {
      await expect(adapter.readUsage({ attempt })).resolves.toMatchObject({
        outcome: 'read',
        usage: { sessionId: null, tokensTotal: 1 },
      });
    }

    const measured = { wallSeconds: 3 };
    trap(measured, 'tokensTotal', calls);
    await expect(adapter.readUsage({ attempt: makeAttempt({ agyRunUsage: measured }) })).resolves.toMatchObject({
      usage: { tokensTotal: null, wallSeconds: 3 },
    });

    expect(calls).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('an opencode attempt is delegated', async () => {
    const { adapter, requests } = setup();
    const calls: string[] = [];
    const carrying = makeAttempt({ runner: runnerOf('opencode') });
    const trapped = makeAttempt({ runner: runnerOf('opencode') });
    trap(trapped, 'agyRunUsage', calls);
    const unrecorded = makeAttempt({ runner: null });
    const sent = [{ attempt: carrying }, { attempt: trapped }, { attempt: unrecorded }];

    for (const request of sent) {
      await expect(adapter.readUsage(request)).resolves.toBe(INNER_RESULT);
    }

    expect(requests).toHaveLength(sent.length);
    sent.forEach((request, index) => expect(requests[index]).toBe(request));
    expect(calls).toEqual([]);
  });
});
