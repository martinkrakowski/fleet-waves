/** The pass over folders that no run owns, with lane repositories among them: real git, in-memory stores. */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { AttemptRecord } from '../../../domain/execution-records.js';
import type { ReapOrphanWorktreesRequest } from '../../../application/ports/in/ReapOrphanWorktreesPort.in-port.js';
import { ReapOrphanWorktreesUseCase, type ReapOrphanWorktreesDependencies } from '../../../application/use-cases/ReapOrphanWorktreesUseCase.use-case.js';
import { laneKey } from '../LaneRepositoryGit.helper.js';
import { adapter, commitFile, git } from './lane-repository-fixture.js';
import { OWN_BRANCH, inHours, ownLane, storesFor, watching, type OwnLaneEnv } from './own-lane-cleanup-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

interface Options {
  readonly attempt?: Partial<AttemptRecord>;
  readonly attempts?: readonly AttemptRecord[];
  readonly workOrder?: 'merged' | 'stopped' | 'active';
  readonly runs?: readonly unknown[];
  readonly deps?: Partial<ReapOrphanWorktreesDependencies>;
  readonly request?: Partial<ReapOrphanWorktreesRequest>;
  readonly watch?: ReturnType<typeof watching>;
}
/** One pass, 30 hours after everything here was written, unless the request says otherwise. */
async function pass(env: OwnLaneEnv, options: Options = {}) {
  const watch = options.watch ?? watching();
  const { attempt, profile, workspace } = storesFor(env, { executor: watch.executor });
  const { workOrder = 'merged' } = options;
  const deps = {
    runRepo: { list: async () => options.runs ?? [] },
    runJournal: { listForRun: async () => [], listForRuns: async (ids: readonly string[]) => new Map(ids.map((id) => [id, []])) },
    attemptRepo: { listAllAttempts: async () => options.attempts ?? [{ ...attempt, ...options.attempt }] },
    workOrderRepo: { listWorkOrdersByProject: async () => [{ id: 'wo-a', projectId: 'project-a', state: workOrder }] },
    executionJournal: { listActiveReservations: async () => [] },
    profileRead: { readProjectProfile: async () => profile, listActiveProfiles: async () => [profile] },
    workspace,
    laneRepository: adapter(watch.executor),
    storeCallTimeoutMs: 60_000,
    ...options.deps,
  } as unknown as ReapOrphanWorktreesDependencies;
  const result = await new ReapOrphanWorktreesUseCase(deps).reapOrphanWorktrees({ dryRun: false, retentionHours: 24, nowIso: inHours(30), ...options.request });
  if (result.outcome !== 'completed') throw new Error(JSON.stringify(result));
  return result;
}
const folder = (env: OwnLaneEnv, state: string) => [{ projectId: 'project-a', path: env.lane, state }];
const NOTHING = { folders: [], basesReleased: 0, basesKept: [], staleReceives: 0, problems: [] };

