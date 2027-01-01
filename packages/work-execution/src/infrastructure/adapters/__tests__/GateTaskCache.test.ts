// The optional task cache of a gate worktree: the turbo commands of a worktree
// take their results from a cache folder of their own instead of the one every
// worktree of a clone shares. The real turbo runs in a temporary repository
// with a linked worktree; the probe is the real script on the real host.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CACHE_PROBE_MAX_BYTES,
  GATE_TASK_CACHE_PROBE_SCRIPT,
  GATE_TASK_CACHE_SCRIPT,
  cacheFolderName,
  cacheRootRefusal,
  gateTaskCachePrefix,
  parseCacheProbeFacts,
  readTaskCacheKeepOut,
  taskCacheKeepOutFolders,
} from '../GateTaskCache.helper.js';
import type { CacheRootFacts, GateTaskCacheDecision } from '../GateTaskCache.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type { GatePredicateAdapterOptions } from '../GatePredicateAdapter.adapter.js';
import type { RunnerForAttemptHostSpec } from '../ConfirmRecordedHost.js';
import type { EvaluateGatePredicatesRequest } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type { GateReceiptReusePort } from '../../../application/ports/out/GateReceiptReusePort.out-port.js';

const TURBO_BIN = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'node_modules/.bin/turbo');
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const WORKTREE = '/lanes/w1';
const GATE_SLOT_PATH = '/usr/local/bin/gate-slot';
/** Each of the real-turbo tests starts git and the real turbo several times. */
const REAL_TURBO_TIMEOUT_MS = 180_000;
/** The home and state folders of the gate host the scripted host answers for. */
const HOME = '/home/dev';
const STATE = '/home/dev/.local/state';
/** The clone folder, its worktree root and the folder that holds the clone. */
const CLONE = '/mnt/pool/fleet';
const WORKTREE_ROOT = '/mnt/pool/fleet/worktrees';
const POOL_ROOT = '/mnt/pool';
/** The cache root the host with the setting declares. */
const CACHE_ROOT = '/srv/fleet-cache';
/** The folders of the installation the cache root may not be near. */
const INSTALLATION_FOLDERS: readonly string[] = [HOME, STATE, CLONE, WORKTREE_ROOT, POOL_ROOT];
/** The roots that are not a plain absolute folder path. */
const DIRTY_ROOTS: readonly string[] = [
  '/srv/ca\tche', '/srv/ca\u001bche', '/srv/ca\nche', '/srv/ca\u0000che',
  '/', '//', '/srv//cache', '/srv/./cache', '/srv/../cache', '/srv/cache/',
];
/** The answer of every git call the scripted host sees. */
const GIT_ANSWERS: Readonly<Record<string, string>> = {
  'rev-parse': HEAD + '\n', 'rev-list': '2\n', 'merge-base': '', status: '',
};

/** One row of the table of dangerous roots. */
type RootRow = { readonly root: string; readonly folders: readonly string[]; readonly expected: string | null };

/** The parent of a folder path. */
function parentOf(folder: string): string {
  const at = folder.lastIndexOf('/');
  return at <= 0 ? '/' : folder.slice(0, at);
}

/** The facts of a root and the folders around it, every folder named and resolved as itself. */
function factsOf(root: string | null, folders: readonly string[]): CacheRootFacts {
  return { root, folders: folders.map((folder) => ({ written: folder, resolved: folder })) };
}

/** The rows of the table: every folder of the installation around and inside it, and the dirty paths. */
const DANGEROUS_ROWS: readonly RootRow[] = [
  ...INSTALLATION_FOLDERS.flatMap((folder): RootRow[] => [
    { root: folder, folders: [folder], expected: 'overlap' },
    { root: folder + '/cache', folders: [folder], expected: 'overlap' },
    { root: parentOf(folder), folders: [folder], expected: 'overlap' },
  ]),
  ...DIRTY_ROOTS.map((root): RootRow => ({ root, folders: [CLONE], expected: 'not-clean' })),
  { root: '/srv/fleet-cache', folders: ['/srv/fleet'], expected: null },
  { root: '/srv/cache', folders: [CLONE], expected: null },
  { root: '/opt/fleet-cache', folders: [CLONE, WORKTREE_ROOT, POOL_ROOT], expected: null },
];

