// `buildWorktreeRelease` with no lane archive: the release still gets the means to put saved edits back.
// Fakes only, and a dry run: no command, worktree or state directory is touched.
import { describe, expect, it } from 'vitest';
import { laneRunConductEntry } from '@fleet/work-execution';

import { buildWorktreeRelease } from '../composition/worktree-release.js';

const RUN = 'run-01JB000000000000000000000A';
const HEAD = 'a'.repeat(40);
const WORKTREE = '/srv/fleet/worktrees/example';
const PARKED_AT = '2026-12-11T10:00:00.000Z';

const run = {
  version: 1, runId: RUN, workOrderId: 'wo-1', tier: 2, seatPlanRef: 'c'.repeat(64), cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0, attemptIds: ['attempt-1'], prNumber: null, parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'gating', questionId: null },
  parkCount: 1, lease: null, revision: 1, runPolicyRevision: 'policy-1',
};
const attempt = {
  id: 'attempt-1', workOrderId: 'wo-1', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: WORKTREE, baseCommit: HEAD,
  state: 'ended', outcome: null, briefDigest: 'b'.repeat(64), briefPackagePath: '.lane/brief', sessionId: null, completionReceipt: null,
  artifacts: null, runner: { kind: 'opencode', remotePort: 4166, host: 'lane-host', hostName: 'lane-host', agent: null, model: null, variant: null },
  createdAtIso: PARKED_AT, updatedAtIso: PARKED_AT,
};

describe('the parked-worktree release without a lane archive', () => {
  it('a release wired without an archive can put saved edits back and work on a lane repository', async () => {
    const useCase = buildWorktreeRelease({
      runRepo: { list: async () => [run], get: async () => run },
      runJournal: { listForRun: async () => [laneRunConductEntry('01JB0000000000000000000002', RUN, 'parked', PARKED_AT)] },
      attemptRepo: { listAttemptsByWorkOrder: async () => [attempt] },
      workOrderRepo: { findWorkOrderById: async () => ({ id: 'wo-1', projectId: 'project-a' }) },
      executionJournal: { listActiveReservations: async () => [], listJournalEntriesForAttempt: async () => [] },
      profileRead: { readProjectProfile: async () => ({ clones: { 'lane-host': { path: '/srv/fleet/clone', worktreeRoot: '/srv/fleet/worktrees' } } }) },
      workspace: {
        inspectWorktreeForRemoval: async () => ({
          outcome: 'inspected',
          facts: {
            head: HEAD, branch: `fleet/${RUN}`, locked: false, inProgressOperations: [], lastActivity: { iso: PARKED_AT, unknown: false },
            status: { tracked: 2, untracked: 0, unmerged: 0 },
          },
        }),
        removeWorktree: async () => ({ outcome: 'refused' }),
        archiveWorktreeHead: async () => ({ outcome: 'published' }),
        preserveWorktreeEdits: async () => ({ outcome: 'preserved' }),
        verifySavedPatch: async () => true,
        verifySavedPatchExact: async () => true,
        resetWorktreeToHead: async () => ({ outcome: 'reset' }),
      },
      laneArchive: null,
      executorForRecordedHost: () => ({ ok: false }),
    } as never);

    const result = await useCase.releaseParkedWorktrees({ dryRun: true, nowIso: '2026-12-11T12:00:00.000Z' });

    expect(result).toMatchObject({ outcome: 'completed', refused: [], skipped: [{ runId: RUN, reason: 'dry-run' }] });
    const { savedEdits } = (useCase as unknown as { deps: { savedEdits?: Record<string, unknown> } }).deps;
    expect(typeof savedEdits?.['applySavedPatch']).toBe('function');
    expect(typeof savedEdits?.['revertSavedPatch']).toBe('function');
    const { laneRepository } = (useCase as unknown as { deps: { laneRepository?: Record<string, unknown> } }).deps;
    expect(typeof laneRepository?.['secureLaneWork']).toBe('function');
    expect(typeof laneRepository?.['releaseLaneBase']).toBe('function');
  });
});
