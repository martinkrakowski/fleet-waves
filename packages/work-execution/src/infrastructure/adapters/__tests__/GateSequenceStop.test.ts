// Gate sequence stop: stop by key hash kills the supervisor, the running command and its children through verified
// sessions; the marker keeps a supervisor from starting another command; a new run for the same worktree stops the
// previous one; the sweep treats a supervisor directory like any job directory. Real scripts on a local shell.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DetachedGateJobs } from '../DetachedGateJobs.helper.js';
import { sequenceSupervisorRef, type SequenceCommand, type SequenceStartRequest } from '../GateSequence.helper.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';

const HASH_A = 'a1'.repeat(12);
const HASH_B = 'b2'.repeat(12);
const HASH_C = 'c3'.repeat(12);
const RUN = 'e5'.repeat(32);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (): string => randomBytes(32).toString('hex');
const nowSec = (): number => Math.floor(Date.now() / 1000);

/** Whether any process has an argument equal to this marker (a unique `sleep` duration). */
function running(marker: string): boolean {
  for (const name of readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    try {
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').includes(marker)) {
        return true;
      }
    } catch {
      // the process ended
    }
  }
  return false;
}

async function gone(marker: string): Promise<boolean> {
  for (let i = 0; i < 30; i += 1) {
    if (!running(marker)) {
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
  const children: ChildProcess[] = [];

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
  });

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill('SIGKILL');
    }
    try {
      execFileSync('/usr/bin/pkill', ['-KILL', '-f', 'sleep 61\\.01'], { stdio: 'ignore' });
    } catch {
      // nothing left to kill
    }
    rmSync(base, { recursive: true, force: true });
  });

  const command = (hash: string, index: number, script: string): SequenceCommand => ({
    ref: `${hash}-c${String(index)}`,
    timeoutSeconds: 120,
    argv: ['sh', '-c', script],
    key: hex(),
  });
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

  it('kills the supervisor, the running command and its children on stop by key hash', async () => {
    const repo = makeRepo('wt');
    await jobs.startSequence(
      request(HASH_A, repo, [command(HASH_A, 0, 'sleep 61.0123 & sleep 61.0124; wait'), command(HASH_A, 1, 'true')]),
    );
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    await sleep(500);
    expect(running('61.0123')).toBe(true);
    const supervisor = pidOf(HASH_A, 'c900');
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: true, outcome: 'stopped' });
    expect(await gone('61.0123')).toBe(true);
    expect(await gone('61.0124')).toBe(true);
    expect(alive(supervisor)).toBe(false);
    expect(existsSync(join(root, sequenceSupervisorRef(HASH_A), 'stop'))).toBe(true);
    expect(existsSync(join(root, `${HASH_A}-c1`))).toBe(false);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: true, outcome: 'nothing-to-stop' });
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
    const stranger = spawn('sleep', ['61.0125'], { stdio: 'ignore' });
    children.push(stranger);
    mkdirSync(join(root, sequenceSupervisorRef(HASH_A)), { recursive: true });
    writeFileSync(join(root, sequenceSupervisorRef(HASH_A), 'pid'), `${String(stranger.pid)}\n`);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: false, reason: 'stop-pid-mismatch' });
    expect(alive(stranger.pid as number)).toBe(true);
    expect(running('61.0125')).toBe(true);
  }, 30_000);

  it('stops a live sequence of another run for the same worktree before starting a new one and leaves other worktrees alone', async () => {
    const repo = makeRepo('wt');
    const other = makeRepo('wt2');
    await jobs.startSequence(
      request(HASH_C, other, [command(HASH_C, 0, 'sleep 61.0127'), command(HASH_C, 1, 'true')], 'f6'.repeat(32)),
    );
    await jobs.startSequence(request(HASH_A, repo, [command(HASH_A, 0, 'sleep 61.0126'), command(HASH_A, 1, 'true')]));
    await waitFor(join(root, `${HASH_A}-c0`, 'pid'));
    await sleep(400);
    expect(running('61.0126')).toBe(true);
    const supervisorA = pidOf(HASH_A, 'c900');
    const started = await jobs.startSequence(
      request(HASH_B, repo, [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')], 'd4'.repeat(32)),
    );
    expect(started.ok).toBe(true);
    expect(await gone('61.0126')).toBe(true);
    expect(alive(supervisorA)).toBe(false);
    await waitFor(join(root, sequenceSupervisorRef(HASH_B), 'ended'));
    expect(readFileSync(join(root, sequenceSupervisorRef(HASH_B), 'ended'), 'utf8').trim()).toMatch(/^done \d+ 2$/);
    expect(running('61.0127')).toBe(true);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_C })).toEqual({ ok: true, outcome: 'stopped' });
    expect(await gone('61.0127')).toBe(true);
  }, 40_000);

  it('sweeps a finished supervisor directory and keeps one whose supervisor is alive', async () => {
    mkdirSync(root, { recursive: true });
    const old = nowSec() - 5 * 86_400;
    const finished = join(root, sequenceSupervisorRef(HASH_A));
    mkdirSync(finished);
    writeFileSync(join(finished, 'meta'), `${String(old)} ${String(old + 600)} ${RUN}\n`);
    writeFileSync(join(finished, 'plan'), '2 /wt\n');
    writeFileSync(join(finished, 'pid'), '999999\n');
    writeFileSync(join(finished, 'ended'), `done ${String(old + 100)} 2\n`);

    const live = join(root, sequenceSupervisorRef(HASH_B));
    mkdirSync(live);
    writeFileSync(join(live, 'meta'), `${String(old)} ${String(old + 600)} ${RUN}\n`);
    const holder = spawn('sh', ['-c', 'sleep 61.0129', 'fleet-gate-seq', live], { stdio: 'ignore' });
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
    writeFileSync(join(dir, 'plan'), '3 /wt\n');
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
    const outside = join(base, 'outside');
    writeFileSync(outside, 'keep\n');
    symlinkSync(outside, join(dir, 'stop'));
    execFileSync('mkfifo', [join(dir, 'pid')]);
    const started = Date.now();
    const result = await jobs.stopByKeyHash({ keyHash: HASH_A });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(result.ok).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('keep\n');
    rmSync(join(dir, 'stop'));
    rmSync(join(dir, 'pid'));
    writeFileSync(join(dir, 'pid'), '1\n');
    symlinkSync(join(base, 'outside'), join(dir, 'plan'));
    const repo = makeRepo('wt');
    const answer = await jobs.startSequence(
      request(HASH_B, repo, [command(HASH_B, 0, 'true'), command(HASH_B, 1, 'true')], 'd4'.repeat(32)),
    );
    expect(answer.ok).toBe(true);
    await waitFor(join(root, sequenceSupervisorRef(HASH_B), 'ended'));
  }, 40_000);

  it('does not signal through a linked supervisor directory', async () => {
    const stranger = spawn('sh', ['-c', 'sleep 61.0130', 'fleet-gate-seq', join(base, 'elsewhere')], { stdio: 'ignore' });
    children.push(stranger);
    const target = join(base, 'elsewhere');
    mkdirSync(target);
    writeFileSync(join(target, 'pid'), `${String(stranger.pid)}\n`);
    mkdirSync(root, { recursive: true });
    symlinkSync(target, join(root, sequenceSupervisorRef(HASH_A)));
    await sleep(150);
    const result = await jobs.stopByKeyHash({ keyHash: HASH_A });
    expect(result.ok).toBe(true);
    expect(alive(stranger.pid as number)).toBe(true);
    expect(existsSync(join(target, 'stop'))).toBe(false);
  }, 30_000);

  it('stops plain per-command jobs of the key hash by the same call', async () => {
    const started = await jobs.poll({
      jobRef: `${HASH_A}-c0`,
      mode: 'start',
      key: hex(),
      runId: RUN,
      timeoutMs: 120_000,
      argv: ['sh', '-c', 'sleep 61.0128'],
      maxOutputBytes: 1000,
    });
    expect(started.state).toBe('running');
    await sleep(500);
    expect(running('61.0128')).toBe(true);
    expect(await jobs.stopByKeyHash({ keyHash: HASH_A })).toEqual({ ok: true, outcome: 'stopped' });
    expect(await gone('61.0128')).toBe(true);
  }, 30_000);
});
