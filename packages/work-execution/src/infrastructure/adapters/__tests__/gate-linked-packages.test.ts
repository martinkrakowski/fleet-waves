// A worktree whose packages are only links to another folder does not count as installed: the gate takes the links away
// and installs once. These tests run the real find, realpath, sh, rm and git on real folders; only the install and the
// gate command are stand-ins.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { GateJobRecord, GatePredicateResult } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';

const HEAD = 'a'.repeat(40);
const INSTALLED = { verdict: 'pass', exitCode: 0 };
const NOT_INSTALLED = { verdict: 'unknown', cause: 'environment-not-installed' };
/** What a permanent refusal reports: like a missing tool, with its reason. */
const refused = (reason: string) => ({
  ...NOT_INSTALLED,
  exitCode: 127,
  detail: `dependencies not installed in the worktree: ${reason}`,
  outputTail: reason,
});
const ran = (exitCode: number, stdout = ''): CommandRunResult => ({ exitCode, signal: null, stdout, stderr: '' });

let root: string;
let worktree: string;
let shared: string;
let installs: number;
let removal: readonly string[];

function write(path: string, text = 'x'): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** What an install leaves behind: real packages, a `.bin` and links to the worktree's own packages. */
function installInto(folder: string): void {
  write(join(folder, 'node_modules/typescript/index.js'));
  write(join(folder, 'node_modules/.yarn-state.yml'));
  write(join(folder, 'apps/cli/node_modules/ink/index.js'));
  mkdirSync(join(folder, 'node_modules/.bin'));
  symlinkSync('../typescript/index.js', join(folder, 'node_modules/.bin/tsc'));
  mkdirSync(join(folder, 'node_modules/@fleet'));
  symlinkSync('../../packages/shared', join(folder, 'node_modules/@fleet/shared'));
}

/** Every path below a folder with its content, so that a lost or changed file shows. */
function contentOf(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => `${path} ${lstatSync(path).isFile() ? readFileSync(path, 'utf8') : ''}`)
    .sort((left, right) => (left < right ? -1 : 1));
}

/** A folder with an `rm` that gets no further than the links when it is to remove a whole folder. */
function rmThatOnlyTakesLinks(): string {
  const folder = join(root, 'bin');
  mkdirSync(folder, { recursive: true });
  const body = '#!/bin/sh\n[ "$1" = -rf ] || exec /bin/rm "$@"\nexec find node_modules -maxdepth 1 -type l -delete\n';
  writeFileSync(join(folder, 'rm'), body, { mode: 0o755 });
  return folder;
}

