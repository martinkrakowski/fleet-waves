/** A start whose lane folder is a git repository of its own, with real git and in-memory stores. No network. */
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { StartLaneRunRequest } from '../../../application/ports/in/StartLaneRunPort.in-port.js';
import { ReapLaneWorktreesUseCase } from '../../../application/use-cases/ReapLaneWorktreesUseCase.use-case.js';
import { ReapOrphanWorktreesUseCase } from '../../../application/use-cases/ReapOrphanWorktreesUseCase.use-case.js';
import { CancelPreparedAttemptUseCase } from '../../../application/use-cases/CancelPreparedAttemptUseCase.use-case.js';
import { StartLaneRunUseCase, type StartLaneRunDependencies } from '../../../application/use-cases/StartLaneRunUseCase.use-case.js';
import type { AttemptRecord, AttemptRunnerRecord } from '../../../domain/execution-records.js';
import type { LaneRunRecord } from '../../../domain/lane-run-records.js';
import { AttemptRepositoryAdapter } from '../AttemptRepositoryAdapter.adapter.js';
import { ExecutionJournalAdapter } from '../ExecutionJournalAdapter.adapter.js';
import { LaneRepositoryAdapter } from '../LaneRepositoryAdapter.adapter.js';
import { LaneRunJournalAdapter } from '../LaneRunJournalAdapter.adapter.js';
import { LaneRunRepositoryAdapter } from '../LaneRunRepositoryAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { WorkspaceAdapter } from '../WorkspaceAdapter.adapter.js';
import { StoppingExecutor, commitFile, git, setup } from './lane-repository-fixture.js';

// Every test runs a few dozen git commands, which a busy disk makes slow.
vi.setConfig({ testTimeout: 60_000 });

const RUN = 'run-01JB000000000000000000000A';
const ATTEMPT = 'attempt-start-1';
const BRANCH = `fleet/${RUN}`;
const NOW = '2026-12-30T10:00:00.000Z';
const DIGEST = 'd'.repeat(64);

type Form = 'worktree' | 'own';
interface Place {
  readonly hostName: string;
  readonly hostKind: 'opencode' | 'agy';
  readonly transport: 'local' | 'ssh';
  readonly sshAlias: string | null;
  readonly port: number | null;
}
const HOST: Place = { hostName: 'host-a', hostKind: 'opencode', transport: 'local', sshAlias: null, port: 4001 };

