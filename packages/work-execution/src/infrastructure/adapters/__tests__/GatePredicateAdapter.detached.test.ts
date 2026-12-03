// ASYNC-GATE: GatePredicateAdapter with detached jobs. The commit and diff
// predicates answer synchronously; a command becomes a host job that is
// started once, reported `pending` while it runs, and decided from its exit
// code afterwards. The poll and tail calls reach a real local shell.

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

/** Git and probe calls are answered by a fake; the job poll and tail calls reach a real shell. */
class HybridExecutor implements CommandExecutorPort {
  private readonly local = new LocalExecutor();
  syncCommandRuns = 0;
  gitCalls = 0;
  head = HEAD;
  headQueue: string[] = [];
  statusOutput = '';
  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    if ((argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') || argv[0] === 'tail') {
      return this.local.run(argv, options);
    }
    if (argv[0] === 'test') return ok('');
    if (argv[0] === 'git') {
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
  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
  });

  const adapter = (over: { commandTimeoutMs?: number; detached?: boolean } = {}) =>
    new GatePredicateAdapter({
      executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
      laneDiffCheckFor: () => new CleanDiff(),
      detachedGateJobs: over.detached ?? true,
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

  it('a long gate command does not extend the call: pending at once, started once, then decided from its exit code', async () => {
    const counter = join(worktree, 'starts');
    const command = ['sh', '-c', `echo x >> "${counter}"; sleep 2; exit 0`];
    const subject = adapter();

    const t0 = Date.now();
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1' }));
    expect(Date.now() - t0).toBeLessThan(1800);
    const jobs = jobsOf(first);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.jobRef).toMatch(/^[0-9a-f]{24}-c0$/);

    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1', knownJobs: jobs }));
    expect(jobsOf(second)).toHaveLength(1);

    await sleep(2500);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-1', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results.map((result) => result.verdict)).toEqual(['pass', 'pass', 'pass']);
      expect(done.results[2]?.exitCode).toBe(0);
      expect(done.results[2]?.durationMs).toBeGreaterThanOrEqual(1500);
    }
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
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
    const command = ['sh', '-c', `echo x >> "${counter}"; sleep 1; exit 0`];
    const subject = adapter();
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    expect(first.outcome).toBe('pending');
    // The journal record was lost: the next call carries no knownJobs.
    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    expect(second.outcome).toBe('pending');
    await sleep(1800);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-restart' }));
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]).toMatchObject({ verdict: 'unknown' });
    }
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 20_000);

  it('a job whose record cannot be journalled is not started; the next call from a NEW adapter journals it first and its result authenticates', async () => {
    const counter = join(worktree, 'starts');
    const command = ['sh', '-c', `echo x >> "${counter}"; sleep 1; exit 0`];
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
    await sleep(1800);
    const done = await adapter().evaluateGatePredicates(
      request([command], { jobKey: 'run-prejournal', knownJobs: journalled }),
    );
    expect(done.outcome).toBe('evaluated');
    if (done.outcome === 'evaluated') {
      expect(done.results[2]).toMatchObject({ verdict: 'pass', exitCode: 0 });
    }
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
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
    await sleep(800);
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
    await sleep(1500);
    expect(lost.jobRef).not.toBe(real.jobRef);
    const key = 'run-5';
    const first = jobsOf(await subject.evaluateGatePredicates(request([['sh', '-c', 'sleep 1']], { jobKey: key })));
    await sleep(1500);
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
    await sleep(1500);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-8', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1);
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
        if (failGit && argv[0] === 'git') {
          return { exitCode: 255, signal: null, stdout: '', stderr: 'ssh: connection reset' };
        }
        return HybridExecutor.prototype.run.call(real, argv, options);
      },
    });
    const subject = adapter();
    const command = ['sh', '-c', 'sleep 2; exit 0'];
    const jobs = jobsOf(await subject.evaluateGatePredicates(request([command], { jobKey: 'run-10' })));
    failGit = true;
    const during = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-10', knownJobs: jobs }));
    expect(during.outcome).toBe('pending');
    failGit = false;
    await sleep(2500);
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
    const commands = [['sh', '-c', 'sleep 1; exit 0'], ['sh', '-c', 'exit 0']];
    let known: readonly GateJobRecord[] = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-7' })));
    expect(known).toHaveLength(1);
    await sleep(1500);
    const next = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-7', knownJobs: known }));
    // The first command ended; the second started in the same call and may already be done.
    if (next.outcome === 'pending') {
      known = [...known, ...next.jobs.filter((job) => !known.some((k) => k.jobRef === job.jobRef))];
      await sleep(800);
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
      detachedGateJobOptions: { root: join(stateRoot, 'jobs'), ptraceScopeFile: ptraceFile },
    });
    const command = ['sh', '-c', 'sleep 2; exit 0'];
    const first = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51' }));
    const jobs = jobsOf(first);
    expect(diffCalls).toBe(1);
    const gitCallsBefore = executor.gitCalls;

    const second = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51', knownJobs: jobs }));
    expect(jobsOf(second)).toHaveLength(1);
    expect(diffCalls).toBe(1);
    expect(executor.gitCalls).toBe(gitCallsBefore);

    await sleep(2500);
    const done = await subject.evaluateGatePredicates(request([command], { jobKey: 'run-h51', knownJobs: jobs }));
    expect(done.outcome).toBe('evaluated');
    expect(diffCalls).toBe(2);
  });

  describe('H52: sequential set, reused predicates', () => {
    const sequentialSubject = (counting: LaneDiffCheckPort) =>
      new GatePredicateAdapter({
        executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
        laneDiffCheckFor: () => counting,
        detachedGateJobs: true,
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
    const commands = [['sh', '-c', 'sleep 2; exit 0'], ['sh', '-c', 'exit 0']];

    it('a poll with the first job running and the second unstarted answers pending without commit or diff work', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const jobs = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52a' })));
      expect(state.calls).toBe(1);
      const before = executor.gitCalls;
      const second = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52a', knownJobs: jobs }));
      expect(jobsOf(second)).toHaveLength(1);
      expect(state.calls).toBe(1);
      expect(executor.gitCalls).toBe(before);
    });

    it('a cache hit between jobs skips the diff walk and re-reads HEAD once; the deciding call always re-checks', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const known = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b' })));
      await sleep(2500);
      const before = executor.gitCalls;
      const next = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b', knownJobs: known }));
      expect(state.calls).toBe(1);
      expect(executor.gitCalls - before).toBe(1);
      const all = next.outcome === 'pending' ? [...known, ...next.jobs] : known;
      await sleep(800);
      const last = await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52b', knownJobs: all }));
      expect(last.outcome).toBe('evaluated');
      expect(state.calls).toBe(2);
    });

    it('HEAD moved mid-gate: the cache misses, a fresh check runs and no pass is produced', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const known = jobsOf(await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52c' })));
      await sleep(2500);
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
    });

    it('an unjournalled same-run job read as done decides with a fresh diff check, never the cached one', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      const one = [['sh', '-c', 'exit 0']];
      const first = await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52d' }));
      expect(state.calls).toBe(1);
      if (first.outcome === 'pending') {
        await sleep(800);
      }
      const again = await subject.evaluateGatePredicates(request(one, { jobKey: 'run-h52d' }));
      if (again.outcome === 'evaluated') {
        expect(state.calls).toBe(2);
      }
    });

    it('a different gate run never reuses another run\'s cached pass', async () => {
      const { state, port } = counter();
      const subject = sequentialSubject(port);
      await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52e' }));
      expect(state.calls).toBe(1);
      await subject.evaluateGatePredicates(request(commands, { jobKey: 'run-h52f' }));
      expect(state.calls).toBe(2);
    });

    describe('a receipt hit decides without a stale cached diff', () => {
      const receiptSubject = (port: LaneDiffCheckPort) => {
        const inner = new GateReceiptReuseAdapter();
        return new GatePredicateAdapter({
          executorForRecordedHost: () => ({ ok: true, executor, hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096 } } }),
          laneDiffCheckFor: () => port,
          detachedGateJobs: true,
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
        await sleep(1000);
        return { state, subject, known: first.outcome === 'pending' ? first.jobs : [] };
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
});
