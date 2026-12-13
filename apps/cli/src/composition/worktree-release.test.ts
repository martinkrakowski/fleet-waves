import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ReleaseParkedWorktreesUseCase } from '@fleet/work-execution';
import { createFleetCliRuntime } from '../composition.js';
import { WORKTREE_RELEASE_CALL_TIMEOUT_MS } from './worktree-release.js';

describe('composition builds the parked-worktree release', () => {
  it('exposes the use case on the conductor runtime with the remote adapter, the 150 s call deadline and no driver wiring', async () => {
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-cli-release-wiring-'));
    try {
      const runtime = createFleetCliRuntime({ stateDir });
      const useCase = runtime.conductor.releaseParkedWorktrees;
      expect(useCase).toBeInstanceOf(ReleaseParkedWorktreesUseCase);
      const deps = (useCase as unknown as { deps: Record<string, unknown> }).deps;
      expect(typeof (deps['remote'] as { pushBranch?: unknown }).pushBranch).toBe('function');
      expect(typeof (deps['remote'] as { readRemoteBranchHead?: unknown }).readRemoteBranchHead).toBe('function');
      expect(typeof (deps['workspace'] as { verifySavedPatchExact?: unknown }).verifySavedPatchExact).toBe('function');
      expect(deps['storeCallTimeoutMs']).toBe(WORKTREE_RELEASE_CALL_TIMEOUT_MS);
      expect(WORKTREE_RELEASE_CALL_TIMEOUT_MS).toBeGreaterThan(120_000);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
