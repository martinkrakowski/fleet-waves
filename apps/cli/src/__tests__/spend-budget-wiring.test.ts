// Spend budget wiring at the CLI composition boundary: a month file at the
// provider's cap under the state directory makes both the composed dispatch
// and the composed seat commit refuse, and an unreadable ledger refuses
// dispatch before any runner starts.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import type { FleetInstallation } from '@fleet/installation';
import { sha256HexDigest, SpendLedgerFileAdapter } from '@fleet/work-execution';
import type { WorkOrderRecord } from '@fleet/work-execution';

const ATTEMPT_ID = 'att-spend-budget';
const WORK_ORDER_ID = 'wo-spend-budget';
const MODEL = 'provider-a/glm-5.3';
const NOW = '2026-10-15T10:00:00.000Z';

const installation: FleetInstallation = {
  schemaVersion: 2,
  forge: { mode: 'none' },
  hosts: {
    here: {
      transport: 'local',
      worktreeRoot: '/tmp/wt',
      roles: ['orchestrator', 'lane-runner', 'verifier'],
      runner: {
        kind: 'opencode',
        port: 46000,
        capabilities: {
          networkEgressRestricted: true,
          cpuAndMemoryLimited: true,
          processTreeTermination: true,
          filesystemScope: 'scoped-worktree',
        },
      },
    },
  },
  seats: [
    { id: 'impl-paid', tool: 'opencode', model: MODEL, roles: ['implementer'], costClass: 'paid' },
  ],
  chains: { implementer: [{ seatId: 'impl-paid' }] },
  policy: { useFreeSeats: false, providerBudgets: [{ provider: 'provider-a', monthlyUsd: 5 }] },
};

let suiteDir: string;
let stateDir: string;
let laneRepoDir: string;
let baseCommit: string;

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'fleet@example.invalid']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Fleet CLI Test']);
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
  // The frozen brief package lives in the worktree's gitignored `.lane/`
  // directory, where the containment rules allow it.
  writeFileSync(path.join(dir, '.gitignore'), '.lane/\n');
  writeFileSync(path.join(dir, 'README.md'), '# lane worktree\n');
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'init']);
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function makeWorkOrder(): WorkOrderRecord {
  return {
    id: WORK_ORDER_ID,
    projectId: 'proj-cli-test',
    taskId: 'task-cli-test',
    laneId: 'lane-cli-test',
    repository: 'github.com/org/repo',
    state: 'implementing',
    revision: 1,
    baseCommit,
    ownedPaths: ['src/'],
    policyRevision: 'pol-1',
    prerequisiteWorkOrderIds: [],
    createdAtIso: '2026-10-15T10:00:00Z',
    updatedAtIso: '2026-10-15T10:00:00Z',
  };
}

beforeAll(async () => {
  suiteDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-spend-budget-'));
  stateDir = path.join(suiteDir, 'state');
  laneRepoDir = path.join(suiteDir, 'lane-repo');
  mkdirSync(stateDir);
  baseCommit = initGitRepo(laneRepoDir);
  mkdirSync(path.join(laneRepoDir, '.lane'));
  const appended = await new SpendLedgerFileAdapter({ stateDir }).append({
    attemptId: 'att-earlier',
    workOrderId: 'wo-earlier',
    runId: null,
    seatId: null,
    seatRole: null,
    provider: 'provider-a',
    model: MODEL,
    month: '2026-10',
    tokensInput: null,
    tokensOutput: null,
    tokensReasoning: null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    costUsd: 5,
    costBasis: 'metered',
    recordedAtIso: NOW,
  });
  expect(appended).toEqual({ outcome: 'appended' });
});

afterAll(() => {
  rmSync(suiteDir, { recursive: true, force: true });
});

