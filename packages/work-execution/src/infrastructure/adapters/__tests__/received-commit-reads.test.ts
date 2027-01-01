/** Where the committed work of a lane is read, against real git in temporary folders. No network. */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CommandExecutorPort } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AttemptRecord, AttemptRunnerRecord, LaneFolderRecord } from '../../../domain/execution-records.js';
import { AttemptArtifactAdapter } from '../AttemptArtifactAdapter.adapter.js';
import { AttemptReviewLocator } from '../AttemptReviewLocator.helper.js';
import { CLONE_GIT_CONFIG_PINS } from '../GitClonePinning.helper.js';
import type { ExecutorForHost } from '../ExecutorForHost.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { laneClonePathFromProfile, type LaneClonePathOf } from '../ReceivedCommitReads.helper.js';
import { commitFile, git, hashObject, receive, withLane, type Env } from './lane-repository-fixture.js';

// Real git in a new clone and lane for each test: over the default limit of 5 s when the disk is busy.
vi.setConfig({ testTimeout: 60_000 });

const HOST = 'lane-host';
const runner = { kind: 'opencode', hostName: HOST, host: null } as unknown as AttemptRunnerRecord;
const NOT_RECEIVED = { name: 'LaneCommitNotReceivedError' };
const REVIEW_NOT_RECEIVED = { code: 'review-input-unreadable', message: 'The clone has not received this commit from the lane' };

function attemptOf(env: Env, laneFolder: LaneFolderRecord | undefined, more: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'att-1', workOrderId: 'wo-1', worktreePath: env.lane, baseCommit: env.base, runner, artifacts: null,
    ...(laneFolder === undefined ? {} : { laneFolder }), ...more,
  } as AttemptRecord;
}
const ownFolder = (env: Env, receivedHead: string | null): LaneFolderRecord => ({ form: 'own', baseCommit: env.base, receivedHead });

/** Runs real commands and keeps them; commands that match `answer` are answered without running. */
function recorder(answer: (argv: readonly string[]) => string | undefined = () => undefined) {
  const calls: string[][] = [];
  const real = new LocalExecutor();
  const executor: CommandExecutorPort = {
    run: async (argv, options) => {
      calls.push([...argv]);
      const stdout = answer(argv);
      return stdout === undefined ? real.run(argv, options) : { exitCode: 0, signal: null, stdout, stderr: '' };
    },
  };
  return { calls, executor };
}

function readersOf(env: Env, records: readonly AttemptRecord[], executor: CommandExecutorPort = new LocalExecutor(), clonePathOf: LaneClonePathOf = async () => env.clone) {
  const hostSpec = { runner: { gateSlot: { path: '/opt/gate-slot', slots: 1 } } };
  return {
    artifacts: new AttemptArtifactAdapter({
      executor,
      executorForRecordedHost: () => ({ ok: true, executor }),
      receivedCommits: { listAttemptsByWorktreePath: async (folder) => records.filter((record) => record.worktreePath === folder), clonePathOf },
    }),
    locator: new AttemptReviewLocator({
      findAttempt: async (id) => records.find((record) => record.id === id) ?? null,
      executorForHost: { executorForRecordedHost: () => ({ ok: true, executor, hostSpec }) } as unknown as ExecutorForHost,
      baseTests: true,
      clonePathOf,
    }),
  };
}

/** Every read at a commit, in one value. */
async function committedFacts(env: Env, records: readonly AttemptRecord[], head: string, executor?: CommandExecutorPort) {
  const { artifacts, locator } = readersOf(env, records, executor);
  const location = await locator.locate('att-1');
  return {
    paths: await artifacts.readChangedPaths(env.lane, env.base, head, runner),
    lines: await artifacts.readChangedLineRanges(env.lane, env.base, head, runner),
    tracked: await artifacts.readTrackedPaths(env.lane, head, runner),
    count: await artifacts.readFileLineCount(env.lane, head, 'work.txt', runner),
    diff: await location.readDiff(env.base, head),
    based: await location.verifyBase(env.base, head),
  };
}

