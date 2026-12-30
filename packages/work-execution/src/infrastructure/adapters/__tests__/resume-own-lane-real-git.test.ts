/** A resume of a run whose lane folder is a git repository of its own: real git, in-memory stores, no install. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { ReleaseParkedWorktreesUseCase, type ReleaseParkedWorktreesDependencies } from '../../../application/use-cases/ReleaseParkedWorktreesUseCase.use-case.js';
import {
  recreateReleasedWorktree, type ResumeRecreateDependencies, type ResumeRecreateWorkspace,
} from '../../../application/use-cases/resume-recreate-worktree.js';
import type { ActionJournalEntryRecord, AttemptRecord } from '../../../domain/execution-records.js';
import { formatWorktreeReleasedDetail } from '../../../domain/park-release.js';
import { WorktreeRecreateAdapter } from '../WorktreeRecreateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { LANE_HOST, OWN_BRANCH, RUN, inHours, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

type Own = Extract<NonNullable<AttemptRecord['laneFolder']>, { form: 'own' }>;
interface Options {
  readonly attempt?: Partial<AttemptRecord>;
  readonly folder?: Partial<Own>;
  /** Earlier rounds in the same folder. */
  readonly earlier?: readonly (Partial<AttemptRecord> & { readonly id: string })[];
  readonly executor?: CommandExecutorPort;
  readonly deps?: Partial<ResumeRecreateDependencies>;
}
/** The parked run of `env`: `collected` is the head its attempt was collected at. */
function parkedRun(env: OwnLaneEnv, collected: string | null, options: Options = {}) {
  const { executor = new LocalExecutor() } = options;
  const stores = storesFor(env, { state: 'parked', executor });
  let attempt: AttemptRecord = {
    ...stores.attempt,
    artifacts: collected === null ? null : { ...stores.attempt.artifacts!, headCommit: collected },
    laneFolder: { form: 'own', baseCommit: env.base, receivedHead: null, ...options.folder },
    ...options.attempt,
  };
  if (attempt.laneFolder === undefined) Reflect.deleteProperty(attempt, 'laneFolder');
  const attemptRepo = {
    findAttemptById: async (id: string) => {
      const earlier = options.earlier?.find((round) => round.id === id);
      return id === attempt.id ? attempt : earlier === undefined ? null : { ...attempt, priorAttemptId: null, ...earlier };
    },
    listAttemptsByWorkOrder: async () => [attempt],
    saveAttempt: async (record: AttemptRecord) => {
      expect(record.revision).toBe((attempt.revision ?? 0) + 1);
      attempt = record;
    },
  };
  const real = new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: true, executor }) });
  const installs: string[] = [];
  const workspace = new Proxy(real, {
    get: (target, key) => {
      if (key === 'installWorktreeDependencies') {
        return async ({ worktreePath }: { worktreePath: string }) => { installs.push(worktreePath); return { outcome: 'installed' }; };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as ResumeRecreateWorkspace;
  const { workOrderRepo, executionJournal, profileRead } = stores.reaper;
  const deps = {
    executionJournal, attemptRepo, workOrderRepo, profileRead, workspace, laneRepository: adapter(executor), isProxy: types.isProxy,
    storeCallTimeoutMs: 30_000, ...options.deps,
  } as unknown as ResumeRecreateDependencies;
  const names = { runId: RUN, workOrderId: 'wo-a', attemptIds: ['attempt-1'] };
  const resume = (hours = 5, given = deps) => recreateReleasedWorktree(given, { ...names, resume: { branchName: undefined } }, inHours(hours));
  const release = async () => {
    const run = { ...stores.run, parked: { reason: 'seat-plan-exhausted', qualifier: null, parkedFrom: 'gating', questionId: null }, parkCount: 1 };
    const result = await new ReleaseParkedWorktreesUseCase({
      runRepo: { list: async () => [run], get: async () => run }, runJournal: stores.reaper.runJournal, attemptRepo, workOrderRepo, executionJournal,
      profileRead, laneRepository: adapter(), workspace: stores.workspace, laneArchive: stores.laneArchive, savedEdits: real,
      remote: {
        pushBranch: async () => ({ outcome: 'pushed' }),
        readRemoteBranchHead: async () => ({ outcome: 'read', headSha: env.inClone() }),
      },
      isProxy: types.isProxy, storeCallTimeoutMs: 30_000,
    } as unknown as ReleaseParkedWorktreesDependencies).releaseParkedWorktrees({ dryRun: false, nowIso: inHours(3), graceMinutes: 60 });
    expect(result).toMatchObject({ released: [{ runId: RUN }], refused: [] });
    expect(existsSync(env.lane)).toBe(false);
  };
  const journalled = () => stores.entries.map(({ detail }) => /^\S+( phase=\w+)?/.exec(detail ?? '')?.[0]);
  return {
    deps, names, resume, release, installs, journalled, entries: stores.entries,
    fixRound: () => recreateReleasedWorktree(deps, names, inHours(5)),
    folder: () => attempt.laneFolder,
  };
}
const refusedAs = (reason: string) => ({ kind: 'refused', reason });
const NOT_RELEASED = { kind: 'not-released' };
const RECREATED = ['worktree-released/v1', 'worktree-recreate/v1 phase=intent', 'worktree-recreate/v1 phase=completed'];
const headOf = (repository: string) => git(repository, 'rev-parse', 'HEAD');
const refsOf = (env: OwnLaneEnv) => git(env.clone, 'for-each-ref');
const keptBase = (env: OwnLaneEnv) => git(env.clone, 'for-each-ref', '--format=%(objectname)', 'refs/fleet/lane-base');
const receive = (env: OwnLaneEnv, commit: string) => adapter().receiveLaneCommit({ ...env.target, commit });

/** A lane with one commit that the clone has received. */
async function receivedLane(): Promise<OwnLaneEnv & { readonly head: string }> {
  const env = await ownLane();
  const head = commitFile(env.lane, 'work', 'work');
  expect(await receive(env, head)).toEqual({ outcome: 'received' });
  return { ...env, head };
}
const lost = (env: OwnLaneEnv) => rmSync(env.lane, { recursive: true });

/** The folder is the lane's own repository at `head`, on its branch, and its next commit is received on top. */
async function expectOwnFolder(env: OwnLaneEnv, head: string): Promise<void> {
  expect(await adapter().readLaneFolder(env.target)).toMatchObject({ outcome: 'present', head, branch: OWN_BRANCH });
  expect(git(env.lane, 'rev-parse', 'refs/remotes/origin/main')).toBe(env.target.baseCommit);
  const next = commitFile(env.lane, 'next', 'next');
  expect(await receive(env, next)).toEqual({ outcome: 'received' });
  expect(git(env.clone, 'merge-base', next, head)).toBe(head);
}

describe('the resume of a run whose own lane repository was released', () => {
  it('makes the repository again at the received head, and once only', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    const run = parkedRun(env, head);
    await run.release();
    expect(keptBase(env)).toBe('');
    expect(await run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: head } });
    expect(run.installs).toEqual([env.lane]);
    expect(readFileSync(path.join(env.lane, 'work'), 'utf8')).toBe('work');
    await expectOwnFolder(env, head);
    const written = run.entries.length;
    expect(await run.resume(6)).toEqual(NOT_RELEASED);
    expect(run.entries).toHaveLength(written);
  });

  it('puts the saved edits back, tracked and untracked', async () => {
    const env = await receivedLane();
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    writeFileSync(path.join(env.lane, 'new'), 'untracked');
    const run = parkedRun(env, env.head, { folder: { receivedHead: env.head } });
    await run.release();
    expect(await run.resume()).toMatchObject({ kind: 'recreated' });
    expect(readFileSync(path.join(env.lane, 'one'), 'utf8')).toBe('edited');
    expect(readFileSync(path.join(env.lane, 'new'), 'utf8')).toBe('untracked');
    expect(headOf(env.lane)).toBe(env.head);
  });

  it('makes the repository of a lane without a commit again at its base', async () => {
    const env = await ownLane();
    const run = parkedRun(env, env.base);
    await run.release();
    expect(await run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: env.base } });
    await expectOwnFolder(env, env.base);
  });

  it('takes a folder that is there only as this repository at that commit, and never one with work', async () => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    await run.release();
    const again = { ...env.target, headCommit: env.head };
    const cases: ReadonlyArray<readonly [string | null, () => void]> = [
      ['lane-not-clean', () => writeFileSync(path.join(env.lane, 'new'), 'kept')],
      ['lane-head-moved', () => { commitFile(env.lane, 'later', 'kept'); }],
      ['lane-branch-differs', () => { git(env.lane, 'checkout', '-q', '--detach'); }],
      [null, () => undefined],
    ];
    for (const [reason, change] of cases) {
      rmSync(env.lane, { recursive: true, force: true });
      expect(await adapter().createLaneRepository(again)).toEqual({ outcome: 'created' });
      change();
      const files = git(env.lane, 'status', '--porcelain') + headOf(env.lane);
      const journal = [...run.entries];
      const answer = await run.resume();
      expect(answer).toEqual(reason === null ? expect.objectContaining({ kind: 'recreated' }) : refusedAs(`lane-repository:${reason}`));
      expect(git(env.lane, 'status', '--porcelain') + headOf(env.lane)).toBe(files);
      // Each case is the first resume of this release.
      run.entries.splice(0, run.entries.length, ...journal);
    }
  });

  it('that stopped after the edits were back is finished by a later resume', async () => {
    const env = await receivedLane();
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    const run = parkedRun(env, env.head);
    await run.release();
    const failing = { ...run.deps, workspace: new Proxy(run.deps.workspace!, {
      get: (target, key) => (key === 'installWorktreeDependencies' ? async () => ({ outcome: 'unknown', reason: 'stopped' }) : Reflect.get(target, key) as unknown),
    }) };
    expect(await run.resume(5, failing)).toEqual(refusedAs('install-failed'));
    expect(await run.resume(5.5)).toEqual(refusedAs('recreate-intent-unfinished'));
    expect(await run.resume(7)).toMatchObject({ kind: 'recreated' });
    expect(readFileSync(path.join(env.lane, 'one'), 'utf8')).toBe('edited');
    expect(run.installs).toEqual([env.lane]);
  });

  it('that stopped before the folder was there is finished by a later resume, and one with other work is refused', async () => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    await run.release();
    const stopping = { ...run.deps, laneRepository: { ...bound(run.deps), createLaneRepository: async () => ({ outcome: 'unknown', reason: 'stopped' }) as const } };
    expect(await run.resume(5, stopping)).toEqual(refusedAs('lane-repository:unknown:stopped'));
    const open = [...run.entries];
    expect(await run.resume(7)).toMatchObject({ kind: 'recreated' });
    writeFileSync(path.join(env.lane, 'new'), 'kept');
    run.entries.splice(0, run.entries.length, ...open);
    expect(await run.resume(7)).toEqual(refusedAs('lane-repository:lane-not-clean'));
    expect(readFileSync(path.join(env.lane, 'new'), 'utf8')).toBe('kept');
  });

  it('makes nothing when it is not known what is at the path of the lane', async () => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    await run.release();
    const createLaneRepository = vi.fn();
    const unread = { ...bound(run.deps), readLaneFolder: async () => ({ outcome: 'unknown', reason: 'unread' }) as const, createLaneRepository };
    expect(await run.resume(5, { ...run.deps, laneRepository: unread })).toEqual(refusedAs('lane-repository:unknown:unread'));
    expect(createLaneRepository).not.toHaveBeenCalled();
  });
});

