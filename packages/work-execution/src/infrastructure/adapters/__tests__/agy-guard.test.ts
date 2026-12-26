import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import type { AgyGuardCheckResult, AgyGuardPort } from '../../../application/ports/out/AgyGuardPort.out-port.js';
import type { StartRunnerSessionRequest } from '../../../application/ports/out/ExecutionRunnerPort.out-port.js';
import {
  agyGuardCheckRecord,
  agyGuardFailedChecks,
  type AgyGuardCheckCode,
  type AgyGuardEvidence,
} from '../../../domain/agy-guard-check.js';
import { AGY_RUNNER_ENV_ALLOWLIST, AgyRunnerAdapter } from '../AgyRunnerAdapter.adapter.js';
import { AgyGuardAdapter } from '../AgyGuardAdapter.adapter.js';

const COMMAND = 'scripts/agy-lanes-host.sh --check-hashes';

interface RecordedCall {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

type Answer =
  | { readonly kind: 'exit'; readonly exitCode: number | null; readonly stdout?: string; readonly stderr?: string }
  | { readonly kind: 'throw'; readonly message: string };

/** One fake executor: records every call and answers from a script. */
class FakeExecutor implements CommandExecutorPort {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly answers: Answer[]) {}

  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv, options });
    const answer = this.answers.shift() ?? { kind: 'exit', exitCode: 0 };
    if (answer.kind === 'throw') {
      return Promise.reject(new Error(answer.message));
    }
    return Promise.resolve({
      exitCode: answer.exitCode,
      signal: null,
      stdout: answer.stdout ?? '',
      stderr: answer.stderr ?? '',
    });
  }
}

const exit = (exitCode: number | null, stdout?: string, stderr?: string): Answer => ({
  kind: 'exit',
  exitCode,
  ...(stdout !== undefined ? { stdout } : {}),
  ...(stderr !== undefined ? { stderr } : {}),
});

function adapterFor(executor: CommandExecutorPort, sshAlias = 'guard-host', command = COMMAND) {
  return new AgyGuardAdapter({ executor, sshAlias, command });
}

