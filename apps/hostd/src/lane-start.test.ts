import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { laneStartPrompt } from '@fleet/hostd-protocol';
import { loadConfig, type LaneLauncherConfig } from './config.js';
import { createLaneLauncher } from './handlers/lane-launcher.js';
import { createLaneStartPorts } from './lane-start.js';

let dir = '';
let stateDir = '';
let worktree = '';
let script = '';

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'lane-start-')));
  stateDir = path.join(dir, 'state');
  worktree = path.join(dir, 'worktrees', 'a');
  script = path.join(dir, 'runner');
  await mkdir(stateDir);
  await mkdir(path.join(worktree, '.lane'), { recursive: true });
  await writeFile(path.join(worktree, '.lane', 'brief.md'), 'brief');
  execFileSync('git', ['init', '-q', worktree]);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

async function launcherConfig(body: string): Promise<LaneLauncherConfig> {
  const text = `#!/bin/sh\n${body}\n`;
  await writeFile(script, text, { mode: 0o700 });
  return { runnerScript: script, runnerScriptSha256: sha256(text), remotePort: 4166, authFile: '/etc/fleet/session-auth', allowedModels: ['provider/model-1'] };
}
function launcher(config: LaneLauncherConfig, timeoutMs?: number) {
  return createLaneLauncher({ allowedModels: new Set(config.allowedModels), ports: createLaneStartPorts({ config, ...(timeoutMs === undefined ? {} : { timeoutMs }) }) });
}
const request = (jobId = 'attempt-1.p1') => ({
  repository: 'org/repo', worktree, requestedWorktree: worktree, briefRef: '.lane/brief.md', attemptId: 'attempt-1', jobId, leaseId: `${jobId}.l1`, epoch: 1,
  seat: { model: 'provider/model-1' }, timeoutSeconds: 600, baseCommit: 'a'.repeat(40),
});

