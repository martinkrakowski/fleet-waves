// The second phase of this platform's own gate on a large host: the full test command runs as a restore and
// then as groups side by side, and still gives one result. The host is a scripted in-memory fake.

import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { CI_PARITY_SLOW_ARGV } from '../../../domain/gate-phases.js';
import type { CommandExecutorPort, CommandRunOptions, CommandRunResult } from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { EvaluateGatePredicatesRequest, GateJobRecord } from '../../../application/ports/out/GatePredicatePort.out-port.js';
import { gateJobKeyHash } from '../DetachedGateJobs.helper.js';
import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import { TEST_GROUP_FILTERS, mergedTestResult } from '../GateTestGroups.helper.js';

const HEAD = 'a'.repeat(40);
const JOB_KEY = 'run-test-groups';
const PREFIX = gateJobKeyHash(JOB_KEY) + '-';
const T0 = 1_700_000_000;
const SLOW = CI_PARITY_SLOW_ARGV.map((argv) => ({ argv: [...argv] }));
const TEST = SLOW.findIndex(({ argv }) => argv.join(' ') === 'yarn test');
const OTHERS = SLOW.map((_, index) => 'c' + String(index)).filter((role) => role !== 'c' + String(TEST));
const GROUPS = ['c51', 'c52', 'c53'];

const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });

/** `ends` maps a job role to how it ended; a role that is not in it still runs. */
class FakeHost implements CommandExecutorPort {
  readonly started = new Map<string, string>();
  readonly ends = new Map<string, { readonly code: number; readonly seconds?: number; readonly stdout?: string; readonly stderr?: string }>();
  private readonly keys = new Map<string, string>();

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv.includes('git')) return ok(argv.includes('rev-parse') ? HEAD + '\n' : argv.includes('rev-list') ? '1\n' : '');
    if (argv[0] === 'tail') {
      const [ref, stream] = argv[argv.length - 1]!.split('/').slice(-2) as [string, 'stdout' | 'stderr'];
      return ok(this.ends.get(ref.slice(PREFIX.length))?.[stream] ?? '');
    }
    if (argv[0] === 'sh' && argv[3] === 'fleet-gate-poll') {
      const ref = argv[5]!;
      const role = ref.slice(PREFIX.length);
      if (argv[6] === 'start') {
        this.started.set(role, argv.join(' '));
        this.keys.set(ref, (options?.input ?? '').trim());
        return ok(`RUNNING ${T0} ${T0 + 6000}\n`);
      }
      const end = this.ends.get(role);
      if (end === undefined) return ok(`RUNNING ${T0} ${T0 + 6000}\n`);
      const at = T0 + (end.seconds ?? 5);
      const mac = createHmac('sha256', this.keys.get(ref) ?? '').update(`${ref}|${end.code}|${at}`).digest('hex');
      return ok(`FINISHED ${T0} ${at} ${end.code} ${at} ${mac}\n`);
    }
    // The status batch is unreadable, so every job is read on its own; the e2e prerequisites are there.
    return argv[3] === 'fleet-gate-status' ? { ...ok(''), exitCode: 1 } : ok('');
  }
}

function gate(options: { readonly receipts?: boolean; readonly slots?: number; readonly detached?: boolean; readonly platform?: boolean } = {}) {
  const host = new FakeHost();
  const known: GateJobRecord[] = [];
  let slots = options.slots ?? 7;
  let now = T0 * 1000;
  const call = async (commands: EvaluateGatePredicatesRequest['spec']['commands'] = SLOW) => {
    const adapter = new GatePredicateAdapter({
      executorForRecordedHost: () => ({
        ok: true,
        executor: host,
        hostSpec: { transport: 'local', runner: { kind: 'opencode', port: 4096, gateSlot: { path: '/gate-slot', slots } } },
      }),
      laneDiffCheckFor: () => ({ checkLaneDiff: async () => ({ outcome: 'clean' }) }),
      detachedGateJobs: options.detached ?? true,
      detachedGateJobOptions: { root: '/state' },
      ...(options.receipts === true
        ? {
            receiptReuse: {
              port: {
                findGateReceipt: async () => ({ outcome: 'hit' as const, verdict: 'pass' as const, receiptRef: 'evidence://hit' }),
                recordGateReceipt: async () => ({ outcome: 'recorded' as const }),
              },
              toolchainVersions: async () => ({ node: 'v22.0.0', yarn: '4.0.0', hexagen: '1', turbo: '2' }),
              declaredEnvironmentDigest: async () => 'e'.repeat(64),
            },
          }
        : {}),
      nowMs: () => now,
      gateSleep: async (ms) => {
        now += ms;
      },
    });
    const result = await adapter.evaluateGatePredicates({
      attemptId: 'attempt-1',
      worktreePath: '/wt',
      runner: null,
      baseCommit: 'b'.repeat(40),
      candidateHeadSha: HEAD,
      allowedPathPrefixes: ['src'],
      spec: { commitRequired: true, diffCheck: true, commands },
      jobKey: JOB_KEY,
      knownJobs: [...known],
      recordJob: async (job) => {
        known.push(job);
      },
      ...(options.platform === false ? {} : { platformRepository: true }),
    });
    return result.outcome === 'evaluated' ? result.results.slice(2) : result.outcome;
  };
  return {
    host,
    call,
    end: (roles: readonly string[], code = 0) => roles.forEach((role) => host.ends.set(role, { code })),
    setSlots: (next: number) => {
      slots = next;
    },
    roles: () => [...host.started.keys()].sort(),
  };
}

