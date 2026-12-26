// The waiting start step: its factory, and its wiring in the live conductor driver only.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';

import { WaitingStartPassAdapter, WaitingStartStoreAdapter } from '@fleet/work-execution';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { buildDryRunConductorDriver, buildLiveConductorDriver } from '../conductor-wiring.js';
import { createWaitingStartStep } from '../conductor-waiting-starts.js';
import { storesForScratch } from '../conductor.js';

const built = vi.hoisted(() => ({ count: 0 }));

vi.mock('@fleet/work-execution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fleet/work-execution')>();
  class Counted extends actual.PromoteWaitingStartsUseCase {
    constructor(...args: ConstructorParameters<typeof actual.PromoteWaitingStartsUseCase>) {
      super(...args);
      built.count += 1;
    }
  }
  return { ...actual, PromoteWaitingStartsUseCase: Counted };
});

type Dependencies = Parameters<typeof createWaitingStartStep>[0];

const NOW = '2026-12-01T10:00:00.000Z';
const RUN = 'run-01JB000000000000000000000A';
const mayStart = async () => true;

let stateDir: string;

beforeEach(() => {
  built.count = 0;
  stateDir = mkdtempSync(join(tmpdir(), 'waiting-wiring-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(stateDir, { recursive: true, force: true });
});

/** A waiting record; `dropped` leaves an unsettled start behind, so the step tries to release it. */
async function seed(condition: 'waiting' | 'dropped'): Promise<void> {
  const store = new WaitingStartStoreAdapter({ stateDir });
  const payload = JSON.stringify({ workOrderId: 'wo-a', projectId: 'project-1' });
  await store.release(
    {
      workOrderId: 'wo-a',
      projectId: 'project-1',
      tier: 1,
      runId: RUN,
      attemptId: 'attempt-01JB000000000000000000000A',
      holdCode: null,
      releasedAtIso: NOW,
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
      status: 'waiting',
      lastCode: null,
      lastCheckedAtIso: null,
      startCalledAtIso: null,
      settledAtIso: null,
      noticedAtIso: null,
    },
    payload,
  );
  if (condition === 'waiting') return;
  await store.markStartCalled('wo-a', RUN, NOW);
  await store.drop('wo-a', RUN, 'order-terminal', NOW);
}

function harness(overrides: Partial<Dependencies> = {}) {
  const listRuns = vi.fn(async () => []);
  const recordAttentionItem = vi.fn(async (_body: unknown, _actor: string): Promise<unknown> => ({ outcome: 'raised' }));
  const step = createWaitingStartStep({
    stateDir,
    enabled: false,
    maxPerPass: 3,
    runs: { list: listRuns },
    start: {
      startLaneRun: async () => {
        throw new Error('no start in this test');
      },
      abandonStart: async () => ({ outcome: 'abandoned', capacity: 'held', attemptCancelled: true }),
    },
    workOrders: { listWorkOrdersByProject: async () => [] },
    openPrOverlap: async () => 'unknown',
    runPolicyRevision: 'run-policy-1',
    isProxy: types.isProxy,
    recordAttentionItem,
    attentionProjectId: async () => 'project-platform',
    ...overrides,
  });
  return { step, listRuns, recordAttentionItem };
}

interface PassInternals {
  readonly deps: { readonly startWaitingUnits?: (nowIso: string, may: () => Promise<boolean>) => Promise<unknown> };
}

const wiredStep = (driver: { readonly pass: unknown }) => (driver.pass as PassInternals).deps.startWaitingUnits;

const runtimeFor = () =>
  createFleetCliRuntime({
    stateDir,
    runSubprocess: () => {
      throw new Error('the conductor must never dispatch a subprocess');
    },
    env: {},
  });

describe('the waiting start step', () => {
  it('reads only the store once when nothing waits', async () => {
    const list = vi.spyOn(WaitingStartStoreAdapter.prototype, 'list');
    const lock = vi.spyOn(WaitingStartPassAdapter.prototype, 'withStartLock');
    const save = vi.spyOn(WaitingStartPassAdapter.prototype, 'saveReport');
    const read = vi.spyOn(WaitingStartPassAdapter.prototype, 'readReport');
    const { step, listRuns, recordAttentionItem } = harness({ enabled: true });

    await step(NOW, mayStart);

    expect(list).toHaveBeenCalledTimes(1);
    expect(listRuns).not.toHaveBeenCalled();
    for (const unused of [lock, save, read, recordAttentionItem]) expect(unused).not.toHaveBeenCalled();
  });

  it('builds the waiting start use case once for every pass', async () => {
    await seed('waiting');
    const { step, listRuns } = harness();

    await step(NOW, mayStart);
    await step(NOW, mayStart);

    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(built.count).toBe(1);
  });

  it('raises one attention item for a reason that stays', async () => {
    await seed('dropped');
    const { step, recordAttentionItem } = harness();
    // The last pass stopped at another code, so the first call here has nothing that stayed.
    await new WaitingStartPassAdapter({ stateDir }).saveReport({
      atIso: NOW,
      outcome: 'ran',
      reason: null,
      entries: [{ workOrderId: 'wo-a', code: 'start-lock-busy' }],
    });

    await step(NOW, mayStart);
    expect(recordAttentionItem).not.toHaveBeenCalled();
    await step(NOW, mayStart);

    expect(recordAttentionItem.mock.calls).toEqual([
      [
        {
          projectId: 'project-1',
          kind: 'waiting-start-stuck',
          subject: { kind: 'work-order', ref: 'wo-a' },
          workOrderId: 'wo-a',
          summary: 'The waiting start has stayed at abandon-capacity-held across passes.',
        },
        'fleet-v2-conductor',
      ],
    ]);
    recordAttentionItem.mockRejectedValueOnce(new Error('refused'));
    await expect(step(NOW, mayStart)).resolves.toBeUndefined();
  });

  it('surfaces the returned report when it could not be saved', async () => {
    await seed('waiting');
    const save = vi.spyOn(WaitingStartPassAdapter.prototype, 'saveReport');
    const { step, recordAttentionItem } = harness();

    await step(NOW, mayStart);
    expect(recordAttentionItem).not.toHaveBeenCalled();

    save.mockResolvedValueOnce({ outcome: 'unavailable' });
    await step(NOW, mayStart);
    save.mockRejectedValueOnce(new Error('disk'));
    await step(NOW, mayStart);

    const body = {
      projectId: 'project-platform',
      kind: 'waiting-start-report-unsaved',
      subject: { kind: 'project', ref: 'project-platform' },
      workOrderId: null,
      summary: `The waiting start report of ${NOW} could not be saved. Codes: disabled`,
    };
    expect(recordAttentionItem.mock.calls).toEqual([
      [body, 'fleet-v2-conductor'],
      [body, 'fleet-v2-conductor'],
    ]);
  });

  it('wires the step disabled in the live driver and not at all in the dry run', async () => {
    await seed('waiting');
    const live = buildLiveConductorDriver(runtimeFor(), { maxActiveRuns: 1, stateDir });

    await wiredStep(live)!(NOW, mayStart);

    const report = await new WaitingStartPassAdapter({ stateDir }).readReport();
    expect(report).toMatchObject({ outcome: 'ok', report: { entries: [{ workOrderId: 'wo-a', code: 'disabled' }] } });
    const dryRun = buildDryRunConductorDriver(storesForScratch(null), { maxActiveRuns: 1, nowIso: () => NOW });
    expect(wiredStep(dryRun)).toBeUndefined();
  });

  it('builds the live driver without the step when there is no state directory', () => {
    expect(wiredStep(buildLiveConductorDriver(runtimeFor(), { maxActiveRuns: 1, stateDir }))).toBeTypeOf('function');
    for (const options of [{ maxActiveRuns: 1 }, { maxActiveRuns: 1, stateDir: ' ' }]) {
      expect(wiredStep(buildLiveConductorDriver(runtimeFor(), options))).toBeUndefined();
    }
  });
});
