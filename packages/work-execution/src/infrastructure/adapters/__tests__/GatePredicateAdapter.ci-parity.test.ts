// Unit GATE1: GatePredicateAdapter runs the ordered CI-parity command set
// sequentially whatever the slot budget is, carries CI's declared command
// environment in the argv, and fails the e2e command closed on missing host
// prerequisites or an already-consumed combined 15-minute build + e2e budget.

import { CI_PARITY_SLOW_ARGV } from '../../../domain/gate-phases.js';
import { describe, expect, it } from 'vitest';

import { GatePredicateAdapter } from '../GatePredicateAdapter.adapter.js';
import type { GatePredicateAdapterOptions } from '../GatePredicateAdapter.adapter.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneDiffCheckPort, LaneDiffCheckResult } from '../../../application/ports/out/LaneDiffCheckPort.out-port.js';
import type {
  EvaluateGatePredicatesRequest,
  EvaluateGatePredicatesResult,
} from '../../../application/ports/out/GatePredicatePort.out-port.js';
import type { RunnerForAttemptHostSpec } from '../ConfirmRecordedHost.js';
import { CI_PARITY_GATE_ARGV, isBaseScopedGateCommand } from '../../../domain/ci-gate-parity.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const WORKTREE = '/lanes/w1';
const GATE_SLOT_PATH = '/usr/local/bin/gate-slot';

function hostWith(slots: number | undefined): RunnerForAttemptHostSpec {
  return {
    transport: 'local',
    runner: {
      kind: 'opencode',
      port: 4096,
      ...(slots === undefined ? {} : { gateSlot: { path: GATE_SLOT_PATH, slots } }),
    },
  };
}

function parityRequest(): EvaluateGatePredicatesRequest {
  return {
    attemptId: 'attempt-1',
    worktreePath: WORKTREE,
    runner: null,
    baseCommit: BASE,
    candidateHeadSha: HEAD,
    allowedPathPrefixes: ['src'],
    spec: { commitRequired: true, diffCheck: true, commands: CI_PARITY_GATE_ARGV.map((argv) => ({ argv })) },
  };
}

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The command argv a wrapped run carries: the entries after the worktree path (and the gate-slot prefix). */
function commandArgvOf(argv: readonly string[]): string[] {
  const at = argv.indexOf('fleet-gate');
  const rest = argv.slice(at + 2);
  const slotAt = rest.indexOf(GATE_SLOT_PATH);
  return rest.slice(slotAt === -1 ? 0 : slotAt + 1);
}

/** The joined command line a wrapped run carries, e.g. `env OCM_IT_REQUIRE=1 yarn test`. */
function commandLineOf(argv: readonly string[]): string {
  return commandArgvOf(argv).join(' ');
}

interface Behaviour {
  readonly delayMs?: number;
  readonly exitCode?: number;
  readonly stdout?: string;
}

class RecordingExecutor implements CommandExecutorPort {
  active = 0;
  peak = 0;
  readonly started: string[] = [];
  readonly options: CommandRunOptions[] = [];
  /** The e2e prerequisites probe answers present by default; a test flips it. */
  e2ePrerequisitesPresent = true;

  constructor(private readonly behaviours: Readonly<Record<string, Behaviour>> = {}) {}

  get commandRuns(): number {
    return this.started.length;
  }

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    if (argv[0] === 'test' || argv[0] === 'find') {
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    }
    if (argv[0] === 'sh' && argv[1] === '-c' && (argv[2] ?? '').startsWith('command -v')) {
      // The e2e prerequisites probe.
      return {
        exitCode: this.e2ePrerequisitesPresent ? 0 : 1,
        signal: null,
        stdout: '',
        stderr: '',
      };
    }
    if (argv.includes('git')) {
      return this.git(argv);
    }
    const line = commandLineOf(argv);
    const key = commandArgvOf(argv).slice(-2).join(' ');
    const behaviour = this.behaviours[key] ?? {};
    this.started.push(line);
    if (options !== undefined) {
      this.options.push(options);
    }
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    try {
      await tick(behaviour.delayMs ?? 1);
      return {
        exitCode: behaviour.exitCode ?? 0,
        signal: null,
        stdout: behaviour.stdout ?? '',
        stderr: '',
      };
    } finally {
      this.active -= 1;
    }
  }

  private git(argv: readonly string[]): CommandRunResult {
    const ok = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
    if (argv.includes('rev-parse')) {
      return ok(HEAD + '\n');
    }
    if (argv.includes('rev-list')) {
      return ok('2\n');
    }
    return ok('');
  }
}

