// `conductor status --parked-holds` and the pass line's `parkedHolds`: what is named, and what stays unknown.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConductorPolicy, type FleetInstallation } from '@fleet/installation';
import { describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import type { ConductorDriver } from '../conductor-wiring.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import { parkedHoldsField } from '../conductor-parked-holds.js';
import type { CliIo } from '../index.js';

const NOW = '2026-01-01T12:00:00.000Z';
const RUN = `run-${'1'.padStart(26, '0')}`;
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MAIN = 'c'.repeat(40);
const options = { now: () => NOW } as ConductorCliOptions;

interface Setup {
  readonly held?: unknown;
  readonly dependent?: boolean;
  readonly artifacts?: unknown;
  readonly contains?: unknown;
  readonly base?: unknown;
}

function setup(over: Setup = {}) {
  const order = (id: string, prerequisiteWorkOrderIds: string[] = []) => ({
    id, state: 'approved', repository: 'https://github.com/o/r.git', baseBranch: 'main', baseCommit: BASE,
    ownedPaths: ['src/a.ts'], prerequisiteWorkOrderIds, createdAtIso: '2026-01-01T11:00:00.000Z',
  });
  const waiting = { stage: 'held', workOrderId: 'wo-b', blockerKind: 'active-work-order', blockerId: 'wo-a', heldAtIso: '2026-01-01T11:30:00.000Z', request: { ownedPaths: ['src/a.ts'] } };
  const containsCommit = vi.fn(async () => over.contains ?? { outcome: 'answered', contains: true });
  const listForRuns = vi.fn(async (ids: readonly string[]) => new Map(ids.map((runId) => [runId, [
    { version: 1, entryId: 'e1', runId, kind: 'conduct', key: null, state: 'parked', recordedAtIso: '2026-01-01T10:00:00.000Z' },
  ]])));
  const runtime = {
    execution: {
      workOrderRepository: { listWorkOrdersByProject: async () => [order('wo-a'), ...(over.dependent ? [order('wo-c', ['wo-a'])] : [])] },
      heldWorkOrderRepository: { listHeldWorkOrders: async () => over.held ?? { outcome: 'ok', records: [waiting] } },
      executionJournal: { listActiveReservations: async () => [] },
      attemptRepository: { findAttemptById: async () => ({ artifacts: over.artifacts ?? { headCommit: HEAD, commitsSinceBase: [HEAD] } }) },
      forgeRead: {
        readBaseBranchCiState: async () => over.base ?? { outcome: 'found', baseBranch: 'main', headSha: MAIN },
        containsCommit,
      },
    },
    conductor: {
      laneRunRepository: { list: async () => [{ runId: RUN, workOrderId: 'wo-a', attemptIds: ['attempt-0', 'attempt-1'], parked: { reason: 'gate-unrelated' } }] },
      laneRunJournal: { listForRuns },
    },
  } as unknown as FleetCliRuntime;
  return { runtime, containsCommit, listForRuns };
}

async function status(runtime: FleetCliRuntime, extra: readonly string[] = []) {
  const out: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: () => undefined };
  const code = await conductorCommand(['status', '--parked-holds', ...extra], io, runtime, options);
  return { code, document: out.length === 0 ? null : JSON.parse(out.join('')) };
}

const ROW = {
  runId: RUN, workOrderId: 'wo-a', state: 'parked', parkedMinutes: 120, laneSlot: 'none',
  waiting: [{ workOrderId: 'wo-b', waitsFor: 'files', files: ['src/a.ts'], waitedMinutes: 30 }],
  closeCommand: `fleet-v2 conductor stop ${RUN}`,
};

