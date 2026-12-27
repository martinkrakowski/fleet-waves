import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import {
  CloseWorkOrderUseCase,
  laneRunConductEntry,
  laneRunResultEntry,
  laneRunStopKey,
  type CloseWorkOrderDependencies,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
  type LaneRunStateValue,
  type PullRequestSnapshot,
  type WorkOrderRecord,
} from '@fleet/work-execution';

import { createFleetCliRuntime, type FleetCliRuntime } from '../composition.js';
import { conductorCommand, type ConductorCliOptions } from '../conductor.js';
import type { CliIo } from '../index.js';

const NOW = '2026-12-27T12:00:00.000Z';
const RUN = 'run-00000000000000000000000001';
const ORDER_ID = 'wo-replaced';
const SHA = 'c'.repeat(40);
const HEAD = 'b'.repeat(40);
const ARGV = ['--run', RUN, '--pr', '12', '--merge-sha', SHA];
const CLI_ENTRY = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));

const ORDER = {
  id: ORDER_ID,
  projectId: 'project-1',
  taskId: 'task-1',
  laneId: 'lane-feature-x',
  repository: 'https://github.com/example/project.git',
  baseCommit: 'd'.repeat(40),
  ownedPaths: ['src/owned'],
  policyRevision: 'policy-1',
  prerequisiteWorkOrderIds: [],
  state: 'approved',
  revision: 1,
  createdAtIso: NOW,
  updatedAtIso: NOW,
} as unknown as WorkOrderRecord;

const RUN_RECORD = {
  version: 1,
  runId: RUN,
  workOrderId: ORDER_ID,
  tier: 2,
  seatPlanRef: 'e'.repeat(64),
  cursors: { 'first-pass': 0, fix: null, review: null },
  round: 0,
  prNumber: null,
  parkCount: 1,
  lease: null,
  revision: 1,
  runPolicyRevision: 'policy-1',
  attemptIds: ['attempt-1'],
  branchName: 'fleet/recorded-branch',
  parked: { reason: 'gate-unrelated', qualifier: null, parkedFrom: 'gating', questionId: null },
} as unknown as LaneRunRecord;

const REPLACEMENT: PullRequestSnapshot = {
  number: 12,
  state: 'merged',
  mergeState: 'unknown',
  headSha: HEAD,
  headRef: 'takeover/feature-x-00000001',
  baseRef: 'main',
  isCrossRepository: false,
  headRepositoryOwner: 'Example',
  mergedAtIso: NOW,
  closedAtIso: NOW,
  mergeCommitSha: SHA,
};

const OWN: PullRequestSnapshot = {
  ...REPLACEMENT,
  number: 7,
  state: 'closed',
  headRef: 'fleet/recorded-branch',
  mergedAtIso: null,
  mergeCommitSha: null,
};

const BODY = `Work order: ${ORDER_ID}\n\n## What\n`;

const conductEntry = (state: LaneRunStateValue, index = 0): LaneRunJournalEntryRecord =>
  laneRunConductEntry(`0000000000000000000000000${index}`, RUN, state, NOW);

const stopKeyResult = laneRunStopKey(RUN, 'cli');
if (!stopKeyResult.ok) {
  throw new Error('the fixture needs a stop key');
}
const STOP_KEY = stopKeyResult.key;

const STOP_INTENT: LaneRunJournalEntryRecord = {
  ...conductEntry('parked', 8),
  kind: 'intent',
  key: STOP_KEY,
  mode: 'graceful',
  expectedRevision: 1,
  state: null,
};

interface SetupOptions {
  readonly state?: LaneRunStateValue;
  readonly orderState?: WorkOrderRecord['state'];
  readonly replacement?: Partial<PullRequestSnapshot>;
  readonly own?: Partial<PullRequestSnapshot> | null;
  readonly body?: string;
  readonly files?: readonly string[];
}

