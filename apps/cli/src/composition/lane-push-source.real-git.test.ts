// A push of a lane's recorded commit with real git: origin, the operator's
// checkout, a shallow clone and a lane worktree of it, all in one temporary
// folder. The ssh route runs through a stand-in that keeps the command and,
// like a real connection, none of the caller's git settings.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LocalExecutor,
  type AttemptRecord,
  type ExecutorForHost,
  type ForgeActionRequest,
} from '@fleet/work-execution';

import { readGitHeadLocally, runGitCommand } from '../composition.js';
import { laneCloneFromProfile } from './lane-push-source.js';
import { createVerifyCurrentHeadSha } from './work-execution-hosts.js';

const BRANCH = 'fleet/lane-1';
const NOT_A_WORKTREE = 'the lane folder is not a worktree of the recorded clone';

let dir: string;
let origin: string;
let control: string;
let clone: string;
let lane: string;
let head: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function commit(cwd: string, name: string): string {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** What origin holds under the lane's branch, or null. */
function pushed(): string | null {
  const line = git(dir, 'ls-remote', origin, `refs/heads/${BRANCH}`);
  return line === '' ? null : line.split('\t')[0]!;
}

function push(options: {
  readonly expected?: string;
  readonly route?: 'ssh' | 'local';
  readonly worktreePath?: string;
  readonly laneFolder?: AttemptRecord['laneFolder'];
  /** Runs after HEAD was read and before anything is fetched. */
  readonly afterHeadRead?: () => void;
} = {}): Promise<string> {
  const readHead = async (path: string): Promise<string> => {
    const read = await readGitHeadLocally(path);
    options.afterHeadRead?.();
    return read;
  };
  const verify = createVerifyCurrentHeadSha({
    attemptRepository: {
      findAttemptById: async () => ({
        id: 'att-1', workOrderId: 'wo-1', worktreePath: options.worktreePath ?? lane, runner: { kind: 'opencode', hostName: 'lane-host' },
        ...(options.laneFolder === undefined ? {} : { laneFolder: options.laneFolder }),
      }) as AttemptRecord,
      listAllAttempts: async () => [],
    },
    executorForHost: {
      executorForRecordedHost: () => ({ ok: true, executor: new LocalExecutor(), hostSpec: {} }),
    } as unknown as ExecutorForHost,
    headRouteForExecutor: () => (options.route === 'local' ? { route: 'local' } : { route: 'ssh', alias: 'lane-host' }),
    worktreeSshHost: undefined,
    readGitHead: readHead,
    readGitHeadOverSsh: readHead,
    readGitHeadLocally: readHead,
    runGitCommand: (args) => runGitCommand(['-C', control, ...args], {
      env: { ...process.env, GIT_SSH_COMMAND: join(dir, 'ssh'), GIT_SSH_VARIANT: 'ssh' },
    }),
    resolveLaneClone: async () => clone,
  });
  const request: ForgeActionRequest = {
    actionId: 'act-1', attemptId: 'att-1', workOrderId: 'wo-1', kind: 'push-and-open-pr',
    expectedHeadSha: options.expected ?? head, branchName: BRANCH,
  };
  return verify(BRANCH, request);
}

describe('push of a recorded commit from the clone', () => {
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-push-source-')));
    [origin, control, clone, lane] = ['origin.git', 'control', 'clone', 'lane'].map((name) => join(dir, name)) as [string, string, string, string];
    writeFileSync(
      join(dir, 'ssh'),
      '#!/bin/sh\nfor last; do :; done\n' +
        'exec env -u GIT_PROTOCOL -u GIT_NO_REPLACE_OBJECTS -u GIT_GRAFT_FILE sh -c "$last"\n',
    );
    chmodSync(join(dir, 'ssh'), 0o755);
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    git(dir, 'init', '-q', '-b', 'main', control);
    git(control, 'remote', 'add', 'origin', origin);
    for (const name of ['one', 'two', 'three', 'four']) {
      commit(control, name);
    }
    git(control, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', '--depth', '2', `file://${origin}`, clone);
    git(clone, 'worktree', 'add', '-q', '-b', BRANCH, lane);
    commit(lane, 'first');
    head = commit(lane, 'second');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('pushes the recorded commit with its whole history from a shallow clone over ssh', async () => {
    expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');

    await expect(push()).resolves.toBe(head);

    expect(pushed()).toBe(head);
    expect(git(origin, 'rev-list', '--count', head)).toBe('6');
  });

  it('pushes the recorded commit of a worktree on this machine', async () => {
    vi.stubEnv('FLEET_FORGE_PUSH_ORIGIN', '1');

    await expect(push({ route: 'local' })).resolves.toBe(head);

    expect(pushed()).toBe(head);
  });

  it.each(['ssh', 'local'] as const)('reads past a graft in the clone (%s)', async (route) => {
    vi.stubEnv('FLEET_FORGE_PUSH_ORIGIN', '1');
    mkdirSync(join(clone, '.git/info'), { recursive: true });
    writeFileSync(join(clone, '.git/info/grafts'), `${head}\n`);

    await push({ route });

    expect(pushed()).toBe(head);
    expect(git(origin, 'rev-list', '--count', head)).toBe('6');
  });

  it('reads the recorded commit when a replace ref in the clone names another object', async () => {
    const other = git(clone, 'commit-tree', `${head}^{tree}`, '-m', 'other');
    git(clone, 'replace', head, other);
    expect(git(clone, 'log', '-1', '--format=%s', head)).toBe('other');

    await push();

    expect(pushed()).toBe(head);
    expect(git(origin, 'log', '-1', '--format=%s', head)).toBe('second');
  });

  it('reads past a graft in the checkout that pushes', async () => {
    mkdirSync(join(control, '.git/info'), { recursive: true });
    writeFileSync(join(control, '.git/info/grafts'), `${head}\n`);
    git(control, 'fetch', '-q', '--no-tags', clone, head);

    await push();

    expect(pushed()).toBe(head);
    expect(git(origin, 'rev-list', '--count', head)).toBe('6');
  });

  it('pushes nothing when the branch moved after the recorded commit', async () => {
    const moved = commit(lane, 'third');

    await expect(push()).resolves.toBe(moved);

    expect(pushed()).toBeNull();
  });

  it('pushes the recorded commit when the branch moves away while the push runs', async () => {
    await push({ afterHeadRead: () => { git(lane, 'reset', '-q', '--hard', 'HEAD~2'); commit(lane, 'third'); } });

    expect(pushed()).toBe(head);
  });

  describe('from a lane that is a repository of its own with borrowed objects', () => {
    let base: string;
    const own = (receivedHead: string | null) => ({ laneFolder: { form: 'own', baseCommit: base, receivedHead } as const });

    beforeEach(() => {
      base = git(clone, 'rev-parse', 'main');
      git(clone, 'worktree', 'remove', '--force', lane);
      git(clone, 'branch', '-q', '-D', BRANCH);
      git(dir, 'init', '-q', '-b', BRANCH, lane);
      writeFileSync(join(lane, '.git/objects/info/alternates'), `${clone}/.git/objects\n`);
      copyFileSync(join(clone, '.git/shallow'), join(lane, '.git/shallow'));
      git(lane, 'reset', '-q', '--hard', base);
      commit(lane, 'own first');
      head = commit(lane, 'own second');
    });

    it.each(['ssh', 'local'] as const)('pushes the commit the clone received (%s)', async (route) => {
      vi.stubEnv('FLEET_FORGE_PUSH_ORIGIN', '1');
      git(clone, 'fetch', '-q', lane, `${head}:refs/heads/${BRANCH}`);

      await expect(push({ route, ...own(head) })).resolves.toBe(head);

      expect(pushed()).toBe(head);
      expect(git(origin, 'rev-list', '--count', head)).toBe('6');
    });

    it('pushes nothing when the clone received another commit or none', async () => {
      git(clone, 'fetch', '-q', lane, `${head}:refs/heads/${BRANCH}`);

      await expect(push(own(git(lane, 'rev-parse', 'HEAD~1')))).rejects.toThrow('has not received this commit');
      await expect(push(own(null))).rejects.toThrow('has not received this commit');

      expect(pushed()).toBeNull();
    });

    it('pushes nothing when the recorded commit is missing in the clone', async () => {
      await expect(push(own(head))).rejects.toThrow();

      expect(pushed()).toBeNull();
    });

    it('pushes nothing without a record of its form', async () => {
      git(clone, 'fetch', '-q', lane, `${head}:refs/heads/${BRANCH}`);

      await expect(push()).rejects.toThrow(NOT_A_WORKTREE);

      expect(pushed()).toBeNull();
    });
  });

  it('pushes nothing from a worktree of the clone that is recorded as a repository of its own', async () => {
    const laneFolder = { form: 'own', baseCommit: git(clone, 'rev-parse', 'main'), receivedHead: head } as const;

    await expect(push({ laneFolder })).rejects.toThrow('not a repository of its own');

    expect(pushed()).toBeNull();
  });

  it('pushes nothing when the .git file of the folder names another repository', async () => {
    const other = join(dir, 'other');
    git(dir, 'clone', '-q', '-b', BRANCH, clone, other);
    writeFileSync(join(lane, '.git'), `gitdir: ${other}/.git\n`);

    await expect(push()).rejects.toThrow(NOT_A_WORKTREE);

    expect(pushed()).toBeNull();
  });

  it('pushes nothing when git answers for a repository above the folder', async () => {
    const inside = join(clone, 'lanes/one');
    git(clone, 'worktree', 'add', '-q', '-b', 'inside', inside);
    rmSync(join(inside, '.git'));

    await expect(push({ worktreePath: inside, expected: git(clone, 'rev-parse', 'HEAD') })).rejects.toThrow(
      'the lane folder is not a usable git working tree',
    );

    expect(pushed()).toBeNull();
  });

  it('gives no answer for a folder whose .git file is damaged', async () => {
    writeFileSync(join(lane, '.git'), 'damaged\n');

    await expect(push()).rejects.toThrow();

    expect(pushed()).toBeNull();
  });

  it('pushes nothing from a clone whose configuration names a program', async () => {
    git(clone, 'config', 'core.sshCommand', 'other-ssh');

    await expect(push()).rejects.toThrow('clone-config-untrusted');

    expect(pushed()).toBeNull();
  });
});

describe('the clone recorded for a lane', () => {
  const clones = (...names: string[]) =>
    Object.fromEntries(names.map((name) => [name, { path: `/srv/${name}`, worktreeRoot: '/srv/worktrees' }]));
  const resolve = (recorded: ReturnType<typeof clones>, hostNames: string[], workOrder: object | null = { projectId: 'proj-1' }) =>
    laneCloneFromProfile({
      findWorkOrderById: async () => workOrder as { projectId: string } | null,
      profileRead: { readProjectProfile: async (id) => (id === 'proj-1' ? ({ clones: recorded } as never) : null) },
    })({ workOrderId: 'wo-1' } as AttemptRecord, hostNames);

  it('is the one of the first host name that has a clone', async () => {
    await expect(resolve(clones('a', 'b'), ['x', 'b', 'a'])).resolves.toBe('/srv/b');
    await expect(resolve(clones('a'), ['x'])).resolves.toBeNull();
    await expect(resolve(clones('a'), ['toString'])).resolves.toBeNull();
  });

  it('is the only clone for a record that names no host, and none when there are several', async () => {
    await expect(resolve(clones('a'), [])).resolves.toBe('/srv/a');
    await expect(resolve(clones('a', 'b'), [])).resolves.toBeNull();
  });

  it('is none without a work order or a profile', async () => {
    await expect(resolve(clones('a'), ['a'], null)).resolves.toBeNull();
    await expect(resolve(clones('a'), ['a'], { projectId: 'other' })).resolves.toBeNull();
  });
});
