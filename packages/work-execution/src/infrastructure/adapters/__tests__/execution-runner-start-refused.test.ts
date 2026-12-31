import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ExecutionRunnerAdapter } from '../ExecutionRunnerAdapter.adapter';

import type { SubprocessResult } from '../ExecutionRunnerAdapter.adapter';

type AdapterOptions = NonNullable<ConstructorParameters<typeof ExecutionRunnerAdapter>[0]>;
type StartRequest = Parameters<ExecutionRunnerAdapter['startSession']>[0];
type StartResult = Awaited<ReturnType<ExecutionRunnerAdapter['startSession']>>;
type SubprocessRunner = NonNullable<AdapterOptions['runSubprocess']>;

const request: StartRequest = {
  attemptId: 'att-1',
  worktreePath: '/tmp/fleet-test-worktree',
  briefPackagePath: '/tmp/fleet-test-worktree/.lane/brief.md',
  baseCommit: 'abc123',
  stepLimit: 50,
  timeLimitSeconds: 3600,
  modelAssignment: { model: 'provider/model' },
  requiredCapabilities: {
    source: 'legacy-asserted',
    filesystemScope: 'scoped-worktree',
    networkEgressRestricted: true,
    cpuAndMemoryLimited: true,
    processTreeTermination: true,
    authoritativeCompletion: true,
    artifactPersistence: true,
  },
};

const SID = 'ses_abc123';

/** The abort notice `bin/ocm-run` prints on stderr when it cleaned a session up. */
const ABORT_LINE = `ocm-run: aborted the session ${SID}\n`;

/** The status lookup's answer: nothing runs in the worktree. */
const STATUS_IDLE = {
  exitCode: 0,
  stdout: 'ocm-run: nothing is running in /tmp/fleet-test-worktree',
  stderr: '',
};

/** The closed provider codes a refused start may carry. */
const PROVIDER_CODES = ['provider-billing', 'provider-auth', 'rate-limit'] as const;

/** One runner answer: the exit code and the two output streams, as the runner wrote them. */
interface FakeAnswer {
  readonly exitCode?: unknown;
  readonly stdout?: unknown;
  readonly stderr?: unknown;
}

/**
 * The provider code a typed result carries, or null: a refusal of a start is
 * exactly that code and nothing else.
 */
function providerCodeOf(result: StartResult): string | null {
  const reason =
    result.outcome === 'runner-unavailable' || result.outcome === 'refused' ? result.reason : null;
  return reason !== null && (PROVIDER_CODES as readonly string[]).includes(reason) ? reason : null;
}

/** The start of a fake runner: the first answer is the start, the second the status lookup. */
async function startWith(
  answer: FakeAnswer,
  status: FakeAnswer = STATUS_IDLE,
  options: Omit<AdapterOptions, 'runSubprocess'> = {},
): Promise<StartResult> {
  const answers = [answer, status];
  let cursor = 0;
  const runSubprocess: SubprocessRunner = async () => {
    const next = answers[Math.min(cursor, answers.length - 1)]!;
    cursor += 1;
    return next as unknown as SubprocessResult;
  };
  const adapter = new ExecutionRunnerAdapter({ ...options, runSubprocess });
  return adapter.startSession(request);
}