/** A fake runtime whose stop writes the intent the real one writes, over one journal in memory. */
function setup(options: SetupOptions = {}) {
  const journal: LaneRunJournalEntryRecord[] = [conductEntry(options.state ?? 'parked')];
  const own = options.own === null
    ? { outcome: 'not-found' }
    : { outcome: 'found', pullRequest: { ...OWN, ...options.own } };
  const forge = {
    readPullRequest: vi.fn(async (request: { ref: { kind: string } }): Promise<unknown> =>
      request.ref.kind === 'number'
        ? { outcome: 'found', pullRequest: { ...REPLACEMENT, ...options.replacement } }
        : own),
    readPullRequestBody: vi.fn(async (): Promise<unknown> => ({ outcome: 'found', body: options.body ?? BODY })),
    readPullRequestChangedFiles: vi.fn(async (): Promise<unknown> => ({ outcome: 'found', files: options.files ?? ['src/owned/a.ts'] })),
  };
  const getRun = vi.fn(async (): Promise<LaneRunRecord | null> => RUN_RECORD);
  const listForRun = vi.fn(async () => [...journal]);
  const readOrder = vi.fn(async (): Promise<WorkOrderRecord | null> => ({ ...ORDER, state: options.orderState ?? 'approved' }));
  const readLease = vi.fn(async (): Promise<unknown> => null);
  const requestLaneRunStop = vi.fn(async (_request: unknown) => {
    journal.push(STOP_INTENT);
    return { result: { outcome: 'stop-recorded' }, auditGap: false };
  });
  const closeWorkOrder = vi.fn(async (_request: unknown): Promise<unknown> => ({ outcome: 'closed', workOrderId: ORDER_ID, state: 'merged', revision: 2 }));
  const runtime = {
    execution: { readSeatWorkOrder: readOrder, forgeRead: forge, closeWorkOrder: { withGuards: () => ({ closeWorkOrder }) } },
    conductor: {
      laneRunRepository: { get: getRun },
      laneRunJournal: { listForRun },
      driverLease: { read: readLease },
      requestLaneRunStop: { requestLaneRunStop },
      newUlid: () => '00000000000000000000000009',
    },
  } as unknown as FleetCliRuntime;
  return { runtime, journal, forge, getRun, listForRun, readOrder, readLease, requestLaneRunStop, closeWorkOrder };
}

type Current = ReturnType<typeof setup>;

async function close(runtime: FleetCliRuntime, argv: readonly unknown[], options: ConductorCliOptions) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (text) => void out.push(text), stderr: (text) => void err.push(text) };
  const code = await conductorCommand(['takeover-close', ...argv] as readonly string[], io, runtime, options);
  const stdout = out.join('');
  return { code, stdout, stderr: err.join(''), document: stdout === '' ? null : JSON.parse(stdout) };
}

