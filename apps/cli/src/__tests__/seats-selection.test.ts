/**
 * `fleet-v2 seats show | next | take` over a composed runtime on a temporary
 * state directory: exit codes, what is printed, and that only `take` writes a
 * rotation ticket.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import type { FleetInstallation } from '@fleet/installation';
import { SeatTicketRepositoryAdapter } from '@fleet/work-execution';
import type { WorkOrderRecord } from '@fleet/work-execution';

import { createFleetCliRuntime } from '../composition.js';
import { runCli, type CliIo } from '../index.js';
import type { SeatsCliOptions } from '../seats.js';

const PROJECT_ID = 'proj-seats';
const WORK_ORDER_ID = 'wo-seats';

const createdDirs: string[] = [];

afterAll(() => {
  for (const directory of createdDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function installationWith(reviewerHealth: 'healthy' | 'unhealthy'): FleetInstallation {
  return {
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
      { id: 'impl-one', tool: 'opencode', model: 'provider-a/glm-5.3', roles: ['implementer'], costClass: 'paid' },
      {
        id: 'review-one',
        tool: 'opencode',
        model: 'provider-b/gpt-6.1',
        roles: ['reviewer'],
        costClass: 'paid',
        health: reviewerHealth,
      },
    ],
    chains: { implementer: [{ seatId: 'impl-one' }], reviewer: [{ seatId: 'review-one' }] },
    policy: { useFreeSeats: false },
  };
}

const WORK_ORDER: WorkOrderRecord = {
  id: WORK_ORDER_ID,
  projectId: PROJECT_ID,
  taskId: 'task-seats',
  laneId: 'lane-seats',
  repository: 'github.com/org/repo',
  state: 'implementing',
  revision: 1,
  baseCommit: 'abc123',
  ownedPaths: ['src/'],
  policyRevision: 'pol-1',
  prerequisiteWorkOrderIds: [],
  createdAtIso: '2026-10-15T10:00:00Z',
  updatedAtIso: '2026-10-15T10:00:00Z',
};

async function composed(reviewerHealth: 'healthy' | 'unhealthy' = 'healthy') {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-cli-seats-selection-'));
  createdDirs.push(stateDir);
  const rt = createFleetCliRuntime({ installation: installationWith(reviewerHealth), stateDir });
  await rt.execution.workOrderRepository.saveWorkOrder(WORK_ORDER);
  const ticket = async () =>
    (await new SeatTicketRepositoryAdapter({ stateDir, readOnly: true }).findSeatTicket(PROJECT_ID, 'review'))
      ?.ticket ?? 0;
  return { rt, stateDir, ticket };
}

/** Every file under the directory with its bytes. */
function storeBytes(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(directory, file)] = readFileSync(file, 'base64');
    }
  }
  return files;
}

async function run(
  argv: readonly string[],
  runtime: ReturnType<typeof createFleetCliRuntime> | undefined,
  seatsOptions?: SeatsCliOptions,
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIo = { stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) };
  const code = await runCli(argv, io, runtime, undefined, undefined, undefined, seatsOptions);
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

/** Ports that record every call and answer what the test says. */
function fakePorts(answer: unknown) {
  return {
    readSeatCatalog: { execute: vi.fn(async () => answer as never) },
    previewSeatSelection: { execute: vi.fn(async () => answer as never) },
    commitSeatSelection: { commitSeatSelection: vi.fn(async () => answer as never) },
    workOrderRepository: { findWorkOrderById: vi.fn(async () => WORK_ORDER) },
  };
}

const NEXT = ['seats', 'next', '--projectId', PROJECT_ID, '--role', 'review'];
const TAKE = ['seats', 'take', '--role', 'review', '--workOrder', WORK_ORDER_ID, '--kind', 'code-review'];