describe('spend budget wiring at the CLI composition boundary', () => {
  it('the CLI composition wires the spend budget into dispatch', async () => {
    let runnerStarts = 0;
    const runSubprocess = async () => {
      runnerStarts += 1;
      return { exitCode: 0, stdout: JSON.stringify({ sessionID: 'ses_spend_1' }), stderr: '' };
    };
    const rt = createFleetCliRuntime({ installation, stateDir, runSubprocess });
    const prosePath = path.join(laneRepoDir, '.lane', 'brief.md');
    const prose = '# Frozen brief\n';
    const manifest = JSON.stringify({ modelAssignment: { model: MODEL } });
    writeFileSync(prosePath, prose);
    writeFileSync(path.join(laneRepoDir, '.lane', 'brief-manifest.json'), manifest);
    await rt.execution.workOrderRepository.saveWorkOrder(makeWorkOrder());
    const reserve = await rt.execution.reserveExecutionCapacity.reserveExecutionCapacity({
      reservationId: 'res-spend-budget',
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      hostId: 'here',
      worktreePath: laneRepoDir,
      maxSlots: 1,
      seatTool: 'opencode',
      nowIso: NOW,
    });
    expect(reserve.outcome).toBe('reserved');

    const result = await rt.execution.dispatchAttempt.dispatchAttempt({
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      worktreePath: laneRepoDir,
      briefPackagePath: prosePath,
      briefDigest: sha256HexDigest(`${prose}\n${manifest}`),
      baseCommit,
      stepLimit: 40,
      timeLimitSeconds: 3600,
      nowIso: NOW,
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'budget-exhausted' });
    expect(runnerStarts).toBe(0);
  });

  it('an unreadable spend ledger refuses dispatch with the typed budget-unknown reason', async () => {
    const unknownStateDir = path.join(suiteDir, 'state-unreadable');
    mkdirSync(path.join(unknownStateDir, 'telemetry'), { recursive: true });
    writeFileSync(path.join(unknownStateDir, 'telemetry', 'spend-ledger-2026-10.jsonl'), '{ damaged\n');
    let runnerStarts = 0;
    const runSubprocess = async () => {
      runnerStarts += 1;
      return { exitCode: 0, stdout: JSON.stringify({ sessionID: 'ses_spend_unknown' }), stderr: '' };
    };
    const rt = createFleetCliRuntime({ installation, stateDir: unknownStateDir, runSubprocess });
    const prosePath = path.join(laneRepoDir, '.lane', 'brief.md');
    const prose = '# Frozen brief\n';
    const manifest = JSON.stringify({ modelAssignment: { model: MODEL } });
    writeFileSync(prosePath, prose);
    writeFileSync(path.join(laneRepoDir, '.lane', 'brief-manifest.json'), manifest);
    await rt.execution.workOrderRepository.saveWorkOrder(makeWorkOrder());
    const reserve = await rt.execution.reserveExecutionCapacity.reserveExecutionCapacity({
      reservationId: 'res-spend-budget-unknown',
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      hostId: 'here',
      worktreePath: laneRepoDir,
      maxSlots: 1,
      seatTool: 'opencode',
      nowIso: NOW,
    });
    expect(reserve.outcome).toBe('reserved');

    const result = await rt.execution.dispatchAttempt.dispatchAttempt({
      attemptId: ATTEMPT_ID,
      workOrderId: WORK_ORDER_ID,
      worktreePath: laneRepoDir,
      briefPackagePath: prosePath,
      briefDigest: sha256HexDigest(`${prose}\n${manifest}`),
      baseCommit,
      stepLimit: 40,
      timeLimitSeconds: 3600,
      nowIso: NOW,
    });

    expect(result).toEqual({ outcome: 'refused', reason: 'budget-unknown' });
    expect(runnerStarts).toBe(0);
  });

  it('the CLI composition wires the spend budget into the seat commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    try {
      const commitStateDir = path.join(suiteDir, 'state-seat-commit');
      mkdirSync(commitStateDir);
      const appended = await new SpendLedgerFileAdapter({ stateDir: commitStateDir }).append({
        attemptId: 'att-seat-commit-earlier',
        workOrderId: 'wo-seat-commit-earlier',
        runId: null,
        seatId: null,
        seatRole: null,
        provider: 'provider-a',
        model: MODEL,
        month: NOW.slice(0, 7),
        tokensInput: null,
        tokensOutput: null,
        tokensReasoning: null,
        tokensCacheRead: null,
        tokensCacheWrite: null,
        costUsd: 5,
        costBasis: 'metered',
        recordedAtIso: NOW,
      });
      expect(appended).toEqual({ outcome: 'appended' });

      const commitRepoDir = path.join(suiteDir, 'seat-commit-repo');
      const commitBaseCommit = initGitRepo(commitRepoDir);
      mkdirSync(path.join(commitRepoDir, '.lane'));
      const rt = createFleetCliRuntime({ installation, stateDir: commitStateDir });
      await rt.execution.workOrderRepository.saveWorkOrder(makeWorkOrder());

      const committed = await rt.execution.commitSeatSelection.commitSeatSelection({
        projectId: 'proj-cli-test',
        role: 'first-pass',
      });
      expect(committed).toEqual({
        outcome: 'exhausted',
        role: 'first-pass',
        ticket: 0,
        availableCount: 0,
        reason: 'no available first-pass seat',
      });

      const result = await rt.execution.prepareBriefPackage.prepareBriefPackage({
        workOrderId: WORK_ORDER_ID,
        projectId: 'proj-cli-test',
        taskId: 'task-cli-test',
        laneId: 'lane-cli-test',
        repository: 'github.com/org/repo',
        baseCommit: commitBaseCommit,
        policyRevision: 'pol-1',
        modelAssignment: { model: '', variant: 'default', fallbackModel: '', seatTool: 'opencode' },
        independentReviewer: 'provider-b/reviewer',
        ownedPaths: ['src/'],
        allowedPathPrefixes: ['src/'],
        permissions: [],
        acceptanceChecks: [],
        acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '-v'] }] },
        stepLimit: 40,
        timeLimitSeconds: 3600,
        resourceBounds: {},
        expectedArtifacts: [],
        ownerDecisionReferences: [],
        contextDecisions: [],
        proseMarkdown: '# Frozen brief\n',
        worktreePath: commitRepoDir,
        firstPassSeat: 'auto',
        seatPlan: {
          version: 1,
          'first-pass': [{ id: 'impl-paid', tool: 'opencode', model: MODEL }],
          fix: [{ id: 'impl-paid', tool: 'opencode', model: MODEL }],
          review: [],
        },
      });

      expect(result).toEqual({
        outcome: 'rejected',
        reason: 'seat commit exhausted: no available first-pass seat',
      });
      expect(readdirSync(path.join(commitRepoDir, '.lane'))).toEqual([]);
      expect(await rt.execution.attemptRepository.listAllAttempts()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