/** The stores live as long as the harness; the executor and the setting can change between two calls. */
function harness(options: { readonly place?: Place } = {}) {
  const place = options.place ?? HOST;
  const made = setup();
  // The lane tools' folder is no change of the lane, as in a real clone.
  writeFileSync(path.join(made.clone, '.git', 'info', 'exclude'), '.lane/\n');
  const attempts = new AttemptRepositoryAdapter();
  const runs = new LaneRunRepositoryAdapter();
  const slots = new ExecutionJournalAdapter();
  const journal = new LaneRunJournalAdapter({ verifyFence: async () => null });
  const now = {
    setting: 'own' as Form | undefined,
    executor: new LocalExecutor() as CommandExecutorPort,
    /** Runs around one step, once: `before` or `after` it the process is gone. */
    stop: null as null | { readonly step: string; readonly when: 'before' | 'after' },
  };
  const hosts: AttemptRunnerRecord[] = [];
  const commands: (readonly string[])[] = [];
  const executorForRecordedHost = (recorded: AttemptRunnerRecord) => {
    hosts.push(recorded);
    return {
      ok: true as const,
      executor: {
        run: (argv, runOptions) => {
          commands.push(argv);
          return now.executor.run(argv, runOptions);
        },
      } satisfies CommandExecutorPort,
    };
  };
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const stop = now.stop?.step === name ? now.stop : null;
    if (stop !== null) now.stop = null;
    if (stop?.when === 'before') throw new Error('stopped');
    const answer = await work();
    if (stop?.when === 'after') throw new Error('stopped');
    return answer;
  };
  let saves = 0;
  const cancel = new CancelPreparedAttemptUseCase({ attemptRepo: attempts, journal: slots });
  const workspace = new WorkspaceAdapter({ executorForRecordedHost } as never);
  const laneRepositoryPort = new LaneRepositoryAdapter({ executorForRecordedHost });
  const deps = {
    isProxy: types.isProxy,
    computeDigest: () => DIGEST,
    halt: { read: async () => ({ state: 'clear', record: null }) },
    workOrderRepo: { findWorkOrderById: async () => ({ id: 'wo-a', projectId: 'project-a', state: 'approved', ownedPaths: ['src'] }) },
    profileRead: {
      readProjectProfile: async () => ({
        projectId: 'project-a', status: 'active', repository: made.target.repositoryAddress, gateProcedures: [], revision: 1,
        clones: { [place.hostName]: { path: made.clone, worktreeRoot: made.target.worktreeRoot } },
      }),
    },
    capacity: {
      hostServesProject: () => ({ serves: true }),
      reserveFirst: async ({ attemptId, nowIso, seatTool }: { attemptId: string; nowIso: string; seatTool: 'opencode' | 'agy' }) => {
        await slots.saveCapacityReservation({
          id: `res-${attemptId}`, attemptId, hostId: place.hostName, slotIndex: 0, held: true, seatTool, ...place,
          worktreePath: made.lane, reservedAtIso: nowIso, releasedAtIso: null,
        });
        return { outcome: 'reserved', ...place, worktreePath: made.lane };
      },
    },
    executionJournal: slots,
    workspace,
    get laneRepository() { return now.setting; },
    laneRepositoryPort,
    prepareBrief: {
      prepareBriefPackage: ({ worktreePath }: { worktreePath: string }) => step('brief', async () => {
        // Only a folder that is there already gets a brief.
        expect(existsSync(path.join(worktreePath, '.git'))).toBe(true);
        mkdirSync(path.join(worktreePath, '.lane'), { recursive: true });
        writeFileSync(path.join(worktreePath, '.lane', 'brief.md'), 'brief');
        return { outcome: 'prepared', prepared: { attemptId: ATTEMPT, briefDigest: DIGEST, prosePath: `${worktreePath}/.lane/brief.md` } };
      }),
    },
    attemptRepo: {
      findAttemptById: (id: string) => attempts.findAttemptById(id),
      saveAttempt: (record: AttemptRecord) => {
        saves += 1;
        return step(`save-${saves}`, () => attempts.saveAttempt(record));
      },
    },
    runRepo: {
      get: (id: string) => runs.get(id),
      list: () => runs.list(),
      create: (record: LaneRunRecord) => step('run', () => runs.create(record)),
    },
    runJournal: journal,
    newEntryId: () => '01JB0000000000000000000099',
    cancelPreparedAttempt: cancel,
  } as unknown as StartLaneRunDependencies;
  const seat = { id: 'fp-1', model: 'model-1', tool: place.hostKind };
  const request = {
    runId: RUN, attemptId: ATTEMPT, tier: 2, runPolicyRevision: 'policy-1', nowIso: NOW,
    brief: {
      workOrderId: 'wo-a', projectId: 'project-a', taskId: 'task-1', laneId: 'lane-1', repository: 'repo-1', baseCommit: made.base,
      policyRevision: 'policy-1', modelAssignment: { model: 'model-1', variant: 'default', fallbackModel: 'model-2', seatTool: place.hostKind },
      proseMarkdown: '# Task\n', seatPlan: { version: 1, 'first-pass': [seat], fix: [seat], review: [] }, independentReviewer: 'reviewer-model-1',
      ownedPaths: ['src'], allowedPathPrefixes: ['src'], permissions: [], acceptanceChecks: [], expectedArtifacts: [],
      ownerDecisionReferences: [], contextDecisions: [], stepLimit: 40, timeLimitSeconds: 2700, resourceBounds: {},
      acceptanceSpec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', '--eval', 'process.exit(0)'] }] },
      prNotes: { hardToUndo: 'Nothing here is hard to undo', assumptions: 'The base branch is main', challengeThis: 'The order of the steps' },
    },
  } as unknown as StartLaneRunRequest;
  const useCase = new StartLaneRunUseCase(deps);
  return {
    ...made, now, hosts, commands, slots, attempts, runs, workspace, laneRepositoryPort,
    start: () => useCase.startLaneRun(request),
    abandon: () => useCase.abandonStart({ runId: RUN, attemptId: ATTEMPT, nowIso: NOW }),
    attempt: () => attempts.findAttemptById(ATTEMPT),
    listed: () => git(made.clone, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length,
    form: () => (existsSync(made.lane) ? (lstatSync(path.join(made.lane, '.git')).isDirectory() ? 'own' : 'worktree') : 'none'),
    /** The folders below the root but for the unfinished ones of a stopped call, which have a name of their own. */
    folders: () => readdirSync(made.target.worktreeRoot).filter((name) => !name.startsWith('.fleet-new-')),
  };
}
type Harness = ReturnType<typeof harness>;

