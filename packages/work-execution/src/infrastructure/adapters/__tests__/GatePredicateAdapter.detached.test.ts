// ASYNC-GATE: GatePredicateAdapter with detached jobs. The commit and diff
// predicates answer synchronously; a command becomes a host job that is
// started once, reported `pending` while it runs, and decided from its exit
// code afterwards. The poll and tail calls reach a real local shell.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GateReceiptReuseAdapter } from '../GateReceiptReuseAdapter.adapter.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort, LaneDiffCheckResult } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GateJobRecord,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The detached shell writes its counter asynchronously: wait for the file to hold `lines` lines, then assert. */
const expectCounterLines = async (counter: string, lines: number): Promise<void> => {
  const read = (): string[] => (existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').filter((l) => l !== '') : []);
  const deadline = Date.now() + 5000;
  while (read().length < lines && Date.now() < deadline) await sleep(25);
  expect(read()).toHaveLength(lines);
};

/** The folders of the detached jobs the current test started, and the processes it spawned itself. */
const startedJobDirs = new Set<string>();
const spawned: Array<ReturnType<typeof spawn>> = [];

const spawnFakeJob = (dir: string): ReturnType<typeof spawn> => {
  const child = spawn('sh', ['-c', 'sleep 30', 'fleet-gate-job', dir], { stdio: 'ignore', detached: true });
  spawned.push(child);
  return child;
};

/**
 * The live processes of one session. A job starts under `setsid`, so the pid it records is its
 * session id; `timeout` moves the command into its own process group but not out of the session.
 */
const sessionMembers = (session: number): number[] =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return fields[0] !== 'Z' && Number(fields[3]) === session ? [Number(name)] : [];
      } catch {
        return [];
      }
    });

const killIfAlive = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // It ended on its own.
  }
};

/** Ends every job and process this test started, and waits until none is left to write into its folders. */
const endStartedJobs = async (): Promise<void> => {
  const deadline = Date.now() + 10_000;
  const waitFor = async (done: () => boolean, what: string): Promise<void> => {
    // Past the shared deadline each later wait still gets a short one of its own.
    const until = Math.max(deadline, Date.now() + 500);
    while (!done()) {
      if (Date.now() > until) throw new Error(`${what} at cleanup`);
      await sleep(20);
    }
  };
  // One failure does not leave the rest running: every entry is ended, then the first error is thrown.
  let failure: { error: unknown } | undefined;
  const attempt = async (end: () => Promise<void>): Promise<void> => {
    try {
      await end();
    } catch (error) {
      failure ??= { error };
    }
  };
  const dirs = [...startedJobDirs];
  startedJobDirs.clear();
  for (const child of spawned.splice(0)) {
    await attempt(async () => {
      if (child.pid === undefined) return;
      killIfAlive(-child.pid);
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, `spawned process ${child.pid} still running`);
    });
  }
  for (const dir of dirs) {
    await attempt(async () => {
      const pidFile = join(dir, 'pid');
      // The start answers before the job has recorded its pid. A folder the test removed has no writer to wait for.
      await waitFor(() => !existsSync(dir) || existsSync(pidFile), `no pid recorded in ${dir}`);
      if (!existsSync(dir)) return;
      const session = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (!Number.isInteger(session) || session <= 1) throw new Error(`unreadable pid in ${dir} at cleanup`);
      await waitFor(() => {
        const members = sessionMembers(session);
        members.forEach(killIfAlive);
        return members.length === 0;
      }, `job ${dir} still running`);
    });
  }
  if (failure !== undefined) throw failure.error;
};

/** Git and probe calls are answered by a fake; the job poll, status and tail calls reach a real shell. */
class HybridExecutor implements CommandExecutorPort {
  private readonly local = new LocalExecutor();
  syncCommandRuns = 0;
  gitCalls = 0;
  statusCalls = 0;
  pollCalls = 0;
  head = HEAD;
  headQueue: string[] = [];
  statusOutput = '';
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
      this.statusCalls += 1;
      return this.local.run(argv, options);
    }
    if ((argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') || argv[0] === 'tail') {
      this.pollCalls += 1;
      const answer = await this.local.run(argv, options);
      // Argv of the poll: state root at 4, job ref at 5, mode at 6.
      if (argv[6] === 'start' && answer.stdout.startsWith('RUNNING')) startedJobDirs.add(join(argv[4]!, argv[5]!));
      return answer;
    }
    if (argv[0] === 'test' || argv[0] === 'find') return ok('');
    if (argv.includes('git')) {
      this.gitCalls += 1;
      if (argv.includes('rev-parse') && argv.includes('HEAD') && this.headQueue.length > 0) {
        return ok((this.headQueue.shift() as string) + '\n');
      }
      return ok(
        argv.includes('rev-parse')
          ? this.head + '\n'
          : argv.includes('rev-list')
            ? '2\n'
            : argv.includes('status')
              ? this.statusOutput
              : '',
      );
    }
    this.syncCommandRuns += 1;
    return ok('');
  }
}

class CleanDiff implements LaneDiffCheckPort {
  async checkLaneDiff(): Promise<LaneDiffCheckResult> {
    return { outcome: 'clean' };
  }
}

/** Remote calls of one per-job poll of a decided job: the poll verb plus its two output tail reads. */
const POLLS_PER_JOB_PASS = 3;