/** A lane with two commits: a file and an attribute that hides the content of another one from a diff. */
async function laneWithWork() {
  const env = await withLane();
  commitFile(env.lane, 'work.txt', 'first\nsecond\n');
  writeFileSync(path.join(env.lane, 'hidden.txt'), 'hidden content\n');
  git(env.lane, 'add', '-f', 'hidden.txt');
  const head = commitFile(env.lane, '.gitattributes', 'hidden.txt -diff\n');
  return { env, head };
}
const moveLaneAway = (env: Env) => renameSync(env.lane, `${env.lane}-gone`);

describe('a lane that works in a repository of its own', () => {
  it('gives the same answers from the clone, without its folder, as a read of the folder gave', async () => {
    const { env, head } = await laneWithWork();
    const fromFolder = await committedFacts(env, [attemptOf(env, undefined)], head);
    expect(fromFolder).toMatchObject({ paths: ['.gitattributes', 'hidden.txt', 'work.txt'], count: 2, based: true });
    expect(fromFolder.diff).toContain('+second');
    expect(fromFolder.diff).not.toContain('hidden content');
    expect(await receive(env, head)).toEqual({ outcome: 'received' });
    // What the clone has checked out has other rules for the same files.
    writeFileSync(path.join(env.clone, '.gitattributes'), 'work.txt -diff\n');
    moveLaneAway(env);
    expect(await committedFacts(env, [attemptOf(env, ownFolder(env, head))], head)).toEqual(fromFolder);
  });

  it('runs every command of a read at a commit in the clone, with the settings of a read of a clone', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const { calls, executor } = recorder();
    await committedFacts(env, [attemptOf(env, ownFolder(env, head))], head, executor);
    // Six reads, one of them with two commands; each is preceded by the check of the clone's settings.
    expect(calls).toHaveLength(14);
    for (const argv of calls) {
      expect(argv).toEqual(expect.arrayContaining(['GIT_ALLOW_PROTOCOL=none', 'GIT_NO_LAZY_FETCH=1', 'GIT_NO_REPLACE_OBJECTS=1', 'core.hooksPath=/dev/null', 'core.fsmonitor=false']));
      expect(argv[argv.indexOf('-C') + 1]).toBe(env.clone);
      expect(argv.join(' ')).not.toContain(env.lane);
    }
    expect(calls.filter((argv) => argv.includes('config') && argv.includes('--name-only'))).toHaveLength(7);
  });

  it('refuses a commit that is not the received head, by its own name and without any command', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const later = commitFile(env.lane, 'later', 'later\n');
    for (const [receivedHead, asked] of [[head, later], [head, env.base], [null, head]] as const) {
      const { calls, executor } = recorder();
      const { artifacts, locator } = readersOf(env, [attemptOf(env, ownFolder(env, receivedHead))], executor);
      await expect(artifacts.readChangedPaths(env.lane, env.base, asked, runner)).rejects.toMatchObject(NOT_RECEIVED);
      await expect(artifacts.readChangedLineRanges(env.lane, env.base, asked, runner)).rejects.toMatchObject(NOT_RECEIVED);
      await expect(artifacts.readTrackedPaths(env.lane, asked, runner)).rejects.toMatchObject(NOT_RECEIVED);
      await expect(artifacts.readFileLineCount(env.lane, asked, 'work.txt', runner)).rejects.toMatchObject(NOT_RECEIVED);
      const location = await locator.locate('att-1');
      await expect(location.readDiff(env.base, asked)).rejects.toMatchObject(REVIEW_NOT_RECEIVED);
      await expect(location.verifyBase(env.base, asked)).rejects.toMatchObject(REVIEW_NOT_RECEIVED);
      expect(await location.testsPassingOnBase!(asked)).toEqual({ state: 'not-judged', reason: 'head-not-received' });
      expect(calls).toEqual([]);
    }
  });

  it('refuses to locate a review of a collected head that was not received', async () => {
    const { env, head } = await laneWithWork();
    const artifacts = { headCommit: head } as AttemptRecord['artifacts'];
    const { locator } = readersOf(env, [attemptOf(env, ownFolder(env, env.base), { artifacts })]);
    await expect(locator.locate('att-1')).rejects.toMatchObject(REVIEW_NOT_RECEIVED);
    const received = readersOf(env, [attemptOf(env, ownFolder(env, head), { artifacts })]);
    expect((await received.locator.locate('att-1')).worktreePath).toBe(env.lane);
  });

  it('reads the head and the status of the review in the folder of the lane', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const later = commitFile(env.lane, 'later', 'later\n');
    writeFileSync(path.join(env.lane, 'loose.txt'), 'x');
    const location = await readersOf(env, [attemptOf(env, ownFolder(env, head))]).locator.locate('att-1');
    expect(await location.readHead()).toBe(later);
    expect(await location.readStatus()).toBe('?? loose.txt\n');
  });

  it('collects the head and its commits in the folder of the lane, before anything is received', async () => {
    const { env, head } = await laneWithWork();
    const { artifacts } = readersOf(env, [attemptOf(env, ownFolder(env, null))]);
    const collected = await artifacts.collectCompletedAttemptArtifacts({
      attemptId: 'att-1', worktreePath: env.lane, baseCommit: env.base, expectedArtifactPaths: [], recordedHost: runner,
      completionReceipt: { attemptId: 'att-1' } as never,
    });
    expect(collected).toMatchObject({ outcome: 'collected', artifacts: { headCommit: head, commitsSinceBase: { length: 2 } } });
  });

  it('answers the head of each round from the record of that round', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const fixed = commitFile(env.lane, 'work.txt', 'first\nfixed\nthird\n');
    await receive(env, fixed);
    moveLaneAway(env);
    const { artifacts } = readersOf(env, [attemptOf(env, ownFolder(env, fixed), { id: 'att-2' }), attemptOf(env, ownFolder(env, head))]);
    expect(await artifacts.readFileLineCount(env.lane, head, 'work.txt', runner)).toBe(2);
    expect(await artifacts.readFileLineCount(env.lane, fixed, 'work.txt', runner)).toBe(3);
    expect(await artifacts.readChangedPaths(env.lane, head, fixed, runner)).toEqual(['work.txt']);
  });

  it('is asked only for its own received heads when an earlier lane had the same path', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const at = (day: number) => `2026-10-0${day}T00:00:00.000Z`;
    const earlier = attemptOf(env, ownFolder(env, head), { id: 'att-0', workOrderId: 'wo-0', createdAtIso: at(1) });
    const worktree = attemptOf(env, undefined, { id: 'att-w', workOrderId: 'wo-w', createdAtIso: at(2) });
    const first = attemptOf(env, ownFolder(env, null), { createdAtIso: at(3) });
    const ask = (records: readonly AttemptRecord[]) => readersOf(env, records).artifacts.readTrackedPaths(env.lane, head, runner);
    await expect(ask([earlier, worktree, first])).rejects.toMatchObject(NOT_RECEIVED);
    const received = attemptOf(env, ownFolder(env, head), { createdAtIso: at(3) });
    const second = attemptOf(env, ownFolder(env, env.base), { id: 'att-2', createdAtIso: at(4) });
    moveLaneAway(env);
    expect(await ask([earlier, received, worktree, second])).toContain('work.txt');
  });

  it('is never read in its folder when the clone is unknown, untrusted or without the commit', async () => {
    const { env, head } = await laneWithWork();
    const records = [attemptOf(env, ownFolder(env, head))];
    const unanswered = async (clonePathOf?: LaneClonePathOf) => {
      const { calls, executor } = recorder();
      const { artifacts } = readersOf(env, records, executor, clonePathOf);
      expect(await artifacts.readChangedPaths(env.lane, env.base, head, runner)).toBeNull();
      expect(calls.flat()).not.toContain(env.lane);
    };
    // The record names a commit that never arrived.
    await unanswered();
    await receive(env, head);
    for (const clonePath of [null, 'clone', '/a/../clone']) {
      await unanswered(async () => clonePath);
      await expect(readersOf(env, records, undefined, async () => clonePath).locator.locate('att-1').then((it) => it.readDiff(env.base, head)))
        .rejects.toMatchObject({ code: 'review-input-unreadable', message: 'The clone of the lane is not known' });
    }
    git(env.clone, 'config', 'core.pager', 'cat');
    await unanswered();
    const location = await readersOf(env, records).locator.locate('att-1');
    expect(await location.readDiff(env.base, head)).toBeNull();
    expect(await location.verifyBase(env.base, head)).toBeNull();
    expect(await location.testsPassingOnBase!(head)).toEqual({ state: 'not-judged', reason: 'host-unanswered' });
  });

  it('reads the commit as it was recorded when the clone replaces it', async () => {
    const { env, head } = await laneWithWork();
    await receive(env, head);
    const same = hashObject(env.clone, 'commit', `tree ${git(env.clone, 'rev-parse', `${env.base}^{tree}`)}\nauthor t <t@example.invalid> 0 +0000\ncommitter t <t@example.invalid> 0 +0000\n\nother\n`);
    git(env.clone, 'replace', head, same);
    const { artifacts } = readersOf(env, [attemptOf(env, ownFolder(env, head))]);
    expect(await artifacts.readChangedPaths(env.lane, env.base, head, runner)).toEqual(['.gitattributes', 'hidden.txt', 'work.txt']);
  });

  it('hands the clone, not the folder, to the run of its tests on the base', async () => {
    const env = await withLane();
    mkdirSync(path.join(env.lane, 'src'));
    const head = commitFile(env.lane, 'src/a.test.ts', 'test\n');
    await receive(env, head);
    const { calls, executor } = recorder((argv) => {
      if (argv.includes('fleet-base-tests-read')) return 'NONE\n';
      return argv.includes('fleet-base-tests-start') ? 'STARTED\n' : undefined;
    });
    const location = await readersOf(env, [attemptOf(env, ownFolder(env, head))], executor).locator.locate('att-1');
    expect(await location.testsPassingOnBase!(head)).toEqual({ state: 'not-judged', reason: 'running' });
    const start = calls.find((argv) => argv.includes('fleet-base-tests-start'))!;
    expect(start).toEqual(expect.arrayContaining([env.clone, 'src/a.test.ts']));
    expect(calls.find((argv) => argv.includes('fleet-base-tests-names'))).toContain(env.clone);
    expect(calls.flat()).not.toContain(env.lane);
  });
});

