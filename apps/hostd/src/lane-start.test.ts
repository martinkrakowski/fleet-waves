import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { laneStartPrompt } from '@fleet/hostd-protocol';
import { loadConfig, type LaneLauncherConfig } from './config.js';
import { createLaneLauncher } from './handlers/lane-launcher.js';
import { createJobClaims } from './job-claims.js';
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
  await mkdir(stateDir, { mode: 0o700 });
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
/** An agent process that has just begun, on the test's state directory. */
function launcher(config: LaneLauncherConfig, timeoutMs?: number) {
  return createLaneLauncher({ allowedModels: new Set(config.allowedModels), ports: createLaneStartPorts({ config, stateDir, ...(timeoutMs === undefined ? {} : { timeoutMs }) }) });
}
const records = () => path.join(stateDir, 'lane-starts');
const record = (jobId: string) => path.join(records(), sha256(jobId));
const oldRecords = () => path.join(worktree, '.git', 'fleet-lane-starts');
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
    expect((await stat(record('attempt-1.p1'))).mode & 0o777).toBe(0o600);
    expect((await stat(records())).mode & 0o777).toBe(0o700);
    await expect(stat(oldRecords())).rejects.toMatchObject({ code: 'ENOENT' });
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
    const { exitCode, stdout } = await createLaneStartPorts({ config, stateDir }).startRunner(['$(touch expanded)', 'a b; c'], worktree);
    expect(await readFile(path.join(worktree, 'args'), 'utf8')).toBe('$(touch expanded)\na b; c\n');
    await expect(stat(path.join(worktree, 'expanded'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect([exitCode, stdout.length, stdout.endsWith('xend\n')]).toEqual([0, 64 * 1024, true]);
  });

  it('starts nothing when the script changed or the old place cannot be read', async () => {
    const config = await launcherConfig('echo run >> runs; echo "session started: ses_1 (detached)"');
    await writeFile(oldRecords(), 'a file');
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

describe('the record of started jobs', () => {
  const RUN = 'echo run >> ../runs; echo "session started: ses_1 (detached)"';
  const STARTED = { outcome: 'started' };
  const RECORDED = { outcome: 'unknown', reason: 'lane-start-already-recorded' };
  const NOT_RECORDED = { outcome: 'refused', reason: 'lane-start-not-recorded' };
  const runs = async () => (await readFile(path.join(dir, 'worktrees', 'runs'), 'utf8').catch(() => '')).split('\n').length - 1;

  /** Claims `jobId` in a process of its own, then runs `after`; answers what that process printed. */
  const claimInProcess = (jobId: string, { after = '', prefix = [] as readonly string[] } = {}) =>
    new Promise<string>((resolve) => {
      const module = new URL('./job-claims.ts', import.meta.url).href;
      const code = `const { createJobClaims } = await import(${JSON.stringify(module)});
        const claimed = await createJobClaims({ stateDir: ${JSON.stringify(stateDir)} }).claim(${JSON.stringify(jobId)}).catch((error) => error.code);
        ${after}
        process.stdout.write(String(claimed));`;
      const command = [...prefix, process.execPath, '--experimental-strip-types', '--input-type=module', '-e', code];
      execFile(command[0] ?? '', command.slice(1), { cwd: fileURLToPath(new URL('.', import.meta.url)) }, (_error, stdout) => resolve(stdout));
    });

  it('lets one of several claims at once through, in one process and across processes on a new state directory', async () => {
    const claims = await Promise.all(Array.from({ length: 4 }, () => claimInProcess('attempt-1.p1')));
    expect(claims.sort()).toEqual(['false', 'false', 'false', 'true']);
    const config = await launcherConfig(RUN);
    const agents = [launcher(config), launcher(config)];
    const answers = await Promise.all([...agents, ...agents].map((agent) => agent.launch(request('attempt-1.p2'))));
    expect(answers.map(({ outcome }) => outcome).sort()).toEqual(['started', 'unknown', 'unknown', 'unknown']);
    expect(await runs()).toBe(1);
  }, 30_000);

  it('does not start a job whose process ended between its record and its start', async () => {
    const config = await launcherConfig(RUN);
    expect(await claimInProcess('attempt-1.p1', { after: "process.kill(process.pid, 'SIGKILL');" })).toBe('');
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    expect(await runs()).toBe(0);
  }, 30_000);

  it('refuses a record that cannot be written in full, and does not start that job later', async () => {
    const config = await launcherConfig(RUN);
    // The identity of the folder fits into the limit, the record does not: the write fails in its middle.
    expect(await claimInProcess('attempt-1.p1', { prefix: ['prlimit', '--fsize=40'] })).toBe('EFBIG');
    expect((await stat(record('attempt-1.p1'))).size).toBe(40);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    expect(await runs()).toBe(0);
  }, 30_000);

  it('does not start a job that only the old place has, and writes nothing there', async () => {
    const config = await launcherConfig(RUN);
    await mkdir(oldRecords(), { mode: 0o700 });
    await writeFile(path.join(oldRecords(), sha256('attempt-1.p1')), '');
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    await expect(launcher(config).launch(request('attempt-1.p2'))).resolves.toMatchObject(STARTED);
    expect(await readdir(oldRecords())).toEqual([sha256('attempt-1.p1')]);
    expect(await runs()).toBe(1);
  });

  it('refuses while the old place cannot be read, and starts the job once it can', async () => {
    const config = await launcherConfig(RUN);
    await mkdir(oldRecords());
    await chmod(oldRecords(), 0);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(NOT_RECORDED);
    await chmod(oldRecords(), 0o700);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(STARTED);
    expect(await runs()).toBe(1);
  });

  it('takes a record that cannot be read, or is no file, as a started job', async () => {
    const config = await launcherConfig(RUN);
    await launcher(config).launch(request('attempt-1.p9'));
    await writeFile(record('attempt-1.p1'), '', { mode: 0 });
    await mkdir(record('attempt-1.p2'));
    await symlink('nowhere', record('attempt-1.p3'));
    for (const n of [1, 2, 3]) await expect(launcher(config).launch(request(`attempt-1.p${n}`))).resolves.toMatchObject(RECORDED);
    expect(await runs()).toBe(1);
  });

  it('starts nothing without a state directory, and does not make one', async () => {
    const config = await launcherConfig(RUN);
    await rm(stateDir, { recursive: true });
    await expect(launcher(config).launch(request())).resolves.toMatchObject(NOT_RECORDED);
    await expect(stat(stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await runs()).toBe(0);
  });

  it('starts nothing while a folder is open to others, a link, a file, read-only or of another user', async () => {
    const config = await launcherConfig(RUN);
    const refused = () => expect(launcher(config).launch(request())).resolves.toMatchObject(NOT_RECORDED);
    await chmod(stateDir, 0o770);
    await refused();
    await chmod(stateDir, 0o700);
    await writeFile(records(), '');
    await refused();
    await rm(records());
    await mkdir(path.join(dir, 'elsewhere'), { mode: 0o700 });
    await symlink(path.join(dir, 'elsewhere'), records());
    await refused();
    await rm(records());
    await mkdir(records(), { mode: 0o700 });
    await chmod(records(), 0o750);
    await refused();
    await chmod(records(), 0o500);
    await refused();
    await chmod(records(), 0o700);
    const other = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      await refused();
    } finally {
      other.mockRestore();
    }
    expect(await runs()).toBe(0);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(STARTED);
  });

  it('starts nothing once its folder was removed, emptied or replaced, also after a restart', async () => {
    const config = await launcherConfig(RUN);
    const running = launcher(config);
    await expect(running.launch(request())).resolves.toMatchObject(STARTED);
    const refused = async () => {
      for (const agent of [running, launcher(config)]) {
        await expect(agent.launch(request('attempt-1.p2'))).resolves.toMatchObject(NOT_RECORDED);
      }
    };
    await rename(records(), path.join(dir, 'kept'));
    await refused();
    await mkdir(records(), { mode: 0o700 });
    await refused();
    await writeFile(path.join(records(), '.id'), '0'.repeat(32), { mode: 0o600 });
    await refused();
    await rm(records(), { recursive: true });
    await rename(path.join(dir, 'kept'), records());
    await expect(running.launch(request())).resolves.toMatchObject(RECORDED);
    await expect(running.launch(request('attempt-1.p2'))).resolves.toMatchObject(STARTED);
    expect(await runs()).toBe(2);
  });

  it('a running agent does not take an emptied state directory for a new one', async () => {
    const config = await launcherConfig(RUN);
    const running = launcher(config);
    await running.launch(request());
    await rm(stateDir, { recursive: true });
    await mkdir(stateDir, { mode: 0o700 });
    await expect(running.launch(request())).resolves.toMatchObject(NOT_RECORDED);
    expect(await readdir(stateDir)).toEqual([]);
    expect(await runs()).toBe(1);
  });

  it('finishes a preparation that was cut off and keeps the records it finds', async () => {
    const config = await launcherConfig(RUN);
    await mkdir(records(), { mode: 0o700 });
    await writeFile(record('attempt-1.p1'), '');
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    await rm(path.join(stateDir, 'lane-starts.id'));
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    await expect(launcher(config).launch(request('attempt-1.p2'))).resolves.toMatchObject(STARTED);
    expect(await readFile(path.join(stateDir, 'lane-starts.id'), 'utf8')).toBe(await readFile(path.join(records(), '.id'), 'utf8'));
  });

  it('still knows the job when the lane has deleted its whole folder, its repository included', async () => {
    const config = await launcherConfig(`find . -mindepth 1 -delete; ${RUN}`);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(STARTED);
    expect(await readdir(worktree)).toEqual([]);
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    await rm(worktree, { recursive: true });
    await expect(launcher(config).launch(request())).resolves.toMatchObject(RECORDED);
    expect(await runs()).toBe(1);
  });

  it('removes a record only when it is older than 30 days and enough newer ones exist', async () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const claims = createJobClaims({ stateDir, now: () => now, keepNewest: 2 });
    const age = (jobId: string, ms: number) => utimes(record(jobId), new Date(now - ms), new Date(now - ms));
    for (const jobId of ['a', 'b', 'c', 'd']) await claims.claim(jobId);
    await age('a', 30 * day + 1_000);
    await age('b', 30 * day - 1_000);
    await age('c', 1_000);
    await age('d', 0);
    await claims.claim('e');
    expect(await Promise.all(['a', 'b', 'c', 'd', 'e'].map((jobId) => claims.has(jobId)))).toEqual([false, true, true, true, true]);
    // However old they look, the newest ones stay: a clock that is years ahead does not empty the folder.
    const ahead = createJobClaims({ stateDir, now: () => now + 3_650 * day, keepNewest: 2 });
    await expect(ahead.claim('e')).resolves.toBe(false);
    expect(await Promise.all(['b', 'c', 'd', 'e'].map((jobId) => ahead.has(jobId)))).toEqual([false, false, true, true]);
  });

  it('records nothing more when the folder is full of records that must stay', async () => {
    const claims = createJobClaims({ stateDir, keepNewest: 1, maxClaims: 2 });
    await claims.claim('a');
    await claims.claim('b');
    await expect(claims.claim('c')).rejects.toThrow('too many records');
    await expect(claims.has('c')).resolves.toBe(false);
    await utimes(record('a'), new Date(0), new Date(0));
    await expect(claims.claim('c')).resolves.toBe(true);
    await expect(claims.has('b')).resolves.toBe(true);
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
