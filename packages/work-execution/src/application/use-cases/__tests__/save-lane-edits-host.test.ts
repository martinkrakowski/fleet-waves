import { describe, expect, it } from 'vitest';

import { CutoverJournalAdapter } from '../../../infrastructure/adapters/CutoverJournalAdapter.adapter.js';
import type { WorktreeRunRef, WorktreeRunState } from '../../ports/out/ExecutionRunnerPort.out-port.js';
import { SaveLaneEditsUseCase } from '../SaveLaneEditsUseCase.use-case.js';

const HOST = {
  kind: 'opencode', remotePort: 46000, host: null, hostName: 'lanehost', agent: null, model: null, variant: null,
};

async function save(recordedHost: typeof HOST | null, answer: WorktreeRunState) {
  const refs: WorktreeRunRef[] = [];
  let saves = 0;
  const useCase = new SaveLaneEditsUseCase({
    diffCheck: { checkLaneDiff: async () => ({ outcome: 'clean' }) },
    runner: {
      inspectWorktreeRun: async (ref) => {
        refs.push(ref);
        return answer;
      },
    },
    laneSave: {
      proveLaneRepository: async () => { throw new Error('not expected'); },
      saveLaneEdits: async () => {
        saves += 1;
        return { outcome: 'refused', reason: 'nothing-to-save' } as never;
      },
    },
    journal: new CutoverJournalAdapter(),
    laneRecord: null,
    mintEntryId: () => '01HZ0000000000000000000001',
  });
  const result = await useCase.execute({
    planDigest: 'abcdef0123456789abcdef',
    laneId: 'lane-1',
    attemptId: 'attempt-1',
    worktreePath: '/srv/lanes/worktrees/lane-1',
    clonePath: '/srv/lanes/clone',
    recordedHost,
    baseCommit: 'c'.repeat(40),
    allowedPathPrefixes: ['packages/'],
    nowIso: '2026-11-06T10:00:00Z',
  });
  return { result, refs, saves };
}

describe('SaveLaneEditsUseCase recorded host', () => {
  it('asks about the worktree on the recorded host', async () => {
    const { refs } = await save(HOST, { state: 'idle' });
    expect(refs).toEqual([{ attemptId: 'attempt-1', worktreePath: '/srv/lanes/worktrees/lane-1', runner: HOST }]);
  });

  it('leaves the host out when none is recorded', async () => {
    const { refs } = await save(null, { state: 'idle' });
    expect(refs).toStrictEqual([{ attemptId: 'attempt-1', worktreePath: '/srv/lanes/worktrees/lane-1' }]);
  });

  it('an unknown answer still refuses the save', async () => {
    const { result, saves } = await save(HOST, { state: 'unknown', reason: 'no answer' });
    expect(result).toEqual({ outcome: 'refused', reason: 'worktree-state-unknown', detail: null });
    expect(saves).toBe(0);
  });
});
