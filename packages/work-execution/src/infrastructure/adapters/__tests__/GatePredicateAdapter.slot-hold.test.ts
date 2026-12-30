// GATESLOTHOLD: a detached gate command that hit the host slot wait limit is started again in the same gate
// generation, on the role `c<attempt * 100 + index>`, at most three times. The host is a scripted in-memory
// fake: every poll, tail and git call is answered locally, and the clock and the settle sleep are injected.

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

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

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const JOB_KEY = 'run-slot-hold';
const KEY_HASH = gateJobKeyHash(JOB_KEY);
const T0 = 1_700_000_000;
const BASE_TIME = 5_000_000;
const SLOT_LINE = 'gate-slot: no slot within the wait limit';
const SLOT_STDERR = SLOT_LINE + '\n';

type ReadScript =
  | { readonly kind: 'finished'; readonly code: number }
  | { readonly kind: 'running' }
  | { readonly kind: 'died' };

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
const failed = (): CommandRunResult => ({ exitCode: 1, signal: null, stdout: '', stderr: '' });

/** The in-memory host. `scripts` maps a job suffix (`c0`, `c100`) to what a read of that job answers. */
class FakeHost implements CommandExecutorPort {
  readonly starts: string[] = [];
  readonly reads: string[] = [];
  readonly keys = new Map<string, string>();
  readonly scripts = new Map<string, ReadScript>();
  readonly stderrs = new Map<string, string>();
  readonly startThrowsFor = new Set<string>();
  syncRuns = 0;
  syncResult: () => CommandRunResult | Promise<CommandRunResult> = () => ok('');

  /** Scripts the answer of a read of `suffix` and the stderr its tail returns. */
  script(suffix: string, read: ReadScript, stderr = ''): void {
    this.scripts.set(suffix, read);
    this.stderrs.set(suffix, stderr);
  }

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv.includes('git')) {
      if (argv.includes('rev-parse')) return ok(HEAD + '\n');
      if (argv.includes('rev-list')) return ok('1\n');
      return ok('');
    }
    if (argv[0] === 'test') return ok('');
    if (argv[0] === 'tail') {
      const path = argv[argv.length - 1] as string;
      if (path.endsWith('/stderr')) {
        const suffix = this.suffixOf(path.split('/').slice(-2)[0] as string);
        return ok(this.stderrs.get(suffix) ?? '');
      }
      return ok('');
    }
    if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
      return this.poll(argv[5] as string, argv[6] as string, options?.input);
    }
    if (argv.includes('cmd.mjs')) {
      this.syncRuns += 1;
      return this.syncResult();
    }
    return failed();
  }

  private suffixOf(jobRef: string): string {
    return jobRef.slice(KEY_HASH.length + 1);
  }

  private poll(jobRef: string, mode: string, input: string | undefined): CommandRunResult {
    const running = ok(`RUNNING ${T0} ${T0 + 60}\n`);
    const suffix = this.suffixOf(jobRef);
    if (mode === 'start') {
      this.starts.push(suffix);
      if (this.startThrowsFor.has(suffix)) throw new Error('start transport down');
      this.keys.set(jobRef, (input ?? '').trim());
      return running;
    }
    this.reads.push(suffix);
    const script = this.scripts.get(suffix) ?? { kind: 'running' };
    switch (script.kind) {
      case 'running':
        return running;
      case 'died':
        return ok(`DIED ${T0} ${T0 + 60}\n`);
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
  readonly clock: { now: number };
  readonly records: GateJobRecord[];
  readonly adapter: GatePredicateAdapter;
  readonly request: (extra?: Partial<EvaluateGatePredicatesRequest>) => EvaluateGatePredicatesRequest;
}

function harness(options: { readonly gateSlots?: number; readonly detached?: boolean } = {}): Harness {
  const host = new FakeHost();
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
    detachedGateJobs: options.detached !== false,
    detachedGateJobOptions: { root: '/state' },
    nowMs: () => clock.now,
    gateSleep: async (ms: number) => {
      clock.now += ms;
    },
  });
  const request = (extra: Partial<EvaluateGatePredicatesRequest> = {}): EvaluateGatePredicatesRequest => ({
    attemptId: 'attempt-1',
    worktreePath: '/wt',
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['node', 'cmd.mjs'] }] },
    jobKey: JOB_KEY,
    knownJobs: [],
    recordJob: async (job: GateJobRecord) => {
      records.push(job);
    },
    ...extra,
  });
  return { host, clock, records, adapter, request };
}

