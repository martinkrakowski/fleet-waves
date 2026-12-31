/** The save of a lane's edits when its folder is a git repository of its own: real git, in-memory records. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneEditSaveRequest } from '../../../application/ports/out/LaneEditSavePort.out-port.js';
import { SaveLaneEditsUseCase, type SaveLaneEditsDependencies } from '../../../application/use-cases/SaveLaneEditsUseCase.use-case.js';
import type { AttemptRecord } from '../../../domain/execution-records.js';
import { CutoverJournalAdapter } from '../CutoverJournalAdapter.adapter.js';
import { LaneDiffCheckAdapter } from '../LaneDiffCheckAdapter.adapter.js';
import { LaneEditSaveAdapter } from '../LaneEditSaveAdapter.adapter.js';
import type { LaneReceiveLimits } from '../LaneRepositoryGit.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { StoppingExecutor, adapter, commitFile, files, git } from './lane-repository-fixture.js';
import { LANE_HOST, OWN_BRANCH, RUN, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

const PLAN = 'abcdef0123456789abcdef';
const SAVE_REF = `refs/fleet/saved/${PLAN.slice(0, 12)}-lane-1`;

const requestFor = (env: OwnLaneEnv): LaneEditSaveRequest => ({
  recordedHost: LANE_HOST, clonePath: env.clone, worktreePath: env.lane, saveRef: SAVE_REF, commitMessage: 'fleet-v2 lane save',
  laneRepository: env.target,
});
const save = (env: OwnLaneEnv, executor: CommandExecutorPort = new LocalExecutor(), receiveLimits?: LaneReceiveLimits) =>
  new LaneEditSaveAdapter(executor, receiveLimits === undefined ? {} : { receiveLimits }).saveLaneEdits(requestFor(env));
const savedIn = (repository: string) => git(repository, 'for-each-ref', '--format=%(objectname)', 'refs/fleet/saved');
const refsOf = (repository: string) => git(repository, 'for-each-ref');
const refused = (reason: string) => ({ outcome: 'refused', reason });

/** A lane with a commit that the clone does not have, and edits on top of it. */
async function editedLane(): Promise<OwnLaneEnv & { readonly head: string }> {
  const env = await ownLane();
  const head = commitFile(env.lane, 'work', 'work');
  writeFileSync(path.join(env.lane, 'one'), 'edited');
  writeFileSync(path.join(env.lane, 'new'), 'untracked');
  return { ...env, head };
}