/** The three calls of the port, as plain functions. */
function bound({ laneRepository }: ResumeRecreateDependencies) {
  const port = laneRepository!;
  return {
    readLaneFolder: port.readLaneFolder.bind(port),
    createLaneRepository: port.createLaneRepository.bind(port),
    replaceLaneCommit: port.replaceLaneCommit.bind(port),
  };
}

describe('the resume of a run whose own lane repository was not released', () => {
  it('goes on in the folder that is there, with its later commit and its edits', async () => {
    const env = await receivedLane();
    const later = commitFile(env.lane, 'later', 'later');
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    const run = parkedRun(env, env.head);
    const refs = refsOf(env);
    expect(await run.resume()).toEqual(NOT_RELEASED);
    expect([headOf(env.lane), readFileSync(path.join(env.lane, 'one'), 'utf8')]).toEqual([later, 'edited']);
    expect([refsOf(env), run.entries, run.installs]).toEqual([refs, [], []]);
  });

  it.each([
    ['a lane with a received commit', (env: OwnLaneEnv & { head: string }) => ({ run: parkedRun(env, env.head, { folder: { receivedHead: env.head } }), head: env.head })],
    ['a received commit that is not recorded yet', (env: OwnLaneEnv & { head: string }) => ({ run: parkedRun(env, env.head), head: env.head })],
    ['a new round that has not begun', (env: OwnLaneEnv & { head: string }) => ({
      run: parkedRun(env, null, { folder: { receivedHead: env.head }, attempt: { state: 'intent-recorded' } }), head: env.head,
    })],
  ])('makes a folder that is gone again for %s, and records that it was gone', async (_name, make) => {
    const env = await receivedLane();
    const { run, head } = make(env);
    lost(env);
    expect(await run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: head, patchPath: null } });
    expect(run.journalled()).toEqual(RECREATED);
    expect(run.installs).toEqual([env.lane]);
    expect(await run.resume(6)).toEqual(NOT_RELEASED);
    await expectOwnFolder(env, head);
    lost(env);
    // The commit of the check above is received and was never collected.
    expect(await run.resume(7)).toEqual(refusedAs('lane-repository:lane-work-missing'));
  });

  it.each([
    ['cannot be read', 'store-unreadable', async () => { throw new Error('store'); }],
    ['is not a plain record', 'record-malformed', async () => new Proxy({}, {})],
  ])('is refused when the newest round %s', async (_name, reason, findAttemptById) => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    lost(env);
    const attemptRepo = { ...run.deps.attemptRepo, findAttemptById } as unknown as ResumeRecreateDependencies['attemptRepo'];
    expect(await run.resume(5, { ...run.deps, attemptRepo })).toEqual(refusedAs(reason));
    expect([existsSync(env.lane), run.entries]).toEqual([false, []]);
  });

  const PREPARED = { state: 'intent-recorded', artifacts: null } as const;
  const collectedAt = (run: OwnLaneEnv, head: string) => ({ ...storesFor(run, { state: 'parked' }).attempt.artifacts!, headCommit: head });
  type Lane = OwnLaneEnv & { head: string };

  it.each([
    ['was collected at the received commit', (env: Lane) => [{ id: 'a0', state: 'collected', artifacts: collectedAt(env, env.head) }]],
    ['was only prepared, after one that was collected', (env: Lane) => [
      { id: 'a0', ...PREPARED, priorAttemptId: 'b0' }, { id: 'b0', state: 'collected', artifacts: collectedAt(env, env.head) },
    ]],
    ['worked in another folder', () => [{ id: 'a0', state: 'cancelled', artifacts: null, worktreePath: '/another/folder' }]],
  ] as const)('makes a folder that is gone again when the round before the prepared one %s', async (_name, earlier) => {
    const env = await receivedLane();
    const run = parkedRun(env, null, {
      folder: { receivedHead: env.head }, attempt: { ...PREPARED, priorAttemptId: 'a0' }, earlier: earlier(env) as Options['earlier'],
    });
    lost(env);
    expect(await run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: env.head } });
  });

  it.each([
    ['was stopped and never collected', () => [{ id: 'a0', state: 'cancelled', artifacts: null }]],
    ['was only prepared, after one that was stopped', () => [
      { id: 'a0', ...PREPARED, priorAttemptId: 'b0' }, { id: 'b0', state: 'cancelled', artifacts: null },
    ]],
    ['was collected at a commit that the clone does not have', (env: Lane) => [
      { id: 'a0', state: 'collected', artifacts: collectedAt(env, '1'.repeat(40)) },
    ]],
    ['is not on record', () => []],
    ['began at another commit', () => [{ id: 'a0', ...PREPARED, resumedFromHead: '1'.repeat(40) }]],
    ['names itself as the one before', () => [{ id: 'a0', ...PREPARED, priorAttemptId: 'a0' }]],
  ] as const)('does not make a folder that is gone again when the round before the prepared one %s', async (_name, earlier) => {
    const env = await receivedLane();
    const run = parkedRun(env, null, {
      folder: { receivedHead: env.head }, attempt: { ...PREPARED, priorAttemptId: 'a0' }, earlier: earlier(env) as Options['earlier'],
    });
    lost(env);
    expect(await run.resume()).toEqual(refusedAs('lane-repository:lane-work-missing'));
    expect([existsSync(env.lane), run.entries]).toEqual([false, []]);
  });

  it('makes the folder of a lane that never had a commit again, although the clone has no branch', async () => {
    const env = await ownLane();
    const run = parkedRun(env, env.base);
    lost(env);
    expect(env.inClone()).toBeNull();
    expect(await run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: env.base } });
    await expectOwnFolder(env, env.base);
  });

  it.each([
    ['a collected commit that the clone never received', 'lane-work-missing', (env: OwnLaneEnv) => parkedRun(env, '1'.repeat(40))],
    ['a round that ran and was not collected', 'lane-work-missing', (env: OwnLaneEnv) => parkedRun(env, null, { attempt: { state: 'ended' } })],
    ['a round that ran on a received commit and was not collected', 'lane-work-missing', (env: OwnLaneEnv & { head: string }) =>
      parkedRun(env, null, { attempt: { state: 'ended' }, folder: { receivedHead: env.head } })],
    ['edits that were saved when the run parked', 'lane-edits-saved', (env: OwnLaneEnv & { head: string }) => {
      const run = parkedRun(env, env.head);
      run.entries.push({
        id: 'attempt-1:dispatch:1', attemptId: 'attempt-1', workOrderId: 'wo-a', action: 'dispatch', baseCommit: env.base, recordedAtIso: inHours(1),
        status: 'completed', sessionId: null, detail: `parked worktree preserved: ${env.lane}.attempt-1.park.patch`,
      } satisfies ActionJournalEntryRecord);
      return run;
    }],
    ['a branch that cannot be read', 'unknown:lane-branch', (env: OwnLaneEnv & { head: string }) => {
      const run = parkedRun(env, env.head);
      const workspace = new Proxy(run.deps.workspace!, {
        get: (target, key) => (key === 'readRefHead' ? async () => ({ outcome: 'unknown', reason: 'x' }) : Reflect.get(target, key) as unknown),
      });
      return { ...run, resume: () => run.resume(5, { ...run.deps, workspace }) };
    }],
  ])('does not make a folder that is gone again with %s, and changes nothing', async (_name, reason, make) => {
    const env = await receivedLane();
    const run = make(env);
    lost(env);
    const [refs, written] = [refsOf(env), run.entries.length];
    expect(await run.resume()).toEqual(refusedAs(`lane-repository:${reason}`));
    expect(existsSync(env.lane)).toBe(false);
    expect([refsOf(env), run.entries.length]).toEqual([refs, written]);
  });

  it('does not make a folder again that is lost after edits were put back into it', async () => {
    const env = await receivedLane();
    writeFileSync(path.join(env.lane, 'one'), 'edited');
    const run = parkedRun(env, env.head);
    await run.release();
    expect(await run.resume()).toMatchObject({ kind: 'recreated' });
    lost(env);
    expect(await run.resume(6)).toEqual(refusedAs('lane-repository:lane-edits-saved'));
  });

  it.each([
    ['a plain folder', 'not-a-lane-repository', (env: OwnLaneEnv) => { lost(env); mkdirSync(env.lane); writeFileSync(path.join(env.lane, 'kept'), ''); }],
    ['a worktree of the clone', 'not-a-lane-repository', (env: OwnLaneEnv) => { lost(env); git(env.clone, 'worktree', 'add', '-q', '--detach', env.lane); }],
    ['a link to a folder', 'not-a-lane-repository', (env: OwnLaneEnv) => { renameSync(env.lane, `${env.lane}-real`); symlinkSync(`${env.lane}-real`, env.lane); }],
    ['settings that name a helper', 'lane-config-untrusted', (env: OwnLaneEnv) => { git(env.lane, 'config', 'core.fsmonitor', '/bin/false'); }],
    ['another base than recorded', 'base-differs', (env: OwnLaneEnv) => { git(env.clone, 'update-ref', env.keptBases(), `${env.base}~1`); }],
    ['no base kept in the clone', 'lane-not-known', (env: OwnLaneEnv) => { git(env.clone, 'update-ref', '-d', env.keptBases()); }],
  ])('refuses %s at the path of the lane and changes nothing', async (_name, reason, change) => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    change(env);
    const refs = refsOf(env);
    expect(await run.resume()).toEqual(refusedAs(`lane-repository:${reason}`));
    expect([refsOf(env), run.entries, existsSync(env.lane)]).toEqual([refs, [], true]);
  });

  it('is refused when nothing can work on a lane repository, and a fix round of a running run looks at nothing', async () => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head, { deps: { laneRepository: undefined } });
    expect(await run.resume()).toEqual(refusedAs('not-configured'));
    lost(env);
    expect(await parkedRun(env, env.head).fixRound()).toEqual(NOT_RELEASED);
    expect(existsSync(env.lane)).toBe(false);
  });
});