describe('the full test command as groups', () => {
  it('starts the restore alone, then every group and the other suites together', async () => {
    const g = gate();
    expect(await g.call()).toBe('pending');
    expect(g.roles()).toEqual(['c50']);
    expect(g.host.started.get('c50')).toContain('yarn turbo run build');

    expect(await g.call()).toBe('pending');
    expect(g.roles()).toEqual(['c50']);

    g.end(['c50']);
    expect(await g.call()).toBe('pending');
    expect(g.roles()).toEqual([...OTHERS, 'c50', ...GROUPS].sort());
  });

  it('starts each group with the environment of the test command, without reading or writing stored results', async () => {
    const g = gate();
    g.end(['c50']);
    await g.call();
    TEST_GROUP_FILTERS.forEach((filters, index) => {
      const line = g.host.started.get(GROUPS[index]!)!;
      expect(line).toContain('yarn turbo run test --only --force --no-cache ' + filters.join(' '));
      expect(line).toContain('FLEET_V2_TEST_WORKERS=6');
      expect(line).toContain('OCM_IT_REQUIRE=1');
    });
  });

  it('runs the restore and every group although each command has a recorded pass', async () => {
    const g = gate({ receipts: true });
    g.end(['c50']);
    await g.call();
    // The shell tests need no run of their own then, which shows that recorded passes are read at all.
    expect(g.roles()).toEqual(expect.arrayContaining(['c50', ...GROUPS]));
    expect(g.roles()).not.toContain('c' + String(SLOW.findIndex(({ argv }) => argv[1] === 'test:bin')));
  });

  it('gives one result per declared command, and passes only when every part passed', async () => {
    const g = gate();
    g.end(['c50']);
    await g.call();
    g.end([...OTHERS, 'c51', 'c52']);
    expect(await g.call()).toBe('pending');

    g.host.ends.set('c53', { code: 0, seconds: 40 });
    const results = await g.call();
    expect(results).toHaveLength(SLOW.length);
    expect(results).toMatchObject(
      SLOW.map(({ argv }, index) => ({ name: `command ${index + 1}: ${argv.join(' ')}`, verdict: 'pass', exitCode: 0 })),
    );
    expect((results as { durationMs: number }[])[TEST]!.durationMs).toBe(45_000);
  });

  it.each(GROUPS)('fails the test command when only %s fails, and names its file', async (role) => {
    const g = gate();
    g.end(['c50']);
    await g.call();
    g.end([...OTHERS, ...GROUPS]);
    g.host.ends.set(role, { code: 1, stdout: ' FAIL  packages/tooling/src/__tests__/a.test.ts > breaks\n' });
    const results = await g.call();
    expect(results).toMatchObject(
      SLOW.map((_, index) => (index === TEST ? { verdict: 'fail', exitCode: 1, failingFile: 'packages/tooling/src/__tests__/a.test.ts' } : { verdict: 'pass' })),
    );
  });

  it('gives the e2e suite its whole time however long the restore waited for a slot', async () => {
    const g = gate();
    await g.call();
    g.host.ends.set('c50', { code: 0, seconds: 1000 });
    expect(await g.call()).toBe('pending');
    expect(g.roles()).toContain('c' + String(SLOW.findIndex(({ argv }) => argv[1] === 'test:e2e')));

    g.end([...OTHERS, ...GROUPS]);
    expect(await g.call()).toMatchObject(SLOW.map(() => ({ verdict: 'pass' })));
  });

  it('starts nothing after a restore that failed', async () => {
    const g = gate();
    g.end(['c50'], 1);
    const results = await g.call();
    expect(g.roles()).toEqual(['c50']);
    expect(results).toMatchObject(SLOW.map((_, index) => ({ verdict: index === TEST ? 'fail' : 'skipped' })));
  });

  it('starts a group again when it found no free slot', async () => {
    const g = gate();
    g.end(['c50']);
    await g.call();
    g.end([...OTHERS, 'c52', 'c53']);
    g.host.ends.set('c51', { code: 75, stderr: 'gate-slot: no slot within the wait limit\n' });
    expect(await g.call()).toBe('pending');
    expect(g.host.started.get('c151')).toBe(g.host.started.get('c51')!.replace(PREFIX + 'c51', PREFIX + 'c151'));

    g.end(['c151']);
    expect(await g.call()).toMatchObject(SLOW.map(() => ({ verdict: 'pass' })));
  });

  it.each([
    ['a small host', { slots: 3 }],
    ['another project', { platform: false }],
  ])('runs the test command whole for %s', async (_, options) => {
    const g = gate(options);
    g.end(OTHERS);
    await g.call();
    expect(g.roles()).toContain('c' + String(TEST));
    expect(g.roles().filter((role) => role.length > 2)).toEqual([]);
    expect(g.host.started.get('c' + String(TEST))).toMatch(/yarn test(?!:)/);
  });

  it('goes on the way it began when the host changes size under a running gate', async () => {
    const whole = gate({ slots: 3 });
    await whole.call();
    whole.setSlots(7);
    whole.end(['c' + String(TEST), ...OTHERS]);
    await whole.call();
    expect(whole.roles().filter((role) => role.length > 2)).toEqual([]);

    const parts = gate();
    await parts.call();
    parts.setSlots(3);
    parts.end(['c50', ...GROUPS, ...OTHERS]);
    await parts.call();
    expect(parts.roles()).toContain('c51');
    expect(parts.roles()).not.toContain('c' + String(TEST));
  });

  it('is the split GitHub runs', () => {
    const script = join(import.meta.dirname, '../../../../../../scripts/test-groups.mjs');
    const read = `import { GROUPS } from ${JSON.stringify(pathToFileURL(script).href)}; process.stdout.write(JSON.stringify(Object.values(GROUPS)));`;
    const groups = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', read], { encoding: 'utf8' })) as string[][];
    const text = (filters: readonly (readonly string[])[]) => filters.map((group) => group.join(' ')).sort();
    expect(text(TEST_GROUP_FILTERS)).toEqual(text(groups));
  });
});

