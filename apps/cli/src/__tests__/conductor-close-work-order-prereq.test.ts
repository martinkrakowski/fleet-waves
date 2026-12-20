/**
 * PREREQ-1: the production close of a stopped prerequisite. The composition
 * wires the trusted Proxy detector and a forge that reads the pull request's
 * body, so the operator path completes instead of refusing `pr-unverifiable`.
 *
 * The forge is the reviewed gh subprocess, stubbed here: the pull request,
 * its body, its changed files, the base branch's head and the two ancestry
 * answers are what the close proves the work order with.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { FleetInstallation, ForgeSectionV2 } from '@fleet/installation';

import { createFleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const OWNER = 'example-owner';
const REPO = 'example-repo';
const WORK_ORDER_ID = 'wo-prereq-1';
const LANE_ID = 'lane-prereq-1';
const PR_NUMBER = 42;
const MERGE_SHA = 'c'.repeat(40);
const HEAD_SHA = 'd'.repeat(40);
const BASE_SHA = 'e'.repeat(40);
const OWNED_PATH = 'packages/example';

/** The gh answers of one merged pull request that carries the work-order line. */
function ghRunner(body: string) {
  return async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    const fieldsIndex = args.indexOf('--json');
    const fields = fieldsIndex >= 0 ? args[fieldsIndex + 1] ?? '' : '';
    const pathArg = args.find((arg) => arg.startsWith('repos/'));
    if (args[0] === 'api' && args.includes('graphql')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ data: { repository: { ref: { target: { oid: BASE_SHA, statusCheckRollup: null } } } } }),
        stderr: '',
      };
    }
    if (pathArg?.includes('/compare/')) {
      return { exitCode: 0, stdout: JSON.stringify({ status: 'ahead' }), stderr: '' };
    }
    if (pathArg?.includes('/pulls')) {
      // The jq-reduced open-PR listing: no line means no open pull request.
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'pr' && fields === 'body') {
      return { exitCode: 0, stdout: JSON.stringify({ body }), stderr: '' };
    }
    if (args[0] === 'pr' && fields === 'files,changedFiles') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ files: [{ path: OWNED_PATH }], changedFiles: 1 }),
        stderr: '',
      };
    }
    if (args[0] === 'pr') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          number: PR_NUMBER,
          state: 'MERGED',
          headRefOid: HEAD_SHA,
          headRefName: `helper/${LANE_ID}`,
          baseRefName: 'main',
          mergedAt: '2026-12-19T00:00:00Z',
          closedAt: '2026-12-19T00:00:00Z',
          mergeCommit: { oid: MERGE_SHA },
          mergeStateStatus: 'CLEAN',
          isCrossRepository: false,
          headRepositoryOwner: { login: OWNER },
        }),
        stderr: '',
      };
    }
    return { exitCode: 1, stdout: '', stderr: 'gh: unexpected call' };
  };
}

/** Minimal v2 installation: one local host and the GitHub forge the close reads. */
function installation(): FleetInstallation {
  const forge: ForgeSectionV2 = { mode: 'github', owner: OWNER, repo: REPO };
  return {
    schemaVersion: 2,
    hosts: {
      local: {
        transport: 'local',
        worktreeRoot: '/tmp/fleet-prereq-worktrees',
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
    forge,
  };
}

async function cli(
  runtime: ReturnType<typeof createFleetCliRuntime>,
  argv: string[],
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  };
  const code = await runCli(argv, io, runtime);
  return { code, out: out.join(''), err: err.join('') };
}

/** The runtime, the state directory and the gh stub of one close. */
function buildRuntime(body: string) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-prereq-'));
  tempStateDirs.push(stateDir);
  const runtime = createFleetCliRuntime({
    stateDir,
    installation: installation(),
    forgeGhRunner: ghRunner(body),
  });
  return { stateDir, runtime };
}

async function registerStoppedWorkOrder(runtime: ReturnType<typeof createFleetCliRuntime>): Promise<void> {
  const profile = await seedProfile(runtime, {
    projectId: 'example-project',
    displayName: 'Example Project',
    repository: `https://github.com/${OWNER}/${REPO}`,
    designatedDispatcherHost: 'host-example',
    policyRevision: 'pol-1',
    maxConcurrentLanes: 2,
    runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
  });
  expect(profile.outcome).toBe('registered');
  const registered = await cli(runtime, [
    'work-order',
    'register',
    '--work-order-id',
    WORK_ORDER_ID,
    '--project-id',
    'example-project',
    '--task-id',
    'task-prereq-1',
    '--lane-id',
    LANE_ID,
    '--repository',
    `https://github.com/${OWNER}/${REPO}`,
    '--base-commit',
    'abc123',
    '--owned-paths',
    OWNED_PATH,
    '--policy-revision',
    'pol-1',
  ]);
  expect(registered.code).toBe(0);
  const stopped = await cli(runtime, [
    'work-order',
    'close',
    '--work-order-id',
    WORK_ORDER_ID,
    '--state',
    'stopped',
    '--yes',
  ]);
  expect(stopped.code).toBe(0);
}

describe('conductor close-work-order closes a stopped prerequisite (PREREQ-1)', () => {
  it('closes the stopped order as merged against the proved pull request', async () => {
    const { stateDir, runtime } = buildRuntime(`Helper change\n\nWork order: ${WORK_ORDER_ID}\n`);
    await registerStoppedWorkOrder(runtime);

    const closed = await cli(runtime, [
      '--state-dir',
      stateDir,
      'conductor',
      'close-work-order',
      '--work-order-id',
      WORK_ORDER_ID,
      '--pr',
      String(PR_NUMBER),
      '--merge-sha',
      MERGE_SHA,
      '--bind-external',
      '--yes',
    ]);

    expect(closed.code).toBe(0);
    expect(JSON.parse(closed.out)).toMatchObject({ outcome: 'closed', state: 'merged' });
    const inspected = await cli(runtime, ['work-order', 'inspect', '--work-order-id', WORK_ORDER_ID]);
    expect(JSON.parse(inspected.out).workOrder.state).toBe('merged');
    const audit = readFileSync(path.join(stateDir, 'work-order-close-audit.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit.map((entry) => entry.phase)).toEqual(['intent', 'result']);
    expect(audit[0]).toMatchObject({
      workOrderId: WORK_ORDER_ID,
      pullRequestNumber: PR_NUMBER,
      mergeCommitSha: MERGE_SHA,
      reason: 'previous-state-stopped',
    });
  });

  it('refuses the close when the pull request body carries no work-order line', async () => {
    const { stateDir, runtime } = buildRuntime('Helper change without a line');
    await registerStoppedWorkOrder(runtime);

    const closed = await cli(runtime, [
      '--state-dir',
      stateDir,
      'conductor',
      'close-work-order',
      '--work-order-id',
      WORK_ORDER_ID,
      '--pr',
      String(PR_NUMBER),
      '--merge-sha',
      MERGE_SHA,
      '--bind-external',
      '--yes',
    ]);

    expect(closed.code).toBe(1);
    expect(JSON.parse(closed.out)).toMatchObject({ outcome: 'refused', reason: 'pr-not-bound' });
    const inspected = await cli(runtime, ['work-order', 'inspect', '--work-order-id', WORK_ORDER_ID]);
    expect(JSON.parse(inspected.out).workOrder.state).toBe('stopped');
  });
});
