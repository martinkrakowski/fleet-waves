// Lane CO17: BriefAuthoringAdapter seat session tests (fake executor, real temp directories).
import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fs, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { containsSecretShape } from '@fleet/shared';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import type { BriefAuthorSessionRequest } from '../../../application/ports/out/BriefAuthoringPort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../../application/ports/out/CommandExecutorPort.out-port.js';
import { BriefAuthoringAdapter } from '../BriefAuthoringAdapter.adapter.js';

const COMMIT = 'c'.repeat(40);
const SESSION_KEY = `brief-author/wo-1/lane-1@${COMMIT.slice(0, 12)}`;
const STEM = `brief-author__4-wo-1__6-lane-1@${COMMIT.slice(0, 12)}`;
const RETRY_KEY = `${SESSION_KEY}/retry`;
const RETRY_STEM = `${STEM}__retry`;
const RETRY_FIELDS = { sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT' };
const SEAT_COMMAND = ['seat-bin', '--model', '{model}', '--prompt', '{promptFile}'] as const;

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

interface Call {
  readonly argv: readonly string[];
  readonly options: CommandRunOptions | undefined;
}

class FakeExecutor implements CommandExecutorPort {
  public readonly calls: Call[] = [];
  public head = COMMIT;
  /** Runs at the start of every executor call (the checkout check and the seat alike). */
  public onCall: (() => Promise<void>) | undefined;
  public seat: CommandRunResult = { exitCode: 0, signal: null, stdout: '===NOTES===\nn\n===DISPATCH===\nbody\n', stderr: '' };

  public async run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ argv, options });
    await this.onCall?.();
    if (argv.includes('rev-parse')) {
      return { exitCode: 0, signal: null, stdout: `${this.head}\n`, stderr: '' };
    }
    return this.seat;
  }

  public get seatCalls(): Call[] {
    return this.calls.filter((call) => !call.argv.includes('rev-parse'));
  }
}

interface Setup {
  readonly root: string;
  readonly checkout: string;
  readonly briefsDir: string;
  readonly executor: FakeExecutor;
  readonly request: BriefAuthorSessionRequest;
}

async function setup(): Promise<Setup> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-brief-seat-')));
  roots.push(root);
  const checkout = path.join(root, 'checkout');
  const briefsDir = path.join(root, 'briefs');
  await fs.mkdir(checkout);
  return {
    root, checkout, briefsDir,
    executor: new FakeExecutor(),
    request: {
      sessionKey: SESSION_KEY, workOrderId: 'wo-1', laneId: 'lane-1', baseCommit: COMMIT,
      checkoutPath: checkout, briefsDir, prompt: 'FACT PACK PROMPT', model: 'author-model',
    },
  };
}

function adapterFor(executor: CommandExecutorPort, options: { seatCommand?: readonly string[]; maxAnswerBytes?: number } = {}) {
  return new BriefAuthoringAdapter({ seatCommand: SEAT_COMMAND, executor, ...options });
}