const ref = (suffix: string): string => `${KEY_HASH}-${suffix}`;
const commandOf = (result: EvaluateGatePredicatesResult) => {
  expect(result.outcome).toBe('evaluated');
  const found = result.outcome === 'evaluated' ? result.results.find((r) => r.kind === 'command') : undefined;
  expect(found).toBeDefined();
  return found as NonNullable<typeof found>;
};
const seeded = (h: Harness, suffix: string): GateJobRecord => {
  const key = 'c'.repeat(64);
  h.host.keys.set(ref(suffix), key);
  return {
    jobRef: ref(suffix),
    host: 'local',
    startedAtIso: new Date(BASE_TIME).toISOString(),
    deadlineIso: new Date(BASE_TIME + 3_600_000).toISOString(),
    key,
  };
};
const slotWait = (h: Harness, ...suffixes: string[]): void => {
  for (const suffix of suffixes) h.host.script(suffix, { kind: 'finished', code: 75 }, SLOT_STDERR);
};
const syncHarness = (): Harness => harness({ gateSlots: 1, detached: false });
const noJobKey = (request: EvaluateGatePredicatesRequest): EvaluateGatePredicatesRequest => {
  delete (request as { jobKey?: string }).jobKey;
  return request;
};

describe('GatePredicateAdapter slot hold (GATESLOTHOLD)', () => {
  it('slot-wait exit 75 with the exact last stderr line starts job c100 under the same key hash and answers pending', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.script('c100', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request());
    expect(h.host.starts).toEqual(['c0', 'c100']);
    expect(result.outcome).toBe('pending');
    expect(h.records.map((r) => r.jobRef)).toContain(ref('c100'));
  });

  it('an earlier ssh-warning stderr line before the gate-slot line still starts c100', async () => {
    const h = harness({ gateSlots: 1 });
    h.host.script('c0', { kind: 'finished', code: 75 }, 'warning: remote\n' + SLOT_STDERR);
    const result = await h.adapter.evaluateGatePredicates(h.request());
    expect(h.host.starts).toEqual(['c0', 'c100']);
    expect(result.outcome).toBe('pending');
  });

  it('a plain exit 75 without the gate-slot line is a normal failure and starts no c100', async () => {
    const h = harness({ gateSlots: 1 });
    h.host.script('c0', { kind: 'finished', code: 75 }, 'boom');
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('fail');
    expect(command.cause).toBeUndefined();
    expect(h.host.starts).toEqual(['c0']);
  });

  it('exit 75 whose gate-slot line is not the LAST stderr line is a normal failure and starts no c100', async () => {
    const h = harness({ gateSlots: 1 });
    h.host.script('c0', { kind: 'finished', code: 75 }, SLOT_STDERR + 'later\n');
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('fail');
    expect(h.host.starts).toEqual(['c0']);
  });

  it('exit 75 with the gate-slot line and an executor error is unknown with no cause and starts no retry', async () => {
    const h = syncHarness();
    h.host.syncResult = () => ({ exitCode: 75, signal: null, stdout: '', stderr: SLOT_STDERR, error: 'timed out' });
    const command = commandOf(await h.adapter.evaluateGatePredicates(noJobKey(h.request())));
    expect(command.verdict).toBe('unknown');
    expect(command.cause).toBeUndefined();
    expect(h.host.syncRuns).toBe(1);
  });

  it("exit 75 without a declared gate slot is the command's own failure and starts no c100", async () => {
    const h = harness();
    slotWait(h, 'c0');
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('fail');
    expect(h.host.starts).toEqual(['c0']);
  });

  it('a retry settled as slot-wait in the same pass starts c200 and the outcome is pending, never a pass', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0', 'c100');
    h.host.script('c200', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request());
    expect(h.host.starts).toEqual(['c0', 'c100', 'c200']);
    expect(result.outcome).toBe('pending');
  });

  it('known jobs c0 and c100: a slot-wait read of c100 starts c200 in the same generation', async () => {
    const h = harness({ gateSlots: 1 });
    const known = [seeded(h, 'c0'), seeded(h, 'c100')];
    slotWait(h, 'c0', 'c100');
    h.host.script('c200', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request({ knownJobs: known }));
    expect(h.host.starts).toEqual(['c200']);
    expect(result.outcome).toBe('pending');
  });

  it("after c300 also hits slot-wait the result is unknown with cause gate-slot-wait-limit and detail 'gate slot wait retries exhausted' and no c400 is started", async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0', 'c100', 'c200', 'c300');
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('unknown');
    expect(command.exitCode).toBe(75);
    expect(command.cause).toBe('gate-slot-wait-limit');
    expect(command.detail).toBe('gate slot wait retries exhausted');
    expect(h.host.starts).toEqual(['c0', 'c100', 'c200', 'c300']);
  });

  it('a retry that finishes with exit 0 makes the command pass and the reported exit code is 0', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.script('c100', { kind: 'finished', code: 0 });
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('pass');
    expect(command.exitCode).toBe(0);
  });

  it("without detached jobs a slot-wait stays unknown with cause gate-slot-wait-limit and detail 'gate slot wait limit reached'", async () => {
    const h = syncHarness();
    h.host.syncResult = () => ({ exitCode: 75, signal: null, stdout: '', stderr: SLOT_STDERR });
    const command = commandOf(await h.adapter.evaluateGatePredicates(noJobKey(h.request())));
    expect(command.verdict).toBe('unknown');
    expect(command.cause).toBe('gate-slot-wait-limit');
    expect(command.detail).toBe('gate slot wait limit reached');
    expect(command.exitCode).toBe(75);
    expect(h.host.syncRuns).toBe(1);
  });

  it('a rejecting recordJob on c100 answers pending and starts no c100', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    const result = await h.adapter.evaluateGatePredicates(
      h.request({
        recordJob: async (job: GateJobRecord) => {
          if (job.jobRef.endsWith('-c100')) throw new Error('journal down');
          h.records.push(job);
        },
      }),
    );
    expect(result.outcome).toBe('pending');
    expect(h.host.starts).toEqual(['c0']);
    expect(h.records.some((r) => r.jobRef.endsWith('-c100'))).toBe(false);
  });

  it('a start that throws for c100 answers pending and does not pass', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.startThrowsFor.add('c100');
    const result = await h.adapter.evaluateGatePredicates(h.request());
    expect(result.outcome).toBe('pending');
    expect(result.outcome === 'pending' && result.jobs.map((j) => j.jobRef)).toContain(ref('c100'));
    expect(h.host.starts).toEqual(['c0', 'c100']);
    expect(h.records.map((r) => r.jobRef)).toContain(ref('c100'));
  });

  it('a knownJobs entry c400 is ignored and the slot-wait still starts c0 then c100', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.script('c100', { kind: 'running' });
    await h.adapter.evaluateGatePredicates(h.request({ knownJobs: [seeded(h, 'c400')] }));
    expect(h.host.starts).toEqual(['c0', 'c100']);
  });

  it('a knownJobs jobRef ending c0r1 is dropped and only the valid c0 record is read', async () => {
    const h = harness({ gateSlots: 1 });
    h.host.script('c0', { kind: 'running' });
    h.host.script('c0r1', { kind: 'running' });
    const result = await h.adapter.evaluateGatePredicates(h.request({ knownJobs: [seeded(h, 'c0'), seeded(h, 'c0r1')] }));
    expect(result.outcome).toBe('pending');
    expect(h.host.reads).toContain('c0');
    expect(h.host.reads).not.toContain('c0r1');
    expect(result.outcome === 'pending' && result.jobs.map((j) => j.jobRef)).toEqual([ref('c0')]);
  });

  it('a null knownJobs is ignored and the slot-wait still starts c0 then c100', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.script('c100', { kind: 'running' });
    await h.adapter.evaluateGatePredicates(h.request({ knownJobs: null as unknown as GateJobRecord[] }));
    expect(h.host.starts).toEqual(['c0', 'c100']);
  });

  it('a knownJobs array of 65 records is ignored and the attempt stays 0', async () => {
    const h = harness({ gateSlots: 1 });
    slotWait(h, 'c0');
    h.host.script('c100', { kind: 'running' });
    const filler = Array.from({ length: 64 }, (_, i) => seeded(h, 'c' + String(i + 1)));
    const many = [...filler, seeded(h, 'c100')];
    expect(many).toHaveLength(65);
    const result = await h.adapter.evaluateGatePredicates(h.request({ knownJobs: many }));
    expect(result.outcome).toBe('pending');
    expect(h.host.starts).toEqual(['c0', 'c100']);
    expect(h.records.map((r) => r.jobRef)).toContain(ref('c100'));
  });

  it('a died job whose stderr ends with the gate-slot line is unknown with no cause and starts no c100', async () => {
    const h = harness({ gateSlots: 1 });
    h.host.script('c0', { kind: 'died' }, SLOT_STDERR);
    const command = commandOf(await h.adapter.evaluateGatePredicates(h.request()));
    expect(command.verdict).toBe('unknown');
    expect(command.cause).toBeUndefined();
    expect(h.host.starts).toEqual(['c0']);
  });

  it("a sync run whose exit code is not a number is unknown with detail 'command did not complete' and starts no retry", async () => {
    const h = syncHarness();
    h.host.syncResult = () =>
      ({ exitCode: '75', signal: null, stdout: '', stderr: SLOT_STDERR }) as unknown as CommandRunResult;
    const command = commandOf(await h.adapter.evaluateGatePredicates(noJobKey(h.request())));
    expect(command.detail).toBe('command did not complete');
    expect(command.verdict).toBe('unknown');
    expect(command.cause).toBeUndefined();
    expect(h.host.syncRuns).toBe(1);
  });

  it("a throwing sync executor is unknown with detail 'command did not complete'", async () => {
    const h = syncHarness();
    h.host.syncResult = () => {
      throw new Error('executor down');
    };
    const command = commandOf(await h.adapter.evaluateGatePredicates(noJobKey(h.request())));
    expect(command.detail).toBe('command did not complete');
    expect(command.verdict).toBe('unknown');
    expect(h.host.syncRuns).toBe(1);
  });
});