const STARTED = { outcome: 'started', runId: RUN, attemptId: ATTEMPT };

/** One run, one attempt, one folder, all in the same form. */
async function expectStarted(h: Harness, form: Form, where = ''): Promise<void> {
  expect(h.form(), where).toBe(form);
  expect(h.folders(), where).toEqual(['lane-1']);
  expect(h.listed(), where).toBe(form === 'own' ? 1 : 2);
  expect(git(h.lane, 'symbolic-ref', 'HEAD'), where).toBe(`refs/heads/${BRANCH}`);
  const attempt = await h.attempt();
  expect(attempt?.laneFolder, where).toEqual(form === 'own' ? { form, baseCommit: h.base, receivedHead: null } : undefined);
  expect(attempt, where).toMatchObject({ state: 'intent-recorded', briefDigest: DIGEST, worktreePath: h.lane, baseCommit: h.base });
  expect((await h.attempts.listAllAttempts()).map(({ id }) => id), where).toEqual([ATTEMPT]);
  expect((await h.runs.list()).map(({ attemptIds }) => attemptIds), where).toEqual([[ATTEMPT]]);
  expect((await h.slots.listActiveReservations()).map(({ attemptId }) => attemptId), where).toEqual([ATTEMPT]);
}

describe('a start with a lane repository of its own', () => {
  it('records the form and the base before the folder is made, and the brief after it', async () => {
    const h = harness();
    h.now.stop = { step: 'save-1', when: 'after' };
    expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'attempt', reason: 'attempt-save-failed' });
    expect(await h.attempt()).toMatchObject({
      laneFolder: { form: 'own', baseCommit: h.base, receivedHead: null }, briefDigest: null, briefPackagePath: null,
    });
    expect([h.form(), git(h.clone, 'for-each-ref', 'refs/fleet')]).toEqual(['none', '']);
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'own');
    expect(git(h.lane, 'rev-parse', 'HEAD')).toBe(h.base);
    // The same call again answers the same and makes nothing.
    const before = h.commands.length;
    expect(await h.start()).toMatchObject(STARTED);
    expect(h.commands).toHaveLength(before);
  });

  it('is finished by the next call wherever a command stops, and never has a folder without its record', async () => {
    const whole = harness();
    const counter = new StoppingExecutor(Number.POSITIVE_INFINITY);
    whole.now.executor = counter;
    expect(await whole.start()).toMatchObject(STARTED);
    expect(counter.calls).toBeGreaterThan(25);
    for (let stopAt = 1; stopAt <= counter.calls; stopAt += 1) {
      const h = harness();
      const where = `command ${stopAt}`;
      h.now.executor = new StoppingExecutor(stopAt);
      expect(await h.start(), where).toMatchObject({ outcome: 'incomplete', step: 'worktree' });
      const recorded = (await h.attempt())?.laneFolder?.form;
      expect(['none', recorded], where).toContain(h.form());
      expect(await h.runs.list(), where).toEqual([]);
      h.now.executor = new LocalExecutor();
      // A changed setting does not change a start that has its record.
      if (recorded === 'own') h.now.setting = 'worktree';
      expect(await h.start(), where).toMatchObject(STARTED);
      await expectStarted(h, 'own', where);
    }
  }, 300_000);

  it.each([
    ['save-1', 'before'], ['save-1', 'after'], ['brief', 'before'], ['brief', 'after'], ['save-2', 'before'], ['save-2', 'after'],
    ['run', 'before'], ['run', 'after'],
  ] as const)('is finished by the next call after a stop at %s, %s it was done', async (step, when) => {
    const h = harness();
    h.now.stop = { step, when };
    const first = await h.start().catch(() => null);
    if (step === 'run' && when === 'after') expect(first).toMatchObject(STARTED);
    else expect(first === null || first.outcome === 'incomplete').toBe(true);
    if ((await h.attempt()) !== null) h.now.setting = 'worktree';
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'own');
  });

  it('makes the folder at the recorded base when the branch has moved on since', async () => {
    const h = harness();
    h.now.stop = { step: 'save-1', when: 'after' };
    await h.start();
    commitFile(path.join(h.root, 'origin'), 'four', 'four');
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'own');
    expect(git(h.lane, 'rev-parse', 'HEAD')).toBe(h.base);
  });

  it('fetches a base commit that the clone does not have yet, once', async () => {
    const h = harness();
    const newer = commitFile(path.join(h.root, 'origin'), 'four', 'four');
    expect(await h.start()).toMatchObject(STARTED);
    expect(git(h.lane, 'rev-parse', 'HEAD')).toBe(newer);
    expect((await h.attempt())?.laneFolder).toEqual({ form: 'own', baseCommit: newer, receivedHead: null });
    expect(h.commands.filter((argv) => argv.includes('fetch'))).toHaveLength(1);
  });

  it('refuses a path that something else has, records nothing and leaves it as it is', async () => {
    const h = harness();
    mkdirSync(h.lane);
    writeFileSync(path.join(h.lane, 'keep'), 'keep');
    expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'worktree', reason: 'worktree-path-exists-other' });
    expect(await h.attempt()).toBeNull();
    expect(readdirSync(h.lane)).toEqual(['keep']);
  });

  it('refuses with the reason of the clone when the recorded lane cannot be made, and never makes a worktree instead', async () => {
    const h = harness();
    git(h.clone, 'branch', BRANCH, h.base);
    for (const setting of ['own', 'worktree'] as const) {
      h.now.setting = setting;
      expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'worktree', reason: 'worktree-branch-exists-other: branch-exists' });
      expect([h.form(), h.listed()]).toEqual(['none', 1]);
    }
    expect(await h.abandon()).toEqual({ outcome: 'abandoned', capacity: 'released', attemptCancelled: true });
    expect(await h.slots.listActiveReservations()).toEqual([]);
    // The abandoned start is over: the way being free by now makes no folder for its cancelled attempt.
    git(h.clone, 'branch', '-D', BRANCH);
    expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'attempt', reason: 'attempt-differs' });
    expect([h.form(), await h.slots.listActiveReservations()]).toEqual(['none', []]);
  });

  it('does not make the folder at another path than the recorded one', async () => {
    const h = harness();
    h.now.stop = { step: 'save-1', when: 'after' };
    await h.start();
    const saved = (await h.attempt())!;
    const moved = harness();
    await moved.attempts.saveAttempt({ ...saved, worktreePath: `${moved.lane}-elsewhere`, baseCommit: moved.base, laneFolder: { form: 'own', baseCommit: moved.base, receivedHead: null } });
    expect(await moved.start()).toMatchObject({ outcome: 'incomplete', step: 'attempt', reason: 'attempt-differs' });
    expect([moved.form(), await moved.slots.listActiveReservations()]).toEqual(['none', []]);
  });

  it.each<[string, Place]>([
    ['another host', { hostName: 'host-b', hostKind: 'opencode', transport: 'ssh', sshAlias: 'host-b', port: 4002 }],
    ['a host of edit-only lanes', { hostName: 'host-c', hostKind: 'agy', transport: 'local', sshAlias: null, port: null }],
  ])('is made on %s, through that host alone', async (_name, place) => {
    const h = harness({ place });
    expect(await h.start()).toMatchObject({ ...STARTED, hostName: place.hostName });
    await expectStarted(h, 'own');
    expect(new Set(h.hosts.map(({ kind, hostName, host }) => JSON.stringify([kind, hostName, host])))).toEqual(
      new Set([JSON.stringify([place.hostKind, place.hostName, place.sshAlias])]),
    );
  });

  it('gives an edit-only lane a folder whose edits are committed and received like those of any other', async () => {
    const h = harness({ place: { hostName: 'host-c', hostKind: 'agy', transport: 'local', sshAlias: null, port: null } });
    expect(await h.start()).toMatchObject(STARTED);
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.invalid']] as const) git(h.lane, 'config', key, value);
    mkdirSync(path.join(h.lane, 'src'));
    writeFileSync(path.join(h.lane, 'src', 'new'), 'edit');
    const recordedHost = (await h.attempt())!.runner!;
    const committed = await h.workspace.commitLaneOutput({
      worktreePath: h.lane, expectedHead: h.base, attemptId: ATTEMPT, implementerModel: 'model-1', allowedPathPrefixes: ['src'], recordedHost,
    });
    expect(committed).toMatchObject({ outcome: 'committed' });
    const commit = git(h.lane, 'rev-parse', 'HEAD');
    expect(await h.laneRepositoryPort.receiveLaneCommit({ ...h.target, branchName: BRANCH, recordedHost, commit })).toEqual({ outcome: 'received' });
    expect(git(h.clone, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(commit);
  });
});