describe('AgyGuardAdapter', () => {
  it('the guard ssh argv is exactly ssh, BatchMode, alias, command', async () => {
    const executor = new FakeExecutor([exit(0), exit(0)]);
    const guard = adapterFor(executor);

    expect(await guard.check()).toMatchObject({ outcome: 'clean' });
    expect(await guard.check()).toMatchObject({ outcome: 'clean' });

    expect(executor.calls).toHaveLength(2);
    for (const call of executor.calls) {
      expect(call.argv).toEqual(['ssh', '-o', 'BatchMode=yes', 'guard-host', COMMAND]);
      expect(call.argv[4]).toBe(COMMAND);
      expect(call.options).toEqual({ timeoutMs: 120_000 });
    }

    for (const [alias, command] of [
      ['-bad', COMMAND],
      ['bad\nalias', COMMAND],
      ['bad alias', COMMAND],
      ['guard-host', `${COMMAND}\n`],
      ['guard-host', 'scripts/x.sh\n--check-hashes'],
      ['guard-host', ' scripts/x.sh --check-hashes'],
      ['guard-host', ''],
      ['guard-host', '   '],
      ['guard-host', 'scripts/x.sh --check-hashes; id'],
      ['guard-host', `${'a'.repeat(513 - ' --check-hashes'.length)} --check-hashes`],
    ] as const) {
      const unused = new FakeExecutor([exit(0)]);
      expect(await adapterFor(unused, alias, command).check()).toMatchObject({
        outcome: 'unavailable',
        reason: 'unavailable',
        evidence: { exitCode: null, checks: ['not-run'] },
      });
      expect(unused.calls).toHaveLength(0);
    }
  });

  it('maps exit 0 to clean, 75 to busy, 255 or no exit to unavailable and any other exit to changed', async () => {
    const executor = new FakeExecutor([
      exit(0),
      exit(75),
      exit(1),
      exit(2),
      exit(255),
      exit(null),
      { kind: 'throw', message: 'spawn failed' },
    ]);
    const guard = adapterFor(executor);

    for (const [outcome, exitCode, checks] of [
      ['clean', 0, []],
      ['busy', 75, []],
      ['changed', 1, ['unclassified']],
      ['changed', 2, ['unclassified']],
      ['unavailable', 255, ['ssh-failed']],
      ['unavailable', null, ['no-exit-status']],
      ['unavailable', null, ['not-run']],
    ] as const) {
      const result = await guard.check();
      expect(result).toMatchObject({ outcome, evidence: { exitCode, checks } });
      expect(result.outcome === 'clean' ? 'clean' : result.reason).toBe(outcome);
    }
    expect(executor.calls).toHaveLength(7);
  });

  it.each([
    ["HASHES DIFFER: agy's pinned binary, settings file changed", 'pins-changed', 'changed'],
    ['.gemini/config.json BREAKS THE RULE (path: found -> expected):', 'settings-rule', 'failed'],
    ['lane PROCESS LEFT (pid, command): an earlier run left it', 'process-left', 'failed'],
    ['2 bin.bak.* entries in /srv/example (the updater ran): remove them', 'updater-leftovers', 'failed'],
    ['  FAIL  /srv/example/bin inside lanes is owned by someone', 'install-dir', 'failed'],
    ['  FAIL  could not stat /srv/example/bin', 'stat-failed', 'failed'],
    ['STOP: could not read the hashes inside lanes', 'hashes-unreadable', 'failed'],
    ['STOP: no /etc/example/hashes: run --harden first', 'no-baseline', 'failed'],
    ["STOP: could not list lane's processes inside lanes", 'processes-unreadable', 'failed'],
    ['STOP: could not scan /srv/example', 'scan-failed', 'failed'],
    ['STOP: values file is missing', 'guard-setup', 'failed'],
    ['some other text', 'unclassified', 'failed'],
  ])('a failing guard that writes "%s" is recorded as %s and still refuses', async (line, code, recorded) => {
    const result = await adapterFor(new FakeExecutor([exit(1, '', `${line}\n    12 listed\n`)])).check();
    expect(result).toMatchObject({ outcome: 'changed', reason: 'changed', evidence: { exitCode: 1, checks: [code] } });
    expect(agyGuardCheckRecord('before-run', result)).toMatchObject({ callPoint: 'before-run', outcome: recorded });
    expect(JSON.stringify(result)).not.toMatch(/example|listed|lanes/);
  });

  it('refuses as unavailable when the check reaches its time limit', async () => {
    // Answers only when it is given a limit, as a hung ssh would under the executor.
    const hung: CommandExecutorPort = {
      run: (_argv, options) =>
        options?.timeoutMs === undefined
          ? new Promise<CommandRunResult>(() => undefined)
          : Promise.resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', errorCode: 'timeout' }),
    };
    expect(await adapterFor(hung).check()).toMatchObject({
      outcome: 'unavailable',
      evidence: { exitCode: null, checks: ['no-exit-status'] },
    });
  });

  it('adds unclassified to a named check for any other failure line, never for a listing', () => {
    const left = 'lane PROCESS LEFT (pid, command): look\n    12 systemd\n    13 sd-pam\n';
    expect(agyGuardFailedChecks(left)).toEqual(['process-left']);
    expect(agyGuardFailedChecks("HASHES DIFFER: a pinned file changed\n    changed: /srv/x\n")).toEqual(['pins-changed']);
    for (const other of ['something new failed', '  FAIL  a check added later']) {
      expect(agyGuardFailedChecks(`${left}${other}\n`)).toEqual(['process-left', 'unclassified']);
    }
    expect(agyGuardFailedChecks(`${left}${'    1 x\n'.repeat(10_000)}`)).toEqual(['process-left', 'unclassified']);
  });

  it('measures each check from its own start', async () => {
    const times = [Date.parse('2026-12-26T10:00:00.000Z'), Date.parse('2026-12-26T10:00:04.250Z')];
    const guard = new AgyGuardAdapter({
      executor: new FakeExecutor([exit(0)]),
      sshAlias: 'guard-host',
      command: COMMAND,
      now: () => times.shift() ?? 0,
    });
    expect(await guard.check()).toEqual({
      outcome: 'clean',
      evidence: { checkedAtIso: '2026-12-26T10:00:00.000Z', durationMs: 4250, exitCode: 0, checks: [] },
    });
  });

  it('never stores or echoes guard output, the alias, the command or a thrown message', async () => {
    const leaked = `ghp_${'a'.repeat(36)} ${'x'.repeat(300)} guard-host ${COMMAND}`;
    const executor = new FakeExecutor([
      exit(1, leaked, leaked),
      exit(75, leaked, leaked),
      exit(null, leaked, `HASHES DIFFER: ${leaked}`),
      { kind: 'throw', message: leaked },
    ]);
    const guard = adapterFor(executor);

    for (let index = 0; index < 4; index += 1) {
      const result = await guard.check();
      expect(result.outcome).not.toBe('clean');
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('ghp_');
      expect(serialized).not.toContain('guard-host');
      expect(serialized).not.toContain('check-hashes');
      expect(serialized.length).toBeLessThanOrEqual(200);
    }
  });

  it('a changed check is reported on every call and is never retried inside one check', async () => {
    const executor = new FakeExecutor([exit(1), exit(1)]);
    const guard = adapterFor(executor);

    expect((await guard.check()).outcome).toBe('changed');
    expect(executor.calls).toHaveLength(1);
    expect((await guard.check()).outcome).toBe('changed');
    expect(executor.calls).toHaveLength(2);
  });

  it('runs the guard on the executor it is given and wraps it in no second ssh', async () => {
    const local = new FakeExecutor([exit(0)]);
    await adapterFor(local).check();

    expect(local.calls).toHaveLength(1);
    const argv = local.calls[0]?.argv ?? [];
    expect(argv.filter((element) => element === 'ssh')).toHaveLength(1);
    expect(argv[0]).toBe('ssh');
  });

  it('the runner environment allow-list is unchanged and the guard run sets no env', async () => {
    expect(AGY_RUNNER_ENV_ALLOWLIST).toEqual([
      'PATH',
      'HOME',
      'LANG',
      'LC_ALL',
      'TMPDIR',
      'SSH_AUTH_SOCK',
      'AGY_BIN',
    ]);
    const executor = new FakeExecutor([exit(0)]);
    await adapterFor(executor).check();
    const options = executor.calls[0]?.options;
    expect(options?.env).toBeUndefined();
    expect(options?.cwd).toBeUndefined();
    expect(options?.input).toBeUndefined();
  });
});