/** The adapter over a scripted host: every git call, the probe and every command is answered locally. */
class ScriptedHost implements CommandExecutorPort {
  readonly argvRecords: string[][] = [];
  readonly probeRecords: string[][] = [];

  async run(argv: readonly string[], _options?: CommandRunOptions): Promise<CommandRunResult> {
    this.argvRecords.push([...argv]);
    if (argv[3] === 'fleet-gate-cache-probe') {
      this.probeRecords.push([...argv]);
      // The answer of the probe: the root, the home and state folders, then
      // every folder it was given.
      const answer = [argv[4] ?? '', HOME, STATE, ...argv.slice(5)].join('\n') + '\n';
      return { exitCode: 0, signal: null, stdout: answer, stderr: '' };
    }
    for (const [sub, stdout] of Object.entries(GIT_ANSWERS)) {
      if (argv.includes(sub)) return { exitCode: 0, signal: null, stdout, stderr: '' };
    }
    return { exitCode: 0, signal: null, stdout: '', stderr: '' };
  }
}

const REQUEST: EvaluateGatePredicatesRequest = {
  attemptId: 'attempt-1', worktreePath: WORKTREE, runner: null,
  baseCommit: BASE, candidateHeadSha: HEAD, allowedPathPrefixes: ['src'],
  spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['corepack', 'yarn', 'build'] }] },
};

const HOST_SPEC: RunnerForAttemptHostSpec = {
  transport: 'local', roles: ['lane-runner'], worktreeRoot: '/lanes',
  runner: { kind: 'opencode', port: 4096, gateSlot: { path: GATE_SLOT_PATH, slots: 8 } },
};

const HOST_SPEC_WITH_CACHE: RunnerForAttemptHostSpec = {
  ...HOST_SPEC,
  runner: { kind: 'opencode', port: 4096, gateSlot: { path: GATE_SLOT_PATH, slots: 8, cacheRoot: CACHE_ROOT } },
};

/** The adapter over a scripted host, with the diff check clean. */
function makeAdapter(
  host: ScriptedHost,
  options: Partial<GatePredicateAdapterOptions> = {},
  hostSpec: RunnerForAttemptHostSpec | undefined = HOST_SPEC,
): GatePredicateAdapter {
  const diff: LaneDiffCheckPort = { checkLaneDiff: async () => ({ outcome: 'clean' }) };
  return new GatePredicateAdapter({
    executorForRecordedHost: () => ({ ok: true, executor: host, ...(hostSpec === undefined ? {} : { hostSpec }) }),
    laneDiffCheckFor: () => diff,
    taskCacheKeepOut: async () => ['/srv/fleet', '/srv/worktrees'],
    ...options,
  });
}

/** The argv of one gate command, as the host saw it. */
function commandArgv(host: ScriptedHost, needle: string): string[] {
  const found = host.argvRecords.find((argv) => argv.includes(needle));
  if (found === undefined) throw new Error('the command never ran: ' + needle);
  return found;
}

