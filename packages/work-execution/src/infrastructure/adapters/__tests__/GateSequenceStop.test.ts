// Gate sequence stop: stop by key hash kills the supervisor, the running command and its children through verified
// sessions (found by scanning /proc); the marker keeps a supervisor from starting another command; a new run for the
// same worktree stops the previous one, whether its supervisor lives or not, and is refused when that cannot be done;
// the sweep treats a supervisor directory like any job directory. Real scripts on a local shell. Every marker, key
// hash and run id is random per run, and a test kills only what it started.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { sequenceSupervisorRef, type SequenceCommand, type SequenceStartRequest } from '../GateSequence.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes = 32): string => randomBytes(bytes).toString('hex');
const nowSec = (): number => Math.floor(Date.now() / 1000);
/** A unique `sleep` duration, so a process can be told apart from every other test's and every other gate's. */
const marker = (): string => `61.${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

/** Whether any process has an argument equal to this marker. */
function running(value: string): boolean {
  for (const name of readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    try {
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').includes(value)) {
        return true;
      }
    } catch {
      // the process ended
    }
  }
  return false;
}

async function gone(value: string): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    if (!running(value)) {
      return true;
    }
    await sleep(100);
  }
  return false;
}

describe('GateSequence stop', () => {
  let base: string;
  let root: string;
  let ptrace: string;
  let jobs: DetachedGateJobs;
  let HASH_A: string;
  let HASH_B: string;
  let HASH_C: string;
  let RUN: string;
  const children: ChildProcess[] = [];
  const usedHashes = new Set<string>();

  const makeRepo = (name: string): { path: string; head: string } => {
    const path = join(base, name);
    mkdirSync(path);
    const git = (...args: string[]): string => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'a');
    return { path, head: git('rev-parse', 'HEAD').trim() };
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-seq-stop-'));
    root = join(base, 'state');
    ptrace = join(base, 'ptrace_scope');
    writeFileSync(ptrace, '1\n');
    jobs = new DetachedGateJobs(new LocalExecutor(), { root, ptraceScopeFile: ptrace });
    HASH_A = hex(12);
    HASH_B = hex(12);
    HASH_C = hex(12);
    RUN = hex();
    usedHashes.clear();
  });

  afterEach(async () => {
    // Only what this test started: its own key hashes, through the code under test, and its own child processes.
    for (const hash of usedHashes) {
      await jobs.stopByKeyHash({ keyHash: hash });
    }
    for (const child of children.splice(0)) {
      child.kill('SIGKILL');
    }
    rmSync(base, { recursive: true, force: true });
  }, 60_000);

  const command = (hash: string, index: number, script: string): SequenceCommand => {
    usedHashes.add(hash);
    return { ref: `${hash}-c${String(index)}`, timeoutSeconds: 120, argv: ['sh', '-c', script], key: hex() };
  };
  const request = (
    hash: string,
    repo: { path: string; head: string },
    commands: SequenceCommand[],
    runId = RUN,
  ): SequenceStartRequest => ({ keyHash: hash, runId, headSha: repo.head, worktree: repo.path, commands });
  const pidOf = (hash: string, role: string): number => Number(readFileSync(join(root, `${hash}-${role}`, 'pid'), 'utf8').trim());
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  async function waitFor(path: string): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(path)) {
        return;
      }
      await sleep(100);
    }
    throw new Error('missing ' + path);
  }
  const stranger = async (value: string): Promise<ChildProcess> => {
    const child = spawn('sleep', [value], { stdio: 'ignore' });
    children.push(child);
    await sleep(100);
    return child;
  };

  it('kills the supervisor, the running command and its children on stop by key hash', async () => {
    const repo = makeRepo('wt');
    const [m1, m2] = [marker(), marker()];
    await jobs.startSequence(
      request(HASH_A, repo, [command(HASH_A, 0, `sleep ${m1} & sleep ${m2}; wait`), command(HASH_A, 1, 'true')]),
    );
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    await sleep(500);
    expect(running(m1)).toBe(true);
    const supervisor = pidOf(HASH_A, 'c900');
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toMatchObject({ ok: true, outcome: 'stopped' });
    expect(await gone(m1)).toBe(true);
    expect(await gone(m2)).toBe(true);
    expect(alive(supervisor)).toBe(false);
    expect(existsSync(join(root, sequenceSupervisorRef(HASH_A), 'stop'))).toBe(true);
    expect(existsSync(join(root, `${HASH_A}-c1`))).toBe(false);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toMatchObject({ ok: true, outcome: 'nothing-to-stop' });
  }, 30_000);

  it('starts no further command after the stop marker', async () => {
    const repo = makeRepo('wt');
    const ran = join(base, 'ran-c1');
    await jobs.startSequence(request(HASH_A, repo, [command(HASH_A, 0, 'sleep 2'), command(HASH_A, 1, `touch "${ran}"`)]));
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    writeFileSync(join(root, sequenceSupervisorRef(HASH_A), 'stop'), '');
    await waitFor(join(root, sequenceSupervisorRef(HASH_A), 'ended'));
    expect(readFileSync(join(root, sequenceSupervisorRef(HASH_A), 'ended'), 'utf8').trim()).toMatch(/^stopped \d+ 1$/);
    expect(existsSync(ran)).toBe(false);
  }, 30_000);

  it('refuses to signal a pid that does not hold the directory', async () => {
    const other = await stranger(marker());
    mkdirSync(join(root, sequenceSupervisorRef(HASH_A)), { recursive: true });
    writeFileSync(join(root, sequenceSupervisorRef(HASH_A), 'pid'), `${String(other.pid)}\n`);
    usedHashes.add(HASH_A);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: false, reason: 'stop-pid-mismatch', killed: 0 });
    expect(alive(other.pid as number)).toBe(true);
  }, 30_000);

  it('reports the kills that happened even when another pid did not match', async () => {
    const plain = marker();
    usedHashes.add(HASH_A);
    await jobs.poll({
      jobRef: `${HASH_A}-c0`,
      mode: 'start',
      key: hex(),
      runId: RUN,
      timeoutMs: 120_000,
      argv: ['sh', '-c', `sleep ${plain}`],
      maxOutputBytes: 1000,
    });
    const other = await stranger(marker());
    mkdirSync(join(root, `${HASH_A}-c1`));
    writeFileSync(join(root, `${HASH_A}-c1`, 'pid'), `${String(other.pid)}\n`);
    await sleep(400);
    const result = await jobs.stopByKeyHash({ keyHash: HASH_A });
    expect(result).toEqual({ ok: false, reason: 'stop-pid-mismatch', killed: 1 });
    expect(await gone(plain)).toBe(true);
    expect(alive(other.pid as number)).toBe(true);
  }, 30_000);

  it('does not count a finished job whose pid was reused as a mismatch', async () => {
    const other = await stranger(marker());
    const dir = join(root, `${HASH_A}-c0`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'pid'), `${String(other.pid)}\n`);
    writeFileSync(join(dir, 'exit'), `0 ${String(nowSec())} ${'0'.repeat(64)}\n`);
    usedHashes.add(HASH_A);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: true, outcome: 'nothing-to-stop', killed: 0 });
    expect(alive(other.pid as number)).toBe(true);
  }, 30_000);

  it('does not answer stopped while a job directory has no pid yet, and clears once it is old', async () => {
    const dir = join(root, `${HASH_A}-c0`);
    mkdirSync(dir, { recursive: true });
    usedHashes.add(HASH_A);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: false, reason: 'stop-incomplete', killed: 0 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(dir, old, old);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: true, outcome: 'nothing-to-stop', killed: 0 });
  }, 30_000);

  it('stops a live sequence of another run for the same worktree before starting a new one and leaves other worktrees alone', async () => {
    const repo = makeRepo('wt');
    const other = makeRepo('wt2');
    const [mA, mC] = [marker(), marker()];
    await jobs.startSequence(request(HASH_C, other, [command(HASH_C, 0, `sleep ${mC}`), command(HASH_C, 1, 'true')], hex()));
    await jobs.startSequence(request(HASH_A, repo, [command(HASH_A, 0, `sleep ${mA}`), command(HASH_A, 1, 'true')]));
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    await sleep(400);
    expect(running(mA)).toBe(true);
    const supervisorA = pidOf(HASH_A, 'c900');
    const started = await jobs.startSequence(request(HASH_B, repo, [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')], hex()));
    expect(started.ok).toBe(true);
    expect(await gone(mA)).toBe(true);
    expect(alive(supervisorA)).toBe(false);
    await waitFor(join(root, sequenceSupervisorRef(HASH_B), 'ended'));
    expect(readFileSync(join(root, sequenceSupervisorRef(HASH_B), 'ended'), 'utf8').trim()).toMatch(/^done \d+ 2$/);
    expect(running(mC)).toBe(true);
  }, 40_000);

  it('stops the running command of a previous sequence whose supervisor is already dead', async () => {
    const repo = makeRepo('wt');
    const mA = marker();
    await jobs.startSequence(request(HASH_A, repo, [command(HASH_A, 0, `sleep ${mA}`), command(HASH_A, 1, 'true')]));
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    await sleep(400);
    process.kill(pidOf(HASH_A, 'c900'), 'SIGKILL');
    await sleep(300);
    expect(running(mA)).toBe(true);
    const started = await jobs.startSequence(request(HASH_B, repo, [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')], hex()));
    expect(started.ok).toBe(true);
    expect(await gone(mA)).toBe(true);
  }, 40_000);

  it('refuses the start with a typed word when the previous sequence cannot be stopped, and starts once it is gone', async () => {
    const repo = makeRepo('wt');
    const other = await stranger(marker());
    const dir = join(root, sequenceSupervisorRef(HASH_A));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta'), `${String(nowSec())} ${String(nowSec() + 600)} ${RUN}\n`);
    writeFileSync(join(dir, 'plan'), `2 ${repo.head} ${RUN} ${repo.path}\n`);
    writeFileSync(join(dir, 'pid'), `${String(other.pid)}\n`);
    usedHashes.add(HASH_A);
    const commands = [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')];
    expect(await jobs.startSequence(request(HASH_B, repo, commands, hex()))).toEqual({
      ok: false,
      reason: 'previous-sequence-running',
    });
    expect(existsSync(join(root, sequenceSupervisorRef(HASH_B)))).toBe(false);
    rmSync(dir, { recursive: true });
    expect((await jobs.startSequence(request(HASH_B, repo, commands, hex()))).ok).toBe(true);
    await waitFor(join(root, sequenceSupervisorRef(HASH_B), 'ended'));
  }, 60_000);

  it('lets only one start per worktree proceed and clears a crashed start lock after two minutes', async () => {
    const repo = makeRepo('wt');
    mkdirSync(root, { recursive: true });
    const cksum = execFileSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', 'x', repo.path], { encoding: 'utf8' }).trim();
    const lock = join(root, `.wt-${cksum}`);
    mkdirSync(lock);
    const commands = [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')];
    expect(await jobs.startSequence(request(HASH_B, repo, commands))).toEqual({ ok: false, reason: 'previous-sequence-running' });
    expect(existsSync(join(root, sequenceSupervisorRef(HASH_B)))).toBe(false);
    const old = new Date(Date.now() - 300_000);
    utimesSync(lock, old, old);
    expect((await jobs.startSequence(request(HASH_B, repo, commands))).ok).toBe(true);
    await waitFor(join(root, sequenceSupervisorRef(HASH_B), 'ended'));
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  it('sweeps a finished supervisor directory and keeps one whose supervisor is alive', async () => {
    mkdirSync(root, { recursive: true });
    const old = nowSec() - 5 * 86_400;
    const finished = join(root, sequenceSupervisorRef(HASH_A));
    mkdirSync(finished);
    writeFileSync(join(finished, 'meta'), `${String(old)} ${String(old + 600)} ${RUN}\n`);
    writeFileSync(join(finished, 'plan'), `2 ${'ab'.repeat(20)} ${RUN} /wt\n`);
    writeFileSync(join(finished, 'pid'), '999999\n');
    writeFileSync(join(finished, 'ended'), `done ${String(old + 100)} 2\n`);

    const live = join(root, sequenceSupervisorRef(HASH_B));
    mkdirSync(live);
    writeFileSync(join(live, 'meta'), `${String(old)} ${String(old + 600)} ${RUN}\n`);
    const holder = spawn('sh', ['-c', `sleep ${marker()}`, 'fleet-gate-seq', live], { stdio: 'ignore' });
    children.push(holder);
    writeFileSync(join(live, 'pid'), `${String(holder.pid)}\n`);
    await sleep(100);

    const result = await jobs.sweepFinished({
      retentionSeconds: 3600,
      maxRemovals: 10,
      dryRun: false,
      liveKeyHashes: [],
      knownRunIds: [RUN],
    });
    expect(result.ok).toBe(true);
    expect(existsSync(finished)).toBe(false);
    expect(existsSync(live)).toBe(true);
  }, 30_000);

  it('reads a rebooted host stale sequence as notrun and never as a pass', async () => {
    const dir = join(root, sequenceSupervisorRef(HASH_A));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta'), `${String(nowSec() - 30)} ${String(nowSec() + 600)} ${RUN}\n`);
    writeFileSync(join(dir, 'plan'), `3 ${'ab'.repeat(20)} ${RUN} /wt\n`);
    writeFileSync(join(dir, 'pid'), '999999\n');
    const result = await jobs.poll({
      jobRef: `${HASH_A}-c1`,
      mode: 'read',
      key: hex(),
      timeoutMs: 60_000,
      argv: ['true'],
      maxOutputBytes: 1000,
    });
    expect(result.state).toBe('notrun');
  }, 30_000);

  it('neither blocks nor writes through a symlink or a FIFO at the pid or stop marker', async () => {
    const dir = join(root, sequenceSupervisorRef(HASH_A));
    mkdirSync(dir, { recursive: true });
    usedHashes.add(HASH_A);
    const outside = join(base, 'outside');
    writeFileSync(outside, 'keep\n');
    symlinkSync(outside, join(dir, 'stop'));
    execFileSync('mkfifo', [join(dir, 'pid')]);
    const started = Date.now();
    const result = await jobs.stopByKeyHash({ keyHash: HASH_A });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.ok).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('keep\n');
    rmSync(join(dir, 'stop'));
    rmSync(join(dir, 'pid'));
    const repo = makeRepo('wt');
    writeFileSync(join(dir, 'pid'), '1\n');
    symlinkSync(outside, join(dir, 'plan'));
    const answer = await jobs.startSequence(request(HASH_B, repo, [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')], hex()));
    // A sibling sequence directory whose plan cannot be read whole is not started beside.
    expect(answer).toEqual({ ok: false, reason: 'previous-sequence-running' });
    expect(existsSync(join(root, sequenceSupervisorRef(HASH_B)))).toBe(false);
  }, 40_000);

  it('does not signal through a linked supervisor directory', async () => {
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    const other = await stranger(marker());
    writeFileSync(join(target, 'pid'), `${String(other.pid)}\n`);
    mkdirSync(root, { recursive: true });
    symlinkSync(target, join(root, sequenceSupervisorRef(HASH_A)));
    usedHashes.add(HASH_A);
    const result = await jobs.stopByKeyHash({ keyHash: HASH_A });
    expect(result.ok).toBe(true);
    expect(alive(other.pid as number)).toBe(true);
    expect(existsSync(join(target, 'stop'))).toBe(false);
  }, 30_000);

  it('refuses a malformed stop request without reading it through a getter', async () => {
    let calls = 0;
    const bad: unknown[] = [
      {},
      null,
      { keyHash: 7 },
      { keyHash: '../../x' },
      { keyHash: HASH_A, extra: 1 },
      {
        get keyHash(): string {
          calls += 1;
          return HASH_A;
        },
      },
    ];
    for (const [position, input] of bad.entries()) {
      expect(await jobs.stopByKeyHash(input as { keyHash: string }), `case ${String(position)}`).toEqual({
        ok: false,
        reason: 'sequence-invalid',
        killed: 0,
      });
    }
    expect(calls).toBe(0);
  });

  it('stops plain per-command jobs of the key hash by the same call', async () => {
    const plain = marker();
    usedHashes.add(HASH_A);
    const started = await jobs.poll({
      jobRef: `${HASH_A}-c0`,
      mode: 'start',
      key: hex(),
      runId: RUN,
      timeoutMs: 120_000,
      argv: ['sh', '-c', `sleep ${plain}`],
      maxOutputBytes: 1000,
    });
    expect(started.state).toBe('running');
    await sleep(500);
    expect(running(plain)).toBe(true);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toMatchObject({ ok: true, outcome: 'stopped' });
    expect(await gone(plain)).toBe(true);
  }, 30_000);
});