async function gate(
  install: () => CommandRunResult = () => {
    installInto(worktree);
    return ran(0);
  },
  path = worktree,
  other: { readonly unreadable?: boolean; readonly cutOff?: boolean; readonly jobs?: GateJobRecord[] } = {},
): Promise<GatePredicateResult> {
  const executor: CommandExecutorPort = {
    run: async (argv, options) => {
      if (argv[3] === 'fleet-gate-poll') {
        const nowSec = Math.floor(Date.now() / 1000);
        return ran(0, `RUNNING ${nowSec} ${nowSec + 600}\n`);
      }
      if (other.unreadable === true && argv[0] === 'find') return ran(1);
      if (argv.includes('--immutable')) {
        installs += 1;
        return install();
      }
      if (argv.includes('fleet-gate')) return ran(0);
      if (argv.includes('git') && !argv.includes('ls-files')) {
        if (argv.includes('rev-parse')) return ran(0, `${HEAD}\n`);
        return ran(0, argv.includes('rev-list') ? '1\n' : '');
      }
      const cutOff = other.cutOff === true && argv.includes('fleet-remove-packages');
      const env = cutOff ? { ...process.env, PATH: `${rmThatOnlyTakesLinks()}:${process.env.PATH}` } : process.env;
      if (argv.includes('fleet-remove-packages')) removal = argv;
      const run = spawnSync(argv[0]!, argv.slice(1), { cwd: options?.cwd, encoding: 'utf8', env });
      if (cutOff) return { exitCode: null, signal: null, stdout: '', stderr: '', error: 'timed out', errorCode: 'timeout' };
      return { exitCode: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr };
    },
  };
  const adapter = new GatePredicateAdapter({
    executorForRecordedHost: () => ({ ok: true, executor }),
    laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
    detachedGateJobs: other.jobs !== undefined,
    detachedGateJobOptions: { root: join(root, 'jobs') },
  });
  const result = await adapter.evaluateGatePredicates({
    attemptId: 'attempt-1',
    worktreePath: path,
    runner: null,
    baseCommit: 'b'.repeat(40),
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'build'] }] },
    ...(other.jobs === undefined
      ? {}
      : { jobKey: 'run-1', knownJobs: [...other.jobs], recordJob: async (job: GateJobRecord) => { other.jobs?.push(job); } }),
  });
  if (result.outcome !== 'evaluated') throw new Error(`the gate is ${result.outcome}`);
  return result.results[2]!;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-linked-packages-')));
  worktree = join(root, 'worktree');
  shared = join(root, 'shared');
  installs = 0;
  removal = [];
  for (const folder of [worktree, shared]) {
    for (const file of ['package.json', 'yarn.lock', 'packages/shared/package.json', 'apps/cli/package.json']) {
      write(join(folder, file));
    }
  }
  installInto(shared);
  spawnSync('git', ['init', '-q', worktree]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The recorded layout: one link per entry of another checkout, own links to the own packages, a state file written later. */
function linkEveryEntry(): void {
  mkdirSync(join(worktree, 'node_modules/@fleet'), { recursive: true });
  for (const name of readdirSync(join(shared, 'node_modules'))) {
    if (name !== '@fleet' && name !== '.yarn-state.yml') {
      symlinkSync(join(shared, 'node_modules', name), join(worktree, 'node_modules', name));
    }
  }
  symlinkSync(join(worktree, 'packages/shared'), join(worktree, 'node_modules/@fleet/shared'));
  write(join(worktree, 'node_modules/.yarn-state.yml'));
}

describe('a gate on a worktree with linked packages', () => {
  it('replaces entries that are links to another checkout by one install and leaves that checkout complete', async () => {
    linkEveryEntry();
    const before = contentOf(shared);
    expect(await gate()).toMatchObject(INSTALLED);
    expect(installs).toBe(1);
    expect(lstatSync(join(worktree, 'node_modules/typescript')).isDirectory()).toBe(true);
    expect(contentOf(shared)).toEqual(before);
  });

  it.each(['node_modules', 'apps/cli/node_modules', 'node_modules/.yarn-state.yml', 'node_modules/@fleet/shared'])(
    'takes away %s when it is one link out of the worktree, and not what it leads to',
    async (path) => {
      if (path !== 'node_modules') installInto(worktree);
      rmSync(join(worktree, path), { recursive: true, force: true });
      symlinkSync(join(shared, path), join(worktree, path));
      const before = contentOf(shared);
      expect(await gate()).toMatchObject(INSTALLED);
      expect(installs).toBe(1);
      expect(realpathSync(join(worktree, path)).startsWith(`${worktree}/`)).toBe(true);
      expect(contentOf(shared)).toEqual(before);
    },
  );

  // A guard: it also passes without the link check, and holds the repair back from a healthy tree.
  it('does not install again when every link stays inside the worktree', async () => {
    installInto(worktree);
    symlinkSync(join(worktree, 'apps/cli'), join(worktree, 'node_modules/@fleet/cli'));
    const before = contentOf(worktree);
    expect(await gate()).toMatchObject(INSTALLED);
    expect(installs).toBe(0);
    expect(contentOf(worktree)).toEqual(before);
  });

  it('reports the environment as not installed when the one install fails', async () => {
    linkEveryEntry();
    expect(await gate(() => ran(1, 'no package in the cache\n'))).toMatchObject({ ...NOT_INSTALLED, exitCode: 1 });
    expect(installs).toBe(1);
    expect(existsSync(join(worktree, 'node_modules'))).toBe(false);
  });

  it('installs at the next gate when a removal was cut off after the links were gone', async () => {
    linkEveryEntry();
    expect(await gate(undefined, worktree, { cutOff: true })).toMatchObject(refused('packages link out of the worktree, and their removal gave no answer in time'));
    expect(existsSync(join(worktree, 'node_modules/typescript'))).toBe(false);
    expect(lstatSync(join(worktree, 'node_modules/@fleet/shared')).isSymbolicLink()).toBe(true);
    expect(installs).toBe(0);
    const install = (): CommandRunResult => {
      rmSync(join(worktree, 'node_modules'), { recursive: true });
      installInto(worktree);
      return ran(0);
    };
    expect(await gate(install)).toMatchObject(INSTALLED);
    expect(installs).toBe(1);
  });

  it('gives the reason, after one install, when that install leaves links out of the worktree', async () => {
    linkEveryEntry();
    const install = (): CommandRunResult => {
      linkEveryEntry();
      return ran(0);
    };
    expect(await gate(install)).toMatchObject(refused('packages link out of the worktree again after an install'));
    expect(installs).toBe(1);
  });

  it('removes and installs nothing and gives the reason when the given path is a link to the worktree', async () => {
    linkEveryEntry();
    const alias = join(root, 'alias');
    symlinkSync(worktree, alias);
    const before = contentOf(root);
    expect(await gate(undefined, alias)).toMatchObject(
      refused('packages link out of the worktree, and its path is not its real path or not a checkout'),
    );
    expect(installs).toBe(0);
    expect(contentOf(root)).toEqual(before);
  });

  it.each([
    ['removes nothing and installs', 'absent', 1],
    ['does not install', 'present', 0],
  ])('%s when the links cannot be read and the state file is %s', async (_what, state, expected) => {
    if (state === 'present') installInto(worktree);
    write(join(worktree, 'node_modules/kept/index.js'));
    expect(await gate(undefined, worktree, { unreadable: true })).toMatchObject(INSTALLED);
    expect(installs).toBe(expected);
    expect(existsSync(join(worktree, 'node_modules/kept/index.js'))).toBe(true);
  });

  it('removes nothing while the install that this gate started is still running', async () => {
    const jobs: GateJobRecord[] = [];
    linkEveryEntry();
    await expect(gate(undefined, worktree, { jobs })).rejects.toThrow('the gate is pending');
    expect(existsSync(join(worktree, 'node_modules'))).toBe(false);
    expect(jobs.map((job) => job.jobRef.endsWith('-install'))).toEqual([true]);
    linkEveryEntry();
    const before = contentOf(worktree);
    await expect(gate(undefined, worktree, { jobs })).rejects.toThrow('the gate is pending');
    expect(contentOf(worktree)).toEqual(before);
  });

  it('leaves the packages behind a linked parent folder alone', async () => {
    linkEveryEntry();
    symlinkSync(join(shared, 'apps'), join(worktree, 'linked-apps'));
    const before = contentOf(shared);
    expect(await gate()).toMatchObject(INSTALLED);
    expect(contentOf(shared)).toEqual(before);
  });

  it('ends the removal on its own host before the caller gives up on it', async () => {
    linkEveryEntry();
    expect(await gate()).toMatchObject(INSTALLED);
    expect(removal.slice(0, 5)).toEqual(['timeout', '-k', '5', '100', 'sh']);
  });

  it.skipIf(process.getuid?.() === 0)('installs nothing and gives the reason when the packages cannot be removed', async () => {
    linkEveryEntry();
    write(join(worktree, 'apps/cli/node_modules/closed/index.js'));
    chmodSync(join(worktree, 'apps/cli/node_modules/closed'), 0o555);
    try {
      expect(await gate()).toMatchObject(refused('packages link out of the worktree, and node_modules could not be removed'));
      expect(installs).toBe(0);
      expect(readFileSync(join(shared, 'node_modules/typescript/index.js'), 'utf8')).toBe('x');
    } finally {
      chmodSync(join(worktree, 'apps/cli/node_modules/closed'), 0o755);
    }
  });

  it('removes and installs nothing and gives the reason when git tracks a file among the packages', async () => {
    linkEveryEntry();
    write(join(worktree, 'packages/shared/node_modules/kept/index.js'));
    spawnSync('git', ['-C', worktree, 'add', '-f', 'packages/shared/node_modules/kept/index.js']);
    const before = contentOf(worktree);
    expect(await gate()).toMatchObject(refused('packages link out of the worktree, and git tracks files in node_modules'));
    expect(installs).toBe(0);
    expect(contentOf(worktree)).toEqual(before);
  });
});