describe('a lane repository that no run owns', () => {
  it('is received, removed and its base released when its record is closed', async () => {
    const env = await ownLane();
    const head = commitFile(env.lane, 'work', 'work');
    expect(await pass(env)).toMatchObject({
      counts: { eligible: 1, removed: 1, refused: 0, unknown: 0, unregisteredDirs: 0 },
      removedPaths: [env.lane], own: { ...NOTHING, folders: folder(env, 'ended') },
    });
    expect(readdirSync(env.target.worktreeRoot)).toEqual([]);
    expect(env.inClone()).toBe(head);
    expect(env.keptBases()).toBe('');
  });

  it('is only named by a dry run, which changes neither folder nor clone', async () => {
    const env = await ownLane();
    const refs = git(env.clone, 'for-each-ref');
    expect(await pass(env, { request: { dryRun: true } })).toMatchObject({
      counts: { eligible: 1, removed: 0 }, wouldRemove: [env.lane], own: { ...NOTHING, folders: folder(env, 'ended') },
    });
    expect(git(env.clone, 'for-each-ref')).toBe(refs);
    expect(existsSync(env.lane)).toBe(true);
  });

  it.each([
    ['its work order is open', { workOrder: 'active' }],
    ['its attempt is open', { attempt: { state: 'running' } }],
    ['a run names it', { runs: [{ runId: 'run-01JB000000000000000000000B', attemptIds: ['attempt-1'] }] }],
  ] as const)('stays while %s', async (_name, options) => {
    const env = await ownLane();
    expect(await pass(env, options as Options)).toMatchObject({ counts: { eligible: 0, removed: 0 }, own: { ...NOTHING, folders: folder(env, 'owned') } });
    expect(existsSync(env.lane)).toBe(true);
    expect(env.keptBases()).not.toBe('');
  });

  it.each([
    ['used within the retention period', {}, (_env: OwnLaneEnv) => undefined, { nowIso: inHours(1) }, { recentOrActive: 1 }],
    ['with a new file', {}, (env: OwnLaneEnv) => writeFileSync(path.join(env.lane, 'new'), ''), {}, { dirtyOrBusy: 1 }],
    ['with a detached head', {}, (env: OwnLaneEnv) => { git(env.lane, 'checkout', '-q', '--detach'); }, {}, { detachedHead: 1 }],
    ['with a stash', { problems: ['lane-holds-other-work'] }, (env: OwnLaneEnv) => {
      writeFileSync(path.join(env.lane, 'one'), 'x');
      git(env.lane, 'stash', '-q');
    }, {}, { refused: 1 }],
  ])('stays %s', async (_name, own, change, request, counts) => {
    const env = await ownLane();
    change(env);
    expect(await pass(env, { request })).toMatchObject({ counts: { removed: 0, ...counts }, own: { ...NOTHING, folders: folder(env, 'ended'), ...own } });
    expect(existsSync(env.lane)).toBe(true);
    expect(env.keptBases()).not.toBe('');
  });

  it('stays and is named when no record names it, and when the clone keeps nothing for it', async () => {
    const env = await ownLane();
    // Another lane has the form, so the clone is asked.
    const { attempt } = storesFor(env);
    const other = { ...attempt, id: 'attempt-2', worktreePath: `${env.lane}-gone` };
    expect(await pass(env, { attempts: [other] })).toMatchObject({
      counts: { eligible: 0, unregisteredDirs: 0 }, own: { ...NOTHING, folders: folder(env, 'no-record') },
    });
    git(env.clone, 'update-ref', '-d', env.keptBases());
    expect(await pass(env)).toMatchObject({ counts: { eligible: 0 }, own: { ...NOTHING, folders: folder(env, 'no-base') } });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('goes by the latest record of the path', async () => {
    const env = await ownLane();
    const { attempt } = storesFor(env);
    const later = { ...attempt, id: 'attempt-2', createdAtIso: inHours(1), laneFolder: { form: 'worktree', baseCommit: env.base } } as AttemptRecord;
    expect(await pass(env, { attempts: [later, attempt] })).toMatchObject({ counts: { eligible: 0 }, own: { folders: folder(env, 'no-record') } });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('is counted by its record also when the clone cannot be read, and stays', async () => {
    const env = await ownLane();
    git(env.clone, 'update-ref', 'refs/fleet/lane-base/odd', env.base);
    expect(await pass(env)).toMatchObject({
      counts: { eligible: 0, unregisteredDirs: 0 },
      own: { ...NOTHING, folders: folder(env, 'unread'), problems: ['unknown:lane-bases-failed'] },
    });
    expect(existsSync(env.lane)).toBe(true);
  });

  it('comes back when a removal stopped, and goes with a later pass', async () => {
    const env = await ownLane();
    renameSync(env.lane, path.join(env.target.worktreeRoot, `.fleet-held-${laneKey(env.lane)}-01234567-89ab-cdef-0123-456789abcdef`));
    expect(await pass(env)).toMatchObject({
      counts: { removed: 0 }, own: { ...NOTHING, basesKept: [{ projectId: 'project-a', branchName: OWN_BRANCH, reason: 'lane-still-there' }] },
    });
    expect(existsSync(env.lane)).toBe(true);
    expect(await pass(env)).toMatchObject({ counts: { removed: 1 }, own: { basesKept: [] } });
    expect(env.keptBases()).toBe('');
  });
});

describe('what a clone keeps for a folder that is gone', () => {
  const gone = async () => {
    const env = await ownLane();
    rmSync(env.lane, { recursive: true });
    return env;
  };

  it('is released once the record was closed for the retention period, and not before', async () => {
    const env = await gone();
    expect(await pass(env, { request: { nowIso: inHours(23) } })).toMatchObject({ own: NOTHING });
    expect(await pass(env, { request: { dryRun: true } })).toMatchObject({ own: NOTHING });
    expect(env.keptBases()).not.toBe('');
    expect(await pass(env)).toMatchObject({ own: { ...NOTHING, basesReleased: 1 } });
    expect(env.keptBases()).toBe('');
  });

  it.each([
    ['the work order is open', { workOrder: 'active' }],
    ['the attempt is open', { attempt: { state: 'running' } }],
  ] as const)('stays while %s', async (_name, options) => {
    const env = await gone();
    expect(await pass(env, options as Options)).toMatchObject({ own: NOTHING });
    expect(env.keptBases()).not.toBe('');
  });

  it('stays and is named when no record names the folder', async () => {
    const env = await gone();
    const { attempt } = storesFor(env);
    expect(await pass(env, { attempts: [{ ...attempt, worktreePath: `${env.lane}-other` }] })).toMatchObject({
      own: { ...NOTHING, basesKept: [{ projectId: 'project-a', branchName: OWN_BRANCH, reason: 'no-record' }] },
    });
    expect(env.keptBases()).not.toBe('');
  });

  it('loses the folder of a receive that never came back, unless the lease is gone', async () => {
    const env = await ownLane();
    const left = path.join(env.clone, '.git', 'fleet-incoming', `${laneKey(env.lane)}-01234567-89ab-cdef-0123-456789abcdef`);
    mkdirSync(left, { recursive: true });
    const old = new Date(Date.now() - 125 * 60_000);
    utimesSync(left, old, old);
    const young = { nowIso: inHours(1) };
    expect(await pass(env, { request: { ...young, renew: async () => false } })).toMatchObject({ own: { staleReceives: 1 } });
    expect(existsSync(left)).toBe(true);
    expect(await pass(env, { request: young })).toMatchObject({ own: { staleReceives: 1 } });
    expect(existsSync(left)).toBe(false);
  });
});

it('worktrees get the same commands and the same answer while no record names a lane repository', async () => {
  const env = await ownLane();
  rmSync(env.lane, { recursive: true });
  git(env.clone, 'worktree', 'add', '-q', '-b', OWN_BRANCH, env.lane);
  mkdirSync(`${env.lane}-unknown`);
  const attempt = { laneFolder: undefined };
  const seen: (readonly string[])[][] = [];
  const answers = [];
  for (const deps of [{ laneRepository: undefined }, {}]) {
    const watch = watching();
    answers.push(await pass(env, { attempt, deps, watch, request: { dryRun: true, nowIso: '2099-01-01T00:00:00.000Z' } }));
    // One read per process of the host, which come and go.
    seen.push(watch.commands.filter((argv) => !argv.some((arg) => arg.startsWith('/proc/'))));
  }
  expect(seen[1]).toEqual(seen[0]);
  expect(answers[1]).toEqual(answers[0]);
  expect(answers[1]).not.toHaveProperty('own');
  expect(answers[1]).toMatchObject({ counts: { eligible: 1, unregisteredDirs: 1 } });
});