describe('GatePredicateAdapter detached gate jobs (ASYNC-GATE)', () => {
  let worktree: string;
  let stateRoot: string;
  let ptraceFile: string;
  let executor: HybridExecutor;
  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), 'gate-wt-'));
    stateRoot = mkdtempSync(join(tmpdir(), 'gate-state-'));
    ptraceFile = join(stateRoot, 'ptrace_scope');
    writeFileSync(ptraceFile, '1\n');
    executor = new HybridExecutor();
  });
  let drainFailed = false;
  // The hook bound outruns the drain bound, so a stuck job surfaces as the named error, not a hook timeout.
  afterEach(async () => {
    let drainError: { error: unknown } | undefined;
    try {
      await endStartedJobs();
    } catch (error) {
      drainFailed = true;
      drainError = { error };
    }
    const tolerant = drainFailed;
    drainFailed = false;
    let removalError: { error: unknown } | undefined;
    try {
      for (const dir of [worktree, stateRoot]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: tolerant ? 5 : 0 });
        } catch (error) {
          // A job that finishes late may still be writing, but only after the test already failed; a passing test never hides this.
          if (!tolerant) throw error;
        }
      }
    } catch (error) {
      removalError = { error };
    }
    // The drain error is the cause of a removal error, so it is reported first.
    const failure = drainError ?? removalError;
    if (failure !== undefined) throw failure.error;
  }, 20_000);

  const adapter = (over: { commandTimeoutMs?: number; detached?: boolean } = {}) =>
    new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
      laneDiffCheckFor: () => new CleanDiff(),
      detachedGateJobs: over.detached ?? true,
      gateSettleMs: 0,
      detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
      ...(over.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: over.commandTimeoutMs }),
    });

  const request = (
    commands: string[][],
    extra: Partial<EvaluateGatePredicatesRequest> = {},
  ): EvaluateGatePredicatesRequest => ({
    attemptId: 'attempt-1',
    worktreePath: worktree,
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
    ...extra,
  });

  const jobsOf = (result: EvaluateGatePredicatesResult): readonly GateJobRecord[] => {
    expect(result.outcome).toBe('pending');
    return result.outcome === 'pending' ? result.jobs : [];
  };

  /** Waits until each job has written its exit record, however long the host takes to run it. */
  const ended = async (jobs: readonly GateJobRecord[]): Promise<void> => {
    const deadline = Date.now() + 15_000;
    for (const job of jobs) {
      while (!existsSync(join(stateRoot, 'jobs', job.jobRef, 'exit'))) {
        if (Date.now() > deadline) throw new Error(`job ${job.jobRef} did not end`);
        await sleep(20);
      }
    }
  };

  /** A gate command that runs until the test ends it, so no answer about a running job depends on the host's speed. */
  const heldCommand = (counter?: string) => {
    const release = join(worktree, 'release');
    const count = counter === undefined ? '' : `echo x >> "${counter}"; `;
    return {
      command: ['sh', '-c', `${count}while [ ! -e "${release}" ]; do sleep 0.05; done; exit 0`],
      end: async (jobs: readonly GateJobRecord[]): Promise<void> => {
        writeFileSync(release, '');
        await ended(jobs);
      },
    };
  };

  it('a long gate command does not extend the call: pending at once, started once, then decided from its exit code', async () => {
    const counter = join(worktree, 'starts');
    const { command, end } = heldCommand(counter);
    const subject = adapter();

    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1' }));
    const jobs = jobsOf(first);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.jobRef).toMatch(/^[0-9a-f]{24}-c0$/);

    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1', knownJobs: jobs }));
    expect(jobsOf(second)).toHaveLength(1);

    await sleep(2000);
    await end(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results.map((result) => result.verdict)).toEqual(['pass', 'pass', 'pass']);
      expect(done.results[2]?.exitCode).toBe(0);
      expect(done.results[2]?.durationMs).toBeGreaterThanOrEqual(1500);
    }
    await expectCounterLines(counter, 1);
  }, 20_000);

  const jobRefFor = (jobKey: string): string => createHash('sha256').update(jobKey).digest('hex').slice(0, 24) + '-c0';

  it('a job directory that already exists without this run id gets EXISTS, which decides unknown and runs nothing (H30)', async () => {
    const ran = join(worktree, 'ran');
    const jobKey = 'run-foreign';
    mkdirSync(join(stateRoot, 'jobs', jobRefFor(jobKey)), { recursive: true });
    writeFileSync(join(stateRoot, 'jobs', jobRefFor(jobKey), 'meta'), '1 2\n');
    const result = await adapter().evaluateGatePredicates(request([['sh', '-c', `touch "${ran}"`]], { jobKey }));
    expect(result.outcome).toBe('evaluated');
    if (result.outcome === 'evaluated') {
      expect(result.results[2]).toMatchObject({ verdict: 'unknown', exitCode: null });
    }
    await sleep(300);
    expect(() => readFileSync(ran)).toThrow();
  });

  it('an unjournalled restart of the same run re-attaches its own job as pending, and its unauthenticated result is unknown (H30)', async () => {
    const counter = join(worktree, 'starts');
    const { command, end } = heldCommand(counter);
    const subject = adapter();
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    const jobs = jobsOf(first);
    // The journal record was lost: the next call carries no knownJobs.
    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    expect(second.outcome).toBe('pending');
    await end(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]).toMatchObject({ verdict: 'unknown' });
    }
    await expectCounterLines(counter, 1);
  }, 20_000);

  it('a job whose record cannot be journalled is not started; the next call from a NEW adapter journals it first and its result authenticates', async () => {
    const counter = join(worktree, 'starts');
    const { command, end } = heldCommand(counter);
    const failing = await adapter().evaluateGatePredicates(
      request([command], {
        jobKey: 'run-prejournal',
        recordJob: async () => {
          throw new Error('File lock timeout on journal.json.lock');
        },
      }),
    );
    expect(failing.outcome).toBe('pending');
    expect(failing.outcome === 'pending' ? failing.jobs : []).toHaveLength(0);
    await sleep(500);
    expect(() => readFileSync(counter)).toThrow();

    // A fresh adapter (a new process): the record is journalled before the job starts.
    const journalled: GateJobRecord[] = [];
    const second = await adapter().evaluateGatePredicates(
      request([command], {
        jobKey: 'run-prejournal',
        recordJob: async (job) => {
          journalled.push(job);
        },
      }),
    );
    expect(jobsOf(second)).toEqual(journalled);
    expect(journalled).toHaveLength(1);
    await end(journalled);
    const done = await adapter().evaluateGatePredicates(
      request([command], { jobKey: 'run-prejournal', knownJobs: journalled }),
    );
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    }
    await expectCounterLines(counter, 1);
  }, 20_000);

  it('a host name with a lone surrogate is refused before any job starts (H30)', async () => {
    const ran = join(worktree, 'ran');
    const result = await adapter().evaluateGatePredicates(
      request([['sh', '-c', `touch "${ran}"`]], {
        jobKey: 'run-surrogate',
        runner: { kind: 'opencode', remotePort: 4096, host: 'sol\uD800', agent: null, model: 'm', variant: null },
      }),
    );
    expect(result.outcome).toBe('unavailable');
    await sleep(300);
    expect(() => readFileSync(ran)).toThrow();
  });

  it('a failing job exit code is the same fail verdict a synchronous run gives', async () => {
    const subject = adapter();
    const command = ['sh', '-c', 'echo boom >&2; exit 2'];
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-2' }));
    const jobs = first.outcome === 'pending' ? first.jobs : [];
    await ended(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-2', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]).toMatchObject({ verdict: 'fail', exitCode: 2 });
    }
  }, 20_000);

  it('the deadline stops a hung gate: the call after it decides unknown with the timeout', async () => {
    const subject = adapter({ commandTimeoutMs: 1000 });
    const command = ['sh', '-c', 'sleep 60'];
    const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-3' })));
    await sleep(2300);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-3', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]?.verdict).toBe('unknown');
      expect(done.results[2]?.exitCode).toBeNull();
    }
  }, 20_000);

  it('a journalled job whose record is gone is never re-run: unknown', async () => {
    const subject = adapter();
    const command = ['sh', '-c', `touch "${join(worktree, 'ran')}"`];
    const lost: GateJobRecord = {
      jobRef: 'c'.repeat(24) + '-c0',
      host: 'sol',
      startedAtIso: new Date().toISOString(),
      deadlineIso: new Date(Date.now() + 60_000).toISOString(),
      key: 'f'.repeat(64),
    };
    // The key hashes to a different job ref, so give the adapter the ref its own key produces.
    const probe = await subject.evaluateGatePredicates(request([['sh', '-c', 'sleep 1']], { jobKey: 'run-4' }));
    const real = jobsOf(probe)[0] as GateJobRecord;
    await ended([real]);
    expect(lost.jobRef).not.toBe(real.jobRef);
    const key = 'run-5';
    const first = jobsOf(await subject.evaluateGatePredicates(request([['sh', '-c', 'sleep 1']], { jobKey: key })));
    await ended(first);
    // Remove the job record from the host, then ask again with the journalled record.
    rmSync(join(stateRoot, 'jobs', first[0]!.jobRef), { recursive: true, force: true });
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: key, knownJobs: first }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]?.verdict).toBe('unknown');
    }
  }, 20_000);

  it('a failed first poll is pending, never a result; the next call finds the job (start was idempotent) or reports it lost', async () => {
    const real = new HybridExecutor();
    let failNext = true;
    executor = Object.assign(real, {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        const out = await HybridExecutor.prototype.run.call(real, argv, options);
        if (failNext && argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
          failNext = false;
          // The remote start ran; only its answer is lost.
          return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: timeout' };
        }
        return out;
      },
    });
    const counter = join(worktree, 'starts');
    const command = ['sh', '-c', `echo x >> "${counter}"; sleep 1; exit 0`];
    const subject = adapter();
    const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-8' })));
    expect(jobs).toHaveLength(1);
    await ended(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-8', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    await expectCounterLines(counter, 1);
  }, 20_000);

  it('a failed first poll where nothing started reads as lost (unknown), never as a pass', async () => {
    const real = new HybridExecutor();
    executor = Object.assign(real, {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll' && argv[6] === 'start') {
          return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: refused' };
        }
        return HybridExecutor.prototype.run.call(real, argv, options);
      },
    });
    const subject = adapter();
    const command = ['sh', '-c', 'exit 0'];
    const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-9' })));
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-9', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]?.verdict).toBe('unknown');
    }
  }, 20_000);

  it('a transient commit failure while a journalled job still runs is pending, not a verdict', async () => {
    const real = new HybridExecutor();
    let failGit = false;
    executor = Object.assign(real, {
      run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        if (failGit && argv.includes('git')) {
          return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' };
        }
        return HybridExecutor.prototype.run.call(real, argv, options);
      },
    });
    const subject = adapter();
    const { command, end } = heldCommand();
    const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-10' })));
    failGit = true;
    const during = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-10', knownJobs: jobs }));
    expect(during.outcome).toBe('pending');
    failGit = false;
    await end(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-10', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
  }, 20_000);

  it('without a jobKey, or with the option off, the command runs synchronously exactly as before', async () => {
    const command = ['sh', '-c', 'exit 0'];
    const plain = await adapter().evaluateGatePredicates(request([command]));
    expect(plain.outcome).toBe('evaluated');
    const off = await adapter({ detached: false }).evaluateGatePredicates(request([command], { jobKey: 'run-6' }));
    expect(off.outcome).toBe('evaluated');
    expect(executor.syncCommandRuns).toBe(2);
  });

  it('runs a sequence one job at a time: the second command starts only after the first ended', async () => {
    const subject = adapter();
    const { command, end } = heldCommand();
    const commands = [command, ['sh', '-c', 'exit 0']];
    let known: readonly GateJobRecord[] = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-7' })));
    expect(known).toHaveLength(1);
    await end(known);
    const next = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-7', knownJobs: known }));
    // The first command ended; the second started in the same call and may already be done.
    if (next.outcome === 'pending') {
      known = [...known, ...next.jobs.filter((job) => !known.some((k) => k.jobRef === job.jobRef))];
      await ended(known);
      const last = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-7', knownJobs: known }));
      expect(last.outcome).toBe('evaluated');
    } else {
      expect(next.outcome).toBe('evaluated');
    }
  }, 20_000);
  it('H51: a pass that finds every command job journalled and running polls them and re-runs neither the commit nor the diff predicate', async () => {
    let diffCalls = 0;
    const counting: LaneDiffCheckPort = {
      async checkLaneDiff(): Promise<LaneDiffCheckResult> {
        diffCalls += 1;
        return { outcome: 'clean' };
      },
    };
    const subject = new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
      laneDiffCheckFor: () => counting,
      detachedGateJobs: true,
      gateSettleMs: 0,
      detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
    });
    const { command, end } = heldCommand();
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51' }));
    const jobs = jobsOf(first);
    expect(diffCalls).toBe(1);
    const gitCallsBefore = executor.gitCalls;

    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51', knownJobs: jobs }));
    expect(jobsOf(second)).toHaveLength(1);
    expect(diffCalls).toBe(1);
    expect(executor.gitCalls).toBe(gitCallsBefore);

    await end(jobs);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    expect(diffCalls).toBe(2);
  }, 20_000);

  describe('H52: sequential set, reused predicates', () => {
    const sequentialSubject = (counting: LaneDiffCheckPort) =>
      new GatePredicateAdapter({
        executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
        laneDiffCheckFor: () => counting,
        detachedGateJobs: true,
        gateSettleMs: 0,
        maxConcurrentPredicates: 1,
        detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
      });
    const counter = () => {
      const state = { calls: 0 };
      const port: LaneDiffCheckPort = {
        async checkLaneDiff(): Promise<LaneDiffCheckResult> {
          state.calls += 1;
          return { outcome: 'clean' };
        },
      };
      return { state, port };
    };
    const heldThenShort = () => {
      const { command, end } = heldCommand();
      return { commands: [command, ['sh', '-c', 'exit 0']], end };
    };

    it('a poll with the first job running and the second unstarted answers pending without commit or diff work', async () => {
      const { state, port } = counter();
      const { commands } = heldThenShort();
      const subject = sequentialSubject(port);
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52a' })));
      expect(state.calls).toBe(1);
      const before = executor.gitCalls;
      const second = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52a', knownJobs: jobs }));
      expect(jobsOf(second)).toHaveLength(1);
      expect(state.calls).toBe(1);
      expect(executor.gitCalls).toBe(before);
    }, 20_000);

    it('a cache hit between jobs skips the diff walk and re-reads HEAD once; the deciding call always re-checks', async () => {
      const { state, port } = counter();
      const { commands, end } = heldThenShort();
      const subject = sequentialSubject(port);
      const known = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b' })));
      await end(known);
      const before = executor.gitCalls;
      const next = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b', knownJobs: known }));
      expect(state.calls).toBe(1);
      expect(executor.gitCalls - before).toBe(1);
      const all = next.outcome === 'pending' ? [...known, ...next.jobs] : known;
      await ended(all);
      const last = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b', knownJobs: all }));
      expect(last.outcome).toBe('evaluated');
      expect(state.calls).toBe(2);
    }, 30_000);

    it('HEAD moved mid-gate: the cache misses, a fresh check runs and no pass is produced', async () => {
      const { state, port } = counter();
      const { commands, end } = heldThenShort();
      const subject = sequentialSubject(port);
      const known = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52c' })));
      await end(known);
      executor.head = 'c'.repeat(40);
      const next = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52c', knownJobs: known }));
      expect(state.calls).toBe(1);
      expect(next.outcome).toBe('evaluated');
      expect(next.outcome === 'evaluated' && next.results[0]?.verdict).toBe('fail');
      expect(next.outcome === 'evaluated' && next.results.every((result) => result.verdict === 'pass')).toBe(false);
      expect(state.calls).toBe(1);
      const last = next;
      expect(last.outcome).toBe('evaluated');
      expect(last.outcome === 'evaluated' && last.results[0]?.verdict).toBe('fail');
    }, 20_000);

    it('an unjournalled same-run job read as done decides with a fresh diff check, never the cached one', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const one = [['sh', '-c', 'exit 0']];
      const first = await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52d' }));
      expect(state.calls).toBe(1);
      if (first.outcome === 'pending') {
        await ended(first.jobs);
      }
      const again = await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52d' }));
      if (again.outcome === 'evaluated') {
        expect(state.calls).toBe(2);
      }
    }, 20_000);

    it('a different gate run never reuses another run\'s cached pass', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const one = [['sh', '-c', 'exit 0']];
      const settle = async (jobKey: string): Promise<void> => {
        // Drive the run to a decision so no detached job is still writing into the state directory at cleanup.
        let known: readonly GateJobRecord[] = [];
        const deadline = Date.now() + 20_000;
        for (;;) {
          const result = await subject.evaluateGatePredicates(request(one, { jobKey, knownJobs: known }));
          if (result.outcome !== 'pending') return;
          if (Date.now() > deadline) {
            drainFailed = true;
            throw new Error(`gate run ${jobKey} was not decided within the 20 s drain bound`);
          }
          known = [...known, ...result.jobs.filter((job) => !known.some((k) => k.jobRef === job.jobRef))];
          await sleep(50);
        }
      };
      await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52e' }));
      expect(state.calls).toBe(1);
      await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52f' }));
      expect(state.calls).toBe(2);
      await settle('run-h52e');
      await settle('run-h52f');
    }, 30_000);

    describe('a receipt hit decides without a stale cached diff', () => {
      const receiptSubject = (port: LaneDiffCheckPort) => {
        const inner = new GateReceiptReuseAdapter();
        return new GatePredicateAdapter({
          executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
          laneDiffCheckFor: () => port,
          detachedGateJobs: true,
          gateSettleMs: 0,
          maxConcurrentPredicates: 1,
          detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
          receiptReuse: {
            port: {
              findGateReceipt: async (key) =>
                JSON.stringify(key).includes('RECEIPTHIT')
                  ? { outcome: 'hit', verdict: 'pass', receiptRef: 'r1' }
                  : inner.findGateReceipt(key),
              recordGateReceipt: (request) => inner.recordGateReceipt(request),
            },
            toolchainVersions: async () => ({ node: '22.23.3', yarn: '4.12.0', hexagen: '1.2.3', turbo: '2.11.7' }),
            declaredEnvironmentDigest: async () => 'e'.repeat(64),
          },
        });
      };
      const two = [['sh', '-c', 'exit 0'], ['sh', '-c', 'exit 0 # RECEIPTHIT']];
      const warm = async (jobKey: string) => {
        const { state, port } = counter();
        const subject = receiptSubject(port);
        const first = await subject.evaluateGatePredicates(request(two, { jobKey }));
        expect(state.calls).toBe(1);
        const known = first.outcome === 'pending' ? first.jobs : [];
        await ended(known);
        return { state, subject, known };
      };

      it('the evaluated call runs commit and diff fresh before a pass', async () => {
        const { state, subject, known } = await warm('run-h52r1');
        const done = await subject.evaluateGatePredicates(request(two, { jobKey: 'run-h52r1', knownJobs: known }));
        expect(done.outcome).toBe('evaluated');
        expect(state.calls).toBe(2);
        expect(done.outcome === 'evaluated' && done.results.every((result) => result.verdict === 'pass')).toBe(true);
      });

      it('a dirty tree at that moment yields no pass', async () => {
        const { state, subject, known } = await warm('run-h52r2');
        executor.statusOutput = ' M file\n';
        const done = await subject.evaluateGatePredicates(request(two, { jobKey: 'run-h52r2', knownJobs: known }));
        expect(done.outcome).toBe('evaluated');
        expect(done.outcome === 'evaluated' && done.results[0]?.verdict).toBe('fail');
        expect(done.outcome === 'evaluated' && done.results.every((result) => result.verdict === 'pass')).toBe(false);
        expect(state.calls).toBe(1);
      });

      it('a HEAD that moved after the cache check yields no pass', async () => {
        const { subject, known } = await warm('run-h52r3');
        executor.headQueue = [HEAD, 'c'.repeat(40)];
        const done = await subject.evaluateGatePredicates(request(two, { jobKey: 'run-h52r3', knownJobs: known }));
        expect(done.outcome).toBe('evaluated');
        expect(done.outcome === 'evaluated' && done.results[0]?.verdict).toBe('fail');
        expect(done.outcome === 'evaluated' && done.results.every((result) => result.verdict === 'pass')).toBe(false);
      });
    });
  });

  describe('static commands before tests', () => {
    const STATIC = ['node', 'scripts/check-turbo-env.mjs'];
    const fixture = (exitCode: number) => {
      const marker = join(worktree, 'test-ran');
      const release = join(worktree, 'static-release');
      const end = async (jobs: readonly GateJobRecord[]): Promise<void> => {
        writeFileSync(release, '');
        await ended(jobs);
      };
      mkdirSync(join(worktree, 'scripts'), { recursive: true });
      writeFileSync(join(worktree, 'scripts', 'check-turbo-env.mjs'), `import { existsSync } from 'node:fs';\nwhile (!existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 50));\nprocess.exit(${exitCode});\n`);
      const slot = join(stateRoot, 'gate-slot');
      writeFileSync(slot, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
      const state = { diffCalls: 0 };
      const subject = new GatePredicateAdapter({
        executorForRecordedHost: () => ({
          ok: true,
          executor,
          hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096, gateSlot: { path: slot, slots: 4 } } },
        }),
        laneDiffCheckFor: () => ({
          async checkLaneDiff(): Promise<LaneDiffCheckResult> {
            state.diffCalls += 1;
            return { outcome: 'clean' };
          },
        }),
        detachedGateJobs: true,
        gateSettleMs: 0,
        detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
      });
      return { subject, state, marker, end, commands: [['sh', '-c', `touch "${marker}"`], STATIC] };
    };

    it('a static job still running answers pending with the tests unstarted, and never a final skipped', async () => {
      const { subject, state, marker, end, commands } = fixture(0);
      const jobKey = 'run-static-pass';
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey })));
      expect(jobs.map((job) => job.jobRef.slice(-3))).toEqual(['-c1']);
      const gitCalls = executor.gitCalls;
      const during = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey, knownJobs: jobs })));
      expect(during).toHaveLength(1);
      // The started static phase is polled alone: no commit or diff work again.
      expect(state.diffCalls).toBe(1);
      expect(executor.gitCalls).toBe(gitCalls);
      expect(existsSync(marker)).toBe(false);

      await end(jobs);
      let known = jobs;
      let result = await subject.evaluateGatePredicates(request(commands, { jobKey, knownJobs: known }));
      for (let pass = 0; pass < 60 && result.outcome === 'pending'; pass += 1) {
        known = [...known, ...result.jobs.filter((job) => known.every((entry) => entry.jobRef !== job.jobRef))];
        await sleep(200);
        result = await subject.evaluateGatePredicates(request(commands, { jobKey, knownJobs: known }));
      }
      expect(result.outcome === 'evaluated' && result.results.map((entry) => entry.verdict)).toEqual(['pass', 'pass', 'pass', 'pass']);
      expect(existsSync(marker)).toBe(true);
    }, 30_000);

    it('a static job that ends failing decides the gate with the tests skipped and never started', async () => {
      const { subject, marker, end, commands } = fixture(1);
      const jobKey = 'run-static-fail';
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey })));
      await end(jobs);
      const done = await subject.evaluateGatePredicates(request(commands, { jobKey, knownJobs: jobs }));
      expect(done.outcome === 'evaluated' && done.results.map((entry) => entry.verdict)).toEqual(['pass', 'pass', 'skipped', 'fail']);
      expect(existsSync(marker)).toBe(false);
    }, 20_000);

    it('a test job already journalled is still polled while a static command is undecided', async () => {
      const { subject, end, commands } = fixture(0);
      const jobKey = 'run-static-known-test';
      const record = (role: string): GateJobRecord => ({
        jobRef: `${gateJobKeyHash(jobKey)}-${role}`,
        host: 'local',
        startedAtIso: new Date().toISOString(),
        deadlineIso: new Date(Date.now() + 300_000).toISOString(),
        key: 'a'.repeat(64),
      });
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey })));
      const test = record('c0');
      const dir = join(stateRoot, 'jobs', test.jobRef);
      mkdirSync(dir, { recursive: true });
      const child = spawnFakeJob(dir);
      writeFileSync(join(dir, 'meta'), `${Math.floor(Date.now() / 1000)} ${Math.floor(Date.now() / 1000) + 300} run\n`);
      writeFileSync(join(dir, 'pid'), `${child.pid}\n`);
      await end(jobs);
      // The static job is gone from the host, so its result is unknown while the test job is still running.
      rmSync(join(stateRoot, 'jobs', jobs[0]?.jobRef ?? 'missing'), { recursive: true, force: true });
      const next = await subject.evaluateGatePredicates(request([...commands, STATIC], { jobKey, knownJobs: [...jobs, test] }));
      expect(jobsOf(next).map((job) => job.jobRef)).toContain(test.jobRef);
    }, 20_000);
  });

  describe('batched detached-job status reads (one readStatuses per pass)', () => {
    const jobsDir = (): string => join(stateRoot, 'jobs');

    /** A finished job directory whose exit record authenticates against `key`, or forges it. */
    const finishedRecord = (
      keyHash: string,
      role: string,
      key: string,
      forge = false,
    ): GateJobRecord => {
      const ref = `${keyHash}-${role}`;
      const dir = join(jobsDir(), ref);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta'), '100 2000 run\n');
      const mac = forge ? 'b'.repeat(64) : createHmac('sha256', key).update(`${ref}|0|200`).digest('hex');
      // The wrapper creates both output files before the command starts.
      for (const name of ['stdout', 'stderr']) writeFileSync(join(dir, name), '');
      writeFileSync(join(dir, 'exit'), `0 200 ${mac}\n`);
      return {
        jobRef: ref,
        host: 'local',
        startedAtIso: new Date(Date.now() - 1000).toISOString(),
        deadlineIso: new Date(Date.now() + 60_000).toISOString(),
        key,
      };
    };

    /** A running job directory held by a real process whose cmdline carries the job directory. */
    const runningRecord = (keyHash: string, role: string): { record: GateJobRecord; child: ReturnType<typeof spawn> } => {
      const ref = `${keyHash}-${role}`;
      const dir = join(jobsDir(), ref);
      mkdirSync(dir, { recursive: true });
      const start = Math.floor(Date.now() / 1000) - 5;
      const deadline = Math.floor(Date.now() / 1000) + 300;
      writeFileSync(join(dir, 'meta'), `${start} ${deadline} run\n`);
      const child = spawnFakeJob(dir);
      writeFileSync(join(dir, 'pid'), `${child.pid}\n`);
      return {
        record: {
          jobRef: ref,
          host: 'local',
          startedAtIso: new Date(start * 1000).toISOString(),
          deadlineIso: new Date(deadline * 1000).toISOString(),
          key: randomBytes(32).toString('hex'),
        },
        child,
      };
    };

    const statusAnswer = (stdout: string) => async (argv: readonly string[], options?: CommandRunOptions) => {
      if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
        return { exitCode: 0, signal: null, stdout, stderr: '' };
      }
      return HybridExecutor.prototype.run.call(executor, argv, options);
    };

    it('ten decided jobs and one running job cost one batched call and no per-job poll, and answer pending', async () => {
      const hash = gateJobKeyHash('run-batch11');
      const known: GateJobRecord[] = [];
      for (let i = 0; i < 10; i += 1) {
        known.push(finishedRecord(hash, 'c' + String(i), randomBytes(32).toString('hex')));
      }
      const running = runningRecord(hash, 'c10');
      known.push(running.record);
      const done = await adapter().evaluateGatePredicates(
        request(Array.from({ length: 11 }, () => ['sh', '-c', 'exit 0']), { jobKey: 'run-batch11', knownJobs: known }),
      );
      expect(done.outcome).toBe('pending');
      // Exactly one batched read for the whole pass; a batch-FINISHED job is not polled in the hold and
      // the batch-detected running job is never polled, so no per-job poll runs at all.
      expect(executor.statusCalls).toBe(1);
      expect(executor.pollCalls).toBe(0);
    }, 20_000);

    const elevenJobs = (jobKey: string): GateJobRecord[] => {
      const hash = gateJobKeyHash(jobKey);
      const known: GateJobRecord[] = [];
      for (let i = 0; i < 10; i += 1) {
        known.push(finishedRecord(hash, 'c' + String(i), randomBytes(32).toString('hex')));
      }
      known.push(runningRecord(hash, 'c10').record);
      return known;
    };

    it('N finished jobs plus one running job cost exactly one remote call per pass over two passes', async () => {
      const known = elevenJobs('run-twopass');
      const subject = adapter();
      const commands = Array.from({ length: 11 }, () => ['sh', '-c', 'exit 0']);
      for (let pass = 1; pass <= 2; pass += 1) {
        const done = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-twopass', knownJobs: known }));
        expect(done.outcome).toBe('pending');
        expect(executor.statusCalls).toBe(pass);
        expect(executor.pollCalls).toBe(0);
        expect(executor.gitCalls).toBe(0);
        expect(executor.syncCommandRuns).toBe(0);
      }
    }, 20_000);

    it('a finished job that disappears is reported exactly as a fresh adapter reports it', async () => {
      const hash = gateJobKeyHash('run-vanish');
      const record = finishedRecord(hash, 'c0', randomBytes(32).toString('hex'));
      const command = [['sh', '-c', 'exit 0']];
      const subject = adapter();
      const first = await subject.evaluateGatePredicates(request(command, { jobKey: 'run-vanish', knownJobs: [record] }));
      expect(first.outcome).toBe('evaluated');
      rmSync(join(jobsDir(), record.jobRef), { recursive: true, force: true });
      const pollsBefore = executor.pollCalls;
      const second = await subject.evaluateGatePredicates(request(command, { jobKey: 'run-vanish', knownJobs: [record] }));
      expect(executor.pollCalls - pollsBefore).toBe(1);
      const fresh = await adapter().evaluateGatePredicates(request(command, { jobKey: 'run-vanish', knownJobs: [record] }));
      expect(second.outcome).toBe('evaluated');
      if (second.outcome === 'evaluated') {
        expect(second.results[2]).toMatchObject({ verdict: 'unknown', exitCode: null });
      }
      expect(second).toMatchObject({ outcome: fresh.outcome });
      if (second.outcome === 'evaluated' && fresh.outcome === 'evaluated') {
        expect(second.results.map((r) => [r.verdict, r.exitCode])).toEqual(fresh.results.map((r) => [r.verdict, r.exitCode]));
      }
    }, 20_000);

    it('a job polled in the hold is not polled again in the same pass', async () => {
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter({ commandTimeoutMs: 1000 });
      const command = ['sh', '-c', 'sleep 60'];
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-poll-once' })));
      const ref = jobs[0]!.jobRef;
      await sleep(2300);
      executor = Object.assign(real, { run: statusAnswer(`J ${ref} RUNNING 100 100\nEND 1\n`) });
      const pollsBefore = real.pollCalls;
      const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-poll-once', knownJobs: jobs }));
      expect(done.outcome).toBe('evaluated');
      if (done.outcome === 'evaluated') {
        expect(done.results[2]).toMatchObject({ verdict: 'unknown', exitCode: null });
      }
      // One per-job poll for the pass (the poll plus its tail reads), not two.
      expect(real.pollCalls - pollsBefore).toBe(POLLS_PER_JOB_PASS);
    }, 20_000);

    it('a failed batch polls every known job once per pass', async () => {
      const hash = gateJobKeyHash('run-failbatch');
      const known = [
        finishedRecord(hash, 'c0', randomBytes(32).toString('hex')),
        finishedRecord(hash, 'c1', randomBytes(32).toString('hex')),
      ];
      const real = new HybridExecutor();
      executor = real;
      executor = Object.assign(new HybridExecutor(), {
        run: statusAnswerRef(real, { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' }),
      });
      const subject = adapter();
      const commands = [['sh', '-c', 'exit 0'], ['sh', '-c', 'exit 0']];
      await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-failbatch', knownJobs: known }));
      expect(real.pollCalls).toBe(6);
      await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-failbatch', knownJobs: known }));
      expect(real.pollCalls).toBe(12);
    }, 20_000);

    it('an unreachable per-job poll is read again on the next pass', async () => {
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter();
      const command = ['sh', '-c', 'sleep 1; exit 0'];
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-unreach' })));
      const ref = jobs[0]!.jobRef;
      let failedPolls = 0;
      executor = Object.assign(real, {
        run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
            return { exitCode: 0, signal: null, stdout: `J ${ref} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\nEND 1\n`, stderr: '' };
          }
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
            failedPolls += 1;
            return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' };
          }
          return HybridExecutor.prototype.run.call(real, argv, options);
        },
      });
      const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-unreach', knownJobs: jobs }));
      expect(first.outcome).toBe('pending');
      const afterFirst = failedPolls;
      expect(afterFirst).toBe(1);
      const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-unreach', knownJobs: jobs }));
      expect(second.outcome).toBe('pending');
      expect(failedPolls - afterFirst).toBe(1);
      await sleep(1500);
    }, 20_000);

    it('a known job whose batch status is FINISHED and whose per-job poll is unreachable is polled exactly once in the pass', async () => {
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter();
      const commands = [['sh', '-c', 'sleep 1; exit 0']];
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-once-unreach' })));
      expect(jobs).toHaveLength(1);
      real.head = 'f'.repeat(40);
      let failedPolls = 0;
      executor = Object.assign(real, {
        run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
            const lines = jobs.map((job) => `J ${job.jobRef} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\n`).join('');
            return { exitCode: 0, signal: null, stdout: `${lines}END ${jobs.length}\n`, stderr: '' };
          }
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
            failedPolls += 1;
            return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' };
          }
          return HybridExecutor.prototype.run.call(real, argv, options);
        },
      });
      const result = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-once-unreach', knownJobs: jobs }));
      expect(result.outcome).toBe('pending');
      expect(failedPolls).toBe(1);
      await sleep(1500);
    }, 20_000);

    it('a batch FINISHED job on a sequential gate with a still-running job answers pending', async () => {
      const hash = gateJobKeyHash('run-seqfin');
      const finished = finishedRecord(hash, 'c0', randomBytes(32).toString('hex'));
      const running = runningRecord(hash, 'c1');
      const result = await adapter().evaluateGatePredicates(
        request([['sh', '-c', 'exit 0'], ['sh', '-c', 'exit 0']], { jobKey: 'run-seqfin', knownJobs: [finished, running.record] }),
      );
      expect(result.outcome).toBe('pending');
      expect(result.outcome === 'pending' && result.jobs.map((job) => job.jobRef)).toEqual([running.record.jobRef]);
    }, 20_000);

    it('the second hold still polls a FINISHED job, so an ssh drop after commit/diff failure keeps the gate pending', async () => {
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter();
      const command = ['sh', '-c', 'sleep 1; exit 0'];
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-secondhold' })));
      const ref = jobs[0]!.jobRef;
      real.head = 'f'.repeat(40);
      let droppedPolls = 0;
      executor = Object.assign(real, {
        run: async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
            return { exitCode: 0, signal: null, stdout: `J ${ref} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\nEND 1\n`, stderr: '' };
          }
          if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
            droppedPolls += 1;
            return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' };
          }
          return HybridExecutor.prototype.run.call(real, argv, options);
        },
      });
      const result = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-secondhold', knownJobs: jobs }));
      expect(result.outcome).toBe('pending');
      expect(droppedPolls).toBe(1);
      await sleep(1500);
    }, 20_000);

    it('a malformed, truncated, overflow-sentinel or failed batch never yields a pass and starts no job', async () => {
      const counter = join(worktree, 'starts-badbatch');
      const { command } = heldCommand(counter);
      const real = new HybridExecutor();
      executor = real;
      const jobs = jobsOf(await adapter().evaluateGatePredicates(request([command], { jobKey: 'run-badbatch' })));
      expect(jobs).toHaveLength(1);
      const ref = jobs[0]!.jobRef;
      const variants: CommandRunResult[] = [
        { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' },
        { exitCode: 0, signal: null, stdout: `J ${ref} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\n`, stderr: '' },
        { exitCode: 0, signal: null, stdout: `J ${ref} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\nEND 5\n`, stderr: '' },
        { exitCode: 0, signal: null, stdout: `J ${ref} BOGUS 1 2\nEND 1\n`, stderr: '' },
        { exitCode: 0, signal: null, stdout: 'J 0 0 0 0\n', stderr: '' },
      ];
      for (const bad of variants) {
        executor = Object.assign(new HybridExecutor(), { run: statusAnswerRef(real, bad) });
        const during = await adapter().evaluateGatePredicates(request([command], { jobKey: 'run-badbatch', knownJobs: jobs }));
        expect(during.outcome).not.toBe('evaluated');
        expect(during.outcome).toBe('pending');
        await expectCounterLines(counter, 1);
      }
    }, 20_000);

    const statusAnswerRef = (real: HybridExecutor, bad: CommandRunResult) =>
      async (argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> => {
        if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') return bad;
        return HybridExecutor.prototype.run.call(real, argv, options);
      };

    it('a job missing from an otherwise valid batch falls through to the per-job poll', async () => {
      const counter = join(worktree, 'starts-missing');
      const { command } = heldCommand(counter);
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter();
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-missing' })));
      executor = Object.assign(real, { run: statusAnswer('END 0\n') });
      const pollsBefore = real.pollCalls;
      const during = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-missing', knownJobs: jobs }));
      expect(during.outcome).toBe('pending');
      expect(real.pollCalls - pollsBefore).toBe(1);
      await expectCounterLines(counter, 1);
    }, 20_000);

    it('a batch claiming FINISHED exit 0 with a forged MAC decides unknown via the per-job poll while a sibling decides normally', async () => {
      const hash = gateJobKeyHash('run-forged');
      const forged = finishedRecord(hash, 'c1', randomBytes(32).toString('hex'), true);
      const honest = finishedRecord(hash, 'c0', randomBytes(32).toString('hex'));
      const done = await adapter().evaluateGatePredicates(
        request([['sh', '-c', 'exit 0'], ['sh', '-c', 'exit 0']], { jobKey: 'run-forged', knownJobs: [forged, honest] }),
      );
      expect(done.outcome).toBe('evaluated');
      if (done.outcome === 'evaluated') {
        expect(done.results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
        expect(done.results[3]).toMatchObject({ verdict: 'unknown', exitCode: null });
      }
      expect(executor.statusCalls).toBe(1);
    }, 20_000);

    it('a batch claiming FINISHED while the per-job poll finds the job still running stays pending', async () => {
      const counter = join(worktree, 'starts-claim');
      const { command, end } = heldCommand(counter);
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter();
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-claim' })));
      const ref = jobs[0]!.jobRef;
      executor = Object.assign(real, {
        run: statusAnswer(`J ${ref} FINISHED 100 2000 0 200 ${'a'.repeat(64)}\nEND 1\n`),
      });
      const during = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-claim', knownJobs: jobs }));
      expect(during.outcome).toBe('pending');
      await expectCounterLines(counter, 1);
      await end(jobs);
      const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-claim', knownJobs: jobs }));
      expect(done.outcome).toBe('evaluated');
      if (done.outcome === 'evaluated') {
        expect(done.results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
      }
      await expectCounterLines(counter, 1);
    }, 20_000);

    it('a batch-detected RUNNING job past its deadline falls through to the per-job poll, which marks the timeout', async () => {
      const real = new HybridExecutor();
      executor = real;
      const subject = adapter({ commandTimeoutMs: 1000 });
      const command = ['sh', '-c', 'sleep 60'];
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-pastdeadline' })));
      const ref = jobs[0]!.jobRef;
      await sleep(2300);
      executor = Object.assign(real, { run: statusAnswer(`J ${ref} RUNNING 100 100\nEND 1\n`) });
      const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-pastdeadline', knownJobs: jobs }));
      expect(done.outcome).toBe('evaluated');
      if (done.outcome === 'evaluated') {
        expect(done.results[2]).toMatchObject({ verdict: 'unknown', exitCode: null });
      }
      expect(existsSync(join(stateRoot, 'jobs', ref, 'timed-out'))).toBe(true);
    }, 20_000);

    it('batch-detected running jobs reserve capacity so concurrent unstarted commands queue', async () => {
      const hash = gateJobKeyHash('run-capacity');
      const one = runningRecord(hash, 'c0');
      const two = runningRecord(hash, 'c1');
      const subject = new GatePredicateAdapter({
        executorForRecordedHost: () => ({
          ok: true,
          executor,
          hostSpec: {
            transport: 'local',
            runner: { kind: 'opencode', port: 4096, gateSlot: { path: '/nonexistent/gate-slot', slots: 2 } },
          },
        }),
        laneDiffCheckFor: () => new CleanDiff(),
        detachedGateJobs: true,
        gateSettleMs: 0,
        detachedGateJobOptions: { root: jobsDir(), ptraceScopeFile: ptraceFile },
      });
      const result = await subject.evaluateGatePredicates(
        request(Array.from({ length: 4 }, () => ['sh', '-c', 'exit 0']), { jobKey: 'run-capacity', knownJobs: [one.record, two.record] }),
      );
      expect(result.outcome).toBe('pending');
      // The two batch-detected RUNNING jobs hold the two slots; the other two commands never start.
      expect(existsSync(join(jobsDir(), `${hash}-c2`))).toBe(false);
      expect(existsSync(join(jobsDir(), `${hash}-c3`))).toBe(false);
      expect(executor.statusCalls).toBe(1);
      expect(executor.pollCalls).toBe(0);
    }, 20_000);

    it('batches status reads when optional recordJob and receiptReuse are omitted', async () => {
      const counter = join(worktree, 'starts-opt');
      const { command } = heldCommand(counter);
      const subject = adapter();
      const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-opt' })));
      expect(executor.statusCalls).toBe(0);
      const during = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-opt', knownJobs: jobs }));
      expect(during.outcome).toBe('pending');
      expect(executor.statusCalls).toBe(1);
      await expectCounterLines(counter, 1);
    }, 20_000);
  });
});