describe('a lane that works in a worktree', () => {
  it('gets the same commands in the same folder whether or not its record names the form', async () => {
    const { env, head } = await laneWithWork();
    const run = async (records: readonly AttemptRecord[]) => {
      const { calls, executor } = recorder((argv) => (argv.includes('fleet-base-tests-read') ? 'NONE\n' : undefined));
      const facts = await committedFacts(env, records, head, executor);
      const location = await readersOf(env, records, executor, async () => { throw new Error('asked for a clone'); }).locator.locate('att-1');
      const tests = await location.testsPassingOnBase!(head);
      return { calls, facts, tests, head: await location.readHead(), status: await location.readStatus() };
    };
    const plain = await run([attemptOf(env, undefined)]);
    expect(await run([attemptOf(env, { form: 'worktree' })])).toEqual(plain);
    // The repository of another lane, and the same path on another host, are not this folder.
    const elsewhere = { ...runner, hostName: 'other-host' };
    expect(await run([
      attemptOf(env, undefined),
      attemptOf(env, ownFolder(env, head), { id: 'att-2', worktreePath: `${env.lane}-2` }),
      attemptOf(env, ownFolder(env, head), { id: 'att-3', runner: elsewhere }),
    ])).toEqual(plain);

    const pins = ['env', 'GIT_NO_LAZY_FETCH=1', 'GIT_ALLOW_PROTOCOL=none', 'GIT_NO_REPLACE_OBJECTS=1', 'GIT_GRAFT_FILE=/nonexistent/fleet-v2-no-grafts', 'git', '-C', env.lane, ...CLONE_GIT_CONFIG_PINS];
    const range = [env.base, head, '--'];
    expect(plain.calls.slice(0, 7)).toEqual([
      [...pins, 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', ...range],
      [...pins, 'diff', '--unified=0', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', ...range],
      [...pins, 'ls-tree', '-r', '-z', '--name-only', '--full-tree', head, '--'],
      [...pins, 'cat-file', 'blob', `${head}:work.txt`],
      [...pins, '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', `${env.base}...${head}`, '--'],
      [...pins, 'merge-base', '--is-ancestor', env.base, head],
      [...pins, 'rev-list', '--merges', '--count', `${env.base}..${head}`],
    ]);
    expect(plain.calls.slice(7).map((argv) => argv.find((word) => word === 'git' || word.startsWith('fleet-')))).toEqual(['fleet-base-tests-read', 'fleet-base-tests-names', 'git', 'git']);
    expect(plain.calls.slice(9)).toEqual([[...pins, 'rev-parse', 'HEAD'], [...pins, 'status', '--porcelain=v1']]);
  });

  it('is read in its folder when an earlier lane at the same path had a repository of its own', async () => {
    const { env, head } = await laneWithWork();
    const before = attemptOf(env, ownFolder(env, head), { id: 'att-0', workOrderId: 'wo-0', createdAtIso: '2026-10-01T00:00:00.000Z' });
    const now = attemptOf(env, undefined, { createdAtIso: '2026-10-02T00:00:00.000Z' });
    // The list starts with the record that was changed last, which need not be the newest attempt.
    for (const records of [[before, now], [now, before]]) {
      const { calls, executor } = recorder();
      const { artifacts } = readersOf(env, records, executor, async () => { throw new Error('asked for a clone'); });
      expect(await artifacts.readTrackedPaths(env.lane, head, runner)).toContain('work.txt');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(env.lane);
    }
  });

  it('is read in its folder without a recorded host when a lane of another host had the same path', async () => {
    const { env, head } = await laneWithWork();
    const records = [attemptOf(env, ownFolder(env, head), { id: 'att-0' })];
    for (const recordedHost of [null, undefined, { ...runner, hostName: null } as unknown as AttemptRunnerRecord]) {
      const { calls, executor } = recorder();
      expect(await readersOf(env, records, executor).artifacts.readTrackedPaths(env.lane, head, recordedHost)).toContain('work.txt');
      expect(calls.map((argv) => argv.includes(env.lane))).toEqual([true]);
    }
  });

  it('is not read when the attempt records cannot be listed', async () => {
    const { env, head } = await laneWithWork();
    const { calls, executor } = recorder();
    const artifacts = new AttemptArtifactAdapter({
      executor, receivedCommits: { listAttemptsByWorktreePath: async () => { throw new Error('unreadable'); }, clonePathOf: async () => null },
    });
    expect(await artifacts.readTrackedPaths(env.lane, head)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('the clone of a lane', () => {
  const clones = { [HOST]: { path: '/srv/clone', worktreeRoot: '/srv/lanes' }, other: { path: '/srv/other', worktreeRoot: '/srv/lanes' } };
  const pathOf = (profile: unknown, workOrder: { projectId: string } | null = { projectId: 'p-1' }) =>
    laneClonePathFromProfile({ findWorkOrderById: async () => workOrder, profileRead: { readProjectProfile: async () => profile as never } });
  const attempt = (hostName: string | null) => ({ workOrderId: 'wo-1', runner: { ...runner, hostName } }) as unknown as AttemptRecord;

  it('is the one its project names for the recorded host', async () => {
    expect(await pathOf({ clones })(attempt(HOST))).toBe('/srv/clone');
  });

  it('is unknown without a recorded host, a work order, a profile or a clone on that host', async () => {
    expect(await pathOf({ clones: { [HOST]: clones[HOST] } })(attempt(null))).toBeNull();
    expect(await pathOf({ clones }, null)(attempt(HOST))).toBeNull();
    expect(await pathOf(null)(attempt(HOST))).toBeNull();
    expect(await pathOf({ clones: { other: clones.other } })(attempt(HOST))).toBeNull();
    expect(await pathOf({ clones })(attempt('constructor'))).toBeNull();
  });
});