describe('mergedTestResult', () => {
  const part = (verdict: 'pass' | 'fail' | 'unknown' | 'skipped', files?: readonly string[]) => ({
    name: 'part', kind: 'command' as const, verdict, exitCode: null, durationMs: 1, detail: verdict,
    ...(files === undefined ? {} : { failingFiles: files, failingFile: files[0] ?? null }),
  });

  it('puts a part whose .git folder changed before a failure', () => {
    const changed = { ...part('unknown'), cause: 'git-folder-changed' as const };
    expect(mergedTestResult('t', [part('pass'), part('fail', ['a.ts']), changed, part('pass')])).toMatchObject({ name: 't', verdict: 'unknown', cause: 'git-folder-changed' });
  });

  it('puts a failure before an unknown part, and an unknown part before a pass', () => {
    expect(mergedTestResult('t', [part('pass'), part('unknown'), part('fail', ['a.ts']), part('pass')]).verdict).toBe('fail');
    expect(mergedTestResult('t', [part('pass'), part('pass'), part('unknown'), part('pass')]).verdict).toBe('unknown');
  });

  it('names every failing file once', () => {
    const merged = mergedTestResult('t', [part('pass'), part('fail', ['a.ts', 'b.ts']), part('fail', ['b.ts', 'c.ts']), part('pass')]);
    expect(merged).toMatchObject({ failingFile: 'a.ts', failingFiles: ['a.ts', 'b.ts', 'c.ts'] });
  });

  it('never passes when a part has no result', () => {
    expect(mergedTestResult('t', [part('pass'), part('pass'), part('pass')]).verdict).toBe('unknown');
    expect(mergedTestResult('t', []).verdict).toBe('unknown');
  });
});
