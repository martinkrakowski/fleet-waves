// GATESETTLE: a freshly started detached gate command is waited for briefly and read once, so a command that
// ends inside the window is decided in the same call. The host is a scripted fake: every poll, tail and git
// call is answered in memory, and the clock and the settle sleep are injected.

import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
  GateJobRecord,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type { GateReceiptKey } from '../../../domain/gate-receipt-key.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const JOB_KEY = 'run-settle';
const KEY_HASH = gateJobKeyHash(JOB_KEY);
const T0 = 1_700_000_000;
const SETTLE_RESERVE = 5000;

type ReadScript =
  | { readonly kind: 'finished'; readonly code: number }
  | { readonly kind: 'running' }
  /** One answer per read; the last one repeats. */
  | { readonly kind: 'in-turn'; readonly reads: readonly ReadScript[] }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'throws' }
  | { readonly kind: 'hangs' }
  | { readonly kind: 'badmac'; readonly code: number }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'died' };

const FINISHED: ReadScript = { kind: 'finished', code: 0 };

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (): CommandRunResult => ({ exitCode: 1, signal: null, stdout: '', stderr: '' });

/** The in-memory host. `scripts` maps a job suffix (`c0`, `install`) to what a read of that job answers. */
class FakeHost implements CommandExecutorPort {
  readonly starts: string[] = [];
  readonly reads: string[] = [];
  readonly keys = new Map<string, string>();
  readonly scripts = new Map<string, ReadScript>();
  startThrows = false;
  installNeeded = false;
  defaultRead: ReadScript = { kind: 'finished', code: 0 };

  async run(argv: readonly string[], _options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv.includes('git')) {
      if (argv.includes('rev-parse')) return ok(HEAD + '\n');
      if (argv.includes('rev-list')) return ok('1\n');
      if (argv.includes('status')) return ok('');
      return ok('');
    }
    if (argv[0] === 'test') {
      if (this.installNeeded) {
        return argv.includes('-a') ? ok('') : failed();
      }
      return ok('');
    }
    if (argv[0] === 'tail' || argv[0] === 'find') return ok('');
    if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
      return this.poll(argv[5] as string, argv[6] as string, _options?.input);
    }
    return failed();
  }

  private suffixOf(jobRef: string): string {
    return jobRef.slice(KEY_HASH.length + 1);
  }

  private async poll(jobRef: string, mode: string, input: string | undefined): Promise<CommandRunResult> {
    const running = ok(`RUNNING ${T0} ${T0 + 60}\n`);
    if (mode === 'start') {
      this.starts.push(this.suffixOf(jobRef));
      if (this.startThrows) throw new Error('start transport down');
      this.keys.set(jobRef, (input ?? '').trim());
      return running;
    }
    this.reads.push(this.suffixOf(jobRef));
    const suffix = this.suffixOf(jobRef);
    let script = this.scripts.get(suffix) ?? this.defaultRead;
    if (script.kind === 'in-turn') {
      const read = this.reads.filter((ref) => ref === suffix).length;
      script = script.reads[Math.min(read, script.reads.length) - 1] ?? this.defaultRead;
    }
    switch (script.kind) {
      case 'running':
        return running;
      case 'unreachable':
        return failed();
      case 'throws':
        throw new Error('read transport down');
      case 'hangs':
        return new Promise<CommandRunResult>(() => undefined);
      case 'malformed':
        return ok('not a status line\n');
      case 'died':
        return ok(`DIED ${T0} ${T0 + 60}\n`);
      case 'badmac':
        return ok(`FINISHED ${T0} ${T0 + 5} ${script.code} ${T0 + 5} ${'0'.repeat(64)}\n`);
      case 'finished': {
        const ended = T0 + 5;
        const mac = createHmac('sha256', this.keys.get(jobRef) ?? '')
          .update(`${jobRef}|${script.code}|${ended}`)
          .digest('hex');
        return ok(`FINISHED ${T0} ${ended} ${script.code} ${ended} ${mac}\n`);
      }
      case 'in-turn':
        throw new Error('a script in turn holds no other one');
    }
  }
}

