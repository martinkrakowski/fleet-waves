import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { AGY_RUNNER_ENV_ALLOWLIST } from '../AgyRunnerAdapter.adapter.js';
import { AgyGuardAdapter } from '../AgyGuardAdapter.adapter.js';

const COMMAND = 'scripts/agy-lanes-host.sh --check-hashes';

interface RecordedCall {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

type Answer =
  | { readonly kind: 'exit'; readonly exitCode: number | null; readonly stdout?: string }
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
      stderr: '',
    });
  }
}

const exit = (exitCode: number | null, stdout?: string): Answer => ({
  kind: 'exit',
  exitCode,
  ...(stdout !== undefined ? { stdout } : {}),
});

function adapterFor(executor: CommandExecutorPort, sshAlias = 'guard-host', command = COMMAND) {
  return new AgyGuardAdapter({ executor, sshAlias, command });
}

describe('AgyGuardAdapter', () => {
  it('the guard ssh argv is exactly ssh, BatchMode, alias, command', async () => {
    const executor = new FakeExecutor([exit(0), exit(0)]);
    const guard = adapterFor(executor);

    expect(await guard.check()).toEqual({ outcome: 'clean' });
    expect(await guard.check()).toEqual({ outcome: 'clean' });

    expect(executor.calls).toHaveLength(2);
    for (const call of executor.calls) {
      expect(call.argv).toEqual(['ssh', '-o', 'BatchMode=yes', 'guard-host', COMMAND]);
      expect(call.argv[4]).toBe(COMMAND);
      expect(call.options).toBeUndefined();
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
      expect(await adapterFor(unused, alias, command).check()).toEqual({
        outcome: 'unavailable',
        reason: 'unavailable',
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

    expect(await guard.check()).toEqual({ outcome: 'clean' });
    expect(await guard.check()).toEqual({ outcome: 'busy', reason: 'busy' });
    expect(await guard.check()).toEqual({ outcome: 'changed', reason: 'changed' });
    expect(await guard.check()).toEqual({ outcome: 'changed', reason: 'changed' });
    expect(await guard.check()).toEqual({ outcome: 'unavailable', reason: 'unavailable' });
    expect(await guard.check()).toEqual({ outcome: 'unavailable', reason: 'unavailable' });
    expect(await guard.check()).toEqual({ outcome: 'unavailable', reason: 'unavailable' });
    expect(executor.calls).toHaveLength(7);
  });

  it('never stores or echoes guard output, the alias, the command or a thrown message', async () => {
    const leaked = `ghp_${'a'.repeat(36)} ${'x'.repeat(300)} guard-host ${COMMAND}`;
    const executor = new FakeExecutor([
      exit(1, leaked),
      exit(75, leaked),
      exit(null, leaked),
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