describe('conductor status --parked-holds', () => {
  it('names the run, what waits, the close command and that its own head has landed', async () => {
    const { runtime, containsCommit } = setup();
    expect(await status(runtime)).toEqual({ code: 0, document: { outcome: 'listed', parkedHolds: [{ ...ROW, landed: 'yes' }] } });
    expect(containsCommit).toHaveBeenCalledWith({ ancestorSha: HEAD, descendantSha: MAIN, repository: { owner: 'o', repo: 'r' } });
  });

  it('gives the close-as-merged command when an order waits for the merge', async () => {
    const { document } = await status(setup({ dependent: true }).runtime);
    expect(document.parkedHolds[0].closeAsMergedCommand).toBe(
      'fleet-v2 conductor close-work-order --work-order-id wo-a --pr <n> --merge-sha <sha> --yes',
    );
  });

  it.each([
    ['no', 'the head is not on the base', { contains: { outcome: 'answered', contains: false } }],
    ['unknown', 'the compare is unavailable', { contains: { outcome: 'unavailable', reason: 'x' } }],
    ['unknown', 'the base head is unavailable', { base: { outcome: 'unavailable', reason: 'x' } }],
    ['unknown', 'another base branch answers', { base: { outcome: 'found', baseBranch: 'other', headSha: MAIN } }],
    ['unknown', 'the head is the base commit', { artifacts: { headCommit: BASE, commitsSinceBase: [BASE] } }],
    ['unknown', 'the run made no commit', { artifacts: { headCommit: HEAD, commitsSinceBase: [] } }],
  ])('says landed %s when %s', async (landed, _name, over) => {
    expect((await status(setup(over).runtime)).document.parkedHolds[0].landed).toBe(landed);
  });

  it('exits 1 with unknown on an unreadable store, and 2 with another argument', async () => {
    const unreadable = await status(setup({ held: { outcome: 'unreadable' } }).runtime);
    expect(unreadable).toEqual({ code: 1, document: { outcome: 'unknown', reason: 'store-unreadable' } });
    expect((await status(setup().runtime, ['--live'])).code).toBe(2);
  });
});

describe('the pass line', () => {
  it('carries the field after a completed live pass', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'fleet-v2-parked-holds-'));
    const installation: FleetInstallation = {
      schemaVersion: 2, hosts: { local: { transport: 'local', worktreeRoot: '/tmp/fleet-parked-holds', roles: ['orchestrator'] } },
      forge: { mode: 'none' }, policy: { conductor: { enabled: true } },
    };
    const real = createFleetCliRuntime({ stateDir, installation });
    const { runtime: fake } = setup();
    const { workOrderRepository, heldWorkOrderRepository } = fake.execution;
    const { laneRunRepository, laneRunJournal } = fake.conductor;
    const runtime = {
      ...real,
      execution: { ...real.execution, workOrderRepository, heldWorkOrderRepository },
      conductor: { ...real.conductor, laneRunRepository, laneRunJournal },
    } as FleetCliRuntime;
    const driver: ConductorDriver = {
      pass: {
        runPass: async () => ({ outcome: 'completed', halted: false, progressed: false, runs: [], attention: [] }),
        releaseLeases: async () => ({ released: 0, releaseFailed: false }),
      },
      start: null,
      policy: resolveConductorPolicy({ conductor: { enabled: true } }),
      runPolicyRevision: 'policy:conductor@0123456789ab',
    };
    const out: string[] = [];
    const io: CliIo = { stdout: (text) => void out.push(text), stderr: () => undefined };
    await conductorCommand(['run', '--live', '--once'], io, runtime, { ...options, stateDir, buildDriver: () => driver });
    const line = out.map((text) => JSON.parse(text)).find((document) => document.pass === 1);
    expect(line).toMatchObject({ outcome: 'completed', parkedHolds: [ROW] });
  });

  it('names the same runs without asking the forge', async () => {
    const { runtime, containsCommit } = setup();
    expect(await parkedHoldsField(runtime, NOW)).toEqual({ parkedHolds: [ROW] });
    expect(containsCommit).not.toHaveBeenCalled();
  });

  it('has no field and reads no journal when nothing waits', async () => {
    const { runtime, listForRuns } = setup({ held: { outcome: 'ok', records: [] } });
    expect(await parkedHoldsField(runtime, NOW)).toEqual({});
    expect(listForRuns).not.toHaveBeenCalled();
  });

  it('is unknown, never empty, on an unreadable or a throwing store', async () => {
    expect(await parkedHoldsField(setup({ held: { outcome: 'unreadable' } }).runtime, NOW)).toEqual({ parkedHolds: 'unknown' });
    const { runtime, listForRuns } = setup();
    listForRuns.mockRejectedValueOnce(new Error('locked'));
    expect(await parkedHoldsField(runtime, NOW)).toEqual({ parkedHolds: 'unknown' });
  });
});