describe('fleet-v2 seats show, next and take', () => {
  it('a seats usage error exits 2 and writes nothing', async () => {
    const lane = await composed();
    const before = storeBytes(lane.stateDir);
    const ports = fakePorts({ outcome: 'ok' });
    const bad = [
      ['seats', 'show', 'extra'],
      ['seats', 'show', '--bogus'],
      ['seats', 'show', '--__proto__', 'x'],
      ['seats', 'show', '--constructor'],
      ['seats', 'next', '--role', 'review'],
      ['seats', 'next', '--projectId', PROJECT_ID],
      ['seats', 'next', '--projectId', '__proto__', '--role', 'review'],
      ['seats', 'next', '--projectId', PROJECT_ID, '--role', 'pre-merge'],
      [...NEXT, '--round', 'x'],
      [...NEXT, '--round', '-1'],
      [...NEXT, '--round', '99999999999999999999'],
      [...NEXT, '--kind', 'prototype'],
      [...NEXT, '--role', 'fix'],
      [...NEXT, '--workOrderId'],
      [...NEXT, '--json=yes'],
      ['seats', 'take', '--role', 'review', '--workOrder', WORK_ORDER_ID],
      ['seats', 'take', '--role', 'review', '--kind', 'code-review'],
      ['seats', 'take', '--role', 'pre-merge', '--workOrder', WORK_ORDER_ID, '--kind', 'code-review'],
    ];
    for (const argv of bad) {
      const result = await run(argv, lane.rt, { selection: ports });
      expect({ argv, code: result.code, stdout: result.stdout }).toEqual({ argv, code: 2, stdout: '' });
      expect(result.stderr).toContain('Usage: fleet-v2 seats show');
    }
    expect(ports.readSeatCatalog.execute).not.toHaveBeenCalled();
    expect(ports.previewSeatSelection.execute).not.toHaveBeenCalled();
    expect(ports.commitSeatSelection.commitSeatSelection).not.toHaveBeenCalled();
    expect(storeBytes(lane.stateDir)).toEqual(before);
  });

  it('seats show reports an unreadable catalogue', async () => {
    const bare = createFleetCliRuntime({});
    const absent = await run(['seats', 'show', '--json'], bare);
    expect(absent.code).toBe(1);
    expect(JSON.parse(absent.stdout)).toMatchObject({ outcome: 'absent' });
    expect(JSON.parse(absent.stdout)).not.toHaveProperty('catalog');

    const unknown = await run(['seats', 'show'], bare, {
      selection: fakePorts({ outcome: 'unknown', reason: 'seat-catalog-unreadable' }),
    });
    expect(unknown).toEqual({ code: 1, stdout: '', stderr: 'unknown: seat-catalog-unreadable\n' });

    for (const answer of [null, 'ok', { length: 1e12 }]) {
      const result = await run(['seats', 'show'], bare, { selection: fakePorts(answer) });
      expect(result).toEqual({ code: 1, stdout: '', stderr: 'refused: unreadable-answer\n' });
    }
  });

  it('seats show prints the catalogue of each role', async () => {
    const lane = await composed();
    const text = await run(['seats', 'show'], lane.rt);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain('first-pass: impl-one (provider-a/glm-5.3 on opencode)\n');
    expect(text.stdout).toContain('review: review-one (provider-b/gpt-6.1 on opencode)\n');

    const json = await run(['seats', 'show', '--json'], lane.rt);
    expect(JSON.parse(json.stdout)).toMatchObject({ outcome: 'ok', unhealthySeatIds: [] });
  });

  it('seats next writes nothing', async () => {
    const lane = await composed();
    const before = storeBytes(lane.stateDir);
    const selected = await run([...NEXT, '--kind', 'code-review', '--workOrderId', WORK_ORDER_ID], lane.rt);
    expect(selected).toEqual({
      code: 0,
      stdout: 'selected: review-one (provider-b/gpt-6.1 on opencode)\n',
      stderr: '',
    });
    expect(storeBytes(lane.stateDir)).toEqual(before);

    const exhaustedLane = await composed('unhealthy');
    const exhaustedBefore = storeBytes(exhaustedLane.stateDir);
    const exhausted = await run([...NEXT, '--json'], exhaustedLane.rt);
    expect(exhausted.code).toBe(1);
    expect(JSON.parse(exhausted.stdout)).toMatchObject({ outcome: 'exhausted' });
    expect(storeBytes(exhaustedLane.stateDir)).toEqual(exhaustedBefore);
  });

  it('seats take refuses other roles and unknown work orders', async () => {
    const lane = await composed();
    const before = storeBytes(lane.stateDir);
    for (const role of ['first-pass', 'fix']) {
      const result = await run(
        ['seats', 'take', '--role', role, '--workOrder', WORK_ORDER_ID, '--kind', 'code-review'],
        lane.rt,
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('--role must be one of review, pre-merge');
    }
    const unknown = await run(
      ['seats', 'take', '--role', 'review', '--workOrder', 'wo-none', '--kind', 'code-review'],
      lane.rt,
    );
    expect(unknown).toEqual({ code: 1, stdout: '', stderr: 'refused: work-order-not-found\n' });
    expect(await lane.ticket()).toBe(0);
    expect(storeBytes(lane.stateDir)).toEqual(before);
  });

  it('seats take commits one review ticket and prints the seat', async () => {
    const lane = await composed();
    const result = await run(TAKE, lane.rt);
    expect(result).toEqual({
      code: 0,
      stdout: 'selected: review-one (provider-b/gpt-6.1 on opencode) ticket 0\n',
      stderr: '',
    });
    expect(await lane.ticket()).toBe(1);
  });

  it('forwards the kind only for a review take', async () => {
    const ports = fakePorts({ outcome: 'selected', seat: { id: 'review-one', model: 'provider-b/gpt-6.1' } });
    const options = { selection: ports };
    const review = await run(TAKE, createFleetCliRuntime({}), options);
    expect(review.code).toBe(0);
    expect(ports.commitSeatSelection.commitSeatSelection.mock.calls).toEqual([
      [{ projectId: PROJECT_ID, role: 'review', workOrderId: WORK_ORDER_ID, kind: 'code-review' }],
    ]);

    const preMerge = await run(
      ['seats', 'take', '--role', 'pre-merge', '--workOrder', WORK_ORDER_ID, '--kind', 'pre-merge'],
      createFleetCliRuntime({}),
      options,
    );
    expect(preMerge.code).toBe(0);
    expect(ports.commitSeatSelection.commitSeatSelection.mock.calls).toEqual([
      [{ projectId: PROJECT_ID, role: 'review', workOrderId: WORK_ORDER_ID, kind: 'code-review' }],
      [{ projectId: PROJECT_ID, role: 'pre-merge', workOrderId: WORK_ORDER_ID }],
    ]);
  });

  it('forwards the preview ids and a numeric round', async () => {
    const ports = fakePorts({ outcome: 'selected', seat: { id: 'review-one', model: 'provider-b/gpt-6.1' } });
    const result = await run(
      [
        ...NEXT,
        '--kind', 'code-review',
        '--workOrderId', WORK_ORDER_ID,
        '--attemptId', 'att-1',
        '--round', '3',
      ],
      createFleetCliRuntime({}),
      { selection: ports },
    );
    expect(result.code).toBe(0);
    expect(ports.previewSeatSelection.execute.mock.calls).toEqual([
      [{
        projectId: PROJECT_ID,
        role: 'review',
        kind: 'code-review',
        workOrderId: WORK_ORDER_ID,
        attemptId: 'att-1',
        round: 3,
      }],
    ]);
    expect(ports.readSeatCatalog.execute).not.toHaveBeenCalled();
    expect(ports.commitSeatSelection.commitSeatSelection).not.toHaveBeenCalled();
  });

  it('seats take asks for a pre-merge seat by role, without a kind', async () => {
    const ports = fakePorts({ outcome: 'refused', code: 'no-seat-plan', reason: 'no-plan' });
    const result = await run(
      ['seats', 'take', '--role', 'pre-merge', '--workOrder', WORK_ORDER_ID, '--kind', 'pre-merge'],
      createFleetCliRuntime({}),
      { selection: ports },
    );
    expect(result).toEqual({ code: 1, stdout: '', stderr: 'refused: no-plan\n' });
    expect(ports.commitSeatSelection.commitSeatSelection.mock.calls).toEqual([
      [{ projectId: PROJECT_ID, role: 'pre-merge', workOrderId: WORK_ORDER_ID }],
    ]);
  });
});
