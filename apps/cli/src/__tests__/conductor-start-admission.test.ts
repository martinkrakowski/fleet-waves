/**
 * `conductor start` admits through the admission lock of its state directory,
 * the lock a running conductor holds. The live driver is the real one; only the
 * git workspace step is a stand-in.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import { ADMISSION_LOCK_FILE, createAdmissionSerializer } from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { runCli } from '../index.js';
import type { CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

const NOW = '2026-10-27T10:00:00.000Z';
const RUN_ID = 'run-01JB0000000000000000000000';
const ATTEMPT_ID = 'attempt-01JB0000000000000000000000';
const BASE = 'a'.repeat(40);
/** Long enough for a start that does not wait to have reserved and recorded its attempt. */
const HELD_MS = 2_000;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fleet-v2-start-admission-'));
  dirs.push(root);
  const stateDir = join(root, 'state');
  const worktreeRoot = join(root, 'worktrees');
  mkdirSync(stateDir);
  const installation = {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot,
        roles: ['orchestrator', 'lane-runner'],
        runner: {
          kind: 'opencode',
          port: 46000,
          capabilities: {
            networkEgressRestricted: true,
            cpuAndMemoryLimited: true,
            processTreeTermination: true,
            filesystemScope: 'scoped-worktree',
          },
          maxLanes: 2,
        },
      },
    },
    forge: { mode: 'none' },
    policy: { conductor: { enabled: true } },
  } as unknown as FleetInstallation;
  const base = createFleetCliRuntime({
    stateDir,
    installation,
    env: {},
    runSubprocess: () => {
      throw new Error('a start must not dispatch a subprocess here');
    },
  });
  const workspace = {
    resolveBaseTip: async () => ({ outcome: 'resolved', tip: BASE }),
    prepareLaneWorktree: async (request: { readonly worktreePath: string }) => {
      mkdirSync(request.worktreePath, { recursive: true });
      // The brief is placed only at a path git ignores.
      execFileSync('git', ['init', '--quiet', request.worktreePath]);
      writeFileSync(join(request.worktreePath, '.gitignore'), '.lane/\n');
      return { outcome: 'prepared' };
    },
  };
  const runtime = {
    ...base,
    execution: { ...base.execution, workspace },
  } as unknown as FleetCliRuntime;

  const profile = await seedProfile(base, {
    projectId: 'project-example-1',
    displayName: 'Example Project',
    repository: 'repo-example-1',
    designatedDispatcherHost: 'local',
    policyRevision: 'policy-example-1',
    maxConcurrentLanes: 1,
    allowFreeSeats: false,
    runnerCapabilities: {
      networkEgressRestricted: true,
      cpuAndMemoryLimited: true,
      processTreeTermination: true,
      filesystemScope: 'scoped-worktree',
    },
    clones: { local: { path: join(root, 'clone'), worktreeRoot } },
  });
  expect(profile.outcome).toBe('registered');
  const workOrder = await base.execution.registerWorkOrder.execute({
    workOrderId: 'wo-example-1',
    projectId: 'project-example-1',
    taskId: 'task-example-1',
    laneId: 'lane-example-1',
    repository: 'repo-example-1',
    baseCommit: BASE,
    policyRevision: 'policy-example-1',
    ownedPaths: ['packages/example/src'],
  });
  expect(workOrder.outcome).toBe('registered');

  const proseBriefPath = join(root, 'brief.md');
  writeFileSync(proseBriefPath, '# Example lane brief\n\nWork only inside packages/example.\n');
  const briefPath = join(root, 'brief-request.json');
  writeFileSync(
    briefPath,
    JSON.stringify({
      workOrderId: 'wo-example-1',
      projectId: 'project-example-1',
      taskId: 'task-example-1',
      laneId: 'lane-example-1',
      repository: 'repo-example-1',
      baseCommit: BASE,
      policyRevision: 'policy-example-1',
      modelAssignment: { model: 'example/model-1', variant: 'default', fallbackModel: 'example/model-2', seatTool: 'opencode' },
      seatPlan: {
        version: 1,
        'first-pass': [{ id: 'fp-1', model: 'example/model-1', tool: 'opencode' }],
        fix: [{ id: 'fx-1', model: 'example/model-1', tool: 'opencode' }],
        review: [],
      },
      independentReviewer: 'example/reviewer-1',
      ownedPaths: ['packages/example/src'],
      permissions: [],
      allowedPathPrefixes: ['packages/example/src'],
      acceptanceChecks: [],
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }] },
      stepLimit: 40,
      timeLimitSeconds: 2700,
      resourceBounds: {},
      expectedArtifacts: [],
      ownerDecisionReferences: [],
      contextDecisions: [],
      handWrittenBriefPath: proseBriefPath,
      prNotes: { hardToUndo: 'none', assumptions: 'the base is main', challengeThis: 'the check list' },
    }),
  );

  const out: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void out.push(text) };
  const start = () =>
    runCli(
      ['conductor', 'start', '--brief-request', briefPath, '--tier', '1', '--run-id', RUN_ID, '--attempt-id', ATTEMPT_ID],
      io,
      runtime,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { now: () => NOW, stateDir },
    );
  const written = async () => ({
    attempt: await base.execution.attemptRepository.findAttemptById(ATTEMPT_ID),
    reservations: await base.execution.executionJournal.listActiveReservations(),
  });
  return { stateDir, start, written, out };
}

describe('conductor start admission', () => {
  it('a start waits for the admission lock of another process', async () => {
    const { stateDir, start, written, out } = await fixture();
    // A second serializer over the same directory shares nothing with the start's but the lock file.
    const other = createAdmissionSerializer({ stateDir });
    let release: () => void = () => undefined;
    const freed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = other(() => freed);
    while (!existsSync(join(stateDir, ADMISSION_LOCK_FILE))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    let settled = false;
    const started = start().finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, HELD_MS));
    expect(settled).toBe(false);
    expect(await written()).toEqual({ attempt: null, reservations: [] });

    release();
    await holding;
    expect(await started, out.join('')).toBe(0);
    const after = await written();
    expect(after.attempt?.id).toBe(ATTEMPT_ID);
    expect(after.reservations.map((reservation) => reservation.attemptId)).toEqual([ATTEMPT_ID]);
  }, 30_000);

  it('a start in a free state directory works as before', async () => {
    const { start, written, out } = await fixture();
    expect(await start(), out.join('')).toBe(0);
    expect(JSON.parse(out.find((line) => line.startsWith('{')) ?? '{}')).toMatchObject({ outcome: 'started' });
    expect((await written()).attempt?.id).toBe(ATTEMPT_ID);
  }, 30_000);
});
