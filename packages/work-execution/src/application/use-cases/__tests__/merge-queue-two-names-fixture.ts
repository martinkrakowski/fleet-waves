// A stored merge queue file that holds one pull request under both names of the
// repository, read back through the real adapter.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import {
  MergeQueueRepositoryAdapter,
  mergeQueueRepositoryDigest,
} from '../../../infrastructure/adapters/MergeQueueRepositoryAdapter.adapter.js';

export const CURRENT_NAME = { owner: 'martinkrakowski', repo: 'fleet-waves' };
const EARLIER_NAME = { owner: 'martinkrakowski', repo: 'fleet-v2' };
const HEAD = '0123456789abcdef0123456789abcdef01234567';
const AT = '2026-11-01T10:00:00.000Z';

function storedEntry(index: number, repository: typeof CURRENT_NAME, pullRequest: number, state: string) {
  const merged = state === 'merged';
  return {
    version: 1, entryId: `01JB${String(index).padStart(22, '0')}`, repository,
    repoDigest: mergeQueueRepositoryDigest(repository), pullRequest, headOid: HEAD, state,
    reason: state === 'dropped' ? 'operator-dropped' : null, attempt: 0, notBeforeIso: null, enqueuedAtIso: AT,
    enqueuedBy: 'cli', supersedes: null, runId: null, attemptId: null, workOrderId: null, tier: 2,
    verifiedHeadOid: null, verifiedBy: null, policyRevision: null, premergeReceiptHeadOid: null, veto: null,
    mergeCommitOid: merged ? HEAD : null, mergedAtIso: merged ? AT : null, revision: 1,
  };
}

/** The entries listed under the current name: merged there, and in `earlierState` under the earlier name. */
export async function listedUnderCurrentName(
  pullRequest: number,
  earlierState: 'queued' | 'dropped',
): Promise<readonly MergeQueueEntryRecord[]> {
  const stateDir = await mkdtemp(join(tmpdir(), 'fleet-merge-queue-two-names-'));
  try {
    const entries = [
      storedEntry(1, CURRENT_NAME, pullRequest, 'merged'),
      storedEntry(2, EARLIER_NAME, pullRequest, earlierState),
    ];
    await writeFile(join(stateDir, 'merge-queue.json'), JSON.stringify(entries));
    return await new MergeQueueRepositoryAdapter({ stateDir }).listMergeEntries({
      repository: CURRENT_NAME,
      deadlineIso: new Date(Date.now() + 60_000).toISOString(),
    });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}