describe('LaneEditSaveAdapter with a lane repository', () => {
  it('saves the commits and the edits in the clone and leaves the lane as it was', async () => {
    const env = await editedLane();
    const before = { lane: refsOf(env.lane), status: git(env.lane, 'status', '--porcelain'), index: readFileSync(path.join(env.lane, '.git', 'index')), clone: refsOf(env.clone) };
    const result = await save(env);
    const commitId = savedIn(env.clone);
    const treeDigest = git(env.clone, 'rev-parse', `${SAVE_REF}^{tree}`);
    expect(result).toEqual({ outcome: 'saved', saveRef: SAVE_REF, commitId, treeDigest, worktreeTreeDigest: treeDigest });
    expect({
      lane: refsOf(env.lane), status: git(env.lane, 'status', '--porcelain'), index: readFileSync(path.join(env.lane, '.git', 'index')),
      clone: refsOf(env.clone).split('\n').filter((line) => !line.endsWith(SAVE_REF)).join('\n'),
    }).toEqual(before);
    expect(files(path.join(env.lane, '.git')).filter((name) => name.includes('fleet-save-index'))).toEqual([]);
    // Everything is readable without the lane.
    rmSync(env.lane, { recursive: true });
    expect(git(env.clone, 'rev-parse', `${SAVE_REF}^`)).toBe(env.head);
    expect(['one', 'new', 'work'].map((name) => git(env.clone, 'show', `${SAVE_REF}:${name}`))).toEqual(['edited', 'untracked', 'work']);
  });

  it('answers a repeat with the same save and refuses other edits under the same name', async () => {
    const env = await editedLane();
    expect(await save(env)).toMatchObject({ outcome: 'saved' });
    const commitId = savedIn(env.clone);
    expect(await save(env)).toMatchObject({ outcome: 'already-saved', commitId });
    writeFileSync(path.join(env.lane, 'new'), 'changed');
    expect(await save(env)).toEqual(refused('save-ref-conflict'));
    expect(savedIn(env.clone)).toBe(commitId);
  });

  it.each([['the same', 'already-saved'], ['other', 'save-ref-conflict']])(
    'reports a save with %s edits that another call finished first',
    async (edits, answer) => {
      const env = await editedLane();
      expect(await save(env)).toMatchObject({ outcome: 'saved' });
      const first = edits === 'the same' ? git(env.clone, 'commit-tree', `${SAVE_REF}^{tree}`, '-m', 'other call') : env.base;
      git(env.clone, 'update-ref', '-d', SAVE_REF);
      const racing = watching((argv) => argv.includes('push'), () => git(env.clone, 'update-ref', SAVE_REF, first));
      expect(await save(env, racing.executor)).toMatchObject(answer === 'already-saved' ? { outcome: answer, commitId: first } : refused(answer));
      expect(savedIn(env.clone)).toBe(first);
    },
  );

  it('refuses a save above the size limit and keeps nothing of it', async () => {
    const env = await editedLane();
    expect(await save(env, new LocalExecutor(), { maxBytes: 10, stepSeconds: 60 })).toEqual(refused('lane-commit-refused'));
    expect(savedIn(env.clone)).toBe('');
  });

  it('refuses a lane whose head is not on its recorded base', async () => {
    const env = await editedLane();
    git(env.lane, 'checkout', '-q', '-f', '--orphan', 'elsewhere');
    commitFile(env.lane, 'other', 'other');
    expect(await save(env)).toEqual(refused('lane-commit-refused'));
    expect(savedIn(env.clone)).toBe('');
  });

  it.each<[string, (env: OwnLaneEnv) => void]>([
    ['is gone', (env) => rmSync(env.lane, { recursive: true })],
    ['is a worktree of the clone', (env) => {
      rmSync(env.lane, { recursive: true });
      git(env.clone, 'worktree', 'add', '-q', '--detach', env.lane);
    }],
    ['is another repository', (env) => {
      rmSync(env.lane, { recursive: true });
      mkdirSync(env.lane);
      git(env.lane, 'init', '-q');
    }],
    ['hides files with a list of its own', (env) => writeFileSync(path.join(env.lane, '.git', 'info', 'exclude'), 'new\n')],
    ['has a filter in its configuration', (env) => { git(env.lane, 'config', 'filter.x.clean', 'cat'); }],
  ])('refuses a folder that %s', async (_name, change) => {
    const env = await editedLane();
    change(env);
    const refs = refsOf(env.clone);
    expect(await save(env)).toEqual(refused('worktree-not-in-clone'));
    expect(refsOf(env.clone)).toBe(refs);
  });

  it('refuses a target of another folder or clone, before any command', async () => {
    const env = await editedLane();
    const watched = watching();
    for (const other of [{ worktreePath: `${env.lane}-2` }, { clonePath: `${env.clone}-2` }, { baseCommit: 'main' }]) {
      const request = { ...requestFor(env), laneRepository: { ...env.target, ...other } };
      expect(await new LaneEditSaveAdapter(watched.executor).saveLaneEdits(request)).toEqual(refused('invalid-request'));
    }
    expect(watched.commands).toEqual([]);
  });

  it('says saved only when the clone has the save, wherever it is stopped', async () => {
    const counted = new StoppingExecutor(Infinity);
    expect(await save(await editedLane(), counted)).toMatchObject({ outcome: 'saved' });
    for (let stopAt = 1; stopAt <= counted.calls; stopAt += 1) {
      const env = await editedLane();
      const result = await save(env, new StoppingExecutor(stopAt));
      if (result.outcome === 'saved' || result.outcome === 'already-saved') {
        expect(git(env.clone, 'show', `${result.commitId}:new`)).toBe('untracked');
      } else {
        expect(result.outcome).toBe('unknown');
      }
      // The next call ends it.
      const again = await save(env);
      expect(['saved', 'already-saved']).toContain(again.outcome);
      expect(git(env.clone, 'show', `${SAVE_REF}:new`)).toBe('untracked');
      rmSync(env.root, { recursive: true });
    }
  }, 600_000);

  it('does not say saved when the ref is gone at the last read', async () => {
    const env = await editedLane();
    const real = new LocalExecutor();
    const executor: CommandExecutorPort = {
      run: async (argv, options) => {
        const result = await real.run(argv, options);
        if (argv.includes('push')) git(env.clone, 'update-ref', '-d', SAVE_REF);
        return result;
      },
    };
    expect((await save(env, executor)).outcome).toBe('refused');
  });
});