class CleanDiff implements LaneDiffCheckPort {
  async checkLaneDiff(): Promise<LaneDiffCheckResult> {
    return { outcome: 'clean' };
  }
}

function makeAdapter(
  executor: CommandExecutorPort,
  slots: number | undefined,
  options: Partial<GatePredicateAdapterOptions> = {},
): GatePredicateAdapter {
  return new GatePredicateAdapter({
    executorForRecordedHost: () => ({ ok: true, executor, hostSpec: hostWith(slots) }),
    laneDiffCheckFor: () => new CleanDiff(),
    ...options,
  });
}

function evaluated(result: EvaluateGatePredicatesResult) {
  expect(result.outcome).toBe('evaluated');
  if (result.outcome !== 'evaluated') {
    throw new Error('expected evaluated');
  }
  return result.results;
}

function commandResultsOf(result: EvaluateGatePredicatesResult) {
  return evaluated(result).slice(2);
}

describe('GatePredicateAdapter CI parity (GATE1)', () => {
  it('runs the ordered CI-parity set sequentially even with several declared slots', async () => {
    const executor = new RecordingExecutor();
    const adapter = makeAdapter(executor, 4);
    const results = commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    expect(results).toHaveLength(CI_PARITY_GATE_ARGV.length);
    expect(executor.peak).toBe(1);
    const withPrefix = (argv: readonly string[]): string => {
      const joined = argv.join(' ');
      if (joined === 'yarn test') {
        return '/usr/bin/env OCM_IT_REQUIRE=1 FLEET_V2_TEST_WORKERS=6 FLEET_V2_TEST_TIMEOUT_MS=30000 TURBO_CONCURRENCY=2 yarn test';
      }
      if (joined === 'yarn test:e2e') {
        return '/usr/bin/env CI=true FLEET_E2E_SSH=1 FLEET_V2_TEST_WORKERS=10 yarn test:e2e';
      }
      if (joined === 'yarn test:bin') {
        return '/usr/bin/env FLEET_TEST_BIN_JOBS=6 yarn test:bin';
      }
      // The base-scoped Sonar-parity scripts run over the lane's own changes since its base commit.
      if (isBaseScopedGateCommand(argv)) {
        return joined + ' --base ' + BASE;
      }
      return joined;
    };
    expect(executor.started).toEqual(CI_PARITY_GATE_ARGV.map(withPrefix));
    expect(executor.started).toContain('node scripts/check-duplication.mjs --base ' + BASE);
    expect(executor.started).toContain('node scripts/check-matcherless-expect.mjs --base ' + BASE);
    expect(results.every((result) => result.verdict === 'pass')).toBe(true);
  });

  /** Runs the bare second phase and reports, for every command that started, what was running at that moment. */
  const secondPhase = async (slots: number, behaviours: Readonly<Record<string, Behaviour>> = {}) => {
    const besideAtStart: Record<string, readonly string[]> = {};
    const running = new Set<string>();
    class Overlap extends RecordingExecutor {
      override async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
        const name = commandArgvOf(argv).find((entry) => /^(test|test:bin|test:e2e|scripts\/.*)$/.test(entry));
        if (argv[0] === 'test' || argv[0] === 'find' || argv.includes('git') || name === undefined) {
          return super.run(argv, options);
        }
        besideAtStart[name] = [...running].sort();
        running.add(name);
        try {
          return await super.run(argv, options);
        } finally {
          running.delete(name);
        }
      }
    }
    const executor = new Overlap(behaviours);
    const commands = CI_PARITY_SLOW_ARGV.map((argv) => ({ argv: [...argv] }));
    const results = commandResultsOf(
      await makeAdapter(executor, slots).evaluateGatePredicates({
        ...parityRequest(),
        spec: { commitRequired: true, diffCheck: true, commands },
      }),
    );
    return { besideAtStart, verdicts: results.map((result) => result.verdict) };
  };

  it('starts the shell and e2e suites of the second phase together, only after yarn test has ended', async () => {
    const { besideAtStart, verdicts } = await secondPhase(7, { 'yarn test': { delayMs: 25 }, 'yarn test:bin': { delayMs: 25 } });
    expect(verdicts).toEqual(['pass', 'pass', 'pass', 'pass']);
    expect(besideAtStart['test:bin']).toEqual([]);
    expect(besideAtStart['test:e2e']).toEqual(['test:bin']);
  });

  it('starts neither suite when yarn test fails, and runs one command at a time with one slot', async () => {
    const failed = await secondPhase(7, { 'yarn test': { exitCode: 1 } });
    expect(failed.verdicts).toEqual(['pass', 'fail', 'skipped', 'skipped']);
    expect(Object.keys(failed.besideAtStart)).not.toContain('test:bin');
    const single = await secondPhase(1);
    expect(single.verdicts).toEqual(['pass', 'pass', 'pass', 'pass']);
    expect(Object.values(single.besideAtStart)).toEqual([[], [], [], []]);
  });

  it('runs a non-parity set concurrently as before', async () => {
    const executor = new RecordingExecutor({ a: { delayMs: 8 }, b: { delayMs: 8 } });
    const adapter = makeAdapter(executor, 2);
    const request: EvaluateGatePredicatesRequest = {
      ...parityRequest(),
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [{ argv: ['a'] }, { argv: ['b'] }],
      },
    };
    commandResultsOf(await adapter.evaluateGatePredicates(request));
    expect(executor.peak).toBe(2);
  });

  it('carries OCM_IT_REQUIRE=1 for the full test command in the argv', async () => {
    const executor = new RecordingExecutor();
    const adapter = makeAdapter(executor, 1);
    commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const testLine = executor.started.find((line) => line.endsWith('yarn test'));
    expect(testLine).toBeDefined();
    expect(testLine).toBe('/usr/bin/env OCM_IT_REQUIRE=1 FLEET_V2_TEST_WORKERS=3 FLEET_V2_TEST_TIMEOUT_MS=30000 TURBO_CONCURRENCY=2 yarn test');
  });

  it.each([
    [undefined, 3],
    [1, 3],
    [2, 3],
    [3, 3],
    [4, 6],
    [7, 6],
  ])('gives the full test command its worker cap by the gate slots the host declares: %s slots, %s workers', async (slots, workers) => {
    const executor = new RecordingExecutor();
    commandResultsOf(await makeAdapter(executor, slots).evaluateGatePredicates(parityRequest()));
    expect(executor.started.filter((line) => line.endsWith('yarn test'))).toEqual([
      `/usr/bin/env OCM_IT_REQUIRE=1 FLEET_V2_TEST_WORKERS=${workers} FLEET_V2_TEST_TIMEOUT_MS=30000 TURBO_CONCURRENCY=2 yarn test`,
    ]);
  });

  it('carries CI=true and FLEET_E2E_SSH=1 for the test:e2e command in the argv', async () => {
    const executor = new RecordingExecutor();
    const adapter = makeAdapter(executor, 1);
    commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const e2eLine = executor.started.find((line) => line.endsWith('yarn test:e2e'));
    expect(e2eLine).toBe('/usr/bin/env CI=true FLEET_E2E_SSH=1 FLEET_V2_TEST_WORKERS=10 yarn test:e2e');
  });

  it('leaves the other parity commands without a CI env prefix', async () => {
    const executor = new RecordingExecutor();
    const adapter = makeAdapter(executor, 1);
    commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const buildLine = executor.started.find((line) => line.endsWith('yarn build'));
    expect(buildLine).toBe('yarn build');
    const lintLine = executor.started.find((line) => line.endsWith('yarn lint'));
    expect(lintLine).toBe('yarn lint');
  });

  it.each([
    [['yarn', 'workspace', '@fleet/cli', 'test', 'src/a.test.ts'], '/usr/bin/env FLEET_V2_TEST_TIMEOUT_MS=30000 yarn workspace @fleet/cli test src/a.test.ts'],
    [['yarn', 'workspace', '@fleet/cli', 'run', 'test', 'e2e/b.e2e.test.ts'], '/usr/bin/env FLEET_V2_TEST_TIMEOUT_MS=30000 yarn workspace @fleet/cli run test e2e/b.e2e.test.ts'],
    [['corepack', 'yarn', 'workspace', '@fleet/cli', 'test', 'src/a.test.ts'], '/usr/bin/env FLEET_V2_TEST_TIMEOUT_MS=30000 corepack yarn workspace @fleet/cli test src/a.test.ts'],
    [['yarn', 'workspace', '@fleet/cli', 'test'], 'yarn workspace @fleet/cli test'],
    [['yarn', 'workspace', '@fleet/cli', 'typecheck'], 'yarn workspace @fleet/cli typecheck'],
    [['node', 'scripts/check.mjs', 'src/a.test.ts'], 'node scripts/check.mjs src/a.test.ts'],
  ])('gives the test time limit of CI only to a command that names a test file: %s', async (command, expectedLine) => {
    for (const slots of [undefined, 1, 8]) {
      const executor = new RecordingExecutor();
      commandResultsOf(
        await makeAdapter(executor, slots, { commandTimeoutMs: 123456 }).evaluateGatePredicates({
          ...parityRequest(),
          spec: { commitRequired: true, diffCheck: true, commands: [{ argv: command }] },
        }),
      );
      const index = executor.started.findIndex((line) => line.endsWith(command.join(' ')));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(executor.started[index]).toBe(expectedLine);
      expect(executor.options[index]?.timeoutMs).toBe(123456);
    }
  });

  it.each([
    [true, 'apps/cli/tests/e2e/x.test.ts'],
    [undefined, 'tests/e2e/x.test.ts'],
  ])('names a failing test:e2e file under apps/cli only for the platform repository (%s)', async (platformRepository, file) => {
    const executor = new RecordingExecutor({ 'yarn test:e2e': { exitCode: 1, stdout: ' FAIL  tests/e2e/x.test.ts > a\n' } });
    const results = commandResultsOf(await makeAdapter(executor, 1).evaluateGatePredicates({
      ...parityRequest(),
      ...(platformRepository === undefined ? {} : { platformRepository }),
      spec: { commitRequired: true, diffCheck: true, commands: [{ argv: ['yarn', 'test:e2e'] }] },
    }));
    expect(results[0]).toMatchObject({ verdict: 'fail', failingFile: file, failingFiles: [file] });
  });

  it('bounds the test:e2e command to what the build left of the 15-minute combined budget', async () => {
    const executor = new RecordingExecutor({ 'yarn build': { delayMs: 20 } });
    const adapter = makeAdapter(executor, 1, { commandTimeoutMs: 60 * 60 * 1000 });
    commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const buildIndex = executor.started.findIndex((line) => line.endsWith('yarn build'));
    const e2eIndex = executor.started.findIndex((line) => line.endsWith('yarn test:e2e'));
    expect(e2eIndex).toBeGreaterThan(buildIndex);
    const e2eOptions = executor.options[e2eIndex];
    expect(e2eOptions.timeoutMs).toBeGreaterThan(0);
    // The e2e budget is 15 minutes minus what the build spent (well above the
    // command timeout in this run, so the command budget holds).
    expect(e2eOptions.timeoutMs).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  it('fails the test:e2e command closed when the build consumed the combined budget', async () => {
    const executor = new RecordingExecutor();
    // A millisecond clock whose every read steps one second past the 15-minute
    // budget, so the recorded build duration exceeds the combined budget.
    let reads = 0;
    const adapter = makeAdapter(executor, 1, {
      commandTimeoutMs: 16 * 60 * 1000,
      nowMs: () => (reads += 1) * 1_000_000,
    });
    const request: EvaluateGatePredicatesRequest = {
      ...parityRequest(),
      spec: {
        commitRequired: true,
        diffCheck: true,
        commands: [
          { argv: ['yarn', 'build'] },
          { argv: ['yarn', 'test:e2e'] },
        ],
      },
    };
    const results = commandResultsOf(await adapter.evaluateGatePredicates(request));
    expect(results[0].verdict).toBe('pass');
    expect(results[1].verdict).toBe('fail');
    expect(results[1].exitCode).toBeNull();
    expect(results[1].detail).toContain('15-minute combined yarn build + test:e2e budget');
    expect(executor.started).toEqual(['yarn build']);
  });

  it('fails the test:e2e command closed when sshd or nc is missing on the host', async () => {
    const executor = new RecordingExecutor();
    executor.e2ePrerequisitesPresent = false;
    const adapter = makeAdapter(executor, 1);
    const results = commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const e2e = results[results.length - 1];
    expect(e2e.verdict).toBe('fail');
    expect(e2e.detail).toContain('e2e prerequisites missing');
    // Nothing after the e2e command ran, and the e2e command itself never ran.
    expect(executor.started.some((line) => line.endsWith('yarn test:e2e'))).toBe(false);
  });

  it('never serves a reused passing receipt for the env-declared or e2e commands', async () => {
    const hitAlways = {
      port: {
        findGateReceipt: async () => ({ outcome: 'hit' as const, verdict: 'pass' as const, receiptRef: 'gate-pass:x' }),
        recordGateReceipt: async () => ({ outcome: 'already-recorded' as const }),
      },
      toolchainVersions: async () => ({ node: 'v22.23.3', yarn: '4.12.0', hexagen: '1', turbo: '2' }),
      declaredEnvironmentDigest: async () => 'd'.repeat(64),
    };
    const executor = new RecordingExecutor();
    executor.e2ePrerequisitesPresent = false;
    const adapter = makeAdapter(executor, 1, { receiptReuse: hitAlways });
    const results = commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    expect(executor.started).toContain('/usr/bin/env OCM_IT_REQUIRE=1 FLEET_V2_TEST_WORKERS=3 FLEET_V2_TEST_TIMEOUT_MS=30000 TURBO_CONCURRENCY=2 yarn test');
    // The number of shell test files at once changes no result, so that command's receipt stays reusable.
    expect(executor.started.some((line) => line.endsWith('yarn test:bin'))).toBe(false);
    const e2e = results[results.length - 1];
    expect(e2e.verdict).toBe('fail');
    expect(e2e.detail).toContain('e2e prerequisites missing');
  });

  it('skips the commands after the first non-pass in the parity set', async () => {
    const executor = new RecordingExecutor({ 'yarn typecheck': { exitCode: 1 } });
    const adapter = makeAdapter(executor, 2);
    const results = commandResultsOf(await adapter.evaluateGatePredicates(parityRequest()));
    const typecheckIndex = CI_PARITY_GATE_ARGV.findIndex((argv) => argv[1] === 'typecheck');
    expect(results[typecheckIndex].verdict).toBe('fail');
    for (let index = typecheckIndex + 1; index < results.length; index += 1) {
      expect(results[index].verdict).toBe('skipped');
    }
    expect(executor.commandRuns).toBe(typecheckIndex + 1);
  });
});
