// The optional task cache of a gate worktree: the turbo commands of a worktree
// take their results from a cache folder of their own instead of the one every
// worktree of a clone shares. The real turbo runs in a temporary repository
// with a linked worktree; the probe is the real script on the real host.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
import type { CacheRootFacts, GateTaskCacheDecision, TaskCacheKeepOutProfile } from '../GateTaskCache.helper.js';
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
  '/srv/ca\tche', '/srv/ca\rche', '/srv/ca\u0085che', '/srv/ca\u001bche', '/srv/ca\nche', '/srv/ca\u0000che',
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

  /** The exit code of every gate command, and the answer of the probe when it is not the usual one. */
  constructor(
    private readonly exitCode = 0,
    private readonly probeAnswer?: () => CommandRunResult,
  ) {}

  async run(argv: readonly string[], _options?: CommandRunOptions): Promise<CommandRunResult> {
    this.argvRecords.push([...argv]);
    if (argv[3] === 'fleet-gate-cache-probe') {
      this.probeRecords.push([...argv]);
      if (this.probeAnswer !== undefined) return this.probeAnswer();
      // The answer of the probe: the root, the home and state folders, then
      // every folder it was given.
      const answer = [argv[4] ?? '', HOME, STATE, ...argv.slice(5)].join('\n') + '\n';
      return { exitCode: 0, signal: null, stdout: answer, stderr: '' };
    }
    for (const [sub, stdout] of Object.entries(GIT_ANSWERS)) {
      if (argv.includes(sub)) return { exitCode: 0, signal: null, stdout, stderr: '' };
    }
    const exitCode = argv.includes('fleet-gate') && argv.includes('yarn') ? this.exitCode : 0;
    return { exitCode, signal: null, stdout: '', stderr: '' };
  }
}

/** The environment of the real scripts: nothing of the caller but its path. */
const scriptEnv = (home: string) => ({ PATH: path.join(home, 'bin') + ':' + (process.env['PATH'] ?? ''), HOME: home });

/** The facts the real probe reads for a root and one folder. */
function probeFacts(root: string, home: string): CacheRootFacts | null {
  const argv = ['-c', GATE_TASK_CACHE_PROBE_SCRIPT, 'fleet-gate-cache-probe', root, '/lanes'];
  return parseCacheProbeFacts(execFileSync('sh', argv, { encoding: 'utf8', env: scriptEnv(home) }), ['/lanes']);
}

/** The cache variables a command sees under the real script. */
function cacheVariables(cacheDir: string, home: string): string[] {
  const argv = ['-c', GATE_TASK_CACHE_SCRIPT, 'fleet-gate-cache', cacheDir, '/usr/bin/env'];
  const text = execFileSync('sh', argv, { encoding: 'utf8', env: scriptEnv(home) });
  return text.split('\n').filter((line) => line.startsWith('TURBO_')).sort();
}