describe('a start with a lane repository that never got its run', () => {
  /** Both passes that remove lane folders, 60 days later, over the stores of the start; the work order is closed. */
  async function cleanUp(h: Harness) {
    const nowIso = '2027-02-28T10:00:00.000Z';
    const workOrder = { id: 'wo-a', projectId: 'project-a', state: 'stopped' };
    const profile = {
      projectId: 'project-a', status: 'active', repository: h.target.repositoryAddress, gateProcedures: [], revision: 1,
      clones: { [HOST.hostName]: { path: h.clone, worktreeRoot: h.target.worktreeRoot } },
    };
    const stores = {
      runRepo: h.runs, runJournal: { listForRun: async () => [], listForRuns: async () => new Map() }, executionJournal: h.slots, workspace: h.workspace,
      attemptRepo: h.attempts, workOrderRepo: { findWorkOrderById: async () => workOrder, listWorkOrdersByProject: async () => [workOrder] },
      profileRead: { readProjectProfile: async () => profile, listActiveProfiles: async () => [profile] },
      runnerForAttempt: { runnerForAttempt: () => ({ ok: true, runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) } }) },
      laneArchive: null, laneRepository: h.laneRepositoryPort,
    } as never;
    return [
      await new ReapLaneWorktreesUseCase(stores).reapLaneWorktrees({ dryRun: false, archiveUncollected: true, nowIso }),
      await new ReapOrphanWorktreesUseCase(stores).reapOrphanWorktrees({ dryRun: false, retentionHours: 1, nowIso }),
    ];
  }

  it('keeps its folder and its base however long it waits, and can go on', async () => {
    const h = harness();
    h.now.stop = { step: 'run', when: 'before' };
    expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'run' });
    const kept = git(h.clone, 'for-each-ref', 'refs/fleet');
    expect(await cleanUp(h)).toEqual([expect.objectContaining({ outcome: 'reaped' }), expect.objectContaining({ outcome: 'completed' })]);
    expect(h.folders()).toEqual(['lane-1']);
    expect(h.form()).toBe('own');
    expect(kept).not.toBe('');
    expect(git(h.clone, 'for-each-ref', 'refs/fleet')).toBe(kept);
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'own');
  });
});

