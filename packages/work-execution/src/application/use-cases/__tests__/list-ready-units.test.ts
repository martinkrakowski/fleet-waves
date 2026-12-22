import { describe, expect, it } from 'vitest';

import { parseReadyUnitNotes } from '../../../domain/ready-units.js';
import { ListReadyUnitsUseCase, type ListReadyUnitsDependencies } from '../ListReadyUnitsUseCase.use-case.js';

const SINCE = '2026-12-14T00:00:00.000Z';
const REQUEST = { briefsDirectory: '/briefs', checkout: '/repo', ref: 'origin/main', projectId: 'fleet-v2', mergedSinceIso: SINCE };
const notes = (owned: string) =>
  parseReadyUnitNotes(`TIER: 1\nOWNED: ${owned}\nALLOWED: x\nGATE: x\nVERIFY: x\nDEPENDS: none`);
const workOrder = (id: string, laneId: string, state: string, ownedPaths: string[]) => ({ id, laneId, state, ownedPaths });

function useCase(over: { source?: object; forge?: object; orders?: object[]; attempts?: object[] } = {}) {
  const deps = {
    source: {
      readBriefs: async () => ({
        outcome: 'read',
        briefs: ['AB1', 'CD2'].map((unitId) => ({ unitId, notes: notes(`${unitId}.ts`), holdFile: null, lint: 'clean' })),
      }),
      readMain: async () => ({ outcome: 'read', commit: 'a'.repeat(40), subjects: [], paths: new Set() }),
      ...over.source,
    },
    workOrderRepo: { listWorkOrdersByProject: async () => over.orders ?? [] },
    attemptRepo: { listAllAttempts: async () => over.attempts ?? [] },
    forgeRead: {
      listMergedPullRequestsSince: async () => ({ outcome: 'listed', pullRequests: [] }),
      listOpenPullRequestHeads: async () => ({ outcome: 'listed', pullRequests: [{ number: 5, headRef: 'x', baseRef: 'main' }] }),
      readPullRequestChangedFiles: async () => ({ outcome: 'found', files: [] }),
      ...over.forge,
    },
  };
  return new ListReadyUnitsUseCase(deps as unknown as ListReadyUnitsDependencies);
}

async function reasons(over: Parameters<typeof useCase>[0], request = {}) {
  const result = await useCase(over).listReadyUnits({ ...REQUEST, ...request });
  if (result.outcome !== 'listed') {
    return result;
  }
  return { unread: result.unread, units: result.units.map(({ unitId, reason }) => `${unitId} ${reason}`).sort() };
}

describe('ListReadyUnitsUseCase', () => {
  it('lists every unit with the commit and the window it was judged against', async () => {
    expect(await useCase().listReadyUnits(REQUEST)).toMatchObject({
      outcome: 'listed', mainCommit: 'a'.repeat(40), mergedSinceIso: SINCE, unread: [], counts: { ready: 2 },
    });
  });

  it('counts only a pull request merged into main as merged', async () => {
    const pull = (number: number, headRef: string, baseRefName: string) => ({ number, headRef, baseRefName });
    const forge = {
      listMergedPullRequestsSince: async () => ({
        outcome: 'listed',
        pullRequests: [pull(7, 'helper/ab1', 'main'), pull(8, 'helper/cd2', 'chain/x')],
      }),
    };
    expect(await reasons({ forge })).toEqual({ unread: [], units: ['AB1 merged', 'CD2 ready'] });
  });

  it('adds up what the attempts of all orders of a unit cost', async () => {
    const orders = [workOrder('wo-1', 'lane-ab1', 'stopped', []), workOrder('wo-2', 'lane-ab1', 'stopped', [])];
    const attempts = [
      { workOrderId: 'wo-1', usage: { costUsd: 1.5 } },
      { workOrderId: 'wo-2', usage: { costUsd: 0.5 } },
      { workOrderId: 'wo-2', usage: null },
      { workOrderId: 'wo-other-project', usage: { costUsd: 9 } },
    ];
    const result = await useCase({ orders, attempts }).listReadyUnits({ ...REQUEST, unitBudgetUsd: 2 });
    expect(result.outcome === 'listed' && result.units.find(({ unitId }) => unitId === 'AB1')).toMatchObject({
      reason: 'over-budget', spentUsd: 2, unmeasuredAttempts: 1,
    });
  });

  it.each([
    ['no usage', null],
    ['a usage without a cost', { costUsd: null }],
  ])('does not call a unit ready within a budget when an attempt has %s', async (_name, usage) => {
    const orders = [workOrder('wo-1', 'lane-ab1', 'stopped', [])];
    const attempts = [{ workOrderId: 'wo-1', usage: { costUsd: 1 } }, { workOrderId: 'wo-1', usage }];
    expect(await reasons({ orders, attempts }, { unitBudgetUsd: 2 })).toEqual({ unread: [], units: ['AB1 unknown', 'CD2 ready'] });
  });

  it.each([
    ['listMergedPullRequestsSince', { outcome: 'unavailable', reason: 'partial-pull-requests' }, 'merged pull requests: partial-pull-requests'],
    ['listOpenPullRequestHeads', { outcome: 'unavailable', reason: 'timed-out' }, 'open pull requests: timed-out'],
    ['readPullRequestChangedFiles', { outcome: 'unknown', reason: 'files-too-large' }, 'files of #5: files-too-large'],
  ])('calls no unit ready when %s fails, and names what was not read', async (method, answer, unread) => {
    expect(await reasons({ forge: { [method]: async () => answer } })).toEqual({
      unread: [unread], units: ['AB1 unknown', 'CD2 unknown'],
    });
  });

  it.each([
    [{ readBriefs: async () => ({ outcome: 'unreadable', source: 'briefs' }) }, 'briefs-unreadable'],
    [{ readBriefs: async () => ({ outcome: 'unreadable', source: 'lint' }) }, 'lint-unreadable'],
    [{ readMain: async () => ({ outcome: 'unreadable' }) }, 'main-unreadable'],
  ])('refuses when a source cannot be read', async (source, reason) => {
    expect(await reasons({ source })).toEqual({ outcome: 'refused', reason });
  });
});