interface Harness {
  readonly host: FakeHost;
  readonly sleeps: { readonly ms: number; readonly at: number }[];
  readonly clock: { now: number };
  readonly records: GateJobRecord[];
  readonly adapter: GatePredicateAdapter;
  readonly request: (commands: string[][], extra?: Partial<EvaluateGatePredicatesRequest>) => EvaluateGatePredicatesRequest;
}

const BASE_TIME = 5_000_000;

function harness(
  options: {
    readonly gateSettleMs?: unknown;
    readonly gatePassBudgetMs?: number;
    readonly gateSleep?: (ms: number) => Promise<void>;
    readonly defaultSleep?: boolean;
    readonly gateSlots?: number;
    readonly receiptReuse?: ConstructorParameters<typeof GatePredicateAdapter>[0]['receiptReuse'];
  } = {},
): Harness {
  const host = new FakeHost();
  const sleeps: { ms: number; at: number }[] = [];
  const clock = { now: BASE_TIME };
  const records: GateJobRecord[] = [];
  const diff: LaneDiffCheckPort = { checkLaneDiff: async () => ({ outcome: 'clean' }) };
  const adapter = new GatePredicateAdapter({
    executorForRecordedHost: () => ({
      ok: true,
      executor: host,
      hostSpec: {
        transport: 'local',
        runner: {
          kind: 'opencode',
          port: 4096,
          ...(options.gateSlots === undefined ? {} : { gateSlot: { path: '/gate-slot', slots: options.gateSlots } }),
        },
      },
    }),
    laneDiffCheckFor: () => diff,
    detachedGateJobs: true,
    detachedGateJobOptions: { root: '/state' },
    nowMs: () => clock.now,
    ...(options.defaultSleep === true
      ? {}
      : {
          gateSleep:
            options.gateSleep ??
            (async (ms: number) => {
              sleeps.push({ ms, at: clock.now });
              clock.now += ms;
            }),
        }),
    ...(options.gateSettleMs === undefined ? {} : { gateSettleMs: options.gateSettleMs as number }),
    ...(options.gatePassBudgetMs === undefined ? {} : { gatePassBudgetMs: options.gatePassBudgetMs }),
    ...(options.receiptReuse === undefined ? {} : { receiptReuse: options.receiptReuse }),
  });
  const request = (
    commands: string[][],
    extra: Partial<EvaluateGatePredicatesRequest> = {},
  ): EvaluateGatePredicatesRequest => ({
    attemptId: 'attempt-1',
    worktreePath: '/wt',
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: commands.map((argv) => ({ argv })) },
    jobKey: JOB_KEY,
    knownJobs: [],
    recordJob: async (job: GateJobRecord) => {
      records.push(job);
    },
    ...extra,
  });
  return { host, sleeps, clock, records, adapter, request };
}

const commandsOf = (count: number): string[][] => Array.from({ length: count }, (_, i) => ['node', `a${i}.mjs`]);
const pendingJobs = (result: EvaluateGatePredicatesResult): readonly GateJobRecord[] => {
  expect(result.outcome).toBe('pending');
  return result.outcome === 'pending' ? result.jobs : [];
};
const evaluated = (result: EvaluateGatePredicatesResult) => {
  expect(result.outcome).toBe('evaluated');
  return result.outcome === 'evaluated' ? result.results : [];
};
const ref = (suffix: string): string => `${KEY_HASH}-${suffix}`;

afterEach(() => {
  vi.useRealTimers();
});

