// GATESEQ: an ordered gate list handed to the host as one sequence. The host side is real: the real scripts, a real
// git worktree and real processes on a local shell. Each call of the adapter stands for one conductor pass, and only
// what a pass journalled reaches the next one.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { EvaluateGatePredicatesResult, GateJobRecord } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { LocalExecutor } from '../LocalExecutor.adapter.js';
import { withProcessTable } from './process-table-fake.js';

const JOB_KEY = 'run-sequence';
const KEY_HASH = gateJobKeyHash(JOB_KEY);
const SUPERVISOR = `${KEY_HASH}-c900`;
const KILL_SCRIPT = resolve(import.meta.dirname, '../../../../../../bin/kill-worktree-tree');
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

type Intercept = (argv: readonly string[], run: () => Promise<CommandRunResult>) => Promise<CommandRunResult> | undefined;

/** A local shell that counts the calls of each host script and lets a test cut or lose one. */
class Host implements CommandExecutorPort {
  readonly calls: string[] = [];
  /** What each sequence start got on stdin: the commands' keys. */
  readonly startInputs: string[] = [];
  intercept: Intercept = () => undefined;
  private readonly inner = new LocalExecutor();

  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv[0] === 'sh' && argv[3]?.startsWith('fleet-gate') === true) {
      this.calls.push(argv[3] === 'fleet-gate-poll' ? `${argv[6] ?? ''}:${(argv[5] ?? '').slice(25)}` : argv[3]);
    }
    if (argv[3] === 'fleet-gate-seq-start') this.startInputs.push(options?.input ?? '');
    const run = (): Promise<CommandRunResult> => this.inner.run(argv, options);
    return this.intercept(argv, run) ?? run();
  }
}