async function withFolder(use: (stateDir: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'fleet-takeover-close-'));
  try {
    await mkdir(join(root, 'state'));
    await use(join(root, 'state'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Stores one parked run and its approved work order. */
async function writeStores(stateDir: string): Promise<void> {
  await writeFile(join(stateDir, 'lane-runs.json'), JSON.stringify([RUN_RECORD]));
  await writeFile(join(stateDir, 'run-journal.json'), JSON.stringify([conductEntry('parked')]));
  await writeFile(join(stateDir, 'work-orders.json'), JSON.stringify([ORDER]));
}

/** Runs the command with `--yes` on a fresh state folder. */
async function closeYes(current: Current) {
  let answer: Awaited<ReturnType<typeof close>> | undefined;
  await withFolder(async (stateDir) => {
    answer = await close(current.runtime, [...ARGV, '--yes'], { stateDir, now: () => NOW });
  });
  return answer!;
}

/** The command with `--yes` refuses with `reason`, records no stop and closes nothing. */
async function expectRefused(current: Current, reason: string) {
  const answer = await closeYes(current);
  expect(answer.document).toMatchObject({ outcome: 'refused', reason });
  expect(answer.code).toBe(1);
  expect(current.requestLaneRunStop).not.toHaveBeenCalled();
  expect(current.closeWorkOrder).not.toHaveBeenCalled();
  return answer.document;
}

describe('conductor takeover-close', () => {
  it('names the next step and changes nothing without --yes', async () => {
    const cases = [
      [setup(), 'next-step', 'record-stop', 'parked'],
      [setup({ state: 'stopped', orderState: 'stopped' }), 'next-step', 'close-work-order', 'stopped'],
      [setup({ state: 'merged' }), 'next-step', 'close-work-order', 'merged'],
      [setup({ state: 'stopped', orderState: 'merged' }), 'next-step', 'nothing-left', 'stopped'],
    ] as const;
    await withFolder(async (stateDir) => {
      for (const [current, outcome, step, runState] of cases) {
        const answer = await close(current.runtime, ARGV, { stateDir, now: () => NOW });
        expect(answer.code).toBe(0);
        expect(answer.document).toMatchObject({ outcome, step, runState, runId: RUN, workOrderId: ORDER_ID, extraFiles: [] });
        expect(current.requestLaneRunStop).not.toHaveBeenCalled();
        expect(current.closeWorkOrder).not.toHaveBeenCalled();
        expect(current.readLease).not.toHaveBeenCalled();
      }
      expect(await readdir(stateDir)).toEqual([]);
    });
  });

  it('reads both pull requests, the body and the files in the repository of the work order', async () => {
    const current = setup();
    await withFolder(async (stateDir) => void await close(current.runtime, ARGV, { stateDir }));
    const repository = { owner: 'example', repo: 'project' };
    expect(current.forge.readPullRequest.mock.calls).toEqual([
      [{ ref: { kind: 'number', number: 12 }, repository }],
      [{ ref: { kind: 'branch', branchName: 'fleet/recorded-branch' }, repository }],
    ]);
    expect(current.forge.readPullRequestBody).toHaveBeenCalledWith({ pullRequestNumber: 12, repository });
    expect(current.forge.readPullRequestChangedFiles).toHaveBeenCalledWith({ pullRequestNumber: 12, repository });
  });

  it('refuses a replacement that is not merged with the named commit', async () => {
    for (const replacement of [
      { state: 'open', mergeCommitSha: null },
      { state: 'closed', mergeCommitSha: null },
      { mergeCommitSha: 'a'.repeat(40) },
    ] as const) {
      await expectRefused(setup({ replacement }), 'replacement-not-merged');
    }
    const missing = setup();
    missing.forge.readPullRequest.mockResolvedValue({ outcome: 'not-found' });
    await expectRefused(missing, 'replacement-not-merged');
    // The same commit in capitals is the same commit.
    const capitals = await closeYes(setup({ replacement: { mergeCommitSha: SHA.toUpperCase() } }));
    expect(capitals.document.outcome).toBe('stop-recorded');
  });

  it('refuses a merged pull request that names another work order and records nothing', async () => {
    const cases: readonly SetupOptions[] = [
      { body: 'Work order: wo-other\n' },
      { body: `Work order: ${ORDER_ID}-2\n` },
      { body: 'No line at all' },
      { body: `${BODY}Work order: wo-other\n` },
      { body: `${BODY}Work order: ${ORDER_ID}\n` },
      { replacement: { baseRef: 'release' } },
      { replacement: { isCrossRepository: true } },
      { replacement: { headRepositoryOwner: 'someone-else' } },
    ];
    for (const options of cases) {
      await expectRefused(setup(options), 'replacement-not-bound');
    }
    expect((await closeYes(setup({ body: `Text\r\nWork order: ${ORDER_ID}\r\n` }))).document.outcome).toBe('stop-recorded');
  });

  it('refuses a running run and one resumed before the guard', async () => {
    const running = setup({ state: 'running' });
    await expectRefused(running, 'run-not-parked');
    expect(running.forge.readPullRequest).not.toHaveBeenCalled();
    const parked = [conductEntry('parked')];
    const resumeAsked = { ...STOP_INTENT, key: `${RUN}/resume/cli/1`, mode: null };
    for (const later of [
      [...parked, conductEntry('running', 1)],
      [...parked, conductEntry('merged', 1)],
      [...parked, conductEntry('stopped', 1)],
      [...parked, resumeAsked],
    ]) {
      const current = setup();
      current.listForRun.mockResolvedValueOnce(parked).mockResolvedValueOnce(later);
      await expectRefused(current, 'run-changed');
    }
  });

  it('refuses while the pull request of the run is open and records nothing', async () => {
    for (const state of ['parked', 'stopped'] as const) {
      const document = await expectRefused(setup({ state, own: { state: 'open' } }), 'replaced-pull-request-open');
      expect(document).toMatchObject({
        step: 'close-replaced-pull-request',
        command: "gh pr close 7 -R 'example/project'",
      });
    }
  });

  it('refuses before the stop what the close of a stopped work order would refuse', async () => {
    const cases: readonly [SetupOptions, string, readonly string[]][] = [
      [{ replacement: { headRef: 'takeover/other' } }, 'replacement-branch-not-bound', []],
      [{ replacement: { headRef: 'takeover/feature-xy' } }, 'replacement-branch-not-bound', []],
      [{ files: [] }, 'replacement-files-not-owned', []],
      [{ files: ['docs/a.md'] }, 'replacement-files-not-owned', ['docs/a.md']],
      [{ files: ['src/owned/a.ts', 'docs/a.md'] }, 'replacement-extra-files', ['docs/a.md']],
    ];
    for (const [options, reason, extraFiles] of cases) {
      for (const ended of [{}, { state: 'stopped', orderState: 'stopped' }] as const) {
        const current = setup({ ...options, ...ended });
        const document = await expectRefused(current, reason);
        expect(document.extraFiles).toEqual(extraFiles);
        await withFolder(async (stateDir) => {
          const dryRun = await close(current.runtime, ARGV, { stateDir, now: () => NOW });
          expect(dryRun.document).toEqual(document);
          expect(dryRun.code).toBe(1);
        });
      }
    }
  });

  it('goes on when the pull request of the run was marked as merged with the replacing one', async () => {
    const current = setup({ own: { state: 'merged', mergedAtIso: NOW, mergeCommitSha: SHA } });
    expect((await closeYes(current)).document.outcome).toBe('stop-recorded');
    expect(current.requestLaneRunStop).toHaveBeenCalledTimes(1);
  });

  it('goes on when the run never had a pull request', async () => {
    expect((await closeYes(setup({ own: null }))).document.outcome).toBe('stop-recorded');
  });

  it('refuses when the named pull request is the one of the run and names the other command', async () => {
    const document = await expectRefused(setup({ own: { number: 12, state: 'merged' } }), 'same-pull-request');
    expect(document.command).toBe(
      `fleet-v2 conductor close-work-order --work-order-id '${ORDER_ID}' --pr 12 --merge-sha ${SHA} --yes`,
    );
  });

  it('tells an ended run named with its own pull request what is still open', async () => {
    const own = { number: 12, state: 'merged', headRef: 'fleet/recorded-branch' } as const;
    for (const state of ['stopped', 'merged'] as const) {
      const done = await closeYes(setup({ state, orderState: 'merged', own, replacement: own }));
      expect(done.document).toMatchObject({ outcome: 'next-step', step: 'nothing-left' });
      expect(done.code).toBe(0);
      const document = await expectRefused(setup({ state, own, replacement: own }), 'same-pull-request');
      expect(document.command).toContain(`--pr 12 --merge-sha ${SHA} --yes`);
      await expectRefused(setup({ state, own, replacement: { ...own, state: 'open' } }), 'replacement-not-merged');
    }
    // The other command refuses a stopped work order, so it is not named for one.
    const stopped = await expectRefused(setup({ state: 'stopped', orderState: 'stopped', own, replacement: own }), 'replacement-branch-not-bound');
    expect(stopped).not.toHaveProperty('command');
  });

  it('records one graceful stop for a parked run and none on a second call', async () => {
    await withFolder(async (stateDir) => {
      await writeStores(stateDir);
      // The real stores and the real stop; only the forge is a fake.
      const composed = createFleetCliRuntime({ stateDir });
      const runtime = {
        ...composed,
        execution: { ...composed.execution, forgeRead: setup().forge },
      } as unknown as FleetCliRuntime;
      const stops = async () =>
        (await composed.conductor.laneRunJournal.listForRun(RUN)).filter((entry) => entry.kind === 'intent');
      const options = { stateDir, now: () => NOW };
      const first = await close(runtime, [...ARGV, '--yes'], options);
      expect(first.document).toMatchObject({ outcome: 'stop-recorded', step: 'wait-for-the-pass' });
      expect(first.code).toBe(0);
      expect(await stops()).toMatchObject([{ key: STOP_KEY, mode: 'graceful', runId: RUN }]);
      const journal = await readFile(join(stateDir, 'run-journal.json'), 'utf8');
      const second = await close(runtime, [...ARGV, '--yes'], options);
      expect(second.document).toMatchObject({ outcome: 'next-step', step: 'wait-for-the-pass' });
      expect(second.code).toBe(0);
      expect(await stops()).toHaveLength(1);
      expect(await readFile(join(stateDir, 'run-journal.json'), 'utf8')).toBe(journal);
    });
  });

  it('records no second stop when one appears before the guard', async () => {
    const current = setup();
    const parked = [conductEntry('parked')];
    current.listForRun.mockResolvedValueOnce(parked).mockResolvedValueOnce([...parked, STOP_INTENT]);
    const answer = await closeYes(current);
    expect(answer.document).toMatchObject({ outcome: 'next-step', step: 'wait-for-the-pass' });
    expect(answer.code).toBe(0);
    expect(current.requestLaneRunStop).not.toHaveBeenCalled();
  });

  it('refuses when the stop is refused or only an answered one is on record', async () => {
    const refused = setup();
    refused.requestLaneRunStop.mockResolvedValue({ result: { outcome: 'refused' }, auditGap: false });
    const answered = setup();
    answered.journal.push(STOP_INTENT, laneRunResultEntry('00000000000000000000000007', RUN, STOP_KEY, 'completed', null, NOW));
    answered.requestLaneRunStop.mockResolvedValue({ result: { outcome: 'already-requested' }, auditGap: false });
    for (const current of [refused, answered]) {
      const answer = await closeYes(current);
      expect(answer.document).toMatchObject({ outcome: 'refused', reason: 'stop-not-recorded' });
      expect(answer.code).toBe(1);
      expect(current.requestLaneRunStop).toHaveBeenCalledTimes(1);
    }
  });

  it('closes the work order of a stopped run through the existing external binding', async () => {
    for (const state of ['stopped', 'merged'] as const) {
      const current = setup({ state });
      const answer = await closeYes(current);
      expect(answer.document).toEqual({ outcome: 'closed', workOrderId: ORDER_ID, state: 'merged', revision: 2 });
      expect(answer.code).toBe(0);
      expect(current.closeWorkOrder.mock.calls).toEqual([[
        { workOrderId: ORDER_ID, state: 'merged', nowIso: NOW, pullRequestNumber: 12, mergeCommitSha: SHA, bindExternal: true },
      ]]);
      expect(current.requestLaneRunStop).not.toHaveBeenCalled();
    }
    const refusal = { outcome: 'refused', workOrderId: ORDER_ID, reason: 'pr-not-bound', extraFiles: ['docs/x.md'] };
    const refused = setup({ state: 'stopped' });
    refused.closeWorkOrder.mockResolvedValue(refusal);
    const answer = await closeYes(refused);
    expect(answer.document).toEqual(refusal);
    expect(answer.code).toBe(1);
  });

  it('closes through the real close after a real stop once the run has ended', async () => {
    await withFolder(async (stateDir) => {
      await writeStores(stateDir);
      // The real stores, the real stop and the real close; only the forge is a fake.
      const composed = createFleetCliRuntime({ stateDir });
      const { conductor, execution } = composed;
      const forgeRead = {
        ...setup().forge,
        readBaseBranchCiState: async () => ({ outcome: 'found', baseBranch: 'main', headSha: 'f'.repeat(40), state: 'green' }),
        containsCommit: async () => ({ outcome: 'answered', contains: true }),
      } as unknown as NonNullable<CloseWorkOrderDependencies['forgeRead']>;
      const closeWorkOrder = new CloseWorkOrderUseCase({
        workOrderRepo: execution.workOrderRepository,
        attemptRepo: execution.attemptRepository,
        executionJournal: execution.executionJournal,
        attemptJournal: execution.executionJournal,
        runRepo: conductor.laneRunRepository,
        runJournal: conductor.laneRunJournal,
        isProxy: types.isProxy,
        forgeRead,
      });
      const runtime = { ...composed, execution: { ...execution, forgeRead, closeWorkOrder } } as unknown as FleetCliRuntime;
      const options = { stateDir, now: () => NOW };
      expect((await close(runtime, [...ARGV, '--yes'], options)).document.outcome).toBe('stop-recorded');
      // The next pass of the conductor ends the run and stops its work order.
      await conductor.laneRunJournal.append(laneRunResultEntry('00000000000000000000000006', RUN, STOP_KEY, 'completed', null, NOW));
      await conductor.laneRunJournal.append(conductEntry('stopped', 7));
      await execution.workOrderRepository.saveWorkOrder({ ...ORDER, state: 'stopped', revision: 2 });
      const closed = await close(runtime, [...ARGV, '--yes'], options);
      expect(closed.document).toMatchObject({ outcome: 'closed', workOrderId: ORDER_ID, state: 'merged', revision: 3 });
      expect(closed.code).toBe(0);
      expect(await execution.workOrderRepository.findWorkOrderById(ORDER_ID)).toMatchObject({
        state: 'merged', mergeEvidence: { pullRequestNumber: 12, mergeCommitSha: SHA },
      });
      const repeated = await close(runtime, [...ARGV, '--yes'], options);
      expect(repeated.document).toMatchObject({ outcome: 'next-step', step: 'nothing-left' });
    });
  });

  it('does nothing more once the run has ended and the work order is merged', async () => {
    for (const state of ['stopped', 'merged'] as const) {
      const current = setup({ state, orderState: 'merged' });
      const answer = await closeYes(current);
      expect(answer.document).toMatchObject({ step: 'nothing-left', runState: state, workOrderState: 'merged' });
      expect(answer.code).toBe(0);
      expect(current.requestLaneRunStop).not.toHaveBeenCalled();
      expect(current.closeWorkOrder).not.toHaveBeenCalled();
    }
  });

  it('refuses under a live driver lease and when the forge cannot be read', async () => {
    const live = setup();
    const lease = { version: 1, holderId: 'driver', fence: 1, leaseUntilIso: '2026-12-27T12:05:00.000Z' };
    live.readLease.mockResolvedValue(lease);
    await expectRefused(live, 'driver-lease-live');
    live.readLease.mockResolvedValue({ ...lease, leaseUntilIso: '2026-12-27T11:55:00.000Z' });
    expect((await closeYes(live)).document.outcome).toBe('stop-recorded');

    const unavailable = { outcome: 'unavailable', reason: 'forge-failed' };
    const breaks: readonly ((forge: Current['forge']) => void)[] = [
      (forge) => forge.readPullRequest.mockResolvedValueOnce(unavailable),
      (forge) => forge.readPullRequest.mockResolvedValueOnce({ outcome: 'found', pullRequest: REPLACEMENT }).mockResolvedValueOnce(unavailable),
      (forge) => forge.readPullRequest.mockRejectedValue(new Error('lost')),
      (forge) => forge.readPullRequest.mockResolvedValue(null),
      (forge) => forge.readPullRequestBody.mockResolvedValue(unavailable),
      (forge) => forge.readPullRequestChangedFiles.mockResolvedValue({ outcome: 'unknown', reason: 'files-failed' }),
      (forge) => forge.readPullRequestChangedFiles.mockResolvedValue({ outcome: 'found', files: { 0: 'src/owned/a.ts', length: 1 } }),
    ];
    for (const breakForge of breaks) {
      const current = setup();
      breakForge(current.forge);
      await expectRefused(current, 'forge-unreadable');
    }
    await expectRefused(setup({ replacement: { mergeCommitSha: null } }), 'forge-unreadable');
    await expectRefused(setup({ replacement: { number: 13 } }), 'forge-unreadable');
  });

  it('refuses when a store cannot be read or a record is absent', async () => {
    const breaks: readonly [string, (current: Current) => void][] = [
      ['not-found', (current) => current.getRun.mockResolvedValue(null)],
      ['store-unreadable', (current) => current.getRun.mockRejectedValue(new Error('damaged'))],
      ['store-unreadable', (current) => current.listForRun.mockRejectedValue(new Error('damaged'))],
      ['store-unreadable', (current) => current.readOrder.mockRejectedValue(new Error('damaged'))],
      ['store-unreadable', (current) => current.readOrder.mockResolvedValue(null)],
    ];
    for (const [reason, breakStore] of breaks) {
      const current = setup();
      breakStore(current);
      await expectRefused(current, reason);
      expect(current.forge.readPullRequest).not.toHaveBeenCalled();
    }
  });

  it('lists the changed files outside the owned paths, at most twenty, in a named step and in refusals', async () => {
    const outside = Array.from({ length: 25 }, (_, index) => `docs/${index}.md`);
    const files = ['src/owned', 'src/owned/a.ts', 'src/ownedness.ts', 'src/owned/../b.ts', ...outside];
    const expected = ['src/ownedness.ts', 'src/owned/../b.ts', ...outside].slice(0, 20);
    const cases = [
      [setup({ files, state: 'stopped' }), { outcome: 'next-step', step: 'close-work-order' }, 0],
      [setup({ files }), { outcome: 'refused', reason: 'replacement-extra-files' }, 1],
      [setup({ files, own: { state: 'open' } }), { outcome: 'refused', reason: 'replaced-pull-request-open' }, 1],
    ] as const;
    await withFolder(async (stateDir) => {
      for (const [current, answered, code] of cases) {
        const answer = await close(current.runtime, ARGV, { stateDir, now: () => NOW });
        expect(answer.document).toMatchObject({ ...answered, extraFiles: expected });
        expect(answer.code).toBe(code);
        expect(current.requestLaneRunStop).not.toHaveBeenCalled();
      }
    });
  });

  it('rejects missing, malformed, unknown, repeated and reserved arguments as usage errors', async () => {
    const cases: readonly (readonly unknown[])[] = [
      [],
      ['--run', RUN],
      ['--run', RUN, '--pr', '12'],
      ['--run', RUN, '--pr', '12', '--merge-sha'],
      ['--run', 'not-a-run', '--pr', '12', '--merge-sha', SHA],
      ['--run', null, '--pr', '12', '--merge-sha', SHA],
      ['--run', RUN, '--pr', 12, '--merge-sha', SHA],
      ['--run', RUN, '--pr', '0', '--merge-sha', SHA],
      ['--run', RUN, '--pr', '9007199254740993', '--merge-sha', SHA],
      ['--run', RUN, '--pr', '12', '--merge-sha', 'abc'],
      [...ARGV, '--pr', '12'],
      [...ARGV, '--yes', '--yes'],
      [...ARGV, '--bind-external'],
      [...ARGV, 'extra'],
      [...ARGV, '--__proto__'],
      [...ARGV, 'constructor'],
      [`--run=${RUN}`, '--pr', '12', '--merge-sha', SHA],
    ];
    for (const argv of cases) {
      const current = setup();
      const answer = await close(current.runtime, argv, { stateDir: '/state' });
      expect([argv, answer.code, answer.stdout]).toEqual([argv, 2, '']);
      expect(answer.stderr).toContain('conductor takeover-close: usage:');
      expect(current.getRun).not.toHaveBeenCalled();
    }
    const current = setup();
    const noStateDir = await close(current.runtime, ARGV, {});
    expect(noStateDir.code).toBe(2);
    expect(noStateDir.stderr).toContain('needs a durable state directory');
    expect(current.getRun).not.toHaveBeenCalled();
  });

  /** Starts the real built command with `--yes` over a throwaway state folder. */
  function runBuilt(stateDir: string) {
    const env = { PATH: process.env['PATH'] ?? '', HOME: stateDir, TMPDIR: tmpdir() };
    const argv = [CLI_ENTRY, '--state-dir', stateDir, 'conductor', 'takeover-close', ...ARGV, '--yes'];
    const result = spawnSync(process.execPath, argv, { cwd: stateDir, encoding: 'utf8', env, timeout: 60_000 });
    return { document: JSON.parse(result.stdout), status: result.status };
  }

  it('the real built command refuses an unknown run', async () => {
    await withFolder(async (stateDir) => {
      const answer = runBuilt(stateDir);
      expect(answer.document).toEqual({ outcome: 'refused', reason: 'not-found', runId: RUN, extraFiles: null });
      expect(answer.status).toBe(1);
      expect(await readdir(stateDir)).toEqual([]);
    });
  }, 60_000);

  it('the real built command reads a stored run and refuses without a readable forge', async () => {
    await withFolder(async (stateDir) => {
      await writeStores(stateDir);
      const journal = await readFile(join(stateDir, 'run-journal.json'), 'utf8');
      const answer = runBuilt(stateDir);
      expect(answer.document).toEqual({
        outcome: 'refused', reason: 'forge-unreadable', runId: RUN, workOrderId: ORDER_ID,
        runState: 'parked', workOrderState: 'approved', extraFiles: null,
      });
      expect(answer.status).toBe(1);
      expect(await readFile(join(stateDir, 'run-journal.json'), 'utf8')).toBe(journal);
    });
  }, 60_000);
});
