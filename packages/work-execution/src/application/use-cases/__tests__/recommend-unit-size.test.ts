import { describe, expect, it } from 'vitest';

import type { AttemptRecord, WorkOrderRecord } from '../../../domain/execution-records.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { RecommendUnitSizeUseCase } from '../RecommendUnitSizeUseCase.use-case.js';

const SEATS = [{ model: 'route-a/model-a', contextTokens: 200_000 }, { model: 'route-b/model-a' }, { model: 'model-b' }];

/** Twenty finished runs of two files, half merged, plus one still running and one with no recorded model. */
function useCase(): RecommendUnitSizeUseCase {
  const ids = Array.from({ length: 22 }, (_unused, index) => `run-${String(index).padStart(26, '0')}`);
  const stateOf = (index: number): string => (index === 20 ? 'running' : index % 2 === 0 ? 'merged' : 'stopped');
  return new RecommendUnitSizeUseCase({
    runRepo: { list: async () => ids.map((runId, i) => ({ runId, workOrderId: `wo-${i}`, tier: 2, attemptIds: [`attempt-${i}`] }) as unknown as LaneRunRecord) },
    runJournal: {
      listForRun: async (runId) => [{ kind: 'conduct', runId, state: stateOf(Number(runId.slice(4))) } as unknown as LaneRunJournalEntryRecord],
    },
    attemptRepo: {
      listAllAttempts: async () =>
        ids.map((_id, i) => ({ id: `attempt-${i}`, seatSelection: i === 21 ? null : { model: 'route-a/model-a' } }) as unknown as AttemptRecord),
    },
    workOrderRepo: {
      listWorkOrdersByProject: async () => ids.map((_id, i) => ({ id: `wo-${i}`, ownedPaths: ['a.ts', 'b.ts'] }) as unknown as WorkOrderRecord),
    },
    unitSize: { tier2: { maxOwnedFiles: 3 } },
    seats: SEATS,
  });
}

describe('RecommendUnitSizeUseCase', () => {
  it('answers the budget, the warnings and one recommendation per implementer model', async () => {
    expect(await useCase().recommendUnitSize({ tier: 2, ownedFiles: 4 })).toMatchObject({
      outcome: 'sized',
      budget: { maxOwnedFiles: 3, from: { maxOwnedFiles: 'installation' } },
      warnings: [expect.stringContaining('4 owned files, over the budget of 3')],
      recommendations: [
        { model: 'route-a/model-a', maxOwnedFiles: 2, basis: 'measured', runs: 20, why: expect.stringContaining('50% merged') },
        { model: 'model-b', maxOwnedFiles: 3, basis: 'budget', runs: 0 },
      ],
    });
  });

  it('takes the brief line over the installation and answers for one named model', async () => {
    const result = await useCase().recommendUnitSize({
      tier: 2, ownedFiles: 8, model: 'model-c', briefMarkdown: 'Size-budget: files=8 because one rename\n## Goal\n',
    });
    expect(result).toMatchObject({ budget: { maxOwnedFiles: 8, reason: 'one rename' }, warnings: [], recommendations: [{ model: 'model-c' }] });
  });

  it('refuses only a budget line it cannot read', async () => {
    expect(await useCase().recommendUnitSize({ tier: 2, briefMarkdown: 'Size-budget: files=8\n' })).toMatchObject({ outcome: 'refused' });
  });
});
