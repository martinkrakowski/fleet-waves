// FASTSETTLE: a fast-phase command of a CI-ordered list is waited for in short steps after the first settle, within
// three bounds, so short commands follow one another inside one call. The host is a scripted fake and the clock
// and the sleep are injected.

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
import { CI_PARITY_FAST_ARGV, CI_PARITY_SLOW_ARGV } from '../../../domain/gate-phases.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const JOB_KEY = 'run-settle';
const KEY_HASH = gateJobKeyHash(JOB_KEY);
const T0 = 1_700_000_000;
const SETTLE_RESERVE = 5000;

type ReadScript =
  | { readonly kind: 'finished'; readonly code: number }
  | { readonly kind: 'running' }
  | { readonly kind: 'after'; readonly runningReads: number }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'throws' }
  | { readonly kind: 'hangs' }
  | { readonly kind: 'badmac'; readonly code: number }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'died' };

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (): CommandRunResult => ({ exitCode: 1, signal: null, stdout: '', stderr: '' });

/** The in-memory host. `scripts` maps a job suffix (`c0`, `install`) to what a read of that job answers. */
class FakeHost implements CommandExecutorPort {
  readonly starts: string[] = [];
  readonly reads: string[] = [];
  readonly keys = new Map<string, string>();
  readonly scripts = new Map<string, ReadScript>();
  readonly readCount = new Map<string, number>();
  startThrows = false;
  installNeeded = false;
  defaultRead: ReadScript = { kind: 'finished', code: 0 };

  async run(argv: readonly string[], _options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv[0] === 'git') {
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
    if (argv[0] === 'tail') return ok('');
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
    const seen = (this.readCount.get(jobRef) ?? 0) + 1;
    this.readCount.set(jobRef, seen);
    const base = this.scripts.get(this.suffixOf(jobRef)) ?? this.defaultRead;
    const script: ReadScript = base.kind === 'after' ? (seen > base.runningReads ? { kind: 'finished', code: 0 } : { kind: 'running' }) : base;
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
    readonly fast?: { readonly command?: unknown; readonly run?: unknown; readonly pool?: unknown };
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
    ...(options.fast?.command === undefined ? {} : { fastSettleCommandMs: options.fast.command as number }),
    ...(options.fast?.run === undefined ? {} : { fastSettleRunMs: options.fast.run as number }),
    ...(options.fast?.pool === undefined ? {} : { fastSettlePoolMs: options.fast.pool as number }),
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

const fastCommands = (count: number): string[][] => CI_PARITY_FAST_ARGV.slice(0, count).map((argv) => [...argv]);
const pendingJobs = (result: EvaluateGatePredicatesResult): readonly GateJobRecord[] => {
  expect(result.outcome).toBe('pending');
  return result.outcome === 'pending' ? result.jobs : [];
};
const evaluated = (result: EvaluateGatePredicatesResult) => {
  expect(result.outcome).toBe('evaluated');
  return result.outcome === 'evaluated' ? result.results : [];
};
const ref = (suffix: string): string => `${KEY_HASH}-${suffix}`;
const FAST = CI_PARITY_FAST_ARGV.length;

afterEach(() => {
  vi.useRealTimers();
});

describe('GatePredicateAdapter fast settle (FASTSETTLE)', () => {
  it('lets a fast command that ends within the extra waiting hand over to the next command in the same call', async () => {
    const h = harness({ gateSettleMs: 10000 });
    h.host.scripts.set('c4', { kind: 'after', runningReads: 3 });
    const result = await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST)));
    // The 9th start of one call is past the per-call cap of 8 starts, so the call ends pending there.
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c8')]);
    expect(h.host.starts).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
    expect(h.sleeps.filter((s) => s.ms === 5000)).toHaveLength(3);
  });

