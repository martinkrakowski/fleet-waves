import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LaneArchiveAdapter, ReleaseParkedWorktreesUseCase } from '@fleet/work-execution';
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

  it('wires the lane archive into the release, the reap and the size read only when the policy names its folder', async () => {
    const wired = (archive: Record<string, unknown> | undefined) => {
      const installation = {
        schemaVersion: 2,
        hosts: {
          one: { transport: 'local', worktreeRoot: '/srv/trees', roles: ['lane-runner'], runner: { kind: 'opencode', port: 4166 } },
          sealed: { transport: 'local', worktreeRoot: '/srv/sealed', roles: ['lane-runner'], runner: { kind: 'agy' } },
        },
        tools: [], seats: [],
        policy: { conductor: { enabled: true, reaper: { enabled: true, ...(archive === undefined ? {} : { archive }) } } },
      };
      const { conductor } = createFleetCliRuntime({ installation } as never);
      const depsOf = (useCase: unknown) => (useCase as { deps: Record<string, unknown> }).deps;
      return { release: depsOf(conductor.releaseParkedWorktrees), reap: depsOf(conductor.reapLaneWorktrees), usage: conductor.laneArchiveUsage };
    };
    const off = wired(undefined);
    expect([off.release['laneArchive'], off.reap['laneArchive'], off.usage]).toEqual([null, null, undefined]);
    expect(typeof (off.release['savedEdits'] as { applySavedPatch?: unknown }).applySavedPatch).toBe('function');
    const root = path.join(os.tmpdir(), 'fleet-cli-no-such-lane-archive');
    const on = wired({ lanes: root });
    expect(on.release['laneArchive']).toBeInstanceOf(LaneArchiveAdapter);
    expect(on.reap['laneArchive']).toBe(on.release['laneArchive']);
    expect(typeof (on.release['savedEdits'] as { revertSavedPatch?: unknown }).revertSavedPatch).toBe('function');
    // Reading the size creates nothing; the sealed host is never asked.
    expect(await on.usage?.()).toEqual([{ outcome: 'measured', archives: 0, bytes: 0 }]);
    await expect(fs.stat(root)).rejects.toThrow();
  });
});