describe('GatePredicateAdapter gate sequence', { timeout: 30_000 }, () => {
  let base: string;
  let root: string;
  let worktree: string;
  let head: string;
  let host: Host;
  let journal: Map<string, GateJobRecord>;
  let clockSkewMs: number;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gate-sequence-'));
    root = join(base, 'state');
    writeFileSync(join(base, 'ptrace'), '1\n');
    worktree = makeWorktree('worktree');
    head = git('rev-parse', 'HEAD');
    host = new Host();
    journal = new Map();
    clockSkewMs = 0;
  });
  // Every test ends or stops what it started; the retries cover a process that is just ending.
  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const git = (...args: string[]): string => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  const makeWorktree = (name: string): string => {
    const path = join(base, name);
    mkdirSync(path);
    execFileSync('git', ['-C', path, 'init', '-q']);
    for (const message of ['base', 'candidate']) {
      execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', message]);
    }
    return path;
  };
  const dirOf = (role: string): string => join(root, `${KEY_HASH}-${role}`);
  const log = (): string[] => (existsSync(join(base, 'log')) ? readFileSync(join(base, 'log'), 'utf8').trim().split('\n') : []);
  /** A command that writes its name when it starts, then runs `script`. */
  const step = (name: string, script = 'true'): string[] => ['sh', '-c', `echo ${name} >> "${base}/log"; ${script}`];
  /** A shell command that holds until `gateFile` appears, bounded so no orphan survives a failed test. */
  const barrier = (gateFile: string): string =>
    `i=0; while [ ! -f "${gateFile}" ]; do [ "$i" -lt 200 ] || exit 1; sleep 0.05; i=$((i + 1)); done`;
  /** Poll a condition up to a bounded deadline, then assert it holds. */
  const pollUntil = async (ready: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !ready(); i += 1) await sleep(50);
    expect(ready()).toBe(true);
  };
  const waitForFile = (file: string): Promise<void> => pollUntil(() => existsSync(file));
  const waitForExit = (pid: number): Promise<void> =>
    pollUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  const pidOf = async (role: string): Promise<number> => {
    for (let i = 0; i < 100 && !existsSync(join(dirOf(role), 'pid')); i += 1) await sleep(50);
    return Number(readFileSync(join(dirOf(role), 'pid'), 'utf8'));
  };

  const started = async (name: string): Promise<void> => {
    for (let i = 0; i < 200 && !log().includes(name); i += 1) await sleep(50);
    expect(log()).toContain(name);
  };

  const adapter = (over: Partial<ConstructorParameters<typeof GatePredicateAdapter>[0]> = {}, slotPath?: string): GatePredicateAdapter =>
    new GatePredicateAdapter({
      executorForRecordedHost: () => ({
        ok: true,
        executor: host,
        hostSpec: {
          transport: 'local',
          runner: { kind: 'opencode', port: 4096, ...(slotPath === undefined ? {} : { gateSlot: { path: slotPath, slots: 1 } }) },
        },
      }),
      laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
      detachedGateJobs: true,
      detachedGateJobOptions: { root, ptraceScopeFile: join(base, 'ptrace') },
      maxConcurrentPredicates: 1,
      gateSettleMs: 0,
      gateSequence: true,
      nowMs: () => Date.now() + clockSkewMs,
      ...over,
    });

  /** One conductor pass: a fresh adapter (a fresh process) that knows only the journal. */
  const pass = async (commands: string[][], gate = adapter()): Promise<EvaluateGatePredicatesResult> => {
    const record = async (job: GateJobRecord): Promise<void> => {
      if (!journal.has(job.jobRef)) journal.set(job.jobRef, job);
    };
    const result = await gate.evaluateGatePredicates({
      attemptId: 'attempt-1',
      worktreePath: worktree,
      runner: null,
      baseCommit: git('rev-parse', 'HEAD~1'),
      candidateHeadSha: head,
      allowedPathPrefixes: ['src'],
      spec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
      jobKey: JOB_KEY,
      knownJobs: [...journal.values()],
      recordJob: record,
    });
    if (result.outcome === 'pending') for (const job of result.jobs) await record(job);
    return result;
  };
  const verdictsOf = (result: EvaluateGatePredicatesResult): (string | number | null)[][] => {
    expect(result.outcome).toBe('evaluated');
    return result.outcome === 'evaluated'
      ? result.results.filter((r) => r.kind === 'command').map((r) => [r.verdict, r.exitCode])
      : [];
  };
  const settle = async (commands: string[][], gate?: () => GatePredicateAdapter): Promise<(string | number | null)[][]> => {
    for (let i = 0; i < 100; i += 1) {
      const result = await pass(commands, gate?.());
      if (result.outcome !== 'pending') return verdictsOf(result);
      await sleep(100);
    }
    throw new Error('the gate did not end');
  };
  const sequenceEnds = async (): Promise<string> => {
    for (let i = 0; i < 100 && !existsSync(join(dirOf('c900'), 'ended')); i += 1) await sleep(100);
    return readFileSync(join(dirOf('c900'), 'ended'), 'utf8').trim();
  };
  // Past the start grace of a supervisor, so an ended one is read as ended at once.
  const later = (): void => {
    clockSkewMs = 11_000;
  };

  it('starts nothing as a sequence unless it is switched on', async () => {
    const commands = [step('a', 'sleep 1'), step('b')];
    expect((await pass(commands, adapter({ gateSequence: false }))).outcome).toBe('pending');
    expect([...journal.keys()]).toEqual([`${KEY_HASH}-c0`]);
    expect(await settle(commands, () => adapter({ gateSequence: false }))).toEqual([['pass', 0], ['pass', 0]]);
    expect(host.calls).not.toContain('fleet-gate-seq-start');
  });

  it('runs the whole list from one start, with one durable record before it and one result per command', async () => {
    const commands = [step('a'), step('b'), step('c')];
    let recordsAtStart: string[] = [];
    host.intercept = (argv) => {
      if (argv[3] === 'fleet-gate-seq-start') recordsAtStart = [...journal.keys()];
      return undefined;
    };
    expect((await pass(commands)).outcome).toBe('pending');
    expect(recordsAtStart).toEqual([SUPERVISOR]);
    // One start; every command has its own key, and the journalled one stays with the conductor.
    expect(host.startInputs).toHaveLength(1);
    const keys = host.startInputs[0]!.trim().split('\n');
    expect(new Set([...keys, journal.get(SUPERVISOR)!.key]).size).toBe(4);
    expect(await sequenceEnds()).toMatch(/^done \d+ 3$/);
    later();
    expect(verdictsOf(await pass(commands))).toEqual([['pass', 0], ['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b', 'c']);
    for (const role of ['c0', 'c1', 'c2']) {
      expect(readdirSync(dirOf(role)).sort()).toEqual(['exit', 'meta', 'pid', 'stderr', 'stdout']);
    }
  });

  it('answers a running sequence with one status read and names the command it is at', async () => {
    const gateFile = join(base, 'release-b');
    const commands = [step('a'), step('b', barrier(gateFile)), step('c')];
    try {
      await pass(commands);
      await pidOf('c1');
      host.calls.length = 0;
      const result = await pass(commands);
      expect(result.outcome === 'pending' && result.jobs.map((job) => job.jobRef.slice(25))).toEqual(['c900', 'c1']);
      expect(host.calls).toEqual(['fleet-gate-status']);
    } finally {
      writeFileSync(gateFile, '');
    }
    expect(await sequenceEnds()).toMatch(/^done \d+ 3$/);
  });

  it('stops at the first failure and reports the rest as skipped', async () => {
    const commands = [step('a'), step('b', 'exit 3'), step('c'), step('d')];
    expect(await settle(commands)).toEqual([['pass', 0], ['fail', 3], ['skipped', null], ['skipped', null]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('keeps reading a started sequence when the switch is turned off in the middle', async () => {
    const commands = [step('a', 'sleep 1'), step('b')];
    await pass(commands);
    later();
    expect(await settle(commands, () => adapter({ gateSequence: false }))).toEqual([['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('finishes the list one by one when the supervisor dies under a running command', async () => {
    const gateFile = join(base, 'release-a');
    const commands = [step('a', barrier(gateFile)), step('b'), step('c')];
    try {
      await pass(commands);
      await pidOf('c0');
      process.kill(await pidOf('c900'), 'SIGKILL');
      later();
      host.calls.length = 0;
      const waiting = await pass(commands);
      expect(waiting.outcome === 'pending' && waiting.jobs.map((job) => job.jobRef.slice(25))).toEqual(['c0']);
      expect(host.calls).toEqual(['fleet-gate-status']);
    } finally {
      writeFileSync(gateFile, '');
    }
    expect(await settle(commands)).toEqual([['pass', 0], ['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b', 'c']);
  });

  it('keeps waiting for a supervisor that is there but cannot be identified, and starts nothing', async () => {
    const gateFile = join(base, 'release-a');
    const commands = [step('a', barrier(gateFile)), step('b')];
    try {
      await pass(commands);
      await pidOf('c0');
      later();
      const local = new LocalExecutor();
      const opaque = withProcessTable(local, base, await pidOf('c900'), { args: null, state: 'S' });
      host.intercept = (argv) => (argv[3]?.startsWith('fleet-gate') === true ? opaque.run(argv) : undefined);
      host.calls.length = 0;
      const waiting = await pass(commands);
      expect(waiting.outcome === 'pending' && waiting.jobs.map((job) => job.jobRef.slice(25))).toEqual(['c900']);
      expect(host.calls).toEqual(['fleet-gate-status', 'read:c900']);
    } finally {
      host.intercept = () => undefined;
      writeFileSync(gateFile, '');
    }
    expect(await settle(commands)).toEqual([['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('never passes a command that was cut off with its supervisor, and does not run the rest', async () => {
    const commands = [step('a'), step('b', 'sleep 20'), step('c')];
    await pass(commands);
    // As after a reboot: the supervisor and the job are gone and left no result.
    await started('b');
    const job = await pidOf('c1');
    process.kill(await pidOf('c900'), 'SIGKILL');
    process.kill(-job, 'SIGKILL');
    later();
    expect(await settle(commands)).toEqual([['pass', 0], ['unknown', null], ['skipped', null]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('runs each command once when the start never reached the host', async () => {
    const commands = [step('a'), step('b')];
    host.intercept = (argv) => (argv[3] === 'fleet-gate-seq-start' ? Promise.reject(new Error('connection lost')) : undefined);
    expect((await pass(commands)).outcome).toBe('pending');
    expect(existsSync(root)).toBe(false);
    expect(await settle(commands)).toEqual([['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('runs each command once when only the answer of the start was lost', async () => {
    const commands = [step('a', 'sleep 1'), step('b')];
    host.intercept = (argv, run) =>
      argv[3] === 'fleet-gate-seq-start' ? run().then(() => Promise.reject(new Error('connection lost'))) : undefined;
    expect((await pass(commands)).outcome).toBe('pending');
    later();
    expect(await settle(commands)).toEqual([['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('starts nothing when the record cannot be journalled', async () => {
    const result = await adapter().evaluateGatePredicates({
      attemptId: 'attempt-1',
      worktreePath: worktree,
      runner: null,
      baseCommit: git('rev-parse', 'HEAD~1'),
      candidateHeadSha: head,
      allowedPathPrefixes: ['src'],
      spec: { commitRequired: true, diffCheck: true, commands: [{ argv: step('a') }, { argv: step('b') }] },
      jobKey: JOB_KEY,
      knownJobs: [],
      recordJob: () => Promise.reject(new Error('journal locked')),
    });
    expect(result).toEqual({ outcome: 'pending', jobs: [] });
    expect(existsSync(root)).toBe(false);
  });

  it('waits for an unreadable host up to the deadline and then decides unknown', async () => {
    const commands = [step('a'), step('b')];
    await pass(commands);
    await sequenceEnds();
    host.intercept = (argv) => (argv[3]?.startsWith('fleet-gate') === true ? Promise.reject(new Error('down')) : undefined);
    later();
    expect((await pass(commands)).outcome).toBe('pending');
    clockSkewMs = 24 * 3600 * 1000;
    expect(verdictsOf(await pass(commands))).toEqual([['unknown', null], ['skipped', null]]);
  });

  it('reads the results one by one when the batched read is refused', async () => {
    const commands = [step('a'), step('b')];
    await pass(commands);
    await sequenceEnds();
    host.intercept = (argv) =>
      argv[3] === 'fleet-gate-status' ? Promise.resolve({ exitCode: 0, signal: null, stdout: 'garbage\n', stderr: '' }) : undefined;
    expect(await settle(commands)).toEqual([['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b']);
  });

  it('refuses a result the command wrote itself', async () => {
    // The forged write lands only after the sequence has ended, so the wrapper's
    // authenticated exit cannot overwrite it; the test releases it after reading
    // the end marker, and the sentinel marks the write as done.
    const release = join(base, 'release-forged');
    const sentinel = join(base, 'forged');
    const forged =
      `(${barrier(release)}; ` +
      `echo "0 1 ${'0'.repeat(64)}" > "${dirOf('c0')}/exit"; : > "${sentinel}") & exit 3`;
    const commands = [step('a', forged), step('b')];
    await pass(commands);
    await sequenceEnds();
    writeFileSync(release, '');
    await waitForFile(sentinel);
    later();
    expect(await settle(commands)).toEqual([['unknown', null], ['skipped', null]]);
    expect(log()).toEqual(['a']);
  });

  it('leaves out a command whose receipt is reused and records the others', async () => {
    const recorded: string[] = [];
    const gate = (): GatePredicateAdapter =>
      adapter({
        receiptReuse: {
          port: {
            findGateReceipt: async (key: { predicateId: string }) =>
              key.predicateId.includes('reused') ? { outcome: 'hit', verdict: 'pass', receiptRef: 'r1' } : { outcome: 'miss' },
            recordGateReceipt: async ({ key }: { key: { predicateId: string } }) => {
              recorded.push(key.predicateId);
              return { outcome: 'recorded' };
            },
          } as never,
          toolchainVersions: async () => ({ node: '22', yarn: '4', hexagen: '1', turbo: '2' }) as never,
          declaredEnvironmentDigest: async () => 'd'.repeat(64),
        },
      });
    const commands = [step('a'), step('reused'), step('c')];
    await pass(commands, gate());
    later();
    expect(await settle(commands, gate)).toEqual([['pass', 0], ['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'c']);
    expect(existsSync(dirOf('c1'))).toBe(false);
    expect(recorded).toHaveLength(2);
  });

  it('takes the host slot per command and retries a full host alone', async () => {
    const slot = join(base, 'gate-slot');
    writeFileSync(
      slot,
      `#!/bin/sh\necho slot >> "${base}/slots"\nif [ "$(wc -l < "${base}/slots")" -eq 2 ]; then echo 'gate-slot: no slot within the wait limit' >&2; exit 75; fi\nexec "$@"\n`,
    );
    chmodSync(slot, 0o755);
    const commands = [step('a'), step('b'), step('c')];
    later();
    expect(await settle(commands, () => adapter({}, slot))).toEqual([['pass', 0], ['pass', 0], ['pass', 0]]);
    expect(log()).toEqual(['a', 'b', 'c']);
    // a, b (full), b again as its own retry job, c.
    expect(readFileSync(join(base, 'slots'), 'utf8').trim().split('\n')).toHaveLength(4);
    expect(existsSync(dirOf('c101'))).toBe(true);
  });

  it('ends the whole sequence of a stopped worktree and leaves another one running', async () => {
    // The stop signals one process at a time, in no useful order. A command that TERM ends can be reached before its
    // wrapper, which then records exit 143; one that ignores TERM leaves no record in any order, and needs the KILL.
    // The trap is set before the name is written, so it holds when the stop begins.
    const command = ['sh', '-c', `trap '' TERM; echo $$ > "${base}/command-pid"; echo a >> "${base}/log"; sleep 20`];
    const commands = [command, step('b')];
    await pass(commands);
    await started('a');
    const commandPid = Number(readFileSync(join(base, 'command-pid'), 'utf8'));
    const other = makeWorktree('worktree2');
    const bystander = execFileSync('sh', ['-c', `cd "${other}" && { sleep 20 >/dev/null 2>&1 & echo $!; }`], { encoding: 'utf8' }).trim();
    const supervisor = await pidOf('c900');
    execFileSync('sh', [KILL_SCRIPT, worktree, '2']);
    expect(() => process.kill(supervisor, 0)).toThrow();
    expect(() => process.kill(Number(bystander), 0)).not.toThrow();
    process.kill(Number(bystander), 'SIGKILL');
    await waitForExit(commandPid);
    expect(log()).toEqual(['a']);
    later();
    expect(await settle(commands)).toEqual([['unknown', null], ['skipped', null]]);
  });
});