describe('a start in a worktree', () => {
  it.each([undefined, 'worktree'] as const)('with the setting %s runs the commands of the two worktree steps and no other, and records no form', async (setting) => {
    const h = harness();
    h.now.setting = setting;
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'worktree');
    const recordedHost: AttemptRunnerRecord = {
      kind: 'opencode', hostName: 'host-a', host: null, remotePort: 4001, agent: null, model: null, variant: null,
    };
    const steps = harness();
    const { clone: clonePath, lane: worktreePath, base: baseCommit, target: { repositoryAddress: expectedRepository } } = steps;
    await steps.workspace.resolveBaseTip({ clonePath, baseBranch: 'main', recordedHost, expectedRepository });
    await steps.workspace.prepareLaneWorktree({ clonePath, worktreePath, branch: BRANCH, baseCommit, recordedHost, expectedRepository });
    const plain = ({ root, base, commands }: Harness) =>
      commands.map((argv) => argv.map((word) => word.replaceAll(root, '<root>').replaceAll(base, '<base>')));
    expect(plain(h)).toEqual(plain(steps));
    expect(plain(h).at(-1)).toEqual(expect.arrayContaining(['worktree', 'add', '-b', BRANCH, '<root>/lanes/lane-1', '<base>']));
    const seat = { id: 'fp-1', model: 'model-1', tool: 'opencode' };
    expect(await h.attempt()).toStrictEqual({
      id: ATTEMPT, workOrderId: 'wo-a', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: h.lane, baseCommit: h.base,
      state: 'intent-recorded', outcome: null, briefDigest: DIGEST, briefPackagePath: `${h.lane}/.lane/brief.md`, sessionId: null,
      completionReceipt: null, artifacts: null, seatPlan: { version: 1, 'first-pass': [seat], fix: [seat], review: [] },
      seatSelection: { role: 'first-pass', seatIndex: 0, seatId: 'fp-1', tool: 'opencode', model: 'model-1', agent: null, variant: null }, reviewerSeat: null,
      runner: recordedHost, schemaVersion: 1, revision: 0, createdAtIso: NOW, updatedAtIso: NOW,
    });
  });

  it.each(['worktree', 'brief', 'save-1', 'run'])('keeps its form when the setting changes to a lane repository after a stop at %s', async (step) => {
    const h = harness();
    h.now.setting = 'worktree';
    if (step === 'worktree') {
      // The worktree is made and the answer to it is lost.
      const real = new LocalExecutor();
      h.now.executor = {
        run: async (argv, options) => {
          const result = await real.run(argv, options);
          if (argv.includes('worktree') && argv.includes('add')) throw new Error('stopped');
          return result;
        },
      };
    } else {
      h.now.stop = { step, when: 'before' };
    }
    const first = await h.start().catch(() => null);
    expect(first === null || first.outcome === 'incomplete').toBe(true);
    expect(h.form()).toBe('worktree');
    h.now.executor = new LocalExecutor();
    h.now.setting = 'own';
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'worktree');
  });

  it('takes the setting of now when an earlier call only holds its slot', async () => {
    const h = harness();
    h.now.setting = 'worktree';
    h.now.executor = new StoppingExecutor(1);
    expect(await h.start()).toMatchObject({ outcome: 'incomplete', step: 'worktree' });
    h.now.executor = new LocalExecutor();
    h.now.setting = 'own';
    expect(await h.start()).toMatchObject(STARTED);
    await expectStarted(h, 'own');
  });
});