const SUCCESS_JSON =
  '{"conversation_id":"c-conv-1","status":"SUCCESS","response":"Changed a.ts","duration_seconds":1.0,"num_turns":1,"usage":{"total_tokens":6}}';

const START_REQUEST: StartRunnerSessionRequest = {
  attemptId: 'att-1',
  worktreePath: '/lanes/att-1',
  briefPackagePath: '.lane/brief.md',
  baseCommit: 'abc123',
  stepLimit: 40,
  timeLimitSeconds: 3600,
  requiredCapabilities: {
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  },
  model: 'gemini-3.1-pro',
};

/** A guard port answering from a script; counts checks. */
class ScriptedGuard implements AgyGuardPort {
  checks = 0;
  constructor(private readonly answers: AgyGuardCheckResult[]) {}
  check(): Promise<AgyGuardCheckResult> {
    this.checks += 1;
    return Promise.resolve(this.answers.shift() ?? { outcome: 'clean' });
  }
}

const evidence = (exitCode: number | null, ...checks: AgyGuardCheckCode[]): AgyGuardEvidence => ({
  checkedAtIso: '2026-12-26T10:00:00.000Z',
  durationMs: 900,
  exitCode,
  checks,
});
const clean: AgyGuardCheckResult = { outcome: 'clean', evidence: evidence(0) };
const changed: AgyGuardCheckResult = { outcome: 'changed', reason: 'changed', evidence: evidence(1, 'pins-changed') };
const failed: AgyGuardCheckResult = { outcome: 'changed', reason: 'changed', evidence: evidence(1, 'process-left') };

