import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LaneRepositoryAdapter, WORKTREE_INSTALL_TIMEOUT_MS, WorktreeRecreateAdapter } from '@fleet/work-execution';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createFleetCliRuntime } from '../composition.js';
import { buildWorktreeRecreate } from './worktree-recreate.js';

const stores = {
  executionJournal: { listJournalEntriesForAttempt: async () => [], appendJournalEntry: async () => undefined },
  attemptRepo: { findAttemptById: async () => null },
} as unknown as Parameters<typeof buildWorktreeRecreate>[0];

describe('buildWorktreeRecreate', () => {
  it('gives only the workspace calls a deadline above the install budget; store calls keep the short default', () => {
    const deps = buildWorktreeRecreate({ ...stores, executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never });
    expect(deps.workspaceCallTimeoutMs).toBeGreaterThan(WORKTREE_INSTALL_TIMEOUT_MS);
    expect(deps.storeCallTimeoutMs).toBeUndefined();
  });
  it('wires the git workspace, the trusted proxy detector and the given stores', () => {
    const deps = buildWorktreeRecreate({ ...stores, executorForRecordedHost: () => ({ ok: false, reason: 'x' }) as never });
    expect(deps.workspace).toBeInstanceOf(WorktreeRecreateAdapter);
    expect(deps.laneRepository).toBeInstanceOf(LaneRepositoryAdapter);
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

describe('composition reaches the use cases', () => {
  it('hands the recreate dependencies to both the resume and the fix-round use case', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-recreate-wiring-'));
    try {
      const runtime = createFleetCliRuntime({ stateDir });
      for (const useCase of [runtime.conductor.resumeLaneRun, runtime.execution.prepareFixAttempt]) {
        const deps = (useCase as unknown as { deps: { worktreeRecreate?: ReturnType<typeof buildWorktreeRecreate> } }).deps;
        expect(deps.worktreeRecreate?.workspace).toBeInstanceOf(WorktreeRecreateAdapter);
        expect(deps.worktreeRecreate?.workspaceCallTimeoutMs).toBeGreaterThan(WORKTREE_INSTALL_TIMEOUT_MS);
        expect(deps.worktreeRecreate?.storeCallTimeoutMs).toBeUndefined();
        expect(deps.worktreeRecreate?.profileRead).toBeDefined();
        expect(deps.worktreeRecreate?.workOrderRepo).toBeDefined();
      }
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