describe('a path that an older lane used', () => {
  it.each([['own', 'worktree'], ['worktree', 'own']] as const)('by a lane in the form %s gets the form of the new start: %s', async (older, newer) => {
    const h = harness();
    const oldBranch = 'fleet/run-older';
    const oldTarget = { ...h.target, branchName: oldBranch };
    if (older === 'own') {
      expect(await h.laneRepositoryPort.createLaneRepository(oldTarget)).toEqual({ outcome: 'created' });
      rmSync(h.lane, { recursive: true });
      expect(await h.laneRepositoryPort.releaseLaneBase(oldTarget)).toEqual({ outcome: 'released' });
    } else {
      git(h.clone, 'worktree', 'add', '-q', '-b', oldBranch, h.lane, h.base);
      git(h.clone, 'worktree', 'remove', h.lane);
    }
    const oldAttempt = { id: 'attempt-older', workOrderId: 'wo-older', kind: 'initial', fixNumber: 0, priorAttemptId: null, worktreePath: h.lane,
      baseCommit: h.base, state: 'collected', outcome: null, createdAtIso: '2026-12-01T00:00:00.000Z', updatedAtIso: '2026-12-01T00:00:00.000Z',
      ...(older === 'own' ? { laneFolder: { form: 'own', baseCommit: h.base, receivedHead: null } } : {}) } as unknown as AttemptRecord;
    await h.attempts.saveAttempt(oldAttempt);
    h.now.setting = newer;
    expect(await h.start()).toMatchObject(STARTED);
    expect([h.form(), (await h.attempt())?.laneFolder?.form ?? 'worktree']).toEqual([newer, newer]);
    expect(await h.attempts.findAttemptById('attempt-older')).toMatchObject({ worktreePath: h.lane, workOrderId: 'wo-older' });
  });
});