describe("ExecutionRunnerAdapter: the start-refused line of the process's own stdout", () => {
  it("reads the provider code from the one start-refused line of the process's own stdout", async () => {
    for (const code of PROVIDER_CODES) {
      const result = await startWith({
        exitCode: 76,
        stdout: `start-refused: ${code}\n`,
        stderr: ABORT_LINE,
      });
      expect(result).toEqual({ outcome: 'runner-unavailable', reason: code });
    }
  });

  it('reads a model-missing refusal as a start that did not happen, unless the status lists a session', async () => {
    const answer = { exitCode: 76, stdout: 'start-refused: model-missing\n', stderr: ABORT_LINE };
    const result = await startWith(answer);
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'model-missing' });
    expect(providerCodeOf(result)).toBeNull();
    const listed = await startWith(answer, { exitCode: 3, stdout: 'ses_other1\n', stderr: '' });
    expect(listed.outcome).toBe('unknown');
    const listedOnZero = await startWith(answer, {
      exitCode: 0,
      stdout: 'ocm-run: running in /tmp/fleet-test-worktree:\nses_other1\n',
      stderr: '',
    });
    expect(listedOnZero.outcome).toBe('unknown');
    const unreadable = await startWith(answer, { exitCode: 1, stdout: '', stderr: '' });
    expect(unreadable.outcome).toBe('unknown');

    const onStderr = await startWith({
      exitCode: 76,
      stdout: '',
      stderr: 'start-refused: model-missing\n',
    });
    expect(onStderr.outcome).toBe('unknown');
    expect(onStderr.outcome === 'unknown' ? onStderr.reason : '').not.toBe('model-missing');

    const repeated = await startWith({
      exitCode: 76,
      stdout: 'start-refused: model-missing\nstart-refused: model-missing\n',
      stderr: ABORT_LINE,
    });
    expect(repeated.outcome).toBe('runner-unavailable');
    expect(repeated.outcome === 'runner-unavailable' ? repeated.reason : '').not.toBe('model-missing');

    const extraText = await startWith({
      exitCode: 76,
      stdout: 'start-refused: model-missing extra\n',
      stderr: ABORT_LINE,
    });
    expect(extraText.outcome).toBe('runner-unavailable');
    expect(extraText.outcome === 'runner-unavailable' ? extraText.reason : '').not.toBe('model-missing');

    const wrongExit = await startWith({
      exitCode: 75,
      stdout: 'start-refused: model-missing\n',
      stderr: ABORT_LINE,
    });
    expect(wrongExit.outcome).toBe('blocked');
    expect(wrongExit.outcome === 'blocked' ? wrongExit.reason : '').not.toBe('model-missing');
  });

  it('never reads a model-missing refusal from a status answer that does not state that no session runs', async () => {
    const answer = { exitCode: 76, stdout: 'start-refused: model-missing\n', stderr: ABORT_LINE };
    const statuses: readonly FakeAnswer[] = [
      { exitCode: 0, stdout: '', stderr: '' },
      { exitCode: 0, stdout: 'garbage', stderr: '' },
      { exitCode: 0, stdout: 'ocm-run: running in /tmp/fleet-test-worktree:\n', stderr: '' },
    ];
    for (const status of statuses) {
      const result = await startWith(answer, status);
      expect(result.outcome).toBe('unknown');
      expect(result).not.toEqual({ outcome: 'runner-unavailable', reason: 'model-missing' });
    }
  });

  it('reads the refusal in the largest output the launcher line scan can cover', async () => {
    const line = ' '.repeat(4096);
    const code = 'start-refused: provider-billing';
    const tail = `${' '.repeat(4096 - code.length)}${code}`;
    const stdout = `${Array.from({ length: 1023 }, () => line).join('\n')}\n${tail}\n`;
    const result = await startWith({ exitCode: 76, stdout, stderr: ABORT_LINE });
    expect(stdout.length).toBeGreaterThan(4_194_304);
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'provider-billing' });
  });

  it('ignores the line on stderr, a repeated line and a line whose exit code is not 76', async () => {
    const onStderr = await startWith({
      exitCode: 76,
      stdout: '',
      stderr: 'start-refused: provider-billing\n',
    });
    expect(onStderr).toEqual({
      outcome: 'unknown',
      reason: 'step1-nonzero-exit; status: status reports nothing running',
    });

    const repeated = await startWith({
      exitCode: 76,
      stdout: 'start-refused: provider-billing\nstart-refused: provider-billing\n',
      stderr: ABORT_LINE,
    });
    expect(repeated.outcome).toBe('runner-unavailable');
    expect(providerCodeOf(repeated)).toBeNull();

    const wrongExit = await startWith({
      exitCode: 1,
      stdout: 'start-refused: provider-billing\n',
      stderr: ABORT_LINE,
    });
    expect(wrongExit.outcome).toBe('runner-unavailable');
    expect(providerCodeOf(wrongExit)).toBeNull();

    const zeroExit = await startWith({
      exitCode: 0,
      stdout: 'start-refused: provider-billing\n',
      stderr: ABORT_LINE,
    });
    expect(zeroExit.outcome).toBe('runner-unavailable');
    expect(providerCodeOf(zeroExit)).toBeNull();
  });

  it('never guesses a refusal from another line, surrounding text or an unknown code', async () => {
    const stdouts = [
      'start-refused: provider-billing\nextra\n',
      'extra start-refused: provider-billing\n',
      'start-refused: provider-billing extra\n',
      'start-refused: unknown-code\n',
    ];
    for (const stdout of stdouts) {
      const result = await startWith({ exitCode: 76, stdout, stderr: ABORT_LINE });
      expect(result.outcome).toBe('runner-unavailable');
      expect(providerCodeOf(result)).toBeNull();
    }
  });

  it('reads an unreadable runner answer as unknown without throwing or a provider code', async () => {
    let getterRan = false;
    const poison = (): never => {
      getterRan = true;
      throw new Error('hostile');
    };
    const answers: readonly unknown[] = [
      null,
      76,
      new Proxy({}, { get: () => { throw new Error('hostile'); } }),
      { get exitCode() { return poison(); }, stdout: 'start-refused: provider-billing', stderr: '' },
      { exitCode: 76, get stdout() { return poison(); }, stderr: '' },
      { exitCode: 76.5, stdout: 'start-refused: provider-billing', stderr: '' },
      JSON.parse('{"exitCode":76,"stdout":"start-refused: provider-billing","stderr":"","__proto__":{}}'),
    ];
    for (const answer of answers) {
      const result = await startWith(answer as FakeAnswer);
      expect(result.outcome).toBe('unknown');
      expect(providerCodeOf(result)).toBeNull();
    }
    expect(getterRan).toBe(false);
  });

  it('rejects the whole answer when an answer field is missing or malformed', async () => {
    const malformedAnswers: readonly FakeAnswer[] = [
      { exitCode: 76, stdout: 'start-refused: provider-billing' },
      { exitCode: 76, stdout: 'start-refused: provider-billing', stderr: null },
      { exitCode: 76, stdout: 'start-refused: provider-billing', stderr: 42 },
      { exitCode: '76', stdout: 'start-refused: provider-billing', stderr: '' },
      { exitCode: 76, stdout: 'start-refused: provider-billing', stderr: undefined },
    ];
    for (const answer of malformedAnswers) {
      const result = await startWith(answer);
      expect(result.outcome).toBe('unknown');
      expect(result.outcome === 'unknown' ? result.reason : '').not.toContain('provider-billing');
      expect(providerCodeOf(result)).toBeNull();
    }
  });

  it('never reads the detached log to decide a refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'start-refused-log-'));
    const previous = process.env['TMPDIR'];
    process.env['TMPDIR'] = dir;
    try {
      // The shared-temp log any process of the same user may write: a provider
      // error event of a session, in the file the launcher would have written.
      writeFileSync(
        join(dir, `ocm-run.${SID}.forged`),
        `${JSON.stringify({ type: 'error', error: { status: 402, message: 'credit balance' } })}\n`,
      );
      const result = await startWith({ exitCode: 1, stdout: '', stderr: ABORT_LINE });
      expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
    } finally {
      if (previous === undefined) {
        delete process.env['TMPDIR'];
      } else {
        process.env['TMPDIR'] = previous;
      }
    }

    const asked: string[] = [];
    const injected = await startWith(
      { exitCode: 1, stdout: '', stderr: ABORT_LINE },
      STATUS_IDLE,
      {
        readDetachedStartLog: async (sessionId) => {
          asked.push(sessionId);
          return `${JSON.stringify({ type: 'error', error: { status: 402, message: 'credit balance' } })}\n`;
        },
      },
    );
    expect(asked).toEqual([]);
    expect(injected).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
  });

  it("keeps today's path for a launcher with no line", async () => {
    const result = await startWith({ exitCode: 1, stdout: '', stderr: ABORT_LINE });
    expect(result).toEqual({ outcome: 'runner-unavailable', reason: 'step1-nonzero-exit' });
  });

  it('never turns a hostile stdout into a refusal', async () => {
    let getterRan = false;
    const hostileStdouts: readonly unknown[] = [
      null,
      undefined,
      42,
      'x'.repeat(100_000),
      'x'.repeat(5_000_000),
      { length: 2 ** 40, 0: 'start-refused: provider-billing' },
      (() => {
        const lines = ['start-refused: provider-billing'];
        delete lines[0];
        return lines;
      })(),
      new Proxy({}, { get: () => { throw new Error('hostile'); } }),
      {
        get length(): number {
          getterRan = true;
          throw new Error('hostile');
        },
      },
    ];
    for (const stdout of hostileStdouts) {
      const result = await startWith({ exitCode: 76, stdout, stderr: ABORT_LINE });
      expect(providerCodeOf(result)).toBeNull();
    }
    expect(getterRan).toBe(false);
  });
});