describe('BriefAuthoringAdapter seat session', () => {
  it('runs one seat session per brief in the pinned checkout and records the raw answer', async () => {
    const s = await setup();
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
    const call = s.executor.seatCalls[0];
    expect(call?.argv).toEqual(['seat-bin', '--model', 'author-model', '--prompt', path.join(s.briefsDir, `${STEM}.prompt.md`)]);
    expect(call?.options?.cwd).toBe(s.checkout);
    expect(call?.options?.timeoutMs).toBe(900_000);
    expect(call?.options?.maxBufferBytes).toBeGreaterThanOrEqual(262_144);
    expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.answer.md`), 'utf8')).toBe(s.executor.seat.stdout);
    expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.prompt.md`), 'utf8')).toBe('FACT PACK PROMPT');
    const intent = JSON.parse(await fs.readFile(path.join(s.briefsDir, `${STEM}.intent.json`), 'utf8')) as Record<string, unknown>;
    expect(intent.sessionKey).toBe(SESSION_KEY);
    expect(typeof intent.startedAt).toBe('string');
  });

  it('a repeat with the same session key returns the recorded answer and runs no second session', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const first = await adapter.authorBriefSession(s.request);
    const callsAfterFirst = s.executor.calls.length;
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'a different answer', stderr: '' };
    const second = await adapter.authorBriefSession(s.request);
    expect(second).toEqual(first);
    expect(s.executor.calls).toHaveLength(callsAfterFirst);
  });

  it('a session interrupted before its answer is recoverable on the next call', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(path.join(s.briefsDir, `${STEM}.intent.json`), '{"sessionKey":"x","startedAt":"t"}\n', 'utf8');
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
  });

  it('an unreadable recorded answer is unknown, never an empty brief', async () => {
    const s = await setup();
    await fs.mkdir(path.join(s.briefsDir, `${STEM}.answer.md`), { recursive: true });
    const adapter = adapterFor(s.executor);
    await expect(adapter.authorBriefSession(s.request)).rejects.toThrow('recorded brief answer is unreadable');
    expect(s.executor.calls).toHaveLength(0);
    await fs.rm(path.join(s.briefsDir, `${STEM}.answer.md`), { recursive: true });
    await fs.writeFile(path.join(s.briefsDir, `${STEM}.answer.md`), '  \n', 'utf8');
    await expect(adapter.authorBriefSession(s.request)).rejects.toThrow('recorded brief answer is unreadable');
    expect(s.executor.calls).toHaveLength(0);
  });

  it('refuses when the checkout is missing', async () => {
    const s = await setup();
    const result = await adapterFor(s.executor).authorBriefSession({ ...s.request, checkoutPath: path.join(s.root, 'absent') });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'checkout-unavailable' });
    expect(s.executor.calls).toHaveLength(0);
  });

  it('refuses when the checkout is not at the pinned commit', async () => {
    const s = await setup();
    s.executor.head = 'd'.repeat(40);
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'checkout-not-pinned' });
    expect(s.executor.seatCalls).toHaveLength(0);
    await expect(fs.stat(path.join(s.briefsDir, `${STEM}.answer.md`))).rejects.toThrow();
  });

  it('a timed-out session is refused and leaves no answer behind', async () => {
    const s = await setup();
    s.executor.seat = {
      exitCode: null, signal: 'SIGTERM', stdout: 'partial', stderr: '',
      error: 'command exceeded its 900000ms timeout and its process tree was killed',
      errorCode: 'timeout', commandEnded: true,
    };
    const result = await adapterFor(s.executor).authorBriefSession({ ...s.request, timeoutMs: 99_999_999 });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-timeout' });
    expect(s.executor.seatCalls[0]?.options?.timeoutMs).toBe(3_600_000);
    await expect(fs.stat(path.join(s.briefsDir, `${STEM}.answer.md`))).rejects.toThrow();
    await expect(fs.stat(path.join(s.briefsDir, `${STEM}.intent.json`))).rejects.toThrow();
    s.executor.seat = { exitCode: 1, signal: null, stdout: '', stderr: '' };
    expect(await adapterFor(s.executor).authorBriefSession(s.request)).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    expect(s.executor.seatCalls).toHaveLength(2);
  });

  it('an empty seat answer is refused, never an empty brief', async () => {
    const s = await setup();
    s.executor.seat = { exitCode: 0, signal: null, stdout: ' \n\t', stderr: '' };
    expect(await adapterFor(s.executor).authorBriefSession(s.request)).toEqual({ outcome: 'unavailable', reason: 'session-empty' });
    await expect(fs.stat(path.join(s.briefsDir, `${STEM}.answer.md`))).rejects.toThrow();
  });

  it('an oversized answer is refused, never truncated silently', async () => {
    const s = await setup();
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'x'.repeat(101), stderr: '' };
    const result = await adapterFor(s.executor, { maxAnswerBytes: 100 }).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-output-too-large' });
    await expect(fs.stat(path.join(s.briefsDir, `${STEM}.answer.md`))).rejects.toThrow();
  });

  const UNUSABLE_RUNS = [
    ['a non-zero exit', (s: Setup) => {
      s.executor.seat = { exitCode: 1, signal: null, stdout: '', stderr: '' };
    }, 'session-failed'],
    ['a timeout whose command ended', (s: Setup) => {
      s.executor.seat = {
        exitCode: null, signal: 'SIGTERM', stdout: 'partial', stderr: '',
        error: 'command exceeded its 900000ms timeout and its process tree was killed',
        errorCode: 'timeout', commandEnded: true,
      };
    }, 'session-timeout'],
    ['an empty answer', (s: Setup) => {
      s.executor.seat = { exitCode: 0, signal: null, stdout: ' \n\t', stderr: '' };
    }, 'session-empty'],
    ['an oversized answer', (s: Setup) => {
      s.executor.seat = { exitCode: 0, signal: null, stdout: 'x'.repeat(101), stderr: '' };
    }, 'session-output-too-large'],
    ['an executor that throws', (s: Setup) => {
      const original = s.executor.run.bind(s.executor);
      s.executor.run = async (argv, options) => {
        if (argv.includes('rev-parse')) return original(argv, options);
        s.executor.calls.push({ argv, options });
        throw new Error('executor crashed');
      };
    }, 'session-failed'],
  ] as const;

  it.each(UNUSABLE_RUNS)(
    'a seat run without a usable answer releases its claim, so the next call runs its seat at once: %s',
    async (_name, fail, reason) => {
      const s = await setup();
      const originalRun = s.executor.run.bind(s.executor);
      const adapter = adapterFor(s.executor, { maxAnswerBytes: 100 });
      fail(s);
      expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'unavailable', reason });
      expect(s.executor.seatCalls).toHaveLength(1);
      await expect(fs.stat(path.join(s.briefsDir, `${STEM}.intent.json`))).rejects.toThrow();
      await expect(fs.stat(path.join(s.briefsDir, `${STEM}.prompt.md`))).rejects.toThrow();
      s.executor.run = originalRun;
      s.executor.seat = { exitCode: 0, signal: null, stdout: 'GOOD', stderr: '' };
      expect(await adapter.authorBriefSession({ ...s.request, model: 'next-model' }))
        .toEqual({ outcome: 'answered', answer: 'GOOD' });
      expect(s.executor.seatCalls).toHaveLength(2);
      expect(s.executor.seatCalls[1]?.argv).toEqual([
        'seat-bin', '--model', 'next-model', '--prompt', path.join(s.briefsDir, `${STEM}.prompt.md`),
      ]);
    },
  );

  it('a failed checkout check releases its claim, so the next call with a good checkout runs the seat', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const failures = [
      { reason: 'checkout-unavailable', checkoutPath: path.join(s.root, 'absent'), head: COMMIT },
      { reason: 'checkout-not-pinned', checkoutPath: s.checkout, head: 'd'.repeat(40) },
    ] as const;
    for (const failure of failures) {
      s.executor.head = failure.head;
      expect(await adapter.authorBriefSession({ ...s.request, checkoutPath: failure.checkoutPath }))
        .toEqual({ outcome: 'unavailable', reason: failure.reason });
      await expect(fs.stat(path.join(s.briefsDir, `${STEM}.intent.json`))).rejects.toThrow();
      await expect(fs.stat(path.join(s.briefsDir, `${STEM}.prompt.md`))).rejects.toThrow();
    }
    s.executor.head = COMMIT;
    expect(await adapter.authorBriefSession(s.request))
      .toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
  });

  it('a timed-out run that may still be running keeps its claim', async () => {
    for (const commandEnded of [undefined, false]) {
      const s = await setup();
      s.executor.seat = {
        exitCode: null, signal: null, stdout: 'partial', stderr: '',
        error: 'command exceeded its 900000ms timeout',
        errorCode: 'timeout',
        ...(commandEnded === undefined ? {} : { commandEnded }),
      };
      expect(await adapterFor(s.executor).authorBriefSession(s.request))
        .toEqual({ outcome: 'unavailable', reason: 'session-timeout' });
      const intent = await fs.readFile(path.join(s.briefsDir, `${STEM}.intent.json`), 'utf8');
      const next = new FakeExecutor();
      expect(await adapterFor(next).authorBriefSession(s.request))
        .toEqual({ outcome: 'unavailable', reason: 'session-failed' });
      expect(next.seatCalls).toHaveLength(0);
      expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.intent.json`), 'utf8')).toBe(intent);
    }
  });

  it('an output overrun keeps its claim unless the command ended, and releases it when it did', async () => {
    for (const commandEnded of [undefined, true]) {
      const s = await setup();
      s.executor.seat = {
        exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '',
        error: 'output limit exceeded', errorCode: 'max-buffer',
        ...(commandEnded === undefined ? {} : { commandEnded }),
      };
      expect(await adapterFor(s.executor).authorBriefSession(s.request))
        .toEqual({ outcome: 'unavailable', reason: 'session-timeout' });
      const intentPath = path.join(s.briefsDir, `${STEM}.intent.json`);
      if (commandEnded === true) {
        await expect(fs.stat(intentPath)).rejects.toThrow();
        s.executor.seat = { exitCode: 0, signal: null, stdout: 'AFTER', stderr: '' };
        expect(await adapterFor(s.executor).authorBriefSession(s.request))
          .toEqual({ outcome: 'answered', answer: 'AFTER' });
        expect(s.executor.seatCalls).toHaveLength(2);
      } else {
        const intent = await fs.readFile(intentPath, 'utf8');
        const next = new FakeExecutor();
        expect(await adapterFor(next).authorBriefSession(s.request))
          .toEqual({ outcome: 'unavailable', reason: 'session-failed' });
        expect(next.seatCalls).toHaveLength(0);
        expect(await fs.readFile(intentPath, 'utf8')).toBe(intent);
      }
    }
  });

  it('an uncoded timeout keeps its claim, so an immediate second call is refused', async () => {
    const s = await setup();
    s.executor.seat = {
      exitCode: null, signal: null, stdout: '', stderr: '',
      error: 'command timeout',
    };
    expect(await adapterFor(s.executor).authorBriefSession(s.request))
      .toEqual({ outcome: 'unavailable', reason: 'session-timeout' });
    const intentPath = path.join(s.briefsDir, `${STEM}.intent.json`);
    const intent = await fs.readFile(intentPath, 'utf8');
    const next = new FakeExecutor();
    expect(await adapterFor(next).authorBriefSession(s.request))
      .toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    expect(next.seatCalls).toHaveLength(0);
    expect(await fs.readFile(intentPath, 'utf8')).toBe(intent);
  });

  it('a typed timeout or overrun code without an error description keeps its claim', async () => {
    for (const errorCode of ['timeout', 'max-buffer'] as const) {
      const s = await setup();
      s.executor.seat = {
        exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', errorCode,
      };
      expect(await adapterFor(s.executor).authorBriefSession(s.request))
        .toEqual({ outcome: 'unavailable', reason: 'session-timeout' });
      const intentPath = path.join(s.briefsDir, `${STEM}.intent.json`);
      const intent = await fs.readFile(intentPath, 'utf8');
      const next = new FakeExecutor();
      expect(await adapterFor(next).authorBriefSession(s.request))
        .toEqual({ outcome: 'unavailable', reason: 'session-failed' });
      expect(next.seatCalls).toHaveLength(0);
      expect(await fs.readFile(intentPath, 'utf8')).toBe(intent);
    }
  });

  it('the pinned-commit check runs git with no network, no hooks and no lazy fetch', async () => {
    const s = await setup();
    await adapterFor(s.executor).authorBriefSession(s.request);
    const git = s.executor.calls.find((call) => call.argv.includes('rev-parse'));
    expect(git?.argv.slice(0, 6)).toEqual([
      'env', 'GIT_NO_LAZY_FETCH=1', 'GIT_ALLOW_PROTOCOL=none', 'GIT_TERMINAL_PROMPT=0',
      'GIT_NO_REPLACE_OBJECTS=1', expect.stringMatching(/^GIT_GRAFT_FILE=\/nonexistent\//),
    ]);
    expect(git?.argv).toEqual(expect.arrayContaining([
      'git', '--no-replace-objects', 'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.allow=never',
    ]));
    expect(git?.argv.slice(-4)).toEqual(['-C', s.checkout, 'rev-parse', 'HEAD']);
    expect(git?.argv.slice(-3)).toEqual([s.checkout, 'rev-parse', 'HEAD']);
    expect(git?.options?.timeoutMs).toBeGreaterThan(0);
  });

  it('writes only inside the briefs directory', async () => {
    const s = await setup();
    await adapterFor(s.executor).authorBriefSession(s.request);
    expect((await fs.readdir(s.briefsDir)).sort()).toEqual([`${STEM}.answer.md`, `${STEM}.intent.json`, `${STEM}.prompt.md`]);
    expect((await fs.readdir(s.root)).sort()).toEqual(['briefs', 'checkout']);
    expect(await fs.readdir(s.checkout)).toEqual([]);
  });

  it('a session command with an unknown placeholder is refused', async () => {
    const s = await setup();
    for (const command of [
      ['seat-bin', '{promptFile}', '{secret}'],
      ['seat-bin', '--model', '{model}'],
      ['seat-bin', '{promptFile}', '{promptFile}'],
      ['seat-bin', '{variant}', '{promptFile}'],
    ]) {
      const result = await adapterFor(s.executor, { seatCommand: command }).authorBriefSession(s.request);
      expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    }
    expect(s.executor.calls).toHaveLength(0);
    const unconfigured = await new BriefAuthoringAdapter({ executor: s.executor }).authorBriefSession(s.request);
    expect(unconfigured).toEqual({ outcome: 'unavailable', reason: 'seat-command-not-configured' });
  });

  it('a pre-existing symlink at the intent-file path is never followed', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    const decoy = path.join(s.root, 'decoy-intent.json');
    // Live-looking intent planted outside the briefs directory. Following the
    // symlink would make the claim look live and refuse instead of running.
    const decoyContent = `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: new Date().toISOString() })}\n`;
    await fs.writeFile(decoy, decoyContent, 'utf8');
    await fs.symlink(decoy, path.join(s.briefsDir, `${STEM}.intent.json`));
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
    expect(await fs.readFile(decoy, 'utf8')).toBe(decoyContent);
    const intent = JSON.parse(await fs.readFile(path.join(s.briefsDir, `${STEM}.intent.json`), 'utf8')) as Record<string, unknown>;
    expect(intent.sessionKey).toBe(SESSION_KEY);
  });

  it('a symlinked briefsDir is refused and nothing is written through the link', async () => {
    const s = await setup();
    const realBriefs = path.join(s.root, 'real-briefs');
    await fs.mkdir(realBriefs);
    await fs.symlink(realBriefs, s.briefsDir);
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(realBriefs)).toEqual([]);
  });

  it('a symlinked recorded answer is refused and its target is never read', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    const secret = path.join(s.root, 'secret.txt');
    await fs.writeFile(secret, 'outside content', 'utf8');
    await fs.symlink(secret, path.join(s.briefsDir, `${STEM}.answer.md`));
    await expect(adapterFor(s.executor).authorBriefSession(s.request)).rejects.toThrow('recorded brief answer is unreadable');
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readFile(secret, 'utf8')).toBe('outside content');
  });

  it('a symlinked prompt file is refused and its target is never written', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    const target = path.join(s.root, 'target.txt');
    await fs.writeFile(target, 'untouched', 'utf8');
    await fs.symlink(target, path.join(s.briefsDir, `${STEM}.prompt.md`));
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    expect(s.executor.seatCalls).toHaveLength(0);
    expect(await fs.readFile(target, 'utf8')).toBe('untouched');
  });

  it('a briefsDir under a regular file (uninspectable component) is refused', async () => {
    const s = await setup();
    await fs.writeFile(path.join(s.root, 'notdir'), 'x', 'utf8');
    const request = { ...s.request, briefsDir: path.join(s.root, 'notdir', 'briefs') };
    const result = await adapterFor(s.executor).authorBriefSession(request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
  });

  it('a relative briefsDir is refused', async () => {
    const s = await setup();
    const result = await adapterFor(s.executor).authorBriefSession({ ...s.request, briefsDir: 'relative/briefs' });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
  });

  it('a symlinked parent of an existing briefsDir is refused and nothing is written through it', async () => {
    const s = await setup();
    const realParent = path.join(s.root, 'real-parent');
    await fs.mkdir(path.join(realParent, 'briefs'), { recursive: true });
    const linkedParent = path.join(s.root, 'linked-parent');
    await fs.symlink(realParent, linkedParent);
    const request = { ...s.request, briefsDir: path.join(linkedParent, 'briefs') };
    const result = await adapterFor(s.executor).authorBriefSession(request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(path.join(realParent, 'briefs'))).toEqual([]);
  });

  it('a symlinked parent of a briefsDir that does not exist yet is refused and none is created', async () => {
    const s = await setup();
    const realParent = path.join(s.root, 'real-parent');
    await fs.mkdir(realParent);
    const linkedParent = path.join(s.root, 'linked-parent');
    await fs.symlink(realParent, linkedParent);
    const request = { ...s.request, briefsDir: path.join(linkedParent, 'deep', 'briefs') };
    const result = await adapterFor(s.executor).authorBriefSession(request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(realParent)).toEqual([]);
  });

  it('a briefsDir with a dot-dot segment is refused', async () => {
    const s = await setup();
    const request = { ...s.request, briefsDir: `${s.root}/elsewhere/../briefs` };
    const result = await adapterFor(s.executor).authorBriefSession(request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(s.root)).toEqual(['checkout']);
  });

  it('a briefsDir that does not exist yet, under real directories, is created and used', async () => {
    const s = await setup();
    const request = { ...s.request, briefsDir: path.join(s.root, 'fresh', 'briefs') };
    const result = await adapterFor(s.executor).authorBriefSession(request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(await fs.readFile(path.join(request.briefsDir, `${STEM}.answer.md`), 'utf8')).toBe(s.executor.seat.stdout);
  });

  it('concurrent retries on a stale intent run the seat exactly once', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(path.join(s.briefsDir, `${STEM}.intent.json`), '{"sessionKey":"x","startedAt":"t"}\n', 'utf8');
    const adapter = adapterFor(s.executor);
    // The call that wins the claim is held inside its first executor call until the other call has been
    // answered, so the other call always meets a live claim. Without the hold, the winner could finish and
    // record its answer first, and the other call would replay that answer: a correct outcome, but then the
    // refusal this test pins would depend on scheduling.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.executor.onCall = () => held;
    const first = adapter.authorBriefSession(s.request);
    const second = adapter.authorBriefSession(s.request);
    expect(await Promise.race([first, second])).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    release();
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r.outcome === 'answered')).toEqual([
      { outcome: 'answered', answer: s.executor.seat.stdout },
    ]);
    expect(results.filter((r) => r.outcome === 'unavailable')).toEqual([
      { outcome: 'unavailable', reason: 'session-failed' },
    ]);
    expect(s.executor.seatCalls).toHaveLength(1);
  });

  it('a retry runs its own seat session under the retry stem and leaves the first record untouched', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    await adapter.authorBriefSession(s.request);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    const retry = await adapter.authorBriefSession({
      ...s.request, sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT',
    });
    expect(retry).toEqual({ outcome: 'answered', answer: 'SECOND' });
    expect(s.executor.seatCalls).toHaveLength(2);
    expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.answer.md`), 'utf8')).toBe('FIRST');
    expect(await fs.readFile(path.join(s.briefsDir, `${RETRY_STEM}.answer.md`), 'utf8')).toBe('SECOND');
    expect(await fs.readFile(path.join(s.briefsDir, `${RETRY_STEM}.prompt.md`), 'utf8')).toBe('RETRY PROMPT');
    const intent = JSON.parse(await fs.readFile(path.join(s.briefsDir, `${RETRY_STEM}.intent.json`), 'utf8')) as Record<string, unknown>;
    expect(intent.sessionKey).toBe(RETRY_KEY);
  });

  it('a repeat of the retry returns the recorded retry answer and runs no third session', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    await adapter.authorBriefSession(s.request);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    const retryRequest = { ...s.request, sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT' };
    await adapter.authorBriefSession(retryRequest);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'THIRD', stderr: '' };
    const again = await adapter.authorBriefSession(retryRequest);
    expect(again).toEqual({ outcome: 'answered', answer: 'SECOND' });
    expect(s.executor.seatCalls).toHaveLength(2);
  });

  it('a retry key without retry true, and retry true with the plain key, are refused', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const wrongKey = await adapter.authorBriefSession({ ...s.request, sessionKey: RETRY_KEY });
    expect(wrongKey).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    const wrongFlag = await adapter.authorBriefSession({ ...s.request, retry: true });
    expect(wrongFlag).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(s.briefsDir).catch(() => [])).toEqual([]);
  });

  it('a retry with no recorded first answer is refused and runs nothing', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const retryRequest = { ...s.request, sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT' };
    const refused = await adapter.authorBriefSession(retryRequest);
    expect(refused).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(s.briefsDir).catch(() => [])).toEqual([]);
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(path.join(s.briefsDir, `${RETRY_STEM}.answer.md`), 'OLD', 'utf8');
    const refusedAgain = await adapter.authorBriefSession(retryRequest);
    expect(refusedAgain).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
  });

  it('a first attempt that runs again deletes the recorded retry answer', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    await adapter.authorBriefSession(s.request);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    const retryRequest = { ...s.request, sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT' };
    await adapter.authorBriefSession(retryRequest);
    await fs.rm(path.join(s.briefsDir, `${STEM}.answer.md`));
    await fs.rm(path.join(s.briefsDir, `${STEM}.intent.json`));
    await fs.rm(path.join(s.briefsDir, `${RETRY_STEM}.intent.json`));
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST-AGAIN', stderr: '' };
    const rerun = await adapter.authorBriefSession(s.request);
    expect(rerun).toEqual({ outcome: 'answered', answer: 'FIRST-AGAIN' });
    await expect(fs.access(path.join(s.briefsDir, `${RETRY_STEM}.answer.md`))).rejects.toThrow();
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND-AGAIN', stderr: '' };
    const retryAgain = await adapter.authorBriefSession(retryRequest);
    expect(retryAgain).toEqual({ outcome: 'answered', answer: 'SECOND-AGAIN' });
    expect(s.executor.seatCalls).toHaveLength(4);
  });

  it('a replayed first answer leaves the recorded retry answer in place', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    await adapter.authorBriefSession(s.request);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    await adapter.authorBriefSession({
      ...s.request, sessionKey: RETRY_KEY, retry: true as const, prompt: 'RETRY PROMPT',
    });
    const replay = await adapter.authorBriefSession(s.request);
    expect(replay).toEqual({ outcome: 'answered', answer: 'FIRST' });
    expect(await fs.readFile(path.join(s.briefsDir, `${RETRY_STEM}.answer.md`), 'utf8')).toBe('SECOND');
    expect(s.executor.seatCalls).toHaveLength(2);
  });

  it('a retry value other than true is refused', async () => {
    const s = await setup();
    const result = await adapterFor(s.executor)
      .authorBriefSession({ ...s.request, retry: false as unknown as true });
    expect(result).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
  });

  it('a retry key for a different brief is refused', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const otherBrief = await adapter.authorBriefSession({
      ...s.request, sessionKey: `brief-author/wo-2/lane-1@${COMMIT.slice(0, 12)}/retry`, retry: true as const,
    });
    expect(otherBrief).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    const doubledSuffix = await adapter.authorBriefSession({
      ...s.request, sessionKey: `${RETRY_KEY}/retry`, retry: true as const,
    });
    expect(doubledSuffix).toEqual({ outcome: 'unavailable', reason: 'session-command-invalid' });
    expect(s.executor.calls).toHaveLength(0);
  });
  async function recordFirstAndRetry(s: Setup): Promise<BriefAuthoringAdapter> {
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    await adapter.authorBriefSession(s.request);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    await adapter.authorBriefSession({ ...s.request, ...RETRY_FIELDS });
    return adapter;
  }

  /** Make the first attempt runnable again: its answer and both intents are gone, the retry answer stays. */
  async function reopenFirstAttempt(s: Setup): Promise<void> {
    await fs.rm(path.join(s.briefsDir, `${STEM}.answer.md`));
    await fs.rm(path.join(s.briefsDir, `${STEM}.intent.json`));
    await fs.rm(path.join(s.briefsDir, `${RETRY_STEM}.intent.json`));
  }

  async function exists(file: string): Promise<boolean> {
    return fs.access(file).then(() => true, () => false);
  }

  /** Fail the next write-open of any file ending in `suffix`: by rejecting, or by writing other bytes. */
  function breakWriteOf(suffix: string, mode: 'reject' | 'corrupt') {
    const original = fs.open.bind(fs);
    return vi.spyOn(fs, 'open').mockImplementation(async (file, flags, fileMode) => {
      const writing = typeof flags === 'number' && (flags & fsConstants.O_CREAT) !== 0;
      if (!writing || !String(file).endsWith(suffix)) {
        return original(file, flags, fileMode);
      }
      if (mode === 'reject') {
        throw new Error('injected write failure');
      }
      const handle = await original(file, flags, fileMode);
      handle.writeFile = async () => fs.writeFile(String(file), 'CORRUPT', 'utf8');
      return handle;
    });
  }

  it('a first attempt removes a stale retry answer before the checkout check and the seat, and a later retry runs the seat', async () => {
    const s = await setup();
    const adapter = await recordFirstAndRetry(s);
    await reopenFirstAttempt(s);
    const retryAnswer = path.join(s.briefsDir, `${RETRY_STEM}.answer.md`);
    expect(await exists(retryAnswer)).toBe(true);
    const presentAtCall: boolean[] = [];
    s.executor.onCall = async () => { presentAtCall.push(await exists(retryAnswer)); };
    const callsBefore = s.executor.calls.length;
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST-AGAIN', stderr: '' };
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'FIRST-AGAIN' });
    expect(s.executor.calls.length - callsBefore).toBe(2);
    expect(presentAtCall).toEqual([false, false]);
    s.executor.onCall = undefined;
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND-AGAIN', stderr: '' };
    expect(await adapter.authorBriefSession({ ...s.request, ...RETRY_FIELDS }))
      .toEqual({ outcome: 'answered', answer: 'SECOND-AGAIN' });
    expect(s.executor.seatCalls).toHaveLength(4);
  });

  it('a stale retry answer that cannot be removed refuses the first attempt and runs no seat', async () => {
    const s = await setup();
    const adapter = await recordFirstAndRetry(s);
    await reopenFirstAttempt(s);
    const retryAnswer = path.join(s.briefsDir, `${RETRY_STEM}.answer.md`);
    await fs.rm(retryAnswer);
    await fs.mkdir(retryAnswer);
    await fs.writeFile(path.join(retryAnswer, 'keep'), 'x', 'utf8');
    const callsBefore = s.executor.calls.length;
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST-AGAIN', stderr: '' };
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    expect(s.executor.calls).toHaveLength(callsBefore);
    expect(await exists(path.join(s.briefsDir, `${STEM}.answer.md`))).toBe(false);
    expect(await exists(path.join(retryAnswer, 'keep'))).toBe(true);
  });

  it.each([['rejects', 'reject'], ['reads back other bytes', 'corrupt']] as const)(
    'a first answer write that %s is session-failed and records no answer',
    async (_name, mode) => {
      const s = await setup();
      const spy = breakWriteOf(`${STEM}.answer.md`, mode);
      try {
        const result = await adapterFor(s.executor).authorBriefSession(s.request);
        expect(result).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
      } finally {
        spy.mockRestore();
      }
      expect(s.executor.seatCalls).toHaveLength(1);
      expect(await exists(path.join(s.briefsDir, `${STEM}.answer.md`))).toBe(false);
    },
  );

  it.each([['rejects', 'reject'], ['reads back other bytes', 'corrupt']] as const)(
    'a retry answer write that %s is session-failed, records no retry answer and keeps the first answer',
    async (_name, mode) => {
      const s = await setup();
      const adapter = adapterFor(s.executor);
      s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
      await adapter.authorBriefSession(s.request);
      s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
      const spy = breakWriteOf(`${RETRY_STEM}.answer.md`, mode);
      try {
        const result = await adapter.authorBriefSession({ ...s.request, ...RETRY_FIELDS });
        expect(result).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
      } finally {
        spy.mockRestore();
      }
      expect(s.executor.seatCalls).toHaveLength(2);
      expect(await exists(path.join(s.briefsDir, `${RETRY_STEM}.answer.md`))).toBe(false);
      expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.answer.md`), 'utf8')).toBe('FIRST');
    },
  );
});

describe('BriefAuthoringAdapter session request', () => {
  const REFUSED = { outcome: 'unavailable', reason: 'session-command-invalid' } as const;

  const keyFor = (workOrderId: string, laneId: string): string =>
    `brief-author/${workOrderId}/${laneId}@${COMMIT.slice(0, 12)}`;

  const withIds = (request: BriefAuthorSessionRequest, workOrderId: string, laneId: string): BriefAuthorSessionRequest =>
    ({ ...request, workOrderId, laneId, sessionKey: keyFor(workOrderId, laneId) });

  it('two id pairs that used to share a stem get two sessions', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const one = withIds(s.request, 'a__b', 'c');
    const two = withIds(s.request, 'a', 'b__c');
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'ONE', stderr: '' };
    expect(await adapter.authorBriefSession(one)).toEqual({ outcome: 'answered', answer: 'ONE' });
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'TWO', stderr: '' };
    expect(await adapter.authorBriefSession(two)).toEqual({ outcome: 'answered', answer: 'TWO' });
    expect(s.executor.seatCalls).toHaveLength(2);
    const answers = (await fs.readdir(s.briefsDir)).filter((name) => name.endsWith('.answer.md')).sort();
    expect(answers).toEqual([
      `brief-author__1-a__4-b__c@${COMMIT.slice(0, 12)}.answer.md`,
      `brief-author__4-a__b__1-c@${COMMIT.slice(0, 12)}.answer.md`,
    ]);
  });

  it('a hostile or malformed session request is refused and nothing is written', async () => {
    const s = await setup();
    const valid = s.request;
    let getterReads = 0;
    let trapCalls = 0;
    const withGetter = (read: () => string): object => Object.defineProperty({ ...valid }, 'prompt', {
      enumerable: true,
      get: () => {
        getterReads += 1;
        return read();
      },
    });
    const count = <T>(value: T): T => {
      trapCalls += 1;
      return value;
    };
    const proxy = new Proxy({ ...valid }, {
      get: (target, key, receiver) => count(Reflect.get(target, key, receiver) as unknown),
      has: (target, key) => count(Reflect.has(target, key)),
      ownKeys: (target) => count(Reflect.ownKeys(target)),
      getOwnPropertyDescriptor: (target, key) => count(Reflect.getOwnPropertyDescriptor(target, key)),
      getPrototypeOf: (target) => count(Reflect.getPrototypeOf(target)),
    });
    const polluted = (key: string): object =>
      Object.defineProperty({ ...valid }, key, { enumerable: true, value: 'x' });
    const sparse: unknown[] = [];
    sparse[1] = 'x';
    const rows: ReadonlyArray<readonly [string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['a string', 'request'],
      ['an array', []],
      ['a sparse array', sparse],
      ['a sparse array field', { ...valid, prompt: sparse }],
      ['an array-like request', { length: 1_000_000_000_000 }],
      ['an array-like field', { ...valid, prompt: { length: 1_000_000_000_000 } }],
      ['a numeric work order id', { ...valid, workOrderId: 1 }],
      ['a numeric base commit', { ...valid, baseCommit: 1 }],
      ['a numeric prompt', { ...valid, prompt: 1 }],
      ['a numeric variant', { ...valid, variant: 1 }],
      ['a numeric agent', { ...valid, agent: 1 }],
      ['a string timeout', { ...valid, timeoutMs: '5' }],
      ['a getter', withGetter(() => 'FACT PACK PROMPT')],
      ['a throwing getter', withGetter(() => {
        throw new Error('getter ran');
      })],
      ['a proxy', proxy],
      ['an unknown key', { ...valid, extra: 'x' }],
      ['__proto__', polluted('__proto__')],
      ['constructor', polluted('constructor')],
      ['prototype', polluted('prototype')],
      ['a relative checkout path', { ...valid, checkoutPath: path.relative(process.cwd(), s.checkout) }],
      ['a work order id with a slash', withIds(valid, 'wo/1', 'lane-1')],
      ['a lane id with a space', withIds(valid, 'wo-1', 'lane 1')],
      ['a lane id that starts with a dot', withIds(valid, 'wo-1', '.lane')],
      ['a work order id with a trailing newline', withIds(valid, 'wo-1\n', 'lane-1')],
      ['a lane id with a trailing newline', withIds(valid, 'wo-1', 'lane-1\n')],
      ['a work order id of 65 characters', withIds(valid, 'w'.repeat(65), 'lane-1')],
    ];
    const adapter = adapterFor(s.executor);
    for (const [name, request] of rows) {
      const result = await adapter.authorBriefSession(request as BriefAuthorSessionRequest);
      expect(result, name).toEqual(REFUSED);
      expect(await fs.readdir(s.root), name).toEqual(['checkout']);
    }
    expect(s.executor.calls).toHaveLength(0);
    expect(getterReads).toBe(0);
    expect(trapCalls).toBe(0);
  });

  it('a request changed after the call starts is used as it was first read', async () => {
    const s = await setup();
    const live: Record<string, unknown> = { ...s.request };
    const pending = adapterFor(s.executor).authorBriefSession(live as unknown as BriefAuthorSessionRequest);
    Object.assign(live, {
      checkoutPath: path.join(s.root, 'absent'), briefsDir: path.join(s.root, 'other'),
      baseCommit: 'd'.repeat(40), prompt: 'CHANGED', model: 'changed-model',
    });
    expect(await pending).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.calls.map((call) => call.options?.cwd)).toEqual([s.checkout, s.checkout]);
    expect(s.executor.seatCalls[0]?.argv).toContain('author-model');
    expect(await fs.readFile(path.join(s.briefsDir, `${STEM}.prompt.md`), 'utf8')).toBe('FACT PACK PROMPT');
    expect((await fs.readdir(s.root)).sort()).toEqual(['briefs', 'checkout']);
  });

  it('a stem over the length cap is refused and one at the cap is used', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const workOrderId = 'w'.repeat(64);
    expect(await adapter.authorBriefSession(withIds(s.request, workOrderId, 'l'.repeat(22)))).toEqual(REFUSED);
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readdir(s.root)).toEqual(['checkout']);
    const atCap = await adapter.authorBriefSession(withIds(s.request, workOrderId, 'l'.repeat(21)));
    expect(atCap).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    const stem = `brief-author__64-${workOrderId}__21-${'l'.repeat(21)}@${COMMIT.slice(0, 12)}`;
    expect(stem).toHaveLength(120);
    expect(await fs.readFile(path.join(s.briefsDir, `${stem}.answer.md`), 'utf8')).toBe(s.executor.seat.stdout);
  });
});

describe('BriefAuthoringAdapter replay scope', () => {
  const answerOf = (s: Setup, stem = STEM): string => path.join(s.briefsDir, `${stem}.answer.md`);
  const intentOf = (s: Setup, stem = STEM): string => path.join(s.briefsDir, `${stem}.intent.json`);

  function provenanceOf(request: BriefAuthorSessionRequest): string {
    return createHash('sha256')
      .update(JSON.stringify([request.prompt, request.model, request.variant ?? null, request.agent ?? null, request.baseCommit]))
      .digest('hex');
  }

  const CLAIM_FIELDS = { claimId: '00000000-0000-4000-8000-000000000000', windowMs: 960_000 } as const;

  function intentText(provenance: string, startedAt = new Date().toISOString(), sessionKey = SESSION_KEY): string {
    return `${JSON.stringify({ sessionKey, startedAt, provenance, ...CLAIM_FIELDS })}\n`;
  }

  /** A secret-shaped text built at run time from parts. */
  function secretShaped(): string {
    return `${['gh', 'p_'].join('')}${'a'.repeat(24)}`;
  }

  const OLD_START = '2020-01-01T00:00:00.000Z';

  it('the secret shape used by these tests is one the screen recognises', () => {
    expect(containsSecretShape(`note ${secretShaped()}`)).toBe(true);
    expect(containsSecretShape('===NOTES===\nn\n===DISPATCH===\nbody\n')).toBe(false);
  });

  it('records the provenance of the request beside the session key in the intent', async () => {
    const s = await setup();
    await adapterFor(s.executor).authorBriefSession({ ...s.request, variant: 'v1', agent: 'a1' });
    const intent = JSON.parse(await fs.readFile(intentOf(s), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(intent).sort()).toEqual(['claimId', 'provenance', 'sessionKey', 'startedAt', 'windowMs']);
    expect(intent.windowMs).toBe(960_000);
    expect(intent.provenance).toBe(provenanceOf({ ...s.request, variant: 'v1', agent: 'a1' }));
    expect(provenanceOf(s.request)).not.toBe(provenanceOf({ ...s.request, variant: 'v1' }));
  });

  it('a matching intent replays the recorded answer with no seat command, executor or checkout', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), 'RECORDED', 'utf8');
    await fs.writeFile(intentOf(s), intentText(provenanceOf(s.request)), 'utf8');
    const result = await new BriefAuthoringAdapter().authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: 'RECORDED' });
  });

  const NOT_MATCHING: ReadonlyArray<readonly [string, (s: Setup) => Promise<void>]> = [
    ['missing', async () => undefined],
    ['legacy keys without provenance', async (s) => {
      await fs.writeFile(intentOf(s), `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: OLD_START })}\n`, 'utf8');
    }],
    ['another provenance', async (s) => {
      await fs.writeFile(intentOf(s), intentText('0'.repeat(64), OLD_START), 'utf8');
    }],
    ['another session key', async (s) => {
      await fs.writeFile(intentOf(s), intentText(provenanceOf(s.request), OLD_START, 'other-key'), 'utf8');
    }],
    ['an extra key', async (s) => {
      const body = { sessionKey: SESSION_KEY, startedAt: OLD_START, provenance: provenanceOf(s.request), ...CLAIM_FIELDS, extra: 1 };
      await fs.writeFile(intentOf(s), `${JSON.stringify(body)}\n`, 'utf8');
    }],
    ['a reserved key', async (s) => {
      const text = `{"sessionKey":"${SESSION_KEY}","startedAt":"${OLD_START}","provenance":"${provenanceOf(s.request)}","claimId":"${CLAIM_FIELDS.claimId}","windowMs":960000,"__proto__":{}}`;
      await fs.writeFile(intentOf(s), text, 'utf8');
    }],
    ['an array', async (s) => {
      await fs.writeFile(intentOf(s), '[]', 'utf8');
    }],
    ['null', async (s) => {
      await fs.writeFile(intentOf(s), 'null', 'utf8');
    }],
    ['text that does not parse', async (s) => {
      await fs.writeFile(intentOf(s), '{not json', 'utf8');
    }],
    ['a provenance of the wrong type', async (s) => {
      await fs.writeFile(intentOf(s), `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: OLD_START, provenance: 7, ...CLAIM_FIELDS })}\n`, 'utf8');
    }],
    ['a claim id of the wrong form', async (s) => {
      const body = { sessionKey: SESSION_KEY, startedAt: OLD_START, provenance: provenanceOf(s.request), ...CLAIM_FIELDS, claimId: 'x' };
      await fs.writeFile(intentOf(s), `${JSON.stringify(body)}\n`, 'utf8');
    }],
    ['a window of the wrong type', async (s) => {
      const body = { sessionKey: SESSION_KEY, startedAt: OLD_START, provenance: provenanceOf(s.request), ...CLAIM_FIELDS, windowMs: '960000' };
      await fs.writeFile(intentOf(s), `${JSON.stringify(body)}\n`, 'utf8');
    }],
    ['oversize', async (s) => {
      const filler = 'x'.repeat(5000);
      await fs.writeFile(intentOf(s), `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: OLD_START, provenance: provenanceOf(s.request), ...CLAIM_FIELDS, filler })}\n`, 'utf8');
    }],
    ['a symlink to a matching intent', async (s) => {
      const target = path.join(s.root, 'matching-intent.json');
      await fs.writeFile(target, intentText(provenanceOf(s.request), OLD_START), 'utf8');
      await fs.symlink(target, intentOf(s));
    }],
  ];

  it.each(NOT_MATCHING)('a recorded answer without matching provenance is not replayed: intent %s', async (_name, plant) => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), 'OLD ANSWER', 'utf8');
    await plant(s);
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe(s.executor.seat.stdout);
    const intent = JSON.parse(await fs.readFile(intentOf(s), 'utf8')) as Record<string, unknown>;
    expect(intent.provenance).toBe(provenanceOf(s.request));
  });

  it.each([
    ['prompt', { prompt: 'CHANGED PROMPT' }],
    ['model', { model: 'other-model' }],
    ['variant', { variant: 'high' }],
    ['agent', { agent: 'other-agent' }],
  ] as const)('a changed prompt, model, variant or agent runs the seat again: %s', async (_name, change) => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'FIRST', stderr: '' };
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'FIRST' });
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'FIRST' });
    expect(s.executor.seatCalls).toHaveLength(1);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'SECOND', stderr: '' };
    expect(await adapter.authorBriefSession({ ...s.request, ...change })).toEqual({ outcome: 'answered', answer: 'SECOND' });
    expect(s.executor.seatCalls).toHaveLength(2);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe('SECOND');
  });

  const FAILURES: ReadonlyArray<readonly [string, (s: Setup) => void]> = [
    ['the seat fails', (s) => { s.executor.seat = { exitCode: 1, signal: null, stdout: '', stderr: '' }; }],
    ['the checkout check fails', (s) => { s.executor.head = 'd'.repeat(40); }],
  ];

  it.each(FAILURES)('a replaced answer is gone even when the seat or the checkout check fails: %s', async (_name, fail) => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'OLD', stderr: '' };
    await adapter.authorBriefSession(s.request);
    const changed = { ...s.request, prompt: 'CHANGED PROMPT' };
    const healthy = s.executor.seat;
    fail(s);
    const refused = await adapter.authorBriefSession(changed);
    expect(refused.outcome).toBe('unavailable');
    expect(await exists(answerOf(s))).toBe(false);
    // Let the claim lapse, then heal the failure: the seat runs and the old answer never comes back.
    await fs.writeFile(intentOf(s), intentText(provenanceOf(changed), OLD_START), 'utf8');
    s.executor.head = COMMIT;
    s.executor.seat = { ...healthy, stdout: 'NEW' };
    const seatsBefore = s.executor.seatCalls.length;
    expect(await adapter.authorBriefSession(changed)).toEqual({ outcome: 'answered', answer: 'NEW' });
    expect(s.executor.seatCalls.length - seatsBefore).toBe(1);
  });

  it('an old answer that cannot be removed refuses the session', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), 'OLD ANSWER', 'utf8');
    const oldIntent = intentText('0'.repeat(64), OLD_START);
    await fs.writeFile(intentOf(s), oldIntent, 'utf8');
    const original = fs.rm.bind(fs);
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target).endsWith('.answer.md')) {
        throw new Error('injected removal failure');
      }
      return original(target, options);
    });
    try {
      const result = await adapterFor(s.executor).authorBriefSession(s.request);
      expect(result).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
    } finally {
      spy.mockRestore();
    }
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readFile(intentOf(s), 'utf8')).toBe(oldIntent);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe('OLD ANSWER');
  });

  it('a live claim of another call refuses the session', async () => {
    for (const provenance of [null, '0'.repeat(64)]) {
      const s = await setup();
      await fs.mkdir(s.briefsDir, { recursive: true });
      const live = intentText(provenance ?? provenanceOf(s.request));
      await fs.writeFile(intentOf(s), live, 'utf8');
      const result = await adapterFor(s.executor).authorBriefSession(s.request);
      expect(result).toEqual({ outcome: 'unavailable', reason: 'session-failed' });
      expect(s.executor.calls).toHaveLength(0);
      expect(await fs.readFile(intentOf(s), 'utf8')).toBe(live);
      expect(await exists(answerOf(s))).toBe(false);
    }
  });

  it('a secret-shaped seat answer is not recorded and the next call runs the seat again', async () => {
    const s = await setup();
    const adapter = adapterFor(s.executor);
    const leaked = `===NOTES===\nn\n===DISPATCH===\n${secretShaped()}\n`;
    s.executor.seat = { exitCode: 0, signal: null, stdout: leaked, stderr: '' };
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: leaked });
    expect(await fs.readdir(s.briefsDir)).toEqual([]);
    s.executor.seat = { exitCode: 0, signal: null, stdout: 'CLEAN', stderr: '' };
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'CLEAN' });
    expect(s.executor.seatCalls).toHaveLength(2);
  });

  it('a secret-shaped recorded answer is removed and not replayed', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), `text ${secretShaped()}`, 'utf8');
    await fs.writeFile(intentOf(s), intentText(provenanceOf(s.request), OLD_START), 'utf8');
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe(s.executor.seat.stdout);
  });

  it('the answer is written under another name in the briefs directory and renamed into place', async () => {
    const s = await setup();
    const original = fs.rename.bind(fs);
    const seen: Array<{ from: string; to: string; fromText: string; toExisted: boolean }> = [];
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      seen.push({
        from: String(from), to: String(to),
        fromText: await fs.readFile(String(from), 'utf8'),
        toExisted: await exists(String(to)),
      });
      return original(from, to);
    });
    try {
      await adapterFor(s.executor).authorBriefSession(s.request);
    } finally {
      spy.mockRestore();
    }
    const answerRename = seen.filter((entry) => entry.to === answerOf(s));
    expect(answerRename).toHaveLength(1);
    expect(answerRename[0]?.from).not.toBe(answerOf(s));
    expect(path.dirname(answerRename[0]?.from ?? '')).toBe(s.briefsDir);
    expect(answerRename[0]?.fromText).toBe(s.executor.seat.stdout);
    expect(answerRename[0]?.toExisted).toBe(false);
    expect((await fs.readdir(s.briefsDir)).sort()).toEqual([`${STEM}.answer.md`, `${STEM}.intent.json`, `${STEM}.prompt.md`]);
  });

  it('a recorded answer over the answer limit is refused while its intent matches and re-run when it does not', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), 'x'.repeat(101), 'utf8');
    await fs.writeFile(intentOf(s), intentText(provenanceOf(s.request), OLD_START), 'utf8');
    const adapter = adapterFor(s.executor, { maxAnswerBytes: 100 });
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'unavailable', reason: 'session-output-too-large' });
    expect(s.executor.calls).toHaveLength(0);
    await fs.writeFile(intentOf(s), intentText('0'.repeat(64), OLD_START), 'utf8');
    expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
  });

  it('an answer recorded between the first look and the claim is replayed without a seat run', async () => {
    const s = await setup();
    const intent = intentText(provenanceOf(s.request));
    let looked = false;
    let plantedAfterLook = false;
    const stat = fs.stat.bind(fs);
    const spy = vi.spyOn(fs, 'stat').mockImplementation((async (file: string) => {
      looked ||= file === s.briefsDir;
      return stat(file);
    }) as typeof fs.stat);
    // The seat command is read after the first look at the record and before the claim.
    const adapter = new BriefAuthoringAdapter({
      executor: s.executor,
      get seatCommand() {
        plantedAfterLook = looked;
        mkdirSync(s.briefsDir, { recursive: true });
        writeFileSync(answerOf(s), 'RECORDED');
        writeFileSync(intentOf(s), intent);
        return SEAT_COMMAND;
      },
    });
    try {
      expect(await adapter.authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'RECORDED' });
    } finally {
      spy.mockRestore();
    }
    expect(plantedAfterLook).toBe(true);
    expect(s.executor.calls).toHaveLength(0);
    expect(await fs.readFile(intentOf(s), 'utf8')).toBe(intent);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe('RECORDED');
  });

  it('looking for a recorded answer does not create a briefs directory', async () => {
    const s = await setup();
    const result = await new BriefAuthoringAdapter().authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'unavailable', reason: 'seat-command-not-configured' });
    expect(await fs.readdir(s.root)).toEqual(['checkout']);
  });

  it('an intent over the size limit is not read, so its answer is not replayed', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    await fs.writeFile(answerOf(s), 'OLD ANSWER', 'utf8');
    // Trailing spaces keep the first bytes a whole, matching record.
    await fs.writeFile(intentOf(s), `${intentText(provenanceOf(s.request))}${' '.repeat(5000)}`, 'utf8');
    const result = await adapterFor(s.executor).authorBriefSession(s.request);
    expect(result).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    expect(s.executor.seatCalls).toHaveLength(1);
    expect(await fs.readFile(answerOf(s), 'utf8')).toBe(s.executor.seat.stdout);
  });
});

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}

describe('BriefAuthoringAdapter claim ownership', () => {
  const answerOf = (s: Setup, stem = STEM): string => path.join(s.briefsDir, `${stem}.answer.md`);
  const intentOf = (s: Setup, stem = STEM): string => path.join(s.briefsDir, `${stem}.intent.json`);
  const promptOf = (s: Setup): string => path.join(s.briefsDir, `${STEM}.prompt.md`);
  const lockOf = (s: Setup): string => `${intentOf(s)}.lock`;
  const REFUSED = { outcome: 'unavailable', reason: 'session-failed' } as const;

  const answering = (stdout: string): CommandRunResult => ({ exitCode: 0, signal: null, stdout, stderr: '' });
  const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

  /** Hold the executor inside its checkout check or its seat run until released. */
  function holdAt(executor: FakeExecutor, step: 'checkout' | 'seat') {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    executor.onCall = async () => {
      const atCheckout = executor.calls.at(-1)?.argv.includes('rev-parse') === true;
      if (atCheckout === (step === 'checkout')) {
        arrive();
        await held;
      }
    };
    return { reached, release };
  }

  /** Move the start of the recorded claim back in time; every other field stays as it was written. */
  async function backdateClaim(s: Setup, minutes: number): Promise<void> {
    const intent = JSON.parse(await fs.readFile(intentOf(s), 'utf8')) as Record<string, unknown>;
    await fs.writeFile(intentOf(s), `${JSON.stringify({ ...intent, startedAt: minutesAgo(minutes) })}\n`, 'utf8');
  }

  /** Start a session, hold it at `step` and let its claim lapse, so that another call may take over. */
  async function lapsedSession(s: Setup, step: 'checkout' | 'seat', stdout: string) {
    s.executor.seat = answering(stdout);
    const hold = holdAt(s.executor, step);
    const result = adapterFor(s.executor).authorBriefSession(s.request);
    await hold.reached;
    await backdateClaim(s, 120);
    return { result, release: hold.release };
  }

  const filesOfStem = async (s: Setup): Promise<readonly (string | null)[]> => Promise.all(
    [answerOf(s), intentOf(s), promptOf(s)].map((file) => fs.readFile(file, 'utf8').catch(() => null)),
  );

  it('a claim by another call between the two reads of the pre-check does not replay the old answer', async () => {
    const s = await setup();
    s.executor.seat = answering('OLD');
    await adapterFor(s.executor).authorBriefSession(s.request);
    const changed = { ...s.request, prompt: 'CHANGED PROMPT' };
    const other = new FakeExecutor();
    other.seat = answering('NEW');
    const hold = holdAt(other, 'seat');
    let claiming: Promise<unknown> | undefined;
    const original = fs.lstat.bind(fs);
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (file: string) => {
      if (claiming === undefined && file === intentOf(s)) {
        const locked = await exists(lockOf(s));
        claiming = adapterFor(other).authorBriefSession(changed);
        // Under the lock the other call has to wait; without it, its claim is complete before the next read.
        if (!locked) {
          await hold.reached;
        }
      }
      return original(file);
    }) as typeof fs.lstat);
    try {
      expect(await new BriefAuthoringAdapter().authorBriefSession(changed))
        .toEqual({ outcome: 'unavailable', reason: 'seat-command-not-configured' });
    } finally {
      spy.mockRestore();
    }
    await hold.reached;
    hold.release();
    expect(await claiming).toEqual({ outcome: 'answered', answer: 'NEW' });
  });

  const LATE_OUTPUTS = [
    ['a clean answer', 'LATE'],
    ['secret-shaped output', `LATE ${['gh', 'p_'].join('')}${'a'.repeat(24)}`],
  ] as const;

  it.each(LATE_OUTPUTS)('a late session with %s records nothing and leaves the newer record unchanged', async (_name, stdout) => {
    const s = await setup();
    const late = await lapsedSession(s, 'seat', stdout);
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    expect(await adapterFor(newer).authorBriefSession({ ...s.request, prompt: 'NEWER PROMPT' }))
      .toEqual({ outcome: 'answered', answer: 'NEWER' });
    const before = await filesOfStem(s);
    late.release();
    expect(await late.result).toEqual(REFUSED);
    expect(await filesOfStem(s)).toEqual(before);
    expect(before[0]).toBe('NEWER');
    expect(before[2]).toBe('NEWER PROMPT');
  });

  it('a failed late session leaves the intent and the prompt of the newer claim unchanged', async () => {
    const s = await setup();
    const late = await lapsedSession(s, 'seat', '');
    s.executor.seat = { exitCode: 1, signal: null, stdout: '', stderr: '' };
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    const hold = holdAt(newer, 'seat');
    const running = adapterFor(newer).authorBriefSession({ ...s.request, prompt: 'NEWER PROMPT' });
    await hold.reached;
    const before = await filesOfStem(s);
    late.release();
    expect(await late.result).toEqual(REFUSED);
    expect(await filesOfStem(s)).toEqual(before);
    expect(before[0]).toBeNull();
    expect(before[1]).toContain('"claimId"');
    expect(before[2]).toBe('NEWER PROMPT');
    hold.release();
    expect(await running).toEqual({ outcome: 'answered', answer: 'NEWER' });
  });

  it('a failed checkout check beside a newer claim leaves the newer intent and answer untouched', async () => {
    const s = await setup();
    const late = await lapsedSession(s, 'checkout', 'LATE');
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    expect(await adapterFor(newer).authorBriefSession({ ...s.request, prompt: 'NEWER PROMPT' }))
      .toEqual({ outcome: 'answered', answer: 'NEWER' });
    const before = await filesOfStem(s);
    s.executor.head = 'd'.repeat(40);
    late.release();
    expect(await late.result).toEqual({ outcome: 'unavailable', reason: 'checkout-not-pinned' });
    expect(await filesOfStem(s)).toEqual(before);
    expect(before[0]).toBe('NEWER');
    expect(before[2]).toBe('NEWER PROMPT');
  });

  it('a claim release that throws still resolves with the original refusal', async () => {
    const cases = [
      ['checkout-not-pinned', (s: Setup) => { s.executor.head = 'd'.repeat(40); }],
      ['session-failed', (s: Setup) => { s.executor.seat = { exitCode: 1, signal: null, stdout: '', stderr: '' }; }],
    ] as const;
    for (const [reason, fail] of cases) {
      const s = await setup();
      fail(s);
      const original = fs.rm.bind(fs);
      const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (String(target).endsWith(`${STEM}.prompt.md`)) {
          throw new Error('injected removal failure');
        }
        return original(target, options);
      });
      try {
        expect(await adapterFor(s.executor).authorBriefSession(s.request))
          .toEqual({ outcome: 'unavailable', reason });
      } finally {
        spy.mockRestore();
      }
    }
  });

  it.each(LATE_OUTPUTS)('a late session with %s leaves a still running newer session its intent and prompt', async (_name, stdout) => {
    const s = await setup();
    const late = await lapsedSession(s, 'seat', stdout);
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    const hold = holdAt(newer, 'seat');
    const running = adapterFor(newer).authorBriefSession({ ...s.request, prompt: 'NEWER PROMPT' });
    await hold.reached;
    const before = await filesOfStem(s);
    late.release();
    expect(await late.result).toEqual(REFUSED);
    expect(await filesOfStem(s)).toEqual(before);
    expect(before[0]).toBeNull();
    expect(before[2]).toBe('NEWER PROMPT');
    hold.release();
    expect(await running).toEqual({ outcome: 'answered', answer: 'NEWER' });
  });

  it.each(LATE_OUTPUTS)('a session whose intent is gone when %s arrives records and removes nothing', async (_name, stdout) => {
    const s = await setup();
    s.executor.seat = answering(stdout);
    const hold = holdAt(s.executor, 'seat');
    const running = adapterFor(s.executor).authorBriefSession(s.request);
    await hold.reached;
    await fs.rm(intentOf(s));
    hold.release();
    expect(await running).toEqual(REFUSED);
    expect(await fs.readdir(s.briefsDir)).toEqual([`${STEM}.prompt.md`]);
    expect(await fs.readFile(promptOf(s), 'utf8')).toBe('FACT PACK PROMPT');
  });

  it('a late session that has not written its prompt leaves the newer prompt and does not run the seat', async () => {
    const s = await setup();
    const late = await lapsedSession(s, 'checkout', 'LATE');
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    await adapterFor(newer).authorBriefSession({ ...s.request, prompt: 'NEWER PROMPT' });
    late.release();
    expect(await late.result).toEqual(REFUSED);
    expect(s.executor.seatCalls).toHaveLength(0);
    expect(await fs.readFile(promptOf(s), 'utf8')).toBe('NEWER PROMPT');
  });

  it('a short timeout of a newer caller does not end the longer claim of a running session', async () => {
    const s = await setup();
    const hold = holdAt(s.executor, 'seat');
    const running = adapterFor(s.executor).authorBriefSession({ ...s.request, timeoutMs: 3_600_000 });
    await hold.reached;
    await backdateClaim(s, 30);
    const newer = new FakeExecutor();
    expect(await adapterFor(newer).authorBriefSession({ ...s.request, timeoutMs: 1_000 })).toEqual(REFUSED);
    expect(newer.calls).toHaveLength(0);
    hold.release();
    expect(await running).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
  });

  it('a claim lapses by its own window, not by the window of the next caller', async () => {
    const s = await setup();
    const hold = holdAt(s.executor, 'seat');
    const running = adapterFor(s.executor).authorBriefSession({ ...s.request, timeoutMs: 1_000 });
    await hold.reached;
    await backdateClaim(s, 2);
    const newer = new FakeExecutor();
    newer.seat = answering('NEWER');
    expect(await adapterFor(newer).authorBriefSession({ ...s.request, timeoutMs: 3_600_000 }))
      .toEqual({ outcome: 'answered', answer: 'NEWER' });
    hold.release();
    expect(await running).toEqual(REFUSED);
  });

  const OLDER_FORMATS = [
    ['without a provenance', {}],
    ['with a provenance', { provenance: '0'.repeat(64) }],
  ] as const;

  it.each(OLDER_FORMATS)('an older intent %s is not replayed, holds for the longest window and then lapses', async (_name, extra) => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    const plant = async (minutes: number): Promise<void> => fs.writeFile(
      intentOf(s), `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: minutesAgo(minutes), ...extra })}\n`, 'utf8',
    );
    await plant(30);
    expect(await adapterFor(s.executor).authorBriefSession(s.request)).toEqual(REFUSED);
    expect(s.executor.calls).toHaveLength(0);
    await plant(62);
    expect(await adapterFor(s.executor).authorBriefSession(s.request))
      .toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    await fs.writeFile(answerOf(s), 'OLD ANSWER', 'utf8');
    await plant(1);
    s.executor.seat = answering('NEW');
    expect(await adapterFor(s.executor).authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'NEW' });
  });

  it.each([['above the longest', 1e12], ['below the shortest', 59_999]] as const)(
    'an intent with a window %s limit does not hold a claim',
    async (_name, windowMs) => {
      const s = await setup();
      await fs.mkdir(s.briefsDir, { recursive: true });
      const body = {
        sessionKey: SESSION_KEY, startedAt: new Date().toISOString(), provenance: '0'.repeat(64),
        claimId: '00000000-0000-4000-8000-000000000000', windowMs,
      };
      await fs.writeFile(intentOf(s), `${JSON.stringify(body)}\n`, 'utf8');
      expect(await adapterFor(s.executor).authorBriefSession(s.request))
        .toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    },
  );

  describe('claim window around a fixed clock', () => {
    const NOW = Date.parse('2030-01-01T00:00:00.000Z');
    const YEARS = 50 * 365 * 86_400_000;
    const useClock = (now: number): void => {
      vi.useFakeTimers({ toFake: ['Date'], now });
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    const FORMATS = [
      ['current', 960_000, { provenance: '0'.repeat(64), claimId: '00000000-0000-4000-8000-000000000000', windowMs: 960_000 }],
      ['older', 3_660_000, {}],
    ] as const;
    /** The start of the claim relative to now, and whether the claim holds. */
    const starts = (windowMs: number) => [
      ['ahead by one less than the window', windowMs - 1, true],
      ['ahead by the window', windowMs, false],
      ['ahead by years', YEARS, false],
      ['behind by one less than the window', 1 - windowMs, true],
      ['behind by the window', -windowMs, false],
    ] as const;
    const ROWS = FORMATS.flatMap(([format, windowMs, fields]) =>
      starts(windowMs).map(([name, offset, holds]) => [format, name, offset, holds, fields] as const));

    it.each(ROWS)('an intent of the %s format that starts %s', async (_format, _name, offset, holds, fields) => {
      const s = await setup();
      useClock(NOW);
      await fs.mkdir(s.briefsDir, { recursive: true });
      const planted = `${JSON.stringify({ sessionKey: SESSION_KEY, startedAt: new Date(NOW + offset).toISOString(), ...fields })}\n`;
      await fs.writeFile(intentOf(s), planted, 'utf8');
      const result = await adapterFor(s.executor).authorBriefSession(s.request);
      expect(result).toEqual(holds ? REFUSED : { outcome: 'answered', answer: s.executor.seat.stdout });
      expect(s.executor.seatCalls).toHaveLength(holds ? 0 : 1);
      expect(await fs.readFile(intentOf(s), 'utf8') === planted).toBe(holds);
    });

    it('a running session keeps its claim when the clock steps back', async () => {
      const s = await setup();
      useClock(NOW);
      const hold = holdAt(s.executor, 'seat');
      const running = adapterFor(s.executor).authorBriefSession(s.request);
      await hold.reached;
      vi.setSystemTime(NOW - 300_000);
      const newer = new FakeExecutor();
      expect(await adapterFor(newer).authorBriefSession(s.request)).toEqual(REFUSED);
      expect(newer.calls).toHaveLength(0);
      hold.release();
      expect(await running).toEqual({ outcome: 'answered', answer: s.executor.seat.stdout });
    });

    it.each(LATE_OUTPUTS)('a session with %s whose claim was taken over after a long step back changes nothing', async (_name, stdout) => {
      const s = await setup();
      useClock(NOW);
      s.executor.seat = answering(stdout);
      const hold = holdAt(s.executor, 'seat');
      const late = adapterFor(s.executor).authorBriefSession(s.request);
      await hold.reached;
      vi.setSystemTime(NOW - 86_400_000);
      const newer = new FakeExecutor();
      newer.seat = answering('NEWER');
      expect(await adapterFor(newer).authorBriefSession(s.request)).toEqual({ outcome: 'answered', answer: 'NEWER' });
      const before = await filesOfStem(s);
      hold.release();
      expect(await late).toEqual(REFUSED);
      expect(await filesOfStem(s)).toEqual(before);
      expect(before[0]).toBe('NEWER');
    });
  });

  it('a stale retry answer is removed while the lock of the first attempt and of the retry are held', async () => {
    const s = await setup();
    await fs.mkdir(s.briefsDir, { recursive: true });
    const retryAnswer = answerOf(s, RETRY_STEM);
    await fs.writeFile(retryAnswer, 'STALE', 'utf8');
    const held: boolean[] = [];
    const original = fs.rm.bind(fs);
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === retryAnswer) {
        held.push(await exists(lockOf(s)), await exists(`${intentOf(s, RETRY_STEM)}.lock`));
      }
      return original(target, options);
    });
    try {
      await adapterFor(s.executor).authorBriefSession(s.request);
    } finally {
      spy.mockRestore();
    }
    expect(held).toEqual([true, true]);
    expect(await exists(retryAnswer)).toBe(false);
  });
});
