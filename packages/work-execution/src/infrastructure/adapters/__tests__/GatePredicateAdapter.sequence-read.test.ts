// A command of a gate sequence that the batched status read reports queued costs no per-job poll and holds no start
// slot; one it reports as not run is never polled or started and is not a pass. The host is a scripted fake.

import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { HostdExecutor } from '../HostdExecutor.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  GateJobRecord,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const JOB_KEY = 'run-settle';
const KEY_HASH = gateJobKeyHash(JOB_KEY);
const T0 = 1_700_000_000;

type ReadScript =
  | { readonly kind: 'finished'; readonly code: number }
  | { readonly kind: 'running' }
  | { readonly kind: 'queued' }
  | { readonly kind: 'notrun' }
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
  batchLines: string[] = [];
  batchFails = false;
  batchCalls = 0;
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
    if (argv[0] === 'sh' && argv[3] === 'fleet-gate-status') {
      this.batchCalls += 1;
      if (this.batchFails) return failed();
      return ok([...this.batchLines, `END ${String(this.batchLines.length)}`].join('\n') + '\n');
    }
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
    const script = this.scripts.get(this.suffixOf(jobRef)) ?? this.defaultRead;
    switch (script.kind) {
      case 'running':
        return running;
      case 'queued':
        return ok(`QUEUED ${T0} ${T0 + 60}\n`);
      case 'notrun':
        return ok(`NOTRUN ${T0} ${T0 + 60}\n`);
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
    readonly gatePassBudgetMs?: number;
    readonly gateSleep?: (ms: number) => Promise<void>;
    readonly defaultSleep?: boolean;
    readonly gateSlots?: number;
    readonly wrap?: (host: FakeHost) => CommandExecutorPort;
    readonly rootless?: boolean;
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
      executor: options.wrap === undefined ? host : options.wrap(host),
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
    detachedGateJobOptions: options.rootless === true ? {} : { root: '/state' },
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

const ref = (suffix: string): string => `${KEY_HASH}-${suffix}`;
const record = (suffix: string): GateJobRecord => ({
  jobRef: ref(suffix),
  host: 'local',
  startedAtIso: new Date(BASE_TIME - 5000).toISOString(),
  deadlineIso: new Date(BASE_TIME + 600_000).toISOString(),
  key: 'e5'.repeat(32),
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GatePredicateAdapter sequence reads', () => {
  it('costs no per-job poll for a queued command in the batched read', async () => {
    const h = harness({ gateSettleMs: 0 });
    h.host.batchLines = [`J ${ref('c0')} QUEUED ${String(Math.floor(BASE_TIME / 1000) - 5)} ${String(Math.floor(BASE_TIME / 1000) + 600)}`];
    const result = await h.adapter.evaluateGatePredicates(
      h.request([['node', 'a0.mjs']], { knownJobs: [record('c0')] }),
    );
    expect(result.outcome).toBe('pending');
    expect(result.outcome === 'pending' ? result.jobs.map((j) => j.jobRef) : []).toEqual([ref('c0')]);
    expect(h.host.reads).toEqual([]);
    expect(h.host.starts).toEqual([]);
    expect(h.host.batchCalls).toBe(1);
  });

  it('neither polls nor starts a command the batched read reports as not run, and it is not a pass', async () => {
    const h = harness({ gateSettleMs: 0 });
    h.host.batchLines = [`J ${ref('c0')} NOTRUN ${String(Math.floor(BASE_TIME / 1000) - 5)} ${String(Math.floor(BASE_TIME / 1000) + 600)}`];
    const result = await h.adapter.evaluateGatePredicates(
      h.request([['node', 'a0.mjs']], { knownJobs: [record('c0')] }),
    );
    expect(result.outcome).toBe('evaluated');
    const command = result.outcome === 'evaluated' ? result.results.find((r) => r.kind === 'command') : undefined;
    expect(command?.verdict).not.toBe('pass');
    expect(h.host.reads).toEqual([]);
    expect(h.host.starts).toEqual([]);
  });

  it('ends a command that is still queued past its journalled deadline with a timeout, whichever read says queued', async () => {
    const h = harness({ gateSettleMs: 0 });
    const past = { ...record('c0'), deadlineIso: new Date(BASE_TIME - 1000).toISOString() };
    h.host.batchLines = [`J ${ref('c0')} QUEUED ${String(Math.floor(BASE_TIME / 1000) - 900)} ${String(Math.floor(BASE_TIME / 1000) + 600)}`];
    h.host.scripts.set('c0', { kind: 'queued' });
    const result = await h.adapter.evaluateGatePredicates(h.request([['node', 'a0.mjs']], { knownJobs: [past] }));
    expect(result.outcome).toBe('evaluated');
    const command = result.outcome === 'evaluated' ? result.results.find((r) => r.kind === 'command') : undefined;
    expect(command?.verdict).toBe('unknown');
    expect(command?.detail).toContain('job-timeout');
  });

  it('still polls a command the batched read reports running only after its deadline', async () => {
    const h = harness({ gateSettleMs: 0 });
    h.host.batchLines = [`J ${ref('c0')} RUNNING ${String(Math.floor(BASE_TIME / 1000) - 900)} ${String(Math.floor(BASE_TIME / 1000) - 100)}`];
    h.host.scripts.set('c0', { kind: 'running' });
    await h.adapter.evaluateGatePredicates(h.request([['node', 'a0.mjs']], { knownJobs: [record('c0')] }));
    expect(h.host.reads).toContain('c0');
  });
});

describe('GatePredicateAdapter sequence reads over the host verbs', () => {
  /** Host verbs on; the agent answers every poll lost (it does not know a command that has no directory yet). */
  const verbsOn = (): { readonly wrap: (host: FakeHost) => CommandExecutorPort; readonly verb: () => number } => {
    let calls = 0;
    return {
      wrap: (host) => {
        const executor = new HostdExecutor({ host: 'h', mode: 'on' });
        vi.spyOn(executor, 'verb').mockImplementation(async () => {
          calls += 1;
          return { ok: true, result: { state: 'LOST', start: null, deadline: null, code: null, ended: null, mac: null } } as never;
        });
        vi.spyOn(executor, 'run').mockImplementation((argv, options) => host.run(argv, options));
        return executor;
      },
      verb: () => calls,
    };
  };

  it('asks the script when the verb answers a queued command lost and the batched read failed', async () => {
    const verbs = verbsOn();
    const h = harness({ gateSettleMs: 0, wrap: verbs.wrap, rootless: true });
    h.host.batchFails = true;
    h.host.scripts.set('c0', { kind: 'queued' });
    const result = await h.adapter.evaluateGatePredicates(h.request([['node', 'a0.mjs']], { knownJobs: [record('c0')] }));
    expect(verbs.verb()).toBeGreaterThan(0);
    expect(h.host.reads).toContain('c0');
    expect(result.outcome).toBe('pending');
    expect(result.outcome === 'pending' ? result.jobs.map((j) => j.jobRef) : []).toEqual([ref('c0')]);
  });

  it('reads a not-run command as a failed run, never a pass, when the verb answers it lost', async () => {
    const verbs = verbsOn();
    const h = harness({ gateSettleMs: 0, wrap: verbs.wrap, rootless: true });
    h.host.batchFails = true;
    h.host.scripts.set('c0', { kind: 'notrun' });
    const result = await h.adapter.evaluateGatePredicates(h.request([['node', 'a0.mjs']], { knownJobs: [record('c0')] }));
    expect(verbs.verb()).toBeGreaterThan(0);
    expect(result.outcome).toBe('evaluated');
    const command = result.outcome === 'evaluated' ? result.results.find((r) => r.kind === 'command') : undefined;
    expect(command?.verdict).not.toBe('pass');
    expect(h.host.starts).toEqual([]);
  });
});