/** The use case over the records of `env`; `attempt` changes the attempt's record. */
function useCaseFor(env: OwnLaneEnv, attempt: Partial<AttemptRecord> = {}, changes: Partial<SaveLaneEditsDependencies> = {}) {
  const stores = storesFor(env, { state: 'parked' });
  const record: AttemptRecord = { ...stores.attempt, laneFolder: { form: 'own', baseCommit: env.base, receivedHead: null }, ...attempt };
  const watched = watching();
  let entry = 0;
  const laneRecord = {
    attemptRepo: { findAttemptById: async (id: string) => (id === record.id ? record : null) },
    runRepo: { list: async () => [{ ...stores.run, runId: RUN, attemptIds: [record.id] }] },
    workOrderRepo: stores.reaper.workOrderRepo,
    profileRead: stores.reaper.profileRead,
  } as unknown as NonNullable<SaveLaneEditsDependencies['laneRecord']>;
  const journal = new CutoverJournalAdapter();
  const build = (more: Partial<SaveLaneEditsDependencies> = {}) => new SaveLaneEditsUseCase({
    diffCheck: new LaneDiffCheckAdapter(new LocalExecutor()),
    runner: { inspectWorktreeRun: async () => ({ state: 'idle' }) },
    laneSave: new LaneEditSaveAdapter(watched.executor),
    journal, laneRecord,
    mintEntryId: () => `01JB00000000000000000000${10 + (entry += 1)}`,
    ...changes, ...more,
  });
  const request = {
    planDigest: PLAN, laneId: 'lane-1', attemptId: record.id, worktreePath: env.lane, clonePath: env.clone, recordedHost: LANE_HOST,
    baseCommit: env.base, allowedPathPrefixes: ['one', 'new', 'work'], nowIso: '2026-12-30T10:00:00Z',
  };
  return { laneRecord, journal, calls: watched.commands, build, request, execute: (more: object = {}) => build().execute({ ...request, ...more }) };
}

