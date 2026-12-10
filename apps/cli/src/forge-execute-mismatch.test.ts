import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli, type CliIo } from './index.js';
import { createFleetCliRuntime } from './composition.js';

describe('forge execute attempt and work order pairing', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'fleet-cli-forge-pair-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function workOrder(id: string) {
    return {
      id,
      projectId: 'proj-1',
      taskId: `task-${id}`,
      laneId: 'lane-1',
      repository: 'git@example.org:acme/app.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/app-a/**'],
      policyRevision: 'policy-7',
      prerequisiteWorkOrderIds: [] as string[],
      state: 'approved' as const,
      revision: 1,
      createdAtIso: '2026-11-21T08:00:00.000Z',
      updatedAtIso: '2026-11-21T08:00:00.000Z',
    };
  }

  it('exits 1 with the mismatch refusal and journals nothing when the named work order is not the attempt\'s', async () => {
    const runtime = createFleetCliRuntime({ stateDir: tempDir });
    const head = '1'.repeat(40);
    await runtime.execution.workOrderRepository.saveWorkOrder(workOrder('wo-1'));
    await runtime.execution.workOrderRepository.saveWorkOrder(workOrder('wo-2'));
    await runtime.execution.attemptRepository.saveAttempt({
      id: 'att-1',
      workOrderId: 'wo-1',
      kind: 'initial',
      fixNumber: 0,
      priorAttemptId: null,
      worktreePath: tempDir,
      baseCommit: 'abc123',
      state: 'collected',
      outcome: 'done',
      briefDigest: 'digest-1',
      briefPackagePath: '.lane/brief.md',
      sessionId: null,
      completionReceipt: null,
      artifacts: {
        headCommit: head,
        commitsSinceBase: [head],
        collectedArtifactPaths: [],
        notes: 'present',
      },
      runner: null,
      createdAtIso: '2026-10-15T00:00:00.000Z',
      updatedAtIso: '2026-10-15T00:00:00.000Z',
    });

    const stdout: string[] = [];
    const io: CliIo = { stdout: (t: string) => void stdout.push(t), stderr: () => undefined };
    const exitCode = await runCli(
      [
        'forge', 'execute',
        '--attemptId', 'att-1',
        '--workOrderId', 'wo-2',
        '--kind', 'push-and-open-pr',
        '--authorizationGrantId', 'grant-1',
      ],
      io,
      runtime,
    );

    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout.join(''))).toEqual({
      outcome: 'refused',
      reason: 'attempt-work-order-mismatch',
    });
    expect(await runtime.execution.executionJournal.listJournalEntriesForAttempt('att-1')).toEqual([]);
  });
});