describe('a replacement of the received commit that a stopped run left unfinished', () => {
  /** A lane whose branch was rebuilt as `next` on a newer base; the record names the replacement. */
  async function rebuilt() {
    const env = await receivedLane();
    const newBase = commitFile(path.join(env.root, 'origin'), 'four', 'four');
    git(env.clone, 'fetch', '-q', 'origin');
    git(env.lane, 'checkout', '-q', '-B', OWN_BRANCH, newBase);
    const next = commitFile(env.lane, 'work', 'work again');
    const replacing = { replacedCommit: env.head, commit: next, newBaseCommit: newBase };
    const run = parkedRun(env, env.head, { folder: { receivedHead: env.head, replacing } });
    const replace = () => adapter().replaceLaneCommit({ ...env.target, runId: RUN, ...replacing });
    const done = { form: 'own', baseCommit: newBase, receivedHead: next };
    return { ...env, newBase, next, run, replace, done, target: { ...env.target, baseCommit: newBase } };
  }

  it('is finished by the resume, and the replaced commit is kept', async () => {
    const env = await rebuilt();
    expect(await env.run.resume()).toEqual(NOT_RELEASED);
    expect(env.run.folder()).toEqual(env.done);
    expect([env.inClone(), keptBase(env)]).toEqual([env.next, env.newBase]);
    expect(env.inClone(`refs/archive/${RUN}.${env.head.slice(0, 12)}`)).toBe(env.head);
    expect(await env.run.resume(6)).toEqual(NOT_RELEASED);
    expect(await receive(env, commitFile(env.lane, 'next', 'next'))).toEqual({ outcome: 'received' });
  });

  it('is finished when the clone had moved and the record did not say so', async () => {
    const env = await rebuilt();
    const unsaved = { ...env.run.deps, attemptRepo: { ...env.run.deps.attemptRepo, saveAttempt: async () => { throw new Error('stopped'); } } };
    expect(await env.run.resume(5, unsaved)).toEqual(refusedAs('lane-repository:unknown:lane-record'));
    expect([env.inClone(), keptBase(env)]).toEqual([env.next, env.newBase]);
    expect(await env.run.resume()).toEqual(NOT_RELEASED);
    expect(env.run.folder()).toEqual(env.done);
  });

  it('is finished before a folder that is gone is made again on the new base', async () => {
    const env = await rebuilt();
    expect(await env.replace()).toMatchObject({ outcome: 'replaced' });
    lost(env);
    expect(await env.run.resume()).toMatchObject({ kind: 'recreated', fact: { headSha: env.next } });
    expect(env.run.folder()).toEqual(env.done);
    await expectOwnFolder(env, env.next);
  });

  it('keeps the resume refused when the rebuilt commit was only in a folder that is gone', async () => {
    const env = await rebuilt();
    lost(env);
    const refs = refsOf(env);
    const before = env.run.folder();
    expect(await env.run.resume()).toEqual(refusedAs('lane-repository:replace-unfinished'));
    expect([refsOf(env), env.run.folder(), env.run.entries]).toEqual([refs, before, []]);
  });

  it('is not finished by a fix round', async () => {
    const env = await rebuilt();
    const fact = { runId: RUN, attemptId: 'attempt-1', worktreePath: env.lane, branchName: OWN_BRANCH, headSha: env.head, patchPath: null, releasedAtIso: inHours(3) };
    env.run.entries.push({
      id: 'attempt-1:collect:1', attemptId: 'attempt-1', workOrderId: 'wo-a', action: 'collect', baseCommit: env.base, recordedAtIso: inHours(3),
      status: 'completed', sessionId: null, detail: formatWorktreeReleasedDetail(fact),
    } satisfies ActionJournalEntryRecord);
    const refs = refsOf(env);
    const before = env.run.folder();
    expect(await env.run.fixRound()).toEqual(refusedAs('lane-repository:replace-unfinished'));
    expect([refsOf(env), env.run.folder()]).toEqual([refs, before]);
  });

  it('keeps the resume refused, with the reason, when the clone refuses it', async () => {
    const env = await rebuilt();
    git(env.clone, 'update-ref', `refs/heads/${OWN_BRANCH}`, env.base);
    const before = env.run.folder();
    expect(await env.run.resume()).toEqual(refusedAs('lane-repository:branch-moved'));
    expect(env.run.folder()).toEqual(before);
  });
});

