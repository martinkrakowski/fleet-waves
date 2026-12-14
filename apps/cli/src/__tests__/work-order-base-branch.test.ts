// CB1: `work-order register --base-branch` — flag, default, bare-flag usage
// error, use-case refusal, JSON payload, rerun copying.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { createFleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import { seedProfile } from './capability-grant-fixture.js';

const tempStateDirs: string[] = [];

afterAll(() => {
  for (const dir of tempStateDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

async function registerProfile(
  runtime: ReturnType<typeof createFleetCliRuntime>,
): Promise<void> {
  const result = await seedProfile(runtime, {
      projectId: 'example-project',
      displayName: 'Example Project',
      repository: 'https://example.com/example.git',
      designatedDispatcherHost: 'host-example',
      policyRevision: 'pol-1',
      maxConcurrentLanes: 2,
      runnerCapabilities: { 'scoped-worktree': true, networkEgressRestricted: true },
    });
  expect(result.outcome).toBe('registered');
}

function registerJsonArg(overrides: Record<string, unknown> = {}): string[] {
  return [
    'work-order',
    'register',
    '--json',
    JSON.stringify({
      workOrderId: 'wo-base-branch-1',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-1',
      repository: 'https://example.com/example.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/example/**'],
      policyRevision: 'pol-1',
      ...overrides,
    }),
  ];
}

async function inspectOrder(
  runtime: ReturnType<typeof createFleetCliRuntime>,
  workOrderId: string,
): Promise<Record<string, unknown>> {
  const inspected = await cli(runtime, ['work-order', 'inspect', '--work-order-id', workOrderId]);
  return JSON.parse(inspected.out) as Record<string, unknown>;
}

describe('work-order register --base-branch (CB1)', () => {
  it('registers --base-branch chain/example and reports it through inspect', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-base-branch-1',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-1',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example',
      '--policy-revision',
      'pol-1',
      '--base-branch',
      'chain/example',
    ]);
    expect(registered.code).toBe(0);
    expect(JSON.parse(registered.out).workOrder.baseBranch).toBe('chain/example');

    const inspection = await inspectOrder(runtime, 'wo-base-branch-1');
    expect(inspection.outcome).toBe('found');
    expect((inspection.workOrder as Record<string, unknown>).baseBranch).toBe('chain/example');
  });

  it('registers main when --base-branch is absent', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-base-branch-2',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-2',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example-two',
      '--policy-revision',
      'pol-1',
    ]);
    expect(registered.code).toBe(0);
    expect(JSON.parse(registered.out).workOrder.baseBranch).toBe('main');

    const inspection = await inspectOrder(runtime, 'wo-base-branch-2');
    expect(inspection.outcome).toBe('found');
    expect((inspection.workOrder as Record<string, unknown>).baseBranch).toBe('main');
  });

  it('refuses a bare --base-branch as a usage error without registering', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-base-branch-3',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-3',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example-three',
      '--policy-revision',
      'pol-1',
      '--base-branch',
    ]);
    expect(registered.code).toBe(2);
    expect(registered.err).toContain('work-order register --base-branch needs a branch');

    const inspection = await inspectOrder(runtime, 'wo-base-branch-3');
    expect(inspection.outcome).toBe('not-found');
  });

  it('refuses --base-branch release with the reason code and never echoes the value', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-base-branch-4',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-4',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example-four',
      '--policy-revision',
      'pol-1',
      '--base-branch',
      'release',
    ]);
    expect(registered.code).toBe(1);
    const payload = JSON.parse(registered.out) as { reason?: string };
    expect(payload.reason).toBe('invalid-base-branch');
    expect(registered.err).not.toContain('release');

    const inspection = await inspectOrder(runtime, 'wo-base-branch-4');
    expect(inspection.outcome).toBe('not-found');
  });

  it('accepts a JSON baseBranch payload', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-base-branch-5',
        laneId: 'lane-5',
        ownedPaths: 'packages/example-five/**',
        baseBranch: 'chain/other',
      }),
    ]);
    expect(registered.code).toBe(0);
    expect(JSON.parse(registered.out).workOrder.baseBranch).toBe('chain/other');
  });

  it('rerun copies the source base branch onto the successor', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-base-branch-6',
        laneId: 'lane-6',
        ownedPaths: 'packages/example-six/**',
        baseBranch: 'chain/example',
      }),
    ]);
    expect(registered.code).toBe(0);

    const stopped = await cli(runtime, [
      'work-order',
      'close',
      '--work-order-id',
      'wo-base-branch-6',
      '--state',
      'stopped',
      '--yes',
    ]);
    expect(stopped.code).toBe(0);

    const rerun = await cli(runtime, [
      'work-order',
      'rerun',
      '--from',
      'wo-base-branch-6',
      '--work-order-id',
      'wo-base-branch-7',
      '--yes',
    ]);
    expect(rerun.code).toBe(0);

    const inspection = await inspectOrder(runtime, 'wo-base-branch-7');
    expect(inspection.outcome).toBe('found');
    expect((inspection.workOrder as Record<string, unknown>).baseBranch).toBe('chain/example');
  });

  it('rerun refuses a stored non-main/chain base with unsupported-base-branch when the profile defaultBranch is main, exits 1 and leaves the stored order unchanged', async () => {
    // A stored `staging` is not copied and is not replaced by the profile
    // default. Rerun refuses before registration, so the successor is absent
    // and the stopped order is the same record.
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);
    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-base-branch-8',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-8',
      repository: 'https://example.com/example.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/example-eight/**'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'stopped',
      baseBranch: 'staging',
      revision: 1,
      createdAtIso: '2026-11-20T08:00:00.000Z',
      updatedAtIso: '2026-11-20T08:00:00.000Z',
    });
    const before = await inspectOrder(runtime, 'wo-base-branch-8');
    expect(before.outcome).toBe('found');
    expect((before.workOrder as Record<string, unknown>).baseBranch).toBe('staging');
    expect((before.workOrder as Record<string, unknown>).state).toBe('stopped');

    const rerun = await cli(runtime, [
      'work-order',
      'rerun',
      '--from',
      'wo-base-branch-8',
      '--work-order-id',
      'wo-base-branch-9',
      '--yes',
    ]);
    expect(rerun.code).toBe(1);
    expect(JSON.parse(rerun.out)).toEqual({
      outcome: 'refused',
      reason: 'unsupported-base-branch',
      message: 'work-order rerun refused: stored baseBranch must be main or chain/<lowercase-dashes>',
    });
    expect(rerun.out).not.toContain('staging');
    expect(rerun.err).not.toContain('staging');

    expect(await inspectOrder(runtime, 'wo-base-branch-8')).toEqual(before);
    expect((await inspectOrder(runtime, 'wo-base-branch-9')).outcome).toBe('not-found');
  });

  it('rerun refuses a stored non-main/chain base with unsupported-base-branch when the profile defaultBranch is chain/example, exits 1 and leaves the stored order unchanged', async () => {
    // The profile default is a legal chain branch. It must not be written onto
    // a successor of an order whose stored base is `staging`.
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const edited = await cli(runtime, [
      'projects',
      'edit',
      'example-project',
      '--default-branch',
      'chain/example',
      '--yes',
    ]);
    expect(edited.code).toBe(0);

    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-base-branch-10',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-10',
      repository: 'https://example.com/example.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/example-ten/**'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'stopped',
      baseBranch: 'staging',
      revision: 1,
      createdAtIso: '2026-11-20T08:00:00.000Z',
      updatedAtIso: '2026-11-20T08:00:00.000Z',
    });
    const before = await inspectOrder(runtime, 'wo-base-branch-10');
    expect(before.outcome).toBe('found');
    expect((before.workOrder as Record<string, unknown>).baseBranch).toBe('staging');
    expect((before.workOrder as Record<string, unknown>).state).toBe('stopped');

    const rerun = await cli(runtime, [
      'work-order',
      'rerun',
      '--from',
      'wo-base-branch-10',
      '--work-order-id',
      'wo-base-branch-11',
      '--yes',
    ]);
    expect(rerun.code).toBe(1);
    expect(JSON.parse(rerun.out)).toEqual({
      outcome: 'refused',
      reason: 'unsupported-base-branch',
      message: 'work-order rerun refused: stored baseBranch must be main or chain/<lowercase-dashes>',
    });
    expect(rerun.out).not.toContain('staging');
    expect(rerun.out).not.toContain('chain/example');
    expect(rerun.err).not.toContain('staging');

    expect(await inspectOrder(runtime, 'wo-base-branch-10')).toEqual(before);
    expect((await inspectOrder(runtime, 'wo-base-branch-11')).outcome).toBe('not-found');
  });

  it('rerun of a stopped work order with no stored baseBranch registers the successor on main when the profile defaultBranch is chain/example', async () => {
    // An absent stored base means main. Leaving it off the registration
    // request would store the active profile default (chain/example) instead.
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-base-branch-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const edited = await cli(runtime, [
      'projects',
      'edit',
      'example-project',
      '--default-branch',
      'chain/example',
      '--yes',
    ]);
    expect(edited.code).toBe(0);
    const shown = await cli(runtime, ['projects', 'show', 'example-project']);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('defaultBranch: chain/example');

    await runtime.execution.workOrderRepository.saveWorkOrder({
      id: 'wo-base-branch-12',
      projectId: 'example-project',
      taskId: 'task-1',
      laneId: 'lane-12',
      repository: 'https://example.com/example.git',
      baseCommit: 'abc123',
      ownedPaths: ['packages/example-twelve/**'],
      policyRevision: 'pol-1',
      prerequisiteWorkOrderIds: [],
      state: 'stopped',
      revision: 1,
      createdAtIso: '2026-11-20T08:00:00.000Z',
      updatedAtIso: '2026-11-20T08:00:00.000Z',
    });
    const before = await inspectOrder(runtime, 'wo-base-branch-12');
    expect(before.outcome).toBe('found');
    expect(before.workOrder as Record<string, unknown>).not.toHaveProperty('baseBranch');
    expect((before.workOrder as Record<string, unknown>).state).toBe('stopped');

    const rerun = await cli(runtime, [
      'work-order',
      'rerun',
      '--from',
      'wo-base-branch-12',
      '--work-order-id',
      'wo-base-branch-13',
      '--yes',
    ]);
    expect(rerun.code).toBe(0);
    expect(JSON.parse(rerun.out).outcome).toBe('registered');

    const successor = await inspectOrder(runtime, 'wo-base-branch-13');
    expect(successor.outcome).toBe('found');
    expect((successor.workOrder as Record<string, unknown>).baseBranch).toBe('main');
  });
});