describe('the task cache of a gate worktree', () => {
  it('refuses every dangerous root with its code', () => {
    for (const row of DANGEROUS_ROWS) {
      expect(
        cacheRootRefusal(row.root, factsOf(row.root, row.folders)),
        'root ' + JSON.stringify(row.root) + ' beside ' + JSON.stringify(row.folders),
      ).toBe(row.expected);
    }
    // The order of the codes, and the facts that decide them.
    for (const [root, facts, expected] of [
      ['/srv//cache', null, 'not-clean'],
      ['/srv/cache', null, 'folders-unknown'],
      ['/srv/cache', factsOf('/srv/other', [CLONE]), 'not-a-plain-folder'],
      ['/srv/cache', factsOf(null, [CLONE]), 'not-a-plain-folder'],
      ['/srv/cache', { root: '/srv/cache', folders: [{ written: CLONE, resolved: null }] }, 'folders-unknown'],
      ['/srv/cache', { root: '/srv/cache', folders: [{ written: null, resolved: '/srv/cache' }] }, 'overlap'],
    ] as const) {
      expect(cacheRootRefusal(root, facts), root).toBe(expected);
    }
  });

  it('refuses a root with a link on the way', () => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'gate-cache-link-'));
    try {
      const real = path.join(fixture, 'real');
      const link = path.join(fixture, 'link');
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link);
      const root = path.join(link, 'cache');
      mkdirSync(root, { recursive: true });
      const text = execFileSync('sh', ['-c', GATE_TASK_CACHE_PROBE_SCRIPT, 'fleet-gate-cache-probe', root, '/lanes'], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', HOME: fixture },
      });
      const facts = parseCacheProbeFacts(text, ['/lanes']);
      expect(facts).not.toBeNull();
      // The host resolved the root through the link, so the written root and
      // the resolved one differ: the root is not a plain folder.
      expect(facts?.root).toBe(path.join(real, 'cache'));
      expect(cacheRootRefusal(root, factsOf(facts?.root ?? null, [HOME, STATE]))).toBe('not-a-plain-folder');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('does not use a cache root replaced by a link after the probe', () => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'gate-cache-replaced-'));
    try {
      const cacheRoot = path.join(fixture, 'cache-root');
      const originalRoot = path.join(fixture, 'cache-root-before');
      const shared = path.join(fixture, 'shared');
      const home = path.join(fixture, 'home');
      mkdirSync(cacheRoot);
      mkdirSync(shared);
      mkdirSync(home);
      const probe = execFileSync(
        'sh',
        ['-c', GATE_TASK_CACHE_PROBE_SCRIPT, 'fleet-gate-cache-probe', cacheRoot, '/lanes'],
        { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: home } },
      );
      const facts = parseCacheProbeFacts(probe, ['/lanes']);
      expect(cacheRootRefusal(cacheRoot, facts)).toBeNull();

      // The root was plain when it was probed, but a link replaces it before
      // the command starts. The command must not create or use a folder below
      // the link's target.
      renameSync(cacheRoot, originalRoot);
      symlinkSync(shared, cacheRoot);
      const cacheDir = path.join(cacheRoot, 'w1');
      const environment = execFileSync(
        'sh',
        ['-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', cacheDir, '/usr/bin/env'],
        { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', HOME: home } },
      );
      const variables = environment.split('\n');
      expect(variables).not.toContain('TURBO_CACHE_DIR=' + cacheDir);
      expect(variables).toContain('TURBO_CACHE=local:,remote:');
      expect(existsSync(path.join(shared, 'w1'))).toBe(false);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('refuses a probe path with a control character', () => {
    const hostile = '/home/dev/cache\n/home/dev' + '\r' + '\n/home/dev/.local/state\n/lanes\n';
    const facts = parseCacheProbeFacts(hostile, ['/lanes']);
    expect(facts).toBeNull();
    expect(cacheRootRefusal('/home/dev/cache', facts)).toBe('folders-unknown');
  });

  it('uses no cache when the folders cannot be read', () => {
    // The probe text is parsed, never interpreted: a count of lines other than
    // the one the probe prints, a line that is neither `-` nor an absolute path
    // and a `-` for a folder all leave the folders unknown.
    const answer = '/home/dev\n/home/dev/.local/state\n/lanes\n/worktrees\n';
    const named = ['/lanes', '/worktrees'];
    expect(parseCacheProbeFacts('/srv/cache\n' + answer, named)).not.toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer, [...named, '/other'])).toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer, ['/lanes'])).toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer, [])).toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer + '/other\n', named)).toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer.replace('/lanes', 'relative'), named)).toBeNull();
    expect(parseCacheProbeFacts('/srv/cache\n' + answer.replace('/lanes', '-'), named)).toBeNull();
    for (const line of ['null', '42', '__proto__', 'constructor', 'prototype', '[]']) {
      expect(parseCacheProbeFacts(line + '\n' + answer, named)).toBeNull();
    }
    // More than 64 KiB of answer is refused before it is split.
    const oversized = '/srv/' + 'a'.repeat(CACHE_PROBE_MAX_BYTES) + '\n' + answer;
    expect(parseCacheProbeFacts(oversized, named)).toBeNull();
    // A refused root answers the words that turn the cache off, never a path.
    const refused: GateTaskCacheDecision = { kind: 'refused', code: 'folders-unknown' };
    expect(gateTaskCachePrefix(['yarn', 'build'], WORKTREE, refused)).toEqual(['/usr/bin/env', 'TURBO_CACHE=local:,remote:']);
    expect(gateTaskCachePrefix(['yarn', 'lint:arch'], WORKTREE, refused)).toEqual([]);
  });

  it('uses no cache for a worktree folder name outside the pattern', () => {
    expect(cacheFolderName('/lanes/w1')).toBe('w1');
    expect(cacheFolderName('/lanes/w-1.2_3')).toBe('w-1.2_3');
    expect(cacheFolderName('/lanes/.hidden')).toBeNull();
    expect(cacheFolderName('/lanes/-dash')).toBeNull();
    expect(cacheFolderName('/lanes/w 1')).toBeNull();
    expect(cacheFolderName('/lanes/' + 'w'.repeat(129))).toBeNull();
    expect(cacheFolderName('/')).toBeNull();
    const refused: GateTaskCacheDecision = { kind: 'refused', code: 'folder-name' };
    expect(gateTaskCachePrefix(['yarn', 'build'], WORKTREE, refused)).toEqual(['/usr/bin/env', 'TURBO_CACHE=local:,remote:']);
    // A decision that names a folder the worktree may not carry is refused
    // as well, whatever the decision says.
    const accepted: GateTaskCacheDecision = { kind: 'accepted', cacheDir: CACHE_ROOT + '/w1' };
    expect(gateTaskCachePrefix(['yarn', 'build'], '/lanes/.hidden', accepted)).toEqual(['/usr/bin/env', 'TURBO_CACHE=local:,remote:']);
  });
});

