import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { WORKTREE_INSTALL_TIMEOUT_MS, WorktreeRecreateWorkspace } from '@fleet/work-execution';
import { buildWorktreeRecreate } from './worktree-recreate.js';

const stores = {
  executionJournal: { listJournalEntriesForAttempt: async () => [], appendJournalEntry: async () => undefined },
  attemptRepo: { findAttemptById: async () => null },
} as unknown as Parameters<typeof buildWorktreeRecreate>[0];

describe('buildWorktreeRecreate', () => {
  it('sets the per-call deadline above the install budget so a slow install is never a timeout', () => {
    const deps = buildWorktreeRecreate({ ...stores, executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never });
    expect(deps.storeCallTimeoutMs).toBeGreaterThan(WORKTREE_INSTALL_TIMEOUT_MS);
  });
  it('wires the git workspace, the trusted proxy detector and the given stores', () => {
    const deps = buildWorktreeRecreate({ ...stores, executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never });
    expect(deps.workspace).toBeInstanceOf(WorktreeRecreateWorkspace);
    expect(deps.isProxy).toBe(types.isProxy);
    expect(deps.executionJournal).toBe(stores.executionJournal);
    expect(deps.attemptRepo).toBe(stores.attemptRepo);
  });
  it('omits the optional stores when they are not given, leaving the use case to refuse not-configured', () => {
    const deps = buildWorktreeRecreate({ ...stores, executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never });
    expect(deps.workOrderRepo).toBeUndefined();
    expect(deps.profileRead).toBeUndefined();
  });
});
