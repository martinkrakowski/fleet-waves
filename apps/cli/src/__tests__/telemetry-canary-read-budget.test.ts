// Canary value read budget (TELEMCAN1): fake ports only, no filesystem and no
// subprocess. The run journal is read exactly once per command and every
// unknown state refuses with a fixed TypeError, which the command reports as
// `canary-unreadable`.
import { describe, expect, it } from 'vitest';

import type { ExportRunTelemetrySelection } from '@fleet/work-execution';

import { computeCanaryValues, type CanaryValuePorts } from '../composition/telemetry.js';

const NOW = '2026-10-30T12:00:00.000Z';
const WINDOW: ExportRunTelemetrySelection = { kind: 'window', sinceIso: '2026-01-01T00:00:00.000Z', untilIso: null };

interface Entry {
  runId: string;
  key: string | null;
  recordedAtIso: string;
}

function entryFor(runId: string, step: string, recordedAtIso = '2026-10-02T00:00:00.000Z'): Entry {
  return { runId, key: `${runId}/${step}`, recordedAtIso };
}

interface Counters {
  grouped: number;
  all: number;
  perRun: number;
}

function makePorts(
  runCount: number,
  overrides: { journal?: CanaryValuePorts['journal']; attempts?: unknown; workOrders?: unknown; runs?: unknown } = {},
): { ports: CanaryValuePorts; counters: Counters } {
  const counters: Counters = { grouped: 0, all: 0, perRun: 0 };
  const runs = Array.from({ length: runCount }, (_, index) => ({ runId: `run-${index}`, workOrderId: `wo-${index}` }));
  const entries = runs.map((run) => entryFor(run.runId, `r0/step-${run.runId}`));
  const journal = {
    listForRuns: async (ids: readonly string[]) => {
      counters.grouped += 1;
      return new Map(ids.map((id) => [id, entries.filter((entry) => entry.runId === id)]));
    },
    listAll: async () => {
      counters.all += 1;
      return entries;
    },
    listForRun: async () => {
      counters.perRun += 1;
      return [];
    },
  };
  const ports = {
    attempts: { listAllAttempts: async () => ('attempts' in overrides ? overrides.attempts : []) },
    runs: { list: async () => ('runs' in overrides ? overrides.runs : runs) },
    workOrders: { listWorkOrdersByProject: async () => ('workOrders' in overrides ? overrides.workOrders : []) },
    journal: overrides.journal ?? journal,
  } as unknown as CanaryValuePorts;
  return { ports, counters };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('telemetry canary value reads (TELEMCAN1)', () => {
  it('twelve runs in a window cause exactly one journal read and zero per-run reads', async () => {
    const { ports, counters } = makePorts(12);
    await computeCanaryValues(ports, WINDOW, NOW);
    expect(counters).toEqual({ grouped: 0, all: 1, perRun: 0 });
  });

  it('twelve runs with a work-order selection cause exactly one grouped read and zero per-run reads', async () => {
    const { ports, counters } = makePorts(12);
    await computeCanaryValues(ports, { kind: 'work-order', workOrderId: 'wo-3' }, NOW);
    expect(counters).toEqual({ grouped: 1, all: 0, perRun: 0 });
  });

  it('a run selection collects only the selected run key and work order id', async () => {
    const { ports } = makePorts(5);
    const values = await computeCanaryValues(ports, { kind: 'run', runId: 'run-2' }, NOW);
    expect(values).toEqual(['r0/step-run-2', 'wo-2']);
  });

  it('a window selection keeps only runs with an entry inside the window', async () => {
    const { ports } = makePorts(3, {
      journal: {
        listAll: async () => [
          entryFor('run-0', 'r0/step-in'),
          entryFor('run-1', 'r0/step-out', '2025-01-01T00:00:00.000Z'),
        ],
      },
    });
    const values = await computeCanaryValues(ports, WINDOW, NOW);
    expect(values).toEqual(['r0/step-in', 'wo-0']);
  });

  it('a second journal read in one call fails closed with journal-read-budget-exceeded', async () => {
    const { ports } = makePorts(2);
    const calls: string[] = [];
    const journal = {
      listForRuns: async () => {
        calls.push('grouped');
        return new Map();
      },
      listAll: async () => {
        calls.push('all');
        return [];
      },
    };
    const { budgetedJournalReaderForTest } = await import('../composition/telemetry.js');
    const reader = budgetedJournalReaderForTest(journal);
    await reader.all();
    expect(await refusal(reader.grouped(['run-0']))).toBe('journal-read-budget-exceeded');
    expect(calls).toEqual(['all']);
    expect(ports).toBeDefined();
  });

  it('a journal reader without grouped reads refuses with journal-unreadable and does not fan out', async () => {
    let perRun = 0;
    const { ports } = makePorts(3, {
      journal: {
        listForRun: async () => {
          perRun += 1;
          return [];
        },
      } as unknown as CanaryValuePorts['journal'],
    });
    expect(await refusal(computeCanaryValues(ports, { kind: 'work-order', workOrderId: 'wo-1' }, NOW))).toBe(
      'journal-unreadable',
    );
    expect(await refusal(computeCanaryValues(ports, WINDOW, NOW))).toBe('journal-unreadable');
    expect(perRun).toBe(0);
  });

  it('non-array port results refuse with the fixed code of the store that answered', async () => {
    expect(await refusal(computeCanaryValues(makePorts(1, { attempts: {} }).ports, WINDOW, NOW))).toBe(
      'attempts-unreadable',
    );
    expect(await refusal(computeCanaryValues(makePorts(1, { workOrders: null }).ports, WINDOW, NOW))).toBe(
      'work-orders-unreadable',
    );
    expect(await refusal(computeCanaryValues(makePorts(1, { runs: 'x' }).ports, WINDOW, NOW))).toBe(
      'canary-selection-invalid',
    );
    expect(
      await refusal(
        computeCanaryValues(makePorts(1, { journal: { listAll: async () => ({}) } }).ports, WINDOW, NOW),
      ),
    ).toBe('journal-unreadable');
    expect(
      await refusal(
        computeCanaryValues(
          makePorts(1, { journal: { listForRuns: async () => new Map([['run-0', 'x']]) } as never }).ports,
          { kind: 'run', runId: 'run-0' },
          NOW,
        ),
      ),
    ).toBe('journal-unreadable');
  });

  it('a null attempt refuses and a null work order is skipped', async () => {
    expect(await refusal(computeCanaryValues(makePorts(1, { attempts: [null] }).ports, WINDOW, NOW))).toBe(
      'attempts-unreadable',
    );
    const workOrders = [
      null,
      { id: 'wo-0', projectId: 'proj-0', taskId: 'task-0', laneId: 'lane-0', repository: 'repo-0', ownedPaths: [] },
    ];
    const values = await computeCanaryValues(makePorts(1, { workOrders }).ports, WINDOW, NOW);
    expect(values).toEqual(['lane-0', 'proj-0', 'r0/step-run-0', 'repo-0', 'task-0', 'wo-0']);
  });

  it('a throwing attempt id getter refuses with attempts-unreadable and never carries the getter value', async () => {
    const attempt = {
      get id(): string {
        throw new Error('getter-secret-value');
      },
      workOrderId: 'wo-0',
    };
    const { ports } = makePorts(1, { attempts: [attempt] });
    let caught: unknown;
    try {
      await computeCanaryValues(ports, WINDOW, NOW);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toBe('attempts-unreadable');
    expect(JSON.stringify([(caught as Error).message, String(caught)])).not.toContain('getter-secret-value');
  });

  it('a throwing journal entry key getter refuses with journal-unreadable and never carries the getter value', async () => {
    const entry = {
      runId: 'run-0',
      recordedAtIso: '2026-10-02T00:00:00.000Z',
      get key(): string {
        throw new Error('key-secret-value');
      },
    };
    for (const selection of [WINDOW, { kind: 'run', runId: 'run-0' } as const]) {
      const journal = {
        listAll: async () => [entry],
        listForRuns: async () => new Map([['run-0', [entry]]]),
      };
      const { ports } = makePorts(1, { journal });
      let caught: unknown;
      try {
        await computeCanaryValues(ports, selection, NOW);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe('journal-unreadable');
      expect(String(caught)).not.toContain('key-secret-value');
    }
  });

  it('an entry whose key getter returns different values on each read is read once and uses the first value', async () => {
    let reads = 0;
    const entry = {
      runId: 'run-0',
      recordedAtIso: '2026-10-02T00:00:00.000Z',
      get key(): string {
        reads += 1;
        return reads === 1 ? 'run-0/r0/first-read' : 'run-0/r0/later-read';
      },
    };
    const { ports } = makePorts(1, { journal: { listAll: async () => [entry] } });
    const values = await computeCanaryValues(ports, WINDOW, NOW);
    expect(reads).toBe(1);
    expect(values).toContain('r0/first-read');
    expect(values).not.toContain('r0/later-read');
  });

  it('a run selection whose run id is absent from the run list refuses with canary-selection-invalid and reads no journal', async () => {
    const { ports, counters } = makePorts(3);
    expect(await refusal(computeCanaryValues(ports, { kind: 'run', runId: 'run-missing' }, NOW))).toBe(
      'canary-selection-invalid',
    );
    expect(counters).toEqual({ grouped: 0, all: 0, perRun: 0 });
  });

  it('a window entry with a missing or unparseable recordedAtIso refuses with journal-unreadable instead of being skipped', async () => {
    for (const recordedAtIso of ['not-a-date', undefined, 5]) {
      const bad = { runId: 'run-0', key: 'run-0/r0/step-x', recordedAtIso };
      const { ports } = makePorts(1, { journal: { listAll: async () => [bad] } });
      expect(await refusal(computeCanaryValues(ports, WINDOW, NOW))).toBe('journal-unreadable');
    }
  });

  it('a timed-out journal read rejects and yields no partial canary set', async () => {
    const abort = Object.assign(new Error('timeout'), { name: 'AbortError' });
    const { ports } = makePorts(1, { journal: { listAll: async () => Promise.reject(abort) } });
    await expect(computeCanaryValues(ports, WINDOW, NOW)).rejects.toBe(abort);
  });

  it('a malformed journal entry refuses with journal-unreadable', async () => {
    for (const bad of [null, { runId: 5, key: 'x', recordedAtIso: NOW }, { runId: 'run-0', key: 7, recordedAtIso: NOW }]) {
      const { ports } = makePorts(1, { journal: { listAll: async () => [bad] } });
      expect(await refusal(computeCanaryValues(ports, WINDOW, NOW))).toBe('journal-unreadable');
    }
  });

  it('unknown selection and non-string run id refuse with canary-selection-invalid', async () => {
    const { ports, counters } = makePorts(2);
    for (const bad of [null, { kind: 'bogus' }, { kind: 'run', runId: 7 }, { kind: 'attempt', attemptId: 'a' }, { kind: 'window', sinceIso: 'nope', untilIso: null }]) {
      expect(await refusal(computeCanaryValues(ports, bad as never, NOW))).toBe('canary-selection-invalid');
    }
    expect(counters).toEqual({ grouped: 0, all: 0, perRun: 0 });
  });
});