describe('a run whose record says worktree', () => {
  it('gets the same git commands whether or not something can work on a lane repository, and calls that never', async () => {
    const env = await receivedLane();
    const asked = vi.fn();
    const passes = [];
    for (const laneRepository of [undefined, { readLaneFolder: asked, createLaneRepository: asked, replaceLaneCommit: asked }]) {
      const worktree = { ...env, lane: path.join(env.target.worktreeRoot, 'linked') };
      const { executor, commands } = watching();
      const run = parkedRun(worktree, env.head, { attempt: { laneFolder: undefined }, executor, deps: { laneRepository } });
      expect(await run.resume()).toEqual(NOT_RELEASED);
      expect(commands).toEqual([]);
      git(env.clone, 'worktree', 'add', '-q', worktree.lane, OWN_BRANCH);
      await run.release();
      commands.length = 0;
      expect(await run.resume()).toMatchObject({ kind: 'recreated' });
      expect(git(env.clone, 'worktree', 'list', '--porcelain')).toContain(worktree.lane);
      passes.push([...commands]);
      git(env.clone, 'worktree', 'remove', worktree.lane);
    }
    expect(passes[0]?.length).toBeGreaterThan(5);
    expect(passes[1]).toEqual(passes[0]);
    expect(asked).not.toHaveBeenCalled();
  });

  it('is not made again as a lane repository when the folder of such a lane is at its path', async () => {
    const env = await receivedLane();
    const run = parkedRun(env, env.head);
    await run.release();
    expect(await adapter().createLaneRepository({ ...env.target, headCommit: env.head })).toEqual({ outcome: 'created' });
    const worktree = parkedRun(env, env.head, { attempt: { laneFolder: { form: 'worktree' } } });
    worktree.entries.push(...run.entries);
    expect(await worktree.resume()).toEqual(refusedAs('recreate-failed'));
    expect(headOf(env.lane)).toBe(env.head);
  });
});

