import { describe, expect, it } from 'vitest';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import { LegacyDriverProbeAdapter } from './LegacyDriverProbeAdapter.adapter.js';

const PATTERN = 'fleet-conductor-driver --run';
const LOCK_PATH = '/state/driver.lock';
/** A row of another file, and a row of the same inode on another device. */
const OTHER_LOCK_TABLE = ['1: POSIX  ADVISORY  WRITE 1265878 fc:00:3811966 1073741824 1073742335', ''].join('\n');
/** The rows of the kernel's lock table for the lock file of the probe. */
const HELD_LOCK_TABLE = [
  '3: FLOCK  ADVISORY  WRITE 1265839 fc:00:1455855 0 EOF',
  '1: POSIX  ADVISORY  WRITE 1265878 fc:00:3811966 1073741824 1073742335',
  '3: -> FLOCK  ADVISORY  WRITE 1265840 fc:00:1455855 0 EOF',
  '',
].join('\n');

interface ScriptedRun {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
}

/** An executor that answers from a script and records every call it got. */
class ScriptedExecutor implements CommandExecutorPort {
  readonly calls: { readonly argv: readonly string[]; readonly options: CommandRunOptions | undefined }[] = [];

  constructor(private readonly answers: (argv: readonly string[]) => ScriptedRun | Error) {}

  async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv: [...argv], options });
    const answer = this.answers(argv);
    if (answer instanceof Error) throw answer;
    return {
      exitCode: answer.exitCode,
      signal: null,
      stdout: answer.stdout,
      stderr: answer.stderr ?? '',
    };
  }
}

function executorFor(answers: Record<string, ScriptedRun>): ScriptedExecutor {
  return new ScriptedExecutor((argv) => {
    const answer = answers[argv[0] ?? ''];
    return answer ?? new Error(`unexpected command: ${argv[0] ?? ''}`);
  });
}