  it('leaves a fast command that outlasts the per-command bound pending', async () => {
    const h = harness({ gateSettleMs: 10000 });
    h.host.scripts.set('c7', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c7')]);
    expect(h.host.starts).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    // 10 s first settle, then 35 s of extra waiting: the 45 s command bound.
    const c7Sleeps = h.sleeps.slice(-8).map((s) => s.ms);
    expect(c7Sleeps).toEqual([10000, 5000, 5000, 5000, 5000, 5000, 5000, 5000]);
  });

  it('stops the extra waiting at the per-run bound', async () => {
    const h = harness({ gateSettleMs: 10000, fast: { command: 120000, run: 20000, pool: 600000 } });
    h.host.scripts.set('c7', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST)));
    expect(pendingJobs(result).map((j) => j.jobRef)).toEqual([ref('c7')]);
    expect(h.sleeps.filter((s) => s.ms === 5000)).toHaveLength(4);
  });

  it('shares one pool across the runs of a pass window and starts a new window after it', async () => {
    const h = harness({ gateSettleMs: 10000, fast: { command: 120000, run: 300000, pool: 30000 } });
    h.host.defaultRead = { kind: 'running' };
    await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST), { jobKey: 'run-one' }));
    const firstWindow = h.sleeps.filter((s) => s.ms === 5000).length;
    expect(firstWindow).toBe(6);
    h.sleeps.length = 0;
    await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST), { jobKey: 'run-two' }));
    expect(h.sleeps.filter((s) => s.ms === 5000)).toHaveLength(0);
    h.clock.now += 600000;
    h.sleeps.length = 0;
    await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST), { jobKey: 'run-three' }));
    expect(h.sleeps.filter((s) => s.ms === 5000)).toHaveLength(6);
  });

  it('does no extra waiting for a slow-phase command, an unordered list or the install job', async () => {
    const slow = harness({ gateSettleMs: 10000 });
    slow.host.defaultRead = { kind: 'running' };
    await slow.adapter.evaluateGatePredicates(slow.request(CI_PARITY_SLOW_ARGV.map((argv) => [...argv])));
    expect(slow.sleeps.map((s) => s.ms)).toEqual([10000]);

    const unordered = harness({ gateSettleMs: 10000 });
    unordered.host.defaultRead = { kind: 'running' };
    await unordered.adapter.evaluateGatePredicates(unordered.request([['node', 'a0.mjs'], ['node', 'a1.mjs']]));
    expect(unordered.sleeps.map((s) => s.ms)).toEqual([10000]);

    const install = harness({ gateSettleMs: 10000 });
    install.host.installNeeded = true;
    install.host.scripts.set('install', { kind: 'running' });
    await install.adapter.evaluateGatePredicates(install.request(fastCommands(FAST)));
    expect(install.sleeps).toHaveLength(0);
  });

  it('turns the extra waiting off with zero and falls back to the defaults on an invalid value', async () => {
    const off = harness({ gateSettleMs: 10000, fast: { command: 0 } });
    off.host.scripts.set('c7', { kind: 'running' });
    await off.adapter.evaluateGatePredicates(off.request(fastCommands(FAST)));
    expect(off.sleeps.filter((s) => s.ms === 5000)).toHaveLength(0);

    const bad = harness({ gateSettleMs: 10000, fast: { command: Number.NaN, run: 'x', pool: -5 } });
    bad.host.scripts.set('c7', { kind: 'running' });
    await bad.adapter.evaluateGatePredicates(bad.request(fastCommands(FAST)));
    expect(bad.sleeps.filter((s) => s.ms === 5000)).toHaveLength(7);
  });

  it('never waits past the call deadline and never counts a late read', async () => {
    const h = harness({ gateSettleMs: 10000, gatePassBudgetMs: 25000 });
    h.host.defaultRead = { kind: 'running' };
    const deadline = BASE_TIME + 25000;
    await h.adapter.evaluateGatePredicates(h.request(fastCommands(FAST)));
    expect(h.clock.now).toBeLessThanOrEqual(deadline);
    for (const s of h.sleeps) {
      expect(s.ms).toBeLessThanOrEqual(deadline - s.at - SETTLE_RESERVE);
    }
  });

  it('keeps verdicts, order and journalled records identical to the first settle alone', async () => {
    const withFast = harness({ gateSettleMs: 10000 });
    const without = harness({ gateSettleMs: 10000, fast: { command: 0 } });
    for (const h of [withFast, without]) {
      h.host.scripts.set('c3', { kind: 'finished', code: 1 });
    }
    const a = evaluated(await withFast.adapter.evaluateGatePredicates(withFast.request(fastCommands(FAST))));
    const b = evaluated(await without.adapter.evaluateGatePredicates(without.request(fastCommands(FAST))));
    expect(a.map((r) => [r.name, r.kind, r.verdict])).toEqual(b.map((r) => [r.name, r.kind, r.verdict]));
    expect(withFast.records.map((r) => r.jobRef)).toEqual(without.records.map((r) => r.jobRef));
    expect(withFast.host.starts).toEqual(without.host.starts);
  });
});