describe('work-order register --pull-request-title (CP1A1)', () => {
  it('work-order register rejects a missing or non-string pull request title as usage', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const bare = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-pt-usage',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-usage',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example-usage',
      '--policy-revision',
      'pol-1',
      '--pull-request-title',
    ]);
    expect(bare.code).toBe(2);
    expect(bare.err).toContain('work-order register --pull-request-title needs a title');

    const jsonNumber = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-pt-num',
        laneId: 'lane-num',
        ownedPaths: 'packages/example-num',
        pullRequestTitle: 5,
      }),
    ]);
    expect(jsonNumber.code).toBe(2);
    expect(jsonNumber.err).toContain('work-order register --pull-request-title needs a title');

    const blankCases: Array<[string, string, string]> = [
      ['wo-pt-blank-0', 'lane-blank-0', 'packages/example-blank-0'],
      ['wo-pt-blank-3', 'lane-blank-3', 'packages/example-blank-3'],
    ];
    for (const [workOrderId, laneId, ownedPaths] of blankCases) {
      const res = await cli(runtime, [
        ...registerJsonArg({
          workOrderId,
          laneId,
          ownedPaths,
          pullRequestTitle: workOrderId.endsWith('0') ? '' : '   ',
        }),
      ]);
      expect(res.code).toBe(2);
      expect(res.err).toContain('work-order register --pull-request-title needs a title');
    }

    const inspection = await inspectOrder(runtime, 'wo-pt-usage');
    expect(inspection.outcome).toBe('not-found');
  });

  it('work-order register refuses a 257-character pull request title', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      'work-order',
      'register',
      '--work-order-id',
      'wo-pt-long',
      '--project-id',
      'example-project',
      '--task-id',
      'task-1',
      '--lane-id',
      'lane-long',
      '--repository',
      'https://example.com/example.git',
      '--base-commit',
      'abc123',
      '--owned-paths',
      'packages/example-long',
      '--policy-revision',
      'pol-1',
      '--pull-request-title',
      'a'.repeat(257),
    ]);
    expect(registered.code).toBe(1);
    expect(JSON.parse(registered.out)).toEqual({ outcome: 'refused', reason: 'invalid-pull-request-title' });

    const inspection = await inspectOrder(runtime, 'wo-pt-long');
    expect(inspection.outcome).toBe('not-found');
  });

  it('work-order register refuses a secret-shaped pull request title without echoing it', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const secret = ['ghp', '_', 'x'.repeat(36)].join('');
    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-pt-secret',
        laneId: 'lane-secret',
        ownedPaths: 'packages/example-secret',
        pullRequestTitle: secret,
      }),
    ]);
    expect(registered.code).toBe(1);
    expect(JSON.parse(registered.out)).toEqual({ outcome: 'refused', reason: 'invalid-pull-request-title' });
    expect(registered.out).not.toContain(secret);
    expect(registered.err).not.toContain(secret);
  });

  it('work-order register stores the pull request title and inspect returns it', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const title = 'Add the registration title';
    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-pt-store',
        laneId: 'lane-store',
        ownedPaths: 'packages/example-store',
        pullRequestTitle: title,
      }),
    ]);
    expect(registered.code).toBe(0);
    expect((JSON.parse(registered.out).workOrder as Record<string, unknown>).pullRequestTitle).toBe(title);

    const inspection = await inspectOrder(runtime, 'wo-pt-store');
    expect(inspection.outcome).toBe('found');
    expect((inspection.workOrder as Record<string, unknown>).pullRequestTitle).toBe(title);
  });

  it('work-order rerun copies the source pull request title', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const title = 'Copy this title';
    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-pt-src',
        laneId: 'lane-src',
        ownedPaths: 'packages/example-src',
        pullRequestTitle: title,
      }),
    ]);
    expect(registered.code).toBe(0);

    const stopped = await cli(runtime, [
      'work-order',
      'close',
      '--work-order-id',
      'wo-pt-src',
      '--state',
      'stopped',
      '--yes',
    ]);
    expect(stopped.code).toBe(0);

    const rerun = await cli(runtime, [
      'work-order',
      'rerun',
      '--from',
      'wo-pt-src',
      '--work-order-id',
      'wo-pt-dst',
      '--yes',
    ]);
    expect(rerun.code).toBe(0);

    const inspection = await inspectOrder(runtime, 'wo-pt-dst');
    expect(inspection.outcome).toBe('found');
    expect((inspection.workOrder as Record<string, unknown>).pullRequestTitle).toBe(title);
  });

  it('work-order register omits pullRequestTitle when the flag is absent', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-pull-request-title-'));
    tempStateDirs.push(stateDir);
    const runtime = createFleetCliRuntime({ stateDir });
    await registerProfile(runtime);

    const registered = await cli(runtime, [
      ...registerJsonArg({
        workOrderId: 'wo-pt-omit',
        laneId: 'lane-omit',
        ownedPaths: 'packages/example-omit',
      }),
    ]);
    expect(registered.code).toBe(0);

    const inspection = await inspectOrder(runtime, 'wo-pt-omit');
    expect(inspection.outcome).toBe('found');
    expect(inspection.workOrder as Record<string, unknown>).not.toHaveProperty('pullRequestTitle');
  });
});