describe('a lane start on the host', () => {
  it('runs the script in the worktree with its arguments and only the named environment', async () => {
    const config = await launcherConfig('printf "%s\\n" "$@" > args; pwd > cwd; env | cut -d= -f1 > names; env | grep "^O" > values; echo "session started: ses_1 (detached)"');
    process.env.FLEET_TEST_CANARY = 'canary';
    try {
      await expect(launcher(config).launch(request())).resolves.toEqual({ outcome: 'started', sessionId: 'ses_1', reason: null });
    } finally {
      delete process.env.FLEET_TEST_CANARY;
    }
    const written = (name: string) => readFile(path.join(worktree, name), 'utf8');
    expect(await written('args')).toBe(`--detach\n--dir\n${worktree}\n-m\nprovider/model-1\n--format\njson\n${laneStartPrompt('.lane/brief.md')}\n`);
    expect(await written('cwd')).toBe(`${worktree}\n`);
    expect((await written('values')).trim().split('\n').filter((line) => !line.startsWith('OLDPWD')).sort()).toEqual(['OCM_REMOTE_PORT=4166', 'OCM_START_MAX=40', 'OPENCODE_AUTH_FILE=/etc/fleet/session-auth']);
    const allowed = new Set(['PATH', 'LANG', 'LC_ALL', 'TZ', 'HOME', 'OCM_REMOTE_PORT', 'OCM_START_MAX', 'OPENCODE_AUTH_FILE', 'PWD', 'OLDPWD', 'SHLVL', '_']);
    expect((await written('names')).trim().split('\n').filter((name) => !allowed.has(name))).toEqual([]);
  });

  it('a restarted agent does not start a job an earlier one recorded', async () => {
    const config = await launcherConfig('echo run >> runs; echo "session started: ses_1 (detached)"');
    await launcher(config).launch(request());
    await expect(launcher(config).launch(request())).resolves.toMatchObject({ outcome: 'unknown', reason: 'lane-start-already-recorded' });
    await expect(launcher(config).launch(request('attempt-1.p2'))).resolves.toMatchObject({ outcome: 'started' });
    expect(await readFile(path.join(worktree, 'runs'), 'utf8')).toBe('run\nrun\n');
    expect((await stat(path.join(worktree, '.git', 'fleet-lane-starts', sha256('attempt-1.p1')))).mode & 0o777).toBe(0o600);
  });

  it('two agents with their own state directories start one job once', async () => {
    const config = await launcherConfig('echo run >> runs; echo "session started: ses_1 (detached)"');
    const agent = (state: string) => createLaneLauncher({ allowedModels: new Set(config.allowedModels), ports: createLaneStartPorts({ config, stateDir: state } as Parameters<typeof createLaneStartPorts>[0]) });
    await expect(agent(path.join(dir, 'state-1')).launch(request())).resolves.toMatchObject({ outcome: 'started' });
    await expect(agent(path.join(dir, 'state-2')).launch(request())).resolves.toMatchObject({ outcome: 'unknown', reason: 'lane-start-already-recorded' });
    expect(await readFile(path.join(worktree, 'runs'), 'utf8')).toBe('run\n');
  });

  it('starts one job once across the linked worktrees of a clone, also after its first worktree is gone', async () => {
    const config = await launcherConfig('echo run >> ../runs; echo "session started: ses_1 (detached)"');
    const git = (...args: string[]) => execFileSync('git', ['-C', worktree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const linked = (name: string) => path.join(dir, 'worktrees', name);
    for (const name of ['b', 'c']) {
      git('worktree', 'add', '-q', '--detach', linked(name));
      await mkdir(path.join(linked(name), '.lane'));
      await writeFile(path.join(linked(name), '.lane', 'brief.md'), 'brief');
    }
    const inWorktree = (name: string, jobId?: string) => ({ ...request(jobId), worktree: linked(name), requestedWorktree: linked(name) });
    await expect(launcher(config).launch(inWorktree('b'))).resolves.toMatchObject({ outcome: 'started' });
    await expect(launcher(config).launch(inWorktree('c'))).resolves.toMatchObject({ outcome: 'unknown', reason: 'lane-start-already-recorded' });
    git('worktree', 'remove', '--force', linked('b'));
    git('worktree', 'add', '-q', '--detach', linked('b'));
    await expect(launcher(config).launch(inWorktree('b'))).resolves.toMatchObject({ outcome: 'unknown', reason: 'lane-start-already-recorded' });
    await expect(launcher(config).launch(inWorktree('c', 'attempt-1.p2'))).resolves.toMatchObject({ outcome: 'started' });
    expect(await readFile(path.join(dir, 'worktrees', 'runs'), 'utf8')).toBe('run\nrun\n');
  });

  it('finds git at its fixed place, whatever PATH names first', async () => {
    const config = await launcherConfig('echo "session started: ses_1 (detached)"');
    const bin = path.join(dir, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'git'), `#!/bin/sh\ntouch "${bin}/used"\nexit 1\n`, { mode: 0o700 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before ?? ''}`;
    try {
      await expect(launcher(config).launch(request())).resolves.toMatchObject({ outcome: 'started' });
    } finally {
      process.env.PATH = before;
    }
    await expect(stat(path.join(bin, 'used'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('hands the script its arguments without a shell and keeps only the end of a long output', async () => {
    const config = await launcherConfig('printf "%s\\n" "$@" > args; head -c 200000 /dev/zero | tr "\\0" x; echo end');
    const { exitCode, stdout } = await createLaneStartPorts({ config }).startRunner(['$(touch expanded)', 'a b; c'], worktree);
    expect(await readFile(path.join(worktree, 'args'), 'utf8')).toBe('$(touch expanded)\na b; c\n');
    await expect(stat(path.join(worktree, 'expanded'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect([exitCode, stdout.length, stdout.endsWith('xend\n')]).toEqual([0, 64 * 1024, true]);
  });

  it('starts nothing when the script changed or the record cannot be written', async () => {
    const config = await launcherConfig('echo run >> runs; echo "session started: ses_1 (detached)"');
    await writeFile(path.join(worktree, '.git', 'fleet-lane-starts'), 'a file');
    await expect(launcher(config).launch(request())).resolves.toMatchObject({ outcome: 'refused', reason: 'lane-start-not-recorded' });
    await rm(path.join(worktree, '.git'), { recursive: true });
    await expect(launcher(config).launch(request())).resolves.toMatchObject({ outcome: 'refused', reason: 'lane-start-not-recorded' });
    await writeFile(script, '#!/bin/sh\necho changed\n');
    await expect(launcher(config).launch(request())).resolves.toMatchObject({ outcome: 'refused', reason: 'lane-runner-script-unverified' });
    await expect(stat(path.join(worktree, 'runs'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a script that does not end in time is asked to stop and reported as not known', async () => {
    const config = await launcherConfig('trap "echo stopped > stopped; exit 0" TERM; while :; do sleep 0.05; done');
    await expect(launcher(config, 300).launch(request())).resolves.toEqual({ outcome: 'unknown', sessionId: null, reason: 'lane-start-unconfirmed' });
    await expect.poll(() => readFile(path.join(worktree, 'stopped'), 'utf8').catch(() => ''), { timeout: 5_000 }).toBe('stopped\n');
  });
});

describe('the laneLauncher config', () => {
  const load = async (laneLauncher: unknown) => {
    const configPath = path.join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({ worktreeRoots: [path.join(dir, 'worktrees')], laneLauncher }));
    return loadConfig(configPath, stateDir);
  };

  it('is absent by default and read when complete', async () => {
    const config = await launcherConfig('true');
    await expect(load(config)).resolves.toMatchObject({ ok: true, config: { laneLauncher: config } });
    const absent = await load(undefined);
    expect(absent.ok && 'laneLauncher' in absent.config).toBe(false);
  });

  it('makes the whole config malformed when any part of it is unusable', async () => {
    const config = await launcherConfig('true');
    const inWorktree = path.join(worktree, 'runner');
    await writeFile(inWorktree, '');
    await symlink(inWorktree, path.join(dir, 'link'));
    const bad: readonly unknown[] = [
      null, [], {}, { ...config, extra: 1 }, { ...config, runnerScript: 'runner' }, { ...config, runnerScript: `${dir}/x/../runner` },
      { ...config, runnerScript: inWorktree }, { ...config, runnerScript: path.join(dir, 'link') }, { ...config, runnerScriptSha256: 'A'.repeat(64) },
      { ...config, remotePort: 0 }, { ...config, remotePort: '4166' }, { ...config, authFile: 'auth' }, { ...config, authFile: path.join(worktree, 'auth') },
      { ...config, authFile: path.join(dir, 'link') }, { ...config, allowedModels: [] }, { ...config, allowedModels: [1] },
    ];
    for (const value of bad) await expect(load(value), JSON.stringify(value)).resolves.toEqual({ ok: false, reason: 'malformed' });
  });
});