describe('LegacyDriverProbeAdapter', () => {
  it('returns integer process count and lock state without leaking command output', async () => {
    const executor = executorFor({
      pgrep: { exitCode: 0, stdout: '4321\n8765\n' },
      stat: { exitCode: 0, stdout: '1455855\n' },
      cat: { exitCode: 0, stdout: OTHER_LOCK_TABLE },
    });
    const adapter = new LegacyDriverProbeAdapter({ executor, processPattern: PATTERN, lockPath: LOCK_PATH });

    const result = await adapter.probe();

    expect(result).toEqual({ outcome: 'ok', liveProcessCount: 2, lockHeld: false });
    const counted = result as { readonly liveProcessCount: number; readonly lockHeld: boolean };
    expect(typeof counted.liveProcessCount).toBe('number');
    expect(Number.isInteger(counted.liveProcessCount)).toBe(true);
    expect(counted.lockHeld).toBe(false);

    // Nothing that was read leaves the adapter: no PID, no pattern, no path.
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('4321');
    expect(serialised).not.toContain('8765');
    expect(serialised).not.toContain(PATTERN);
    expect(serialised).not.toContain(LOCK_PATH);
    expect(serialised).not.toContain('/proc/locks');
    expect(serialised).not.toContain('pgrep');

    // Every command is an explicit argv array; no shell is involved.
    expect(executor.calls.map((call) => call.argv)).toEqual([
      ['pgrep', '-f', '--', PATTERN],
      ['stat', '-L', '-c', '%i', '--', LOCK_PATH],
      ['cat', '/proc/locks'],
    ]);
  });

  it('returns unknown on executor error, timeout, or unparsable stdout', async () => {
    const thrown = new LegacyDriverProbeAdapter({
      executor: new ScriptedExecutor(() => new Error('spawn failed')),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await thrown.probe()).toEqual({ outcome: 'unknown', reason: 'probe-failed' });

    const timedOut = new LegacyDriverProbeAdapter({
      executor: executorFor({ pgrep: { exitCode: null, stdout: '' } }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await timedOut.probe()).toEqual({ outcome: 'unknown', reason: 'probe-failed' });

    const failed = new LegacyDriverProbeAdapter({
      executor: executorFor({ pgrep: { exitCode: 2, stdout: '' } }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await failed.probe()).toEqual({ outcome: 'unknown', reason: 'probe-failed' });

    const unparsable = new LegacyDriverProbeAdapter({
      executor: executorFor({ pgrep: { exitCode: 0, stdout: '4321\nnot-a-pid\n' } }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await unparsable.probe()).toEqual({ outcome: 'unknown', reason: 'unparsable-output' });

    const whitespaceOnly = new LegacyDriverProbeAdapter({
      executor: executorFor({ pgrep: { exitCode: 0, stdout: ' \n' } }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await whitespaceOnly.probe()).toEqual({ outcome: 'unknown', reason: 'unparsable-output' });

    const zeroPid = new LegacyDriverProbeAdapter({
      executor: executorFor({ pgrep: { exitCode: 0, stdout: '0\n' } }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await zeroPid.probe()).toEqual({ outcome: 'unknown', reason: 'unparsable-output' });

    const paddedStat = new LegacyDriverProbeAdapter({
      executor: executorFor({
        pgrep: { exitCode: 1, stdout: '' },
        stat: { exitCode: 0, stdout: ' 1455855 \n' },
        cat: { exitCode: 0, stdout: '' },
      }),
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await paddedStat.probe()).toEqual({ outcome: 'unknown', reason: 'lock-probe-failed' });
  });

  it('reads exit 1 as no process only when the output is empty', async () => {
    for (const stdout of [' ', '\n', '4321\n']) {
      const executor = executorFor({
        pgrep: { exitCode: 1, stdout },
        stat: { exitCode: 0, stdout: '1455855\n' },
        cat: { exitCode: 0, stdout: '' },
      });
      const adapter = new LegacyDriverProbeAdapter({ executor, processPattern: PATTERN, lockPath: LOCK_PATH });
      expect(await adapter.probe()).toEqual({ outcome: 'unknown', reason: 'unparsable-output' });
    }
    const failing = executorFor({
      pgrep: { exitCode: 1, stdout: '', stderr: 'cannot open the process list' },
      stat: { exitCode: 0, stdout: '1455855\n' },
      cat: { exitCode: 0, stdout: '' },
    });
    const adapter = new LegacyDriverProbeAdapter({ executor: failing, processPattern: PATTERN, lockPath: LOCK_PATH });
    expect(await adapter.probe()).toEqual({ outcome: 'unknown', reason: 'unparsable-output' });
  });

  it('finds a held lock by its inode without taking the lock or running flock', async () => {
    const executor = executorFor({
      pgrep: { exitCode: 1, stdout: '' },
      stat: { exitCode: 0, stdout: '1455855\n' },
      cat: { exitCode: 0, stdout: HELD_LOCK_TABLE },
    });
    const adapter = new LegacyDriverProbeAdapter({ executor, processPattern: PATTERN, lockPath: LOCK_PATH });

    expect(await adapter.probe()).toEqual({ outcome: 'ok', liveProcessCount: 0, lockHeld: true });

    // The lock is read, never taken: `flock` is never run and the lock file
    // is never created.
    expect(executor.calls.map((call) => call.argv[0])).toEqual(['pgrep', 'stat', 'cat']);
    expect(executor.calls.some((call) => call.argv.includes('flock'))).toBe(false);

    // Another inode is another lock: 145585 is not 1455855.
    const other = executorFor({
      pgrep: { exitCode: 1, stdout: '' },
      stat: { exitCode: 0, stdout: '145585\n' },
      cat: { exitCode: 0, stdout: HELD_LOCK_TABLE },
    });
    const otherAdapter = new LegacyDriverProbeAdapter({
      executor: other,
      processPattern: PATTERN,
      lockPath: LOCK_PATH,
    });
    expect(await otherAdapter.probe()).toEqual({ outcome: 'ok', liveProcessCount: 0, lockHeld: false });
  });

  it('returns unknown without running a command for an unusable process pattern', async () => {
    const executor = executorFor({ pgrep: { exitCode: 0, stdout: '' } });

    const tooLong = new LegacyDriverProbeAdapter({ executor, processPattern: 'x'.repeat(129), lockPath: LOCK_PATH });
    expect(await tooLong.probe()).toEqual({ outcome: 'unknown', reason: 'invalid-pattern' });

    const withNewline = new LegacyDriverProbeAdapter({ executor, processPattern: 'driver\nrm -rf /', lockPath: LOCK_PATH });
    expect(await withNewline.probe()).toEqual({ outcome: 'unknown', reason: 'invalid-pattern' });

    const empty = new LegacyDriverProbeAdapter({ executor, processPattern: '', lockPath: LOCK_PATH });
    expect(await empty.probe()).toEqual({ outcome: 'unknown', reason: 'invalid-pattern' });

    expect(executor.calls).toEqual([]);
  });
});