describe('the keep-out list of the installation', () => {
  it('names every folder a cache root may not be near', () => {
    // The list the composition root hands to the gate: the state folder, the
    // worktree root of every host and, for every clone of every project
    // profile, the clone folder, the folder that holds it, its worktree root
    // and its bare path.
    const folders = taskCacheKeepOutFolders({
      stateDir: '/srv/state',
      hosts: {
        one: { worktreeRoot: '/lanes' },
        two: { worktreeRoot: '/srv/lanes' },
        three: { worktreeRoot: undefined },
      },
      profiles: [
        {
          clones: {
            main: {
              path: '/mnt/pool/fleet',
              worktreeRoot: '/mnt/pool/fleet/worktrees',
              barePath: '/mnt/pool/fleet.git',
            },
          },
        },
        { clones: { other: { path: '/srv/other' } } },
      ],
    });
    expect(folders).toEqual([
      '/srv/state',
      '/lanes',
      '/srv/lanes',
      '/mnt/pool/fleet',
      '/mnt/pool',
      '/mnt/pool/fleet/worktrees',
      '/mnt/pool/fleet.git',
      '/srv/other',
      '/srv',
    ]);
  });

  it('names no folder the installation does not have', () => {
    expect(taskCacheKeepOutFolders({ stateDir: undefined, hosts: {}, profiles: [] })).toEqual([]);
    expect(taskCacheKeepOutFolders({ stateDir: '  ', hosts: {}, profiles: [] })).toEqual([]);
    expect(taskCacheKeepOutFolders({ stateDir: undefined, hosts: { one: { worktreeRoot: undefined } }, profiles: [{ clones: {} }] })).toEqual([]);
  });

  it('names the folders of the listed profiles', async () => {
    const listed = await readTaskCacheKeepOut({
      stateDir: '/srv/state',
      hosts: { one: { worktreeRoot: '/lanes' } },
      listProfiles: async () => ({
        outcome: 'listed',
        profiles: [
          {
            clones: {
              main: {
                path: '/mnt/pool/fleet',
                worktreeRoot: '/mnt/pool/fleet/worktrees',
                barePath: '/mnt/pool/fleet.git',
              },
            },
          },
        ],
      }),
    });
    expect(listed).toEqual([
      '/srv/state',
      '/lanes',
      '/mnt/pool/fleet',
      '/mnt/pool',
      '/mnt/pool/fleet/worktrees',
      '/mnt/pool/fleet.git',
    ]);
  });

  it('names no folder when the profiles cannot be listed', async () => {
    const sources = { stateDir: '/srv/state', hosts: { one: { worktreeRoot: '/lanes' } } };
    expect(
      await readTaskCacheKeepOut({ ...sources, listProfiles: async () => ({ outcome: 'refused' }) }),
    ).toBeNull();
    expect(
      await readTaskCacheKeepOut({
        ...sources,
        listProfiles: async () => {
          throw new Error('the profile store is unreadable');
        },
      }),
    ).toBeNull();
  });
});

