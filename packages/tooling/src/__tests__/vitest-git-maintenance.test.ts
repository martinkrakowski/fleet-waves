// The root `vitest.global-tmp.ts` switches git's automatic maintenance off for every git process a
// test starts. The first tests read the environment this worker got from it, so they fail without it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface SetupModule {
  gitMaintenanceOff: (env: NodeJS.ProcessEnv, dir: string) => Record<string, string>;
  default: () => () => void;
}
// A variable specifier: a static import would leave this package's `rootDir`.
const setupUrl = pathToFileURL(join(import.meta.dirname, '../../../../vitest.global-tmp.ts')).href;
const loadSetup = (): Promise<SetupModule> => import(/* @vite-ignore */ setupUrl) as Promise<SetupModule>;

let root: string;
let repo: string;

const git = (args: readonly string[], env: NodeJS.ProcessEnv = {}): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

/** Every command git started while it ran `args`, one per line. */
const startedBy = (args: readonly string[], env: NodeJS.ProcessEnv = {}): string => {
  const trace = join(root, 'trace');
  rmSync(trace, { force: true });
  git(args, { ...env, GIT_TRACE: trace });
  return readFileSync(trace, 'utf8');
};
const MAINTENANCE = /git (maintenance run|gc) /;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'git-maintenance-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(['init', '-q', '-b', 'main']);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('git in a test', () => {
  it('reads both maintenance settings as off in a new repository', () => {
    expect(git(['config', 'maintenance.auto'])).toBe('false');
    expect(git(['config', 'gc.auto'])).toBe('0');
  });

  it('reads them as off when a test passes on nothing but PATH', () => {
    const env = { PATH: process.env.PATH, HOME: root };
    expect(execFileSync('git', ['config', 'maintenance.auto'], { cwd: repo, encoding: 'utf8', env }).trim()).toBe('false');
  });

  it('starts no maintenance after a commit, and would with the setting on', () => {
    expect(startedBy(['commit', '-q', '--allow-empty', '-m', 'one'])).not.toMatch(MAINTENANCE);
    // gc.auto stays 0, so this maintenance run has nothing to do.
    expect(startedBy(['-c', 'maintenance.auto=true', 'commit', '-q', '--allow-empty', '-m', 'two'])).toMatch(MAINTENANCE);
  });

  it('starts no maintenance on the receiving side of a local push', () => {
    git(['init', '-q', '--bare', '../origin.git']);
    git(['commit', '-q', '--allow-empty', '-m', 'one']);
    const started = startedBy(['push', '-q', '../origin.git', 'main']);
    expect(started).toContain('receive-pack');
    expect(started).not.toMatch(MAINTENANCE);
  });

  it('still reads the user configuration of the HOME a test sets', () => {
    writeFileSync(join(root, '.gitconfig'), '[fleet]\n\tprobe = from-home\n');
    expect(git(['config', 'fleet.probe'], { HOME: root })).toBe('from-home');
  });
});

describe('gitMaintenanceOff', () => {
  it('starts the git it finds on PATH, whatever its path holds, with the arguments unchanged', async () => {
    const { gitMaintenanceOff } = await loadSetup();
    const real = join(root, "it's real");
    mkdirSync(real);
    writeFileSync(join(real, 'git'), '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 });
    const { PATH } = gitMaintenanceOff({ PATH: `${real}:/usr/bin:/bin` }, root);
    const printed = execFileSync('sh', ['-c', 'git "a b" ""'], { encoding: 'utf8', env: { PATH } });
    expect(printed).toBe('-c|maintenance.auto=false|-c|gc.auto=0|a b||');
  });

  it('leaves PATH alone when it holds no git', async () => {
    const { gitMaintenanceOff } = await loadSetup();
    expect(gitMaintenanceOff({ PATH: repo }, root)).not.toHaveProperty('PATH');
  });

  it('keeps a global configuration the caller names', async () => {
    const { gitMaintenanceOff } = await loadSetup();
    expect(gitMaintenanceOff({ GIT_CONFIG_GLOBAL: '/dev/null' }, root).GIT_CONFIG_GLOBAL).toBe('/dev/null');
  });
});

describe('the global setup', () => {
  it('leaves the environment as it was after teardown', async () => {
    const { default: globalSetup } = await loadSetup();
    const before = { ...process.env };
    const teardown = globalSetup();
    try {
      expect(process.env.PATH).not.toBe(before.PATH);
    } finally {
      teardown();
    }
    expect({ ...process.env }).toEqual(before);
  });
});