describe('the worktree a person takes a run over in', () => {
  const takeOver = (env: OwnLaneEnv, startCommit: string) =>
    new WorktreeRecreateAdapter({ executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor() }) }).createWorktreeOnNewBranch({
      clonePath: env.clone, worktreeRoot: env.target.worktreeRoot, worktreePath: path.join(env.target.worktreeRoot, 'person'),
      branchName: 'takeover', startCommit, recordedHost: LANE_HOST,
    });

  it('has every commit of the lane, also when the folder of the lane is gone', async () => {
    const env = await ownLane();
    for (const name of ['a', 'b', 'c']) commitFile(env.lane, name, name);
    const head = headOf(env.lane);
    const history = git(env.lane, 'log', '--format=%H %T %s', head);
    expect(await receive(env, head)).toEqual({ outcome: 'received' });
    lost(env);
    expect(await takeOver(env, head)).toEqual({ outcome: 'created' });
    const person = path.join(env.target.worktreeRoot, 'person');
    expect(git(person, 'log', '--format=%H %T %s', 'HEAD')).toBe(history);
    expect(git(person, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(path.join(env.clone, '.git'));
    expect(git(person, 'rev-list', '--objects', '--missing=print', 'HEAD')).not.toMatch(/^\?/m);
    expect(['a', 'b', 'c'].map((name) => readFileSync(path.join(person, name), 'utf8'))).toEqual(['a', 'b', 'c']);
  });

  it('is not made from a commit that the clone has not received', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'a', 'a');
    expect(await takeOver(env, head)).toEqual({ outcome: 'refused', reason: 'commit-missing' });
    expect(existsSync(path.join(env.target.worktreeRoot, 'person'))).toBe(false);
  });
});