describe('SaveLaneEditsUseCase with the form of the record', () => {
  it('saves the edits of a lane whose record names its own repository', async () => {
    const env = await editedLane();
    const run = useCaseFor(env);
    expect(await run.execute()).toMatchObject({ outcome: 'saved', saveRef: SAVE_REF, commitId: savedIn(env.clone) });
    expect(git(env.clone, 'show', `${SAVE_REF}:new`)).toBe('untracked');
  });

  it.each<[string, Partial<AttemptRecord>]>([
    ['has a replacement that is not finished', {
      laneFolder: { form: 'own', baseCommit: 'a'.repeat(40), receivedHead: null, replacing: { replacedCommit: 'b'.repeat(40), commit: 'c'.repeat(40), newBaseCommit: 'd'.repeat(40) } },
    }],
    ['names no host', { runner: null }],
    ['names a host without a clone', { runner: { ...LANE_HOST, hostName: 'elsewhere' } }],
  ])('refuses when the record %s, and journals nothing', async (_name, attempt) => {
    const env = await editedLane();
    const run = useCaseFor(env, attempt);
    expect(await run.execute()).toEqual({ outcome: 'refused', reason: 'save-refused', detail: { reason: 'lane-record-incomplete' } });
    expect(await run.journal.listByKeyPrefix('relaunch/')).toEqual({ outcome: 'listed', entries: [] });
    expect(run.calls).toEqual([]);
  });

  it('reads the lane under the branch its run has', async () => {
    const made = await editedLane();
    const env = { ...made, lane: `${made.lane}-named`, target: { ...made.target, worktreePath: `${made.lane}-named`, branchName: 'fleet/named' } };
    expect(await adapter().createLaneRepository(env.target)).toEqual({ outcome: 'created' });
    const run = useCaseFor(env);
    const [stored] = await run.laneRecord.runRepo.list();
    const other = { ...stored!, runId: 'run-other', attemptIds: ['attempt-0'] };
    const useCase = run.build({ laneRecord: { ...run.laneRecord, runRepo: { list: async () => [other, { ...stored!, branchName: 'fleet/named' }] } } });
    expect(await useCase.execute(run.request)).toMatchObject({ outcome: 'saved' });
    expect(await run.build().execute({ ...run.request, laneId: 'lane-2' })).toMatchObject({ detail: { reason: 'worktree-not-in-clone' } });
  });

  it('refuses when no run has the attempt', async () => {
    const run = useCaseFor(await editedLane());
    const useCase = run.build({ laneRecord: { ...run.laneRecord, runRepo: { list: async () => [] } } });
    expect(await useCase.execute(run.request)).toMatchObject({ outcome: 'refused', detail: { reason: 'lane-record-incomplete' } });
  });

  it('gives no answer when the records cannot be read, and can be repeated', async () => {
    const env = await editedLane();
    const run = useCaseFor(env);
    const unread = run.build({ laneRecord: { ...run.laneRecord, attemptRepo: { findAttemptById: async () => { throw new Error('unread'); } } } });
    expect(await unread.execute(run.request)).toEqual({ outcome: 'unknown', reason: 'save-unknown' });
    expect(run.calls).toEqual([]);
    expect(await run.execute()).toMatchObject({ outcome: 'saved' });
  });

  it.each<[string, (env: OwnLaneEnv) => void, object]>([
    ['is another repository', (env) => {
      rmSync(env.lane, { recursive: true });
      git(env.root, 'clone', '-q', env.clone, env.lane);
    }, { outcome: 'refused', reason: 'save-refused', detail: { reason: 'worktree-not-in-clone' } }],
    ['is gone', (env) => rmSync(env.lane, { recursive: true }), { outcome: 'refused', reason: 'save-refused', detail: { reason: 'worktree-not-in-clone' } }],
    ['cannot be told, because the clone does not answer', (env) => rmSync(env.clone, { recursive: true }), { outcome: 'unknown', reason: 'save-unknown' }],
  ])('checks no difference and journals nothing when the folder %s', async (_name, change, answer) => {
    const env = await editedLane();
    change(env);
    const run = useCaseFor(env);
    const checked: unknown[] = [];
    const useCase = run.build({ diffCheck: { checkLaneDiff: async (request) => { checked.push(request); return { outcome: 'clean' }; } } });
    expect(await useCase.execute(run.request)).toEqual(answer);
    expect(checked).toEqual([]);
    expect(await run.journal.listByKeyPrefix('relaunch/')).toEqual({ outcome: 'listed', entries: [] });
  });

  it('runs the same commands for a worktree with and without the records', async () => {
    const shapes: string[][] = [];
    for (const variant of ['no records', 'worktree', 'older record', 'no attempt']) {
      const env = await ownLane();
      rmSync(env.lane, { recursive: true });
      git(env.clone, 'worktree', 'add', '-q', '-b', `${OWN_BRANCH}-tree`, env.lane);
      writeFileSync(path.join(env.lane, 'new'), 'untracked');
      const run = useCaseFor(env, { laneFolder: { form: 'worktree' } });
      const { laneRecord } = run;
      const older = { ...(await laneRecord.attemptRepo.findAttemptById('attempt-1'))! };
      Reflect.deleteProperty(older, 'laneFolder');
      const useCase = run.build(
        variant === 'no records' ? { laneRecord: null }
        : variant === 'older record' ? { laneRecord: { ...laneRecord, attemptRepo: { findAttemptById: async () => older } } }
        : {},
      );
      expect(await useCase.execute({ ...run.request, ...(variant === 'no attempt' ? { attemptId: null } : {}) })).toMatchObject({ outcome: 'saved' });
      expect(git(env.clone, 'show', `${SAVE_REF}:new`)).toBe('untracked');
      shapes.push(run.calls.map((argv) => argv.join(' ').replaceAll(env.root, '<root>').replace(/[0-9a-f]{32,64}/g, '<id>')));
    }
    expect(shapes[0]!.length).toBeGreaterThan(10);
    expect(shapes[0]!.at(-2)).toContain('update-ref');
    for (const shape of shapes.slice(1)) expect(shape).toEqual(shapes[0]);
  });
});