/** The temporary repository of the real-turbo tests: a clone and a linked worktree. */
type TurboFixture = {
  readonly root: string;
  readonly repo: string;
  readonly worktree: string;
  readonly marker: string;
  readonly cacheRoot: string;
};

/** The files of the cache every worktree of the clone shares, counted. */
function sharedCacheFiles(fixture: TurboFixture): number {
  const cache = path.join(fixture.repo, '.turbo', 'cache');
  return existsSync(cache) ? readdirSync(cache).length : 0;
}

/** A clone and a linked worktree whose build task passes only while the marker exists. */
function makeTurboFixture(): TurboFixture {
  const root = mkdtempSync(path.join(tmpdir(), 'gate-task-cache-'));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'wt');
  const marker = path.join(root, 'marker');
  mkdirSync(path.join(repo, 'packages/a'), { recursive: true });
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'repo', private: true, packageManager: 'npm@10.0.0', workspaces: ['packages/*'] }));
  writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
  writeFileSync(path.join(repo, 'turbo.json'), '{"tasks":{"build":{}}}');
  writeFileSync(path.join(repo, 'packages/a/package.json'), JSON.stringify({ name: 'a', scripts: { build: 'test -f ' + marker } }));
  writeFileSync(path.join(repo, '.gitignore'), 'AGENTS.md\n.turbo/\n');
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.invalid']); git(['config', 'user.name', 'test']);
  git(['add', '-A']); git(['commit', '-qm', 'fixture']);
  git(['worktree', 'add', '-q', '-b', 'gate-cache', worktree]);
  return { root, repo, worktree, marker, cacheRoot: path.join(root, 'cache-root') };
}

/** The result of one turbo run. */
type TurboRun = { readonly code: number; readonly stdout: string };