describe('AgyRunnerAdapter with a guard', () => {
  it('a clean pre-check and a clean post-check return started, waiting the settle time between', async () => {
    const agy = new FakeExecutor([exit(0, SUCCESS_JSON)]);
    const guard = new ScriptedGuard([{ outcome: 'clean' }, { outcome: 'clean' }]);
    const sleeps: number[] = [];
    const adapter = new AgyRunnerAdapter({
      executor: agy,
      guard,
      settleSeconds: 20,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    const result = await adapter.startSession(START_REQUEST);
    expect(result.outcome).toBe('started');
    expect(sleeps).toEqual([20000]);
    expect(guard.checks).toBe(2);
    expect(agy.calls).toHaveLength(1);
  });

  it('a changed pre-check is a security stop and does not run the lane', async () => {
    const agy = new FakeExecutor([]);
    const guard = new ScriptedGuard([changed, changed]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard });
    const first = await adapter.startSession(START_REQUEST);
    expect(first).toEqual({
      outcome: 'runner-unavailable',
      reason: 'agy guard: pinned hashes changed; security stop, do not retry (exit 1; pins-changed)',
    });
    expect(agy.calls).toHaveLength(0);
    const second = await adapter.startSession(START_REQUEST);
    expect(second).toMatchObject({ outcome: 'runner-unavailable' });
    expect(guard.checks).toBe(2);
  });

  it('a failed pre-check that is not a changed pin is the same stop and names its check, never the pins', async () => {
    const withoutEvidence: AgyGuardCheckResult = { outcome: 'changed', reason: 'changed' };
    // A sole left process is re-checked (agy-guard-recheck.test.ts); any other check is not.
    const otherCheck = { ...failed, evidence: { ...failed.evidence!, checks: ['settings-rule' as const] } };
    for (const [answer, reason] of [
      [otherCheck, 'agy guard: check failed; security stop, do not retry (exit 1; settings-rule)'],
      [withoutEvidence, 'agy guard: check failed; security stop, do not retry'],
    ] as const) {
      const agy = new FakeExecutor([]);
      const adapter = new AgyRunnerAdapter({ executor: agy, guard: new ScriptedGuard([answer]) });
      expect(await adapter.startSession(START_REQUEST)).toEqual({ outcome: 'runner-unavailable', reason });
      expect(agy.calls).toHaveLength(0);
    }
  });

  it('hands over the checks of the latest start once, whatever the start answered', async () => {
    const leftRule = { ...failed, evidence: evidence(1, 'settings-rule') };
    const guard = new ScriptedGuard([clean, failed, leftRule]);
    const agy = new FakeExecutor([exit(0, SUCCESS_JSON)]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard });
    expect(await adapter.startSession(START_REQUEST)).toEqual({
      outcome: 'refused',
      reason: 'agy guard: check failed after the run (exit 1; process-left)',
    });
    expect(adapter.takeAgyGuardChecks('att-1')).toMatchObject([
      { callPoint: 'before-run', outcome: 'clean', exitCode: 0, checks: [] },
      { callPoint: 'after-run', outcome: 'failed', exitCode: 1, durationMs: 900, checks: ['process-left'] },
    ]);
    expect(adapter.takeAgyGuardChecks('att-1')).toEqual([]);

    await adapter.startSession(START_REQUEST);
    expect(adapter.takeAgyGuardChecks('other')).toEqual([]);
    expect(adapter.takeAgyGuardChecks('att-1')).toMatchObject([{ callPoint: 'before-run', outcome: 'failed' }]);
  });

  it('keeps the checks of a start that throws', async () => {
    const guard = new ScriptedGuard([clean, clean]);
    const adapter = new AgyRunnerAdapter({ executor: new FakeExecutor([{ kind: 'throw', message: 'boom' }]), guard });
    await expect(adapter.startSession(START_REQUEST)).rejects.toThrow('boom');
    expect(adapter.takeAgyGuardChecks('att-1')).toHaveLength(2);
  });

  it('a busy or unavailable pre-check returns runner-unavailable and does not run the lane', async () => {
    const agy = new FakeExecutor([]);
    const guard = new ScriptedGuard([
      { outcome: 'busy', reason: 'busy' },
      { outcome: 'unavailable', reason: 'unavailable' },
    ]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard });
    expect(await adapter.startSession(START_REQUEST)).toEqual({
      outcome: 'runner-unavailable',
      reason: 'agy guard: busy, one agy lane at a time',
    });
    expect(await adapter.startSession(START_REQUEST)).toEqual({
      outcome: 'runner-unavailable',
      reason: 'agy guard: unavailable',
    });
    expect(agy.calls).toHaveLength(0);
  });

  it('a non-clean post-check refuses so the lane is not committed', async () => {
    for (const [post, reason] of [
      [changed, 'pinned hashes differ after the run (exit 1; pins-changed)'],
      [failed, 'check failed after the run (exit 1; process-left)'],
      [{ outcome: 'busy', reason: 'busy' }, 'check failed after the run'],
      [{ outcome: 'unavailable', reason: 'unavailable' }, 'check failed after the run'],
    ] as const) {
      const agy = new FakeExecutor([exit(0, SUCCESS_JSON)]);
      const adapter = new AgyRunnerAdapter({
        executor: agy,
        guard: new ScriptedGuard([{ outcome: 'clean' }, post]),
      });
      expect(await adapter.startSession(START_REQUEST)).toEqual({ outcome: 'refused', reason: `agy guard: ${reason}` });
    }
  });

  it('an agy-run that does not start still gets the post-check', async () => {
    const agy = new FakeExecutor([exit(75)]);
    const guard = new ScriptedGuard([{ outcome: 'clean' }, { outcome: 'clean' }]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard });
    const result = await adapter.startSession(START_REQUEST);
    expect(result.outcome).toBe('blocked');
    expect(guard.checks).toBe(2);
  });

  it('a blocked run stays blocked, with its reservation, whatever the post-check says', async () => {
    for (const first of [exit(null), exit(75)]) {
      for (const post of [
        changed,
        { outcome: 'unavailable', reason: 'unavailable' } as const,
        { outcome: 'busy', reason: 'busy' } as const,
        { outcome: 'clean' } as const,
      ]) {
        const guard = new ScriptedGuard([{ outcome: 'clean' }, post]);
        const adapter = new AgyRunnerAdapter({ executor: new FakeExecutor([first]), guard });
        const result = await adapter.startSession(START_REQUEST);
        expect(result.outcome).toBe('blocked');
        expect(guard.checks).toBe(2);
        // The reservation (worktree by attempt) is kept so reconcile or stop can resolve it.
        expect(
          (adapter as unknown as { worktreeByAttemptId: Map<string, string> }).worktreeByAttemptId.has('att-1'),
        ).toBe(true);
      }
    }
  });

  it('a non-started refusal is refused when the guard did not pass and kept otherwise', async () => {
    const failing = exit(1);
    for (const [post, reason] of [
      [changed, 'agy guard: pinned hashes differ after the run (exit 1; pins-changed)'],
      [failed, 'agy guard: check failed after the run (exit 1; process-left)'],
    ] as const) {
      const guard = new ScriptedGuard([{ outcome: 'clean' }, post]);
      expect(
        await new AgyRunnerAdapter({ executor: new FakeExecutor([failing]), guard }).startSession(START_REQUEST),
      ).toEqual({ outcome: 'refused', reason });
    }
    const down = new ScriptedGuard([{ outcome: 'clean' }, { outcome: 'unavailable', reason: 'x' }]);
    const kept = await new AgyRunnerAdapter({ executor: new FakeExecutor([failing]), guard: down }).startSession(
      START_REQUEST,
    );
    expect(kept.outcome).toBe('refused');
    expect(kept.outcome === 'refused' && kept.reason).not.toMatch(/^agy guard/);
  });

  it('a post-check that throws propagates so the caller reconciles', async () => {
    const guard = {
      checks: 0,
      check(): Promise<AgyGuardCheckResult> {
        this.checks += 1;
        return this.checks === 1 ? Promise.resolve({ outcome: 'clean' }) : Promise.reject(new Error('ssh down'));
      },
    };
    const adapter = new AgyRunnerAdapter({ executor: new FakeExecutor([exit(null)]), guard });
    await expect(adapter.startSession(START_REQUEST)).rejects.toThrow('ssh down');
  });

  it('a run that throws is checked afterwards and the error propagates', async () => {
    const agy = new FakeExecutor([{ kind: 'throw', message: 'boom' }]);
    const guard = new ScriptedGuard([{ outcome: 'clean' }, { outcome: 'clean' }]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard });
    await expect(adapter.startSession(START_REQUEST)).rejects.toThrow('boom');
    expect(guard.checks).toBe(2);
  });



  it('a second start while the first is in flight is refused without running anything', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agy = new FakeExecutor([exit(0, SUCCESS_JSON)]);
    const guard = new ScriptedGuard([{ outcome: 'clean' }, { outcome: 'clean' }]);
    const adapter = new AgyRunnerAdapter({ executor: agy, guard, sleep: () => gate });
    const first = adapter.startSession(START_REQUEST);
    await Promise.resolve();
    await Promise.resolve();
    const second = await adapter.startSession({ ...START_REQUEST, attemptId: 'att-2' });
    expect(second).toEqual({ outcome: 'runner-unavailable', reason: 'one agy lane at a time' });
    expect(guard.checks).toBeLessThanOrEqual(1);
    release?.();
    expect((await first).outcome).toBe('started');
  });

  it('the in-flight flag is cleared when start throws', async () => {
    const agy = new FakeExecutor([exit(0, SUCCESS_JSON), exit(0, SUCCESS_JSON)]);
    const guard = new ScriptedGuard([]);
    let calls = 0;
    const adapter = new AgyRunnerAdapter({
      executor: agy,
      guard,
      sleep: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('settle-failed')) : Promise.resolve();
      },
    });
    await expect(adapter.startSession(START_REQUEST)).rejects.toThrow('settle-failed');
    expect((await adapter.startSession(START_REQUEST)).outcome).toBe('started');
  });

  it('an adapter with no guard still starts without an ssh call', async () => {
    const agy = new FakeExecutor([exit(0, SUCCESS_JSON), exit(0, SUCCESS_JSON)]);
    const adapter = new AgyRunnerAdapter({ executor: agy });
    const [a, b] = await Promise.all([
      adapter.startSession(START_REQUEST),
      adapter.startSession({ ...START_REQUEST, attemptId: 'att-2' }),
    ]);
    expect([a.outcome, b.outcome]).toEqual(['started', 'started']);
    expect(agy.calls.every((call) => call.argv[0] !== 'ssh')).toBe(true);
  });
});