describe('GatePredicateAdapter settle (GATESETTLE)', () => {
  it('three short commands finish in one pass when each job ends inside the settle window', async () => {
    const h = harness({ gateSettleMs: 10000 });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    const results = evaluated(result);
    expect(results.map((r) => [r.kind, r.verdict])).toEqual([
      ['commit', 'pass'],
      ['diff-check', 'pass'],
      ['command', 'pass'],
      ['command', 'pass'],
      ['command', 'pass'],
    ]);
    expect(h.host.starts).toEqual(['c0', 'c1', 'c2']);
    expect(h.records.map((r) => r.jobRef)).toEqual([ref('c0'), ref('c1'), ref('c2')]);
    expect(h.sleeps).toHaveLength(3);
    expect(h.sleeps.every((s) => s.ms <= 10000)).toBe(true);
    expect(h.host.reads).toEqual(['c0', 'c1', 'c2']);
  });

  it('a short command is waited for only until a read finds it finished, not for the whole window', async () => {
    const h = harness({ gateSettleMs: 10000 });
    h.host.scripts.set('c1', { kind: 'in-turn', reads: [{ kind: 'running' }, { kind: 'running' }, FINISHED] });
    const results = evaluated(await h.adapter.evaluateGatePredicates(h.request(commandsOf(3))));
    expect(results.filter((r) => r.kind === 'command').map((r) => r.verdict)).toEqual(['pass', 'pass', 'pass']);
    expect(h.host.reads).toEqual(['c0', 'c1', 'c1', 'c1', 'c2']);
    expect(h.sleeps.map((s) => s.ms)).toEqual([1000, 1000, 1000, 2000, 1000]);
  });

  it('a command found finished by the last read of the window is used in the same call', async () => {
    const h = harness({ gateSettleMs: 10000 });
    const running = Array.from({ length: 4 }, (): ReadScript => ({ kind: 'running' }));
    h.host.scripts.set('c0', { kind: 'in-turn', reads: [...running, FINISHED] });
    const results = evaluated(await h.adapter.evaluateGatePredicates(h.request(commandsOf(1))));
    expect(results.filter((r) => r.kind === 'command').map((r) => r.verdict)).toEqual(['pass']);
    expect(h.sleeps.map((s) => s.ms)).toEqual([1000, 1000, 2000, 2000, 4000]);
  });

  it.each([['unreachable'], ['throws'], ['malformed']] as const)(
    'a read that ends as "%s" during the window means not finished yet, and a later read still counts',
    async (kind) => {
      const h = harness({ gateSettleMs: 10000 });
      h.host.scripts.set('c0', { kind: 'in-turn', reads: [{ kind }, FINISHED] });
      const results = evaluated(await h.adapter.evaluateGatePredicates(h.request(commandsOf(1))));
      expect(results.filter((r) => r.kind === 'command').map((r) => r.verdict)).toEqual(['pass']);
      expect(h.host.reads).toEqual(['c0', 'c0']);
    },
  );

  it('a rest of the window too short for a sleep of its own is added to the last sleep', async () => {
    const h = harness({ gateSettleMs: 6400 });
    h.host.scripts.set('c0', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(1)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.sleeps.map((s) => s.ms)).toEqual([1000, 1000, 2000, 2400]);
  });

  it('the time slow reads take counts in the settle window', async () => {
    const h = harness({ gateSettleMs: 10000 });
    h.host.scripts.set('c0', { kind: 'running' });
    const run = h.host.run.bind(h.host);
    h.host.run = async (argv, options) => {
      if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll' && argv[6] === 'read') h.clock.now += 4000;
      return run(argv, options);
    };
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(1)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.reads).toEqual(['c0', 'c0']);
  });

  it('a clock that stands still cannot lengthen the settle past its window', async () => {
    const slept: number[] = [];
    const h = harness({
      gateSettleMs: 10000,
      gateSleep: async (ms) => {
        slept.push(ms);
        if (slept.length > 50) throw new Error('the settle does not end');
      },
    });
    h.host.scripts.set('c0', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(1)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(slept).toEqual([1000, 1000, 2000, 2000, 4000]);
  });

  it('a long command still returns pending after one bounded settle and nothing after it starts', async () => {
    const h = harness({ gateSettleMs: 10000 });
    h.host.scripts.set('c1', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c1')]);
    expect(h.host.starts).toEqual(['c0', 'c1']);
    expect(h.host.reads).toEqual(['c0', 'c1', 'c1', 'c1', 'c1', 'c1']);
    expect(h.sleeps.map((s) => s.ms)).toEqual([1000, 1000, 1000, 2000, 2000, 4000]);
  });

  it('the settle sleep never exceeds the time left before the pass deadline', async () => {
    const h = harness({ gateSettleMs: 10000, gatePassBudgetMs: 12000 });
    const deadline = BASE_TIME + 12000;
    h.host.scripts.set('c0', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    for (const s of h.sleeps) {
      expect(s.ms).toBeLessThanOrEqual(deadline - s.at - SETTLE_RESERVE);
    }
    expect(h.sleeps.map((s) => s.ms)).toEqual([1000, 1000, 2000, 2000, 1000]);
    expect(h.clock.now).toBe(deadline - SETTLE_RESERVE);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toHaveLength(5);
  });

  it.each([[0], [Number.NaN], [-1], ['10000']])(
    'gateSettleMs %s behaves as today: the first start is pending with no sleep and no read',
    async (value) => {
      const h = harness({ gateSettleMs: value });
      const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
      expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
      expect(h.host.starts).toEqual(['c0']);
      expect(h.sleeps).toHaveLength(0);
      expect(h.host.reads).toHaveLength(0);
    },
  );

  it('at most eight start-settle-read chains run per pass', async () => {
    const h = harness({ gateSettleMs: 10000 });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(10)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c8')]);
    expect(h.host.starts).toHaveLength(9);
    expect(h.sleeps).toHaveLength(8);
    expect(h.host.reads).toHaveLength(8);
  });

  describe('verdicts and receipts equal the settle-disabled run', () => {
    const TOOLCHAIN = { node: '22.23.3', yarn: '4.12.0', hexagen: '1.2.3', turbo: '2.11.7' };
    const wiring = (recorded: GateReceiptKey[]) => ({
      port: {
        findGateReceipt: async () => ({ outcome: 'miss' as const, reason: 'no-stored-receipt' as const }),
        recordGateReceipt: async (request: { readonly key: GateReceiptKey }) => {
          recorded.push(request.key);
          return { outcome: 'recorded' as const };
        },
      },
      toolchainVersions: async () => TOOLCHAIN,
      declaredEnvironmentDigest: async () => 'e'.repeat(64),
    });
    const strip = (results: ReturnType<typeof evaluated>) =>
      results.map(({ durationMs: _durationMs, ...rest }) => rest);

    it('a passing, a failing and a skipped command give identical results and receipt keys either way', async () => {
      const settledKeys: GateReceiptKey[] = [];
      const on = harness({ gateSettleMs: 10000, receiptReuse: wiring(settledKeys) });
      on.host.scripts.set('c1', { kind: 'finished', code: 1 });
      const onResults = evaluated(await on.adapter.evaluateGatePredicates(on.request(commandsOf(3))));
      expect(on.host.starts).toEqual(['c0', 'c1']);
      expect(on.sleeps).toHaveLength(2);

      const offKeys: GateReceiptKey[] = [];
      const off = harness({ gateSettleMs: 0, receiptReuse: wiring(offKeys) });
      off.host.scripts.set('c1', { kind: 'finished', code: 1 });
      let known: GateJobRecord[] = [];
      let offResult: EvaluateGatePredicatesResult = { outcome: 'unavailable', reason: 'not run' };
      let passes = 0;
      while (offResult.outcome !== 'evaluated' && passes < 6) {
        passes += 1;
        offResult = await off.adapter.evaluateGatePredicates(off.request(commandsOf(3), { knownJobs: known }));
        known = [...known, ...off.records.filter((r) => !known.some((k) => k.jobRef === r.jobRef))];
      }
      expect(passes).toBe(3);
      expect(off.sleeps).toHaveLength(0);
      const offResults = evaluated(offResult);

      expect(onResults.map((r) => [r.kind, r.verdict])).toEqual([
        ['commit', 'pass'],
        ['diff-check', 'pass'],
        ['command', 'pass'],
        ['command', 'fail'],
        ['command', 'skipped'],
      ]);
      expect(strip(onResults)).toEqual(strip(offResults));
      const unique = (keys: GateReceiptKey[]) => [...new Set(keys.map((k) => JSON.stringify(k)))];
      expect(unique(settledKeys)).toHaveLength(1);
      expect(unique(settledKeys)).toEqual(unique(offKeys));
    });
  });

  it('a settle read that hangs past the reserve leaves the job pending and stops further settles', async () => {
    vi.useFakeTimers();
    // Two slots: c0 and c1 start together, but c1's journal write waits until c0's hung read has timed out.
    const h = harness({ gateSettleMs: 10000, gateSlots: 2 });
    h.host.scripts.set('c0', { kind: 'hangs' });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = h.adapter.evaluateGatePredicates(
      h.request(commandsOf(2), {
        recordJob: async (job: GateJobRecord) => {
          h.records.push(job);
          if (job.jobRef === ref('c1')) await gate;
        },
      }),
    );
    for (let i = 0; i < 50 && h.host.reads.length === 0; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(h.host.reads).toEqual(['c0']);
    await vi.advanceTimersByTimeAsync(SETTLE_RESERVE);
    release();
    const result = await pending;
    expect(
      pendingJobs(result)
        .map((j) => j.jobRef)
        .sort(),
    ).toEqual([ref('c0'), ref('c1')]);
    // c1 started after the hang: no sleep and no read for it.
    expect(h.host.starts.sort()).toEqual(['c0', 'c1']);
    expect(h.host.reads).toEqual(['c0']);
    expect(h.sleeps).toHaveLength(1);
  });

  it('a never-resolving sleep returns within the pass deadline and leaves the job pending', async () => {
    vi.useFakeTimers();
    const h = harness({ gateSettleMs: 10000, gateSleep: () => new Promise<void>(() => undefined) });
    const pending = h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    await vi.advanceTimersByTimeAsync(180000);
    const result = await pending;
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toHaveLength(0);
  });

  it('a sleep that resolves after the deadline starts no read and cannot yield a pass', async () => {
    let clock: { now: number } = { now: 0 };
    const h = harness({
      gateSettleMs: 10000,
      gatePassBudgetMs: 12000,
      gateSleep: async () => {
        clock.now += 20000;
      },
    });
    clock = h.clock;
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toHaveLength(0);
  });

  it('a settle read that completes after the deadline is not accepted', async () => {
    const h = harness({ gateSettleMs: 10000, gatePassBudgetMs: 20000 });
    const run = h.host.run.bind(h.host);
    h.host.run = async (argv, options) => {
      if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll' && argv[6] === 'read') {
        h.clock.now = BASE_TIME + 20001;
      }
      return run(argv, options);
    };
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(1)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toEqual(['c0']);
  });

  it('the default sleep is a real timer: the first read happens only after a whole second', async () => {
    vi.useFakeTimers();
    const h = harness({ gateSettleMs: 10000, defaultSleep: true });
    const pending = h.adapter.evaluateGatePredicates(h.request(commandsOf(1)));
    for (let i = 0; i < 50 && h.host.starts.length === 0; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const results = evaluated(await pending);
    expect(results.filter((r) => r.kind === 'command').map((r) => r.verdict)).toEqual(['pass']);
    expect(h.host.reads).toEqual(['c0']);
  });

  it('a job unreachable for the whole settle leaves the started job pending', async () => {
    const h = harness();
    h.host.scripts.set('c0', { kind: 'unreachable' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.sleeps.reduce((sum, s) => sum + s.ms, 0)).toBe(10000);
  });

  it('reads that throw for the whole settle leave the started job pending', async () => {
    const h = harness();
    h.host.scripts.set('c0', { kind: 'throws' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.sleeps.reduce((sum, s) => sum + s.ms, 0)).toBe(10000);
  });

  it('malformed reads for the whole settle leave the started job pending', async () => {
    const h = harness();
    h.host.scripts.set('c0', { kind: 'malformed' });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.sleeps.reduce((sum, s) => sum + s.ms, 0)).toBe(10000);
  });

  it('an unauthenticated finished settle read yields unknown, not pass', async () => {
    const h = harness();
    h.host.scripts.set('c0', { kind: 'badmac', code: 0 });
    const results = evaluated(await h.adapter.evaluateGatePredicates(h.request(commandsOf(3))));
    const commands = results.filter((r) => r.kind === 'command');
    expect(commands.map((r) => r.verdict)).toEqual(['unknown', 'skipped', 'skipped']);
    expect(h.host.starts).toEqual(['c0']);
  });

  it('a died job read during the settle is never a pass', async () => {
    const h = harness();
    h.host.scripts.set('c0', { kind: 'died' });
    const results = evaluated(await h.adapter.evaluateGatePredicates(h.request(commandsOf(3))));
    const commands = results.filter((r) => r.kind === 'command');
    expect(commands[0]?.verdict).toBe('unknown');
    expect(commands.slice(1).map((r) => r.verdict)).toEqual(['skipped', 'skipped']);
    expect(h.host.starts).toEqual(['c0']);
  });

  it('a rejecting sleep leaves the started job pending', async () => {
    const h = harness({
      gateSleep: async () => {
        throw new Error('sleep failed');
      },
    });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.host.reads).toHaveLength(0);
  });

  it('an exhausted pass budget skips the settle', async () => {
    const h = harness({ gateSettleMs: 10000, gatePassBudgetMs: 1000 });
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(3)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.sleeps).toHaveLength(0);
    expect(h.host.reads).toHaveLength(0);
  });

  it('an install job is never settled', async () => {
    const h = harness();
    h.host.installNeeded = true;
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(2)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('install')]);
    expect(h.host.starts).toEqual(['install']);
    expect(h.sleeps).toHaveLength(0);
    expect(h.host.reads).toHaveLength(0);
  });

  it('a request without recordJob settles and finishes the same way', async () => {
    const h = harness();
    const request = h.request(commandsOf(2));
    delete (request as { recordJob?: unknown }).recordJob;
    const results = evaluated(await h.adapter.evaluateGatePredicates(request));
    expect(results.filter((r) => r.kind === 'command').map((r) => r.verdict)).toEqual(['pass', 'pass']);
    expect(h.host.starts).toEqual(['c0', 'c1']);
    expect(h.sleeps).toHaveLength(2);
  });

  it('a rejecting recordJob starts nothing and sleeps never', async () => {
    const h = harness();
    const result = await h.adapter.evaluateGatePredicates(
      h.request(commandsOf(2), {
        recordJob: async () => {
          throw new Error('journal down');
        },
      }),
    );
    expect(result.outcome).toBe('pending');
    expect(h.host.starts).toHaveLength(0);
    expect(h.sleeps).toHaveLength(0);
    expect(h.host.reads).toHaveLength(0);
  });

  it('an unreachable start answer never settles', async () => {
    const h = harness();
    h.host.startThrows = true;
    const result = await h.adapter.evaluateGatePredicates(h.request(commandsOf(2)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c0')]);
    expect(h.host.starts).toEqual(['c0']);
    expect(h.sleeps).toHaveLength(0);
    expect(h.host.reads).toHaveLength(0);
  });
});