/** One turbo run in a folder; the environment is built from scratch. */
function runTurbo(folder: string, prefix: readonly string[], home: string): TurboRun {
  const argv = [...prefix, TURBO_BIN, 'run', 'build'];
  try {
    const stdout = execFileSync(argv[0] as string, argv.slice(1), {
      cwd: folder,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', HOME: home, TURBO_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string };
    return { code: failure.status ?? 1, stdout: failure.stdout ?? '' };
  }
}

/** The count of tasks turbo took from the cache in the summary of a run. */
function cachedTasks(stdout: string): number {
  // The colour codes are built so the source holds no control character.
  const plain = stdout.replace(new RegExp(String.fromCharCode(27) + '\\[[0-?]*[ -/]*[@-~]', 'g'), '');
  const match = plain.match(/Cached:\s+(\d+) cached, (\d+) total/);
  return match === null ? -1 : Number(match[1]);
}

/** The prefix of a decision, as the gate puts it before the command. */
const prefixOf = (decision: GateTaskCacheDecision, worktree: string): readonly string[] =>
  gateTaskCachePrefix(['yarn', 'build'], worktree, decision);

/** The accepted decision of a worktree with a cache root of its own. */
const acceptedFor = (fixture: TurboFixture): { readonly kind: 'accepted'; readonly cacheDir: string } =>
  ({ kind: 'accepted', cacheDir: path.join(fixture.cacheRoot, 'wt') });

/** The clone fills the cache every worktree of it shares, and the marker is gone afterwards. */
function fillSharedCache(fixture: TurboFixture): void {
  writeFileSync(fixture.marker, 'present');
  const filled = runTurbo(fixture.repo, [], fixture.root);
  expect(filled.code).toBe(0);
  rmSync(fixture.marker);
}

/** The runs of a worktree with no cache: the task fails without the marker and passes with it. */
function runsWithoutCache(fixture: TurboFixture, prefix: readonly string[]): void {
  const failed = runTurbo(fixture.worktree, prefix, fixture.root);
  expect(failed.code).not.toBe(0);
  expect(cachedTasks(failed.stdout)).toBe(0);
  writeFileSync(fixture.marker, 'present');
  const passed = runTurbo(fixture.worktree, prefix, fixture.root);
  expect(passed.code).toBe(0);
  expect(cachedTasks(passed.stdout)).toBe(0);
}

/** Run one assertion with a temporary repository, removed afterwards. */
function withTurboFixture(assert: (fixture: TurboFixture) => void): void {
  const fixture = makeTurboFixture();
  try {
    assert(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

describe('the task cache of a gate worktree with the real turbo', () => {
  it('runs a task again that only the shared cache has passed', () => {
    withTurboFixture((fixture) => {
      // The accepted root is a plain folder, so the script may make the folder
      // of this worktree below it and point turbo at it.
      mkdirSync(fixture.cacheRoot, { recursive: true });
      fillSharedCache(fixture);
      const sharedBefore = sharedCacheFiles(fixture);
      expect(sharedBefore).toBeGreaterThan(0);
      // Without the setting the worktree takes the result the clone stored.
      const shared = runTurbo(fixture.worktree, [], fixture.root);
      expect(shared.code).toBe(0);
      expect(cachedTasks(shared.stdout)).toBe(1);
      // With a cache root of its own the worktree runs the task again.
      const accepted = acceptedFor(fixture);
      const prefix = prefixOf(accepted, fixture.worktree);
      expect(prefix).toEqual(['sh', '-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', accepted.cacheDir]);
      const own = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(own.code).not.toBe(0);
      expect(cachedTasks(own.stdout)).toBe(0);
      // The folder of this worktree was made below the accepted root: the
      // command took the cache of its own worktree, not the cache of the
      // clone and not no cache at all.
      expect(existsSync(path.join(fixture.cacheRoot, 'wt'))).toBe(true);
      expect(statSync(path.join(fixture.cacheRoot, 'wt')).isDirectory()).toBe(true);
      // The result the worktree produces is stored in that folder of its own:
      // the cache every worktree of the clone shares does not grow.
      writeFileSync(fixture.marker, 'present');
      const passed = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(passed.code).toBe(0);
      expect(readdirSync(path.join(fixture.cacheRoot, 'wt')).length).toBeGreaterThan(0);
      expect(sharedCacheFiles(fixture)).toBe(sharedBefore);
    });
  }, REAL_TURBO_TIMEOUT_MS);

  it('takes the second run from the cache of the same worktree', () => {
    withTurboFixture((fixture) => {
      mkdirSync(fixture.cacheRoot, { recursive: true });
      fillSharedCache(fixture);
      const sharedBefore = sharedCacheFiles(fixture);
      expect(sharedBefore).toBeGreaterThan(0);
      const accepted = acceptedFor(fixture);
      const prefix = prefixOf(accepted, fixture.worktree);
      // The first run has no marker, so the task runs again and fails: the
      // result the clone stored is not taken.
      const first = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(first.code).not.toBe(0);
      expect(cachedTasks(first.stdout)).toBe(0);
      // With the marker back the task runs and its result is stored in the
      // folder of this worktree; the third run takes it from there.
      writeFileSync(fixture.marker, 'present');
      const second = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(second.code).toBe(0);
      expect(cachedTasks(second.stdout)).toBe(0);
      rmSync(fixture.marker);
      const third = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(third.code).toBe(0);
      expect(cachedTasks(third.stdout)).toBe(1);
      // The cache every worktree shares did not grow: the result came from
      // the folder of this worktree.
      expect(sharedCacheFiles(fixture)).toBe(sharedBefore);
      expect(statSync(path.join(fixture.cacheRoot, 'wt')).isDirectory()).toBe(true);
    });
  }, REAL_TURBO_TIMEOUT_MS);

  it('runs in full without any cache when the root is refused', () => {
    withTurboFixture((fixture) => {
      fillSharedCache(fixture);
      const sharedBefore = sharedCacheFiles(fixture);
      const refused: GateTaskCacheDecision = { kind: 'refused', code: 'overlap' };
      const prefix = prefixOf(refused, fixture.worktree);
      expect(prefix).toEqual(['/usr/bin/env', 'TURBO_CACHE=local:,remote:']);
      runsWithoutCache(fixture, prefix);
      expect(sharedCacheFiles(fixture)).toBe(sharedBefore);
    });
  }, REAL_TURBO_TIMEOUT_MS);

  it('runs in full without any cache when the folder cannot be made', () => {
    withTurboFixture((fixture) => {
      // The parent of the cache root is a file, so the folder of the worktree
      // can never be made.
      const blocker = path.join(fixture.root, 'blocker');
      writeFileSync(blocker, 'not a folder');
      const cacheRoot = path.join(blocker, 'cache');
      fillSharedCache(fixture);
      const sharedBefore = sharedCacheFiles(fixture);
      const accepted: GateTaskCacheDecision = { kind: 'accepted', cacheDir: path.join(cacheRoot, 'wt') };
      const prefix = prefixOf(accepted, fixture.worktree);
      expect(prefix).toEqual(['sh', '-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', accepted.cacheDir]);
      runsWithoutCache(fixture, prefix);
      expect(sharedCacheFiles(fixture)).toBe(sharedBefore);
    });
  }, REAL_TURBO_TIMEOUT_MS);

  it('gives the verdict of the command when the root is refused', () => {
    withTurboFixture((fixture) => {
      fillSharedCache(fixture);
      const refused: GateTaskCacheDecision = { kind: 'refused', code: 'not-clean' };
      const prefix = prefixOf(refused, fixture.worktree);
      // The command runs in full and its own verdict is the one of the run.
      runsWithoutCache(fixture, prefix);
    });
  }, REAL_TURBO_TIMEOUT_MS);
});

describe('the gate commands with the task cache', () => {
  it('adds the cache folder to turbo commands only', async () => {
    const host = new ScriptedHost();
    const adapter = makeAdapter(host, {}, HOST_SPEC_WITH_CACHE);
    const commands = [
      { argv: ['yarn', 'build'] }, { argv: ['yarn', 'lint'] }, { argv: ['yarn', 'typecheck'] },
      { argv: ['yarn', 'turbo', 'run', 'test'] }, { argv: ['yarn', 'lint:arch'] },
      { argv: ['yarn', 'sync:check'] }, { argv: ['yarn', 'test:bin'] },
      { argv: ['yarn', 'test:e2e'] }, { argv: ['yarn', 'install'] },
    ];
    const result = await adapter.evaluateGatePredicates({ ...REQUEST, spec: { ...REQUEST.spec, commands } });
    expect(result.outcome).toBe('evaluated');
    const expected = ['sh', '-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', CACHE_ROOT + '/w1'];
    for (const script of ['build', 'lint', 'typecheck']) {
      const argv = commandArgv(host, script);
      const at = argv.indexOf('fleet-gate-cache');
      expect(at, script).toBeGreaterThan(0);
      expect(argv.slice(at - 3, at + 2)).toEqual(expected);
    }
    expect(commandArgv(host, 'turbo').includes('fleet-gate-cache')).toBe(true);
    for (const script of ['lint:arch', 'sync:check', 'test:bin', 'test:e2e', 'install']) {
      expect(commandArgv(host, script).includes('fleet-gate-cache'), script).toBe(false);
    }
  });

  it('probes the folders the installation keeps the cache root away from', async () => {
    const host = new ScriptedHost();
    const adapter = makeAdapter(host, {}, HOST_SPEC_WITH_CACHE);
    await adapter.evaluateGatePredicates(REQUEST);
    expect(host.probeRecords.length).toBe(1);
    const probe = host.probeRecords[0] ?? [];
    expect(probe[3]).toBe('fleet-gate-cache-probe');
    expect(probe[4]).toBe(CACHE_ROOT);
    // The worktree, the folder that holds it, the worktree root of the host
    // and the keep-out list of the installation.
    expect(probe.slice(5)).toEqual([WORKTREE, '/lanes', '/lanes', '/srv/fleet', '/srv/worktrees']);
  });

  it('keeps every command unchanged and runs no probe without the setting', async () => {
    const host = new ScriptedHost();
    const adapter = makeAdapter(host, {}, HOST_SPEC);
    await adapter.evaluateGatePredicates(REQUEST);
    expect(host.probeRecords).toEqual([]);
    expect(commandArgv(host, 'build')).toEqual([
      'sh', '-c', 'cd -- "$1" && shift && exec "$@"', 'fleet-gate', WORKTREE,
      '/usr/bin/env', 'FLEET_V2_GATE_SLOTS=8', 'FLEET_V2_GATE_WAIT_MAX_SECONDS=600', GATE_SLOT_PATH,
      'corepack', 'yarn', 'build',
    ]);
  });

  it('keeps the receipt key with and without the setting', async () => {
    const keys: string[] = [];
    const port: GateReceiptReusePort = {
      findGateReceipt: async (key) => {
        keys.push(JSON.stringify(key));
        return { outcome: 'miss', reason: 'no-stored-receipt' };
      },
      recordGateReceipt: async () => ({ outcome: 'recorded' }),
    };
    const wiring = {
      port,
      toolchainVersions: async () => ({ node: 'v22.0.0', yarn: '4.12.0', hexagen: '0.19.0', turbo: '2.11.5' }),
      declaredEnvironmentDigest: async () => 'd'.repeat(64),
    };
    const withoutHost = new ScriptedHost();
    await makeAdapter(withoutHost, { receiptReuse: wiring }, HOST_SPEC).evaluateGatePredicates(REQUEST);
    const withHost = new ScriptedHost();
    await makeAdapter(withHost, { receiptReuse: wiring }, HOST_SPEC_WITH_CACHE).evaluateGatePredicates(REQUEST);
    expect(withHost.probeRecords.length).toBe(1);
    expect(keys.length).toBe(2);
    expect(keys[0]).toBe(keys[1]);
  });
});