/** Run one assertion with a temporary folder that holds a home and a cache root, removed afterwards. */
function withCacheRoot(assert: (paths: { fixture: string; home: string; cacheRoot: string }) => void): void {
  const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), 'gate-cache-root-')));
  const home = path.join(fixture, 'home');
  const cacheRoot = path.join(fixture, 'cache-root');
  try {
    mkdirSync(home);
    mkdirSync(cacheRoot, { mode: 0o700 });
    assert({ fixture, home, cacheRoot });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const NO_CACHE = ['TURBO_CACHE=local:,remote:'];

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

/** The result and the argv of the build of a host that declares a cache root. */
async function gateBuild(
  host: ScriptedHost,
  options: Partial<GatePredicateAdapterOptions> = {},
  hostSpec: RunnerForAttemptHostSpec = HOST_SPEC_WITH_CACHE,
) {
  const result = await makeAdapter(host, options, hostSpec).evaluateGatePredicates(REQUEST);
  const build = result.outcome === 'evaluated' ? result.results.find(({ kind }) => kind === 'command') : undefined;
  return { build, argv: commandArgv(host, 'build') };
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
    withCacheRoot(({ fixture, home, cacheRoot }) => {
      const link = path.join(fixture, 'link');
      symlinkSync(cacheRoot, link);
      mkdirSync(path.join(cacheRoot, 'cache'), { mode: 0o700 });
      const root = path.join(link, 'cache');
      const facts = probeFacts(root, home);
      // The host resolved the root through the link, so it differs from the written one.
      expect(facts?.root).toBe(path.join(cacheRoot, 'cache'));
      expect(cacheRootRefusal(root, facts)).toBe('not-a-plain-folder');
      expect(cacheRootRefusal(path.join(cacheRoot, 'cache'), probeFacts(path.join(cacheRoot, 'cache'), home))).toBeNull();
    });
  });

  it('refuses a root that is missing, a file, open to other users or of another user', () => {
    withCacheRoot(({ fixture, home, cacheRoot }) => {
      expect(cacheRootRefusal(cacheRoot, probeFacts(cacheRoot, home))).toBeNull();
      const file = path.join(fixture, 'file');
      writeFileSync(file, '');
      for (const root of [path.join(fixture, 'missing'), file]) {
        expect(cacheRootRefusal(root, probeFacts(root, home)), root).toBe('not-a-plain-folder');
      }
      for (const mode of [0o770, 0o702, 0o1777, 0o500]) {
        chmodSync(cacheRoot, mode);
        expect(cacheRootRefusal(cacheRoot, probeFacts(cacheRoot, home)), mode.toString(8)).toBe('not-a-plain-folder');
      }
      // The caller is another user than the owner of the folder, at the probe and at the command.
      chmodSync(cacheRoot, 0o700);
      mkdirSync(path.join(home, 'bin'));
      writeFileSync(path.join(home, 'bin', 'id'), '#!/bin/sh\necho 4294967294\n', { mode: 0o755 });
      expect(cacheRootRefusal(cacheRoot, probeFacts(cacheRoot, home))).toBe('not-a-plain-folder');
      expect(cacheVariables(path.join(cacheRoot, 'w1'), home)).toEqual(NO_CACHE);
    });
  });

  it('uses no cache when a link replaces the root or the folder after the probe', () => {
    withCacheRoot(({ fixture, home, cacheRoot }) => {
      const cacheDir = path.join(cacheRoot, 'w1');
      const foreign = path.join(fixture, 'foreign');
      mkdirSync(foreign, { mode: 0o700 });
      expect(cacheRootRefusal(cacheRoot, probeFacts(cacheRoot, home))).toBeNull();
      // The control: the folder is made, and it is the only cache the command gets.
      const own = ['TURBO_CACHE=local:rw,remote:', 'TURBO_CACHE_DIR=' + cacheDir];
      expect(cacheVariables(cacheDir, home)).toEqual(own);
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
      // The folder itself is a link to another folder, then one to nothing.
      for (const target of [foreign, path.join(fixture, 'nothing')]) {
        rmSync(cacheDir, { recursive: true });
        symlinkSync(target, cacheDir);
        expect(cacheVariables(cacheDir, home), target).toEqual(NO_CACHE);
      }
      expect(existsSync(path.join(fixture, 'nothing'))).toBe(false);
      // The folder is open to other users.
      rmSync(cacheDir);
      mkdirSync(cacheDir);
      chmodSync(cacheDir, 0o777);
      expect(cacheVariables(cacheDir, home)).toEqual(NO_CACHE);
      // The root is a link: nothing is made below its target.
      renameSync(cacheRoot, cacheRoot + '-before');
      symlinkSync(foreign, cacheRoot);
      expect(cacheVariables(cacheDir, home)).toEqual(NO_CACHE);
      expect(readdirSync(foreign)).toEqual([]);
    });
  });

  it('refuses a path with a control character', () => {
    const read = (home: string, named = '/lanes') =>
      parseCacheProbeFacts(['/srv/cache', home, '/home/dev/.local/state', '/lanes', ''].join('\n'), [named]);
    expect(cacheRootRefusal('/srv/cache', read('/home/dev'))).toBeNull();
    for (const character of ['\r', '\t', '\u0000', '\u001b', '\u007f', '\u0085']) {
      expect(read('/home/dev' + character), JSON.stringify(character)).toBeNull();
      expect(read('/home/dev', '/lanes' + character), JSON.stringify(character)).toBeNull();
    }
    expect(read('/home/dev', 'lanes')).toBeNull();
  });

  it('uses no cache when the folders cannot be read', async () => {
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
    for (const wrong of [null, 42]) expect(parseCacheProbeFacts(wrong as unknown as string, named)).toBeNull();
    // In the gate: a folder list or a probe without a usable answer, and the command still passes.
    const answers = (result: Partial<CommandRunResult>) => () => ({ exitCode: 0, signal: null, stdout: '', stderr: '', ...result });
    const full = [CACHE_ROOT, HOME, STATE, WORKTREE, '/lanes', '/lanes', '/srv/fleet', '/srv/worktrees', ''].join('\n');
    const rows: [string, ScriptedHost, Partial<GatePredicateAdapterOptions>][] = [
      ['no list', new ScriptedHost(), { taskCacheKeepOut: async () => null }],
      ['a list that throws', new ScriptedHost(), { taskCacheKeepOut: async () => { throw new Error('unreadable'); } }],
      ['a list with no text', new ScriptedHost(), { taskCacheKeepOut: async () => ['/srv/fleet', undefined as unknown as string] }],
      ['an empty folder', new ScriptedHost(), { taskCacheKeepOut: async () => ['/srv/fleet', ''] }],
      ['an empty answer', new ScriptedHost(0, answers({})), {}],
      ['a failed probe', new ScriptedHost(0, answers({ exitCode: 1, stdout: full })), {}],
      ['a probe that throws', new ScriptedHost(0, () => { throw new Error('no connection'); }), {}],
    ];
    for (const [label, host, options] of rows) {
      const { build, argv } = await gateBuild(host, options);
      expect(build, label).toMatchObject({ verdict: 'pass', detail: 'exit 0, no task cache: folders-unknown' });
      expect(argv, label).toContain('TURBO_CACHE=local:,remote:');
      expect(argv, label).not.toContain('fleet-gate-cache');
    }
    const usable = await gateBuild(new ScriptedHost(0, answers({ stdout: full })));
    expect(usable.build?.detail).toBe('exit 0');
    expect(usable.argv).toContain('fleet-gate-cache');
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
  const main = { path: '/mnt/pool/fleet', worktreeRoot: '/mnt/pool/fleet-lanes', barePath: '/mnt/bare/fleet.git' };
  const sources = {
    stateDir: '/srv/state',
    hosts: { one: { worktreeRoot: '/lanes' }, two: { worktreeRoot: '/srv/lanes' }, three: { worktreeRoot: undefined } },
  };

  it('names every folder a cache root may not be near', async () => {
    const profiles: TaskCacheKeepOutProfile[] = [{ clones: { main } }, { clones: { other: { path: '/opt/other' } } }];
    expect(await readTaskCacheKeepOut({ ...sources, listProfiles: async () => ({ outcome: 'listed', profiles }) })).toEqual([
      '/srv/state', '/lanes', '/srv/lanes',
      '/mnt/pool/fleet', '/mnt/pool', '/mnt/pool/fleet-lanes', '/mnt/bare/fleet.git',
      '/opt/other', '/opt',
    ]);
  });

  it('names no folder the installation does not have', () => {
    expect(taskCacheKeepOutFolders({ stateDir: undefined, hosts: {}, profiles: [] })).toEqual([]);
    expect(taskCacheKeepOutFolders({ stateDir: '  ', hosts: {}, profiles: [] })).toEqual([]);
    expect(taskCacheKeepOutFolders({ stateDir: undefined, hosts: { one: { worktreeRoot: undefined } }, profiles: [{ clones: {} }] })).toEqual([]);
  });

  it('answers that the folders are unknown when the profiles cannot be listed', async () => {
    const refused = async () => ({ outcome: 'refused' as const });
    const throwing = async () => { throw new Error('the profile store is unreadable'); };
    for (const listProfiles of [refused, throwing]) {
      expect(await readTaskCacheKeepOut({ ...sources, listProfiles })).toBeNull();
    }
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
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'gate-task-cache-')));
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
      mkdirSync(fixture.cacheRoot, { mode: 0o700 });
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
      mkdirSync(fixture.cacheRoot, { mode: 0o700 });
      fillSharedCache(fixture);
      const sharedBefore = sharedCacheFiles(fixture);
      expect(sharedBefore).toBeGreaterThan(0);
      const accepted = acceptedFor(fixture);
      const prefix = prefixOf(accepted, fixture.worktree);
      // The first run passes and stores its result in the folder of this
      // worktree; the second has no marker and takes it from there.
      writeFileSync(fixture.marker, 'present');
      const first = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(first.code).toBe(0);
      expect(cachedTasks(first.stdout)).toBe(0);
      rmSync(fixture.marker);
      const second = runTurbo(fixture.worktree, prefix, fixture.root);
      expect(second.code).toBe(0);
      expect(cachedTasks(second.stdout)).toBe(1);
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

  it('gives the verdict of the command when the root is refused', async () => {
    const overlapping = { taskCacheKeepOut: async () => [CACHE_ROOT] };
    for (const [exitCode, verdict, detail] of [
      [0, 'pass', 'exit 0'],
      [1, 'fail', 'exit 1'],
      [137, 'unknown', 'resource exhausted (exit 137, SIGKILL)'],
      [143, 'unknown', 'resource exhausted (exit 143, SIGTERM)'],
    ] as const) {
      const refused = await gateBuild(new ScriptedHost(exitCode), overlapping);
      expect(refused.build).toMatchObject({ verdict, exitCode, detail: detail + ', no task cache: overlap' });
      const accepted = await gateBuild(new ScriptedHost(exitCode));
      expect(accepted.build).toMatchObject({ verdict, exitCode, detail });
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
