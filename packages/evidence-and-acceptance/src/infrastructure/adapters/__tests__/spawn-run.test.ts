import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_BUFFER_BYTES,
  expireOpenSpawnRuns,
  runSpawnOutcome,
  type SpawnRunOptions,
  type SpawnRunOutcome,
} from '../spawn-run.js';
import {
  defaultSpawn,
  DEFAULT_REVIEW_TIMEOUT_MS,
  REVIEW_KILL_GRACE_MS,
} from '../OcmReviewTransport.adapter.js';

const PIPE_HOLDING = '';
const REDIRECTED = '>/dev/null 2>&1';

/** The time limit of the runs below; no other timer of a run has this length. */
const RUN_TIMEOUT_MS = 30_000;

/**
 * Lets a time limit of RUN_TIMEOUT_MS pass as soon as the command has written its pid file, and never before: a
 * busy host can take longer to start a shell than any fixed limit. It is plain text because one test runs it in a
 * process of its own. The poll is gone once the limit has passed, so it is no handle that keeps a process open.
 */
const HOLD_TIMEOUT = `(pidFile, timeoutMs, readFileSync) => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...rest) => {
    if (ms !== timeoutMs) return realSetTimeout(callback, ms, ...rest);
    const poll = setInterval(() => {
      try {
        if (!readFileSync(pidFile, 'utf8').endsWith('\\n')) return;
      } catch {
        return;
      }
      clearInterval(poll);
      callback(...rest);
    }, 20);
    return poll;
  };
  return () => { globalThis.setTimeout = realSetTimeout; };
}`;

/** Runs `start` with the time limit held until `pidFile` is written. */
async function withHeldTimeout<T>(pidFile: string, start: () => Promise<T>): Promise<T> {
  const hold = new Function(`return ${HOLD_TIMEOUT}`)() as (file: string, ms: number, read: typeof readFileSync) => () => void;
  const release = hold(pidFile, RUN_TIMEOUT_MS, readFileSync);
  try {
    return await start();
  } finally {
    release();
  }
}

/**
 * A shell that starts a TERM-ignoring grandchild in its own process group,
 * writes the grandchild's pid to `$1` and waits. The shell itself exits on
 * SIGTERM.
 */
function parentScript(redirect: string): string {
  return `trap '' TERM; sleep 30 ${redirect} & trap - TERM\necho $! > "$1"; wait`;
}

function startParent(redirect: string, pidFile: string, options: SpawnRunOptions) {
  return runSpawnOutcome('/bin/sh', ['-c', parentScript(redirect), 'sh', pidFile], {
    killGraceMs: 100,
    ...options,
  });
}

async function readPid(pidFile: string): Promise<number> {
  return vi.waitFor(
    async () => {
      const pid = Number((await readFile(pidFile, 'utf8')).trim());
      expect(pid).toBeGreaterThan(1);
      return pid;
    },
    { timeout: 5000 },
  );
}

/** An orphan killed by SIGKILL can stay a zombie for a moment, so poll. */
async function expectGone(pid: number): Promise<void> {
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), { timeout: 5000 });
}

function killIfAlive(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ESRCH: already gone.
  }
}

/** Runs one `runSpawnOutcome` in its own node process that holds no other handle. */
async function runStandalone(pidFile: string, args: readonly string[], options: SpawnRunOptions) {
  const dir = dirname(pidFile);
  const source = await readFile(new URL('../spawn-run.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const modulePath = join(dir, 'spawn-run.mjs');
  const mainPath = join(dir, 'main.mjs');
  await writeFile(modulePath, outputText);
  await writeFile(
    mainPath,
    `import { readFileSync } from 'node:fs';
import { runSpawnOutcome } from ${JSON.stringify(pathToFileURL(modulePath).href)};
(${HOLD_TIMEOUT})(${JSON.stringify(pidFile)}, ${JSON.stringify(options.timeoutMs)}, readFileSync);
const outcome = await runSpawnOutcome('/bin/sh', ${JSON.stringify(args)}, ${JSON.stringify(options)});
process.stdout.write(JSON.stringify(outcome));
`,
  );
  return promisify(execFile)(process.execPath, [mainPath], { timeout: 10_000 });
}

/** Runs `body` with a temp directory and kills every grandchild it recorded there. */
async function withPidFiles(
  names: readonly string[],
  body: (pidFiles: string[]) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'spawn-group-'));
  const pidFiles = names.map((name) => join(dir, name));
  try {
    await body(pidFiles);
  } finally {
    for (const pidFile of pidFiles) {
      const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim());
      if (pid > 1) killIfAlive(pid);
    }
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('runSpawnOutcome process group termination', () => {
  it.each([
    ['pipe-holding', PIPE_HOLDING],
    ['ignored-stdio', REDIRECTED],
  ])(
    'kills a TERM-ignoring %s grandchild in the detached process group when the direct child exits on timeout',
    async (_kind, redirect) => {
      await withPidFiles(['pid'], async ([pidFile]) => {
        const outcome = await withHeldTimeout(pidFile!, () => startParent(redirect, pidFile!, { timeoutMs: RUN_TIMEOUT_MS }));
        await expectGone(await readPid(pidFile!));
        expect(outcome).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
        expect(outcome.error).toContain('timeout');
      });
    },
  );

  it('expireOpenSpawnRuns kills TERM-ignoring inherited-stdio and ignored-stdio grandchildren after the direct child exits', async () => {
    await withPidFiles(['piped', 'ignored'], async ([piped, ignored]) => {
      const open = [
        startParent(PIPE_HOLDING, piped!, { timeoutMs: 20_000 }),
        startParent(REDIRECTED, ignored!, { timeoutMs: 20_000 }),
      ];
      const pids = [await readPid(piped!), await readPid(ignored!)];

      expireOpenSpawnRuns();

      for (const outcome of await Promise.all(open)) {
        expect(outcome).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
        expect(outcome.error).toContain('ended before');
      }
      for (const pid of pids) await expectGone(pid);
    });
  });

  it('settles a timed-out run in a standalone process when the drain timer is the only handle left', async () => {
    await withPidFiles(['pid'], async ([pidFile]) => {
      const { stdout } = await runStandalone(
        pidFile!,
        ['-c', parentScript(REDIRECTED), 'sh', pidFile!],
        { timeoutMs: RUN_TIMEOUT_MS, killGraceMs: 100 },
      );
      expect(JSON.parse(stdout)).toMatchObject({ exitCode: null, signal: 'SIGKILL' });
      await expectGone(await readPid(pidFile!));
    });
  });
});

describe('runSpawnOutcome kill grace', () => {
  // The shell answers once the signal is ignored; the budget leaves a loaded machine time to get there.
  const TERM_IGNORING = ['-c', 'trap "" TERM; echo ready; while :; do sleep 0.05; done'];

  it('honors an explicit killGraceMs between the SIGTERM and the SIGKILL', async () => {
    const outcome = await runSpawnOutcome(
      '/bin/sh',
      TERM_IGNORING,
      { timeoutMs: 1_000, killGraceMs: 20 },
    );
    expect(outcome.stdout).toBe('ready\n');
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe('SIGKILL');
    expect(outcome.error).toContain('timeout');
  });

  it('still terminates a TERM-ignoring child under the default grace', async () => {
    const outcome = await runSpawnOutcome(
      '/bin/sh',
      TERM_IGNORING,
      { timeoutMs: 1_000 },
    );
    expect(outcome.stdout).toBe('ready\n');
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe('SIGKILL');
  });
});

describe('expireOpenSpawnRuns', () => {
  const stubborn = ['-c', 'trap "" TERM; echo ready; while :; do sleep 0.05; done'];

  it('ends every open run as a timeout, a TERM-ignoring child included, and leaves later runs alone', async () => {
    const open = [
      runSpawnOutcome('/bin/sleep', ['30'], { timeoutMs: 30_000 }),
      runSpawnOutcome('/bin/sh', stubborn, { timeoutMs: 30_000, killGraceMs: 200 }),
    ];
    await new Promise((resolve) => setTimeout(resolve, 300));
    expireOpenSpawnRuns();
    expireOpenSpawnRuns();
    const later = runSpawnOutcome('/bin/sh', ['-c', 'sleep 0.3; echo done'], { timeoutMs: 10_000 });
    const [plain, ignoring] = await Promise.all(open);
    // The runs were ended by the call, not by their own 30-second timeout.
    expect(plain).toMatchObject({
      exitCode: null,
      signal: 'SIGTERM',
      error: expect.stringContaining('ended before its 30000ms timeout'),
    });
    expect(ignoring).toMatchObject({
      exitCode: null,
      signal: 'SIGKILL',
      stdout: 'ready\n',
      error: expect.stringContaining('ended before its 30000ms timeout'),
    });
    expect(await later).toEqual({ exitCode: 0, signal: null, stdout: 'done\n', stderr: '' });
  });
});

describe('runSpawnOutcome spawn errno', () => {
  it('resolves with exitCode null and the OS errno on a nonexistent executable', async () => {
    const outcome = await runSpawnOutcome('/nonexistent/fleet-v2-test-executable', [], {
      timeoutMs: 10_000,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.errorCode).toBe('ENOENT');
    expect(outcome.error).toBeDefined();
  });
});

describe('runSpawnOutcome stdio held open', () => {
  it('settles within the drain deadline when a descendant in its own session holds stdio open', async () => {
    // The child prints the descendant's pid, so the test knows the descendant
    // existed before the timeout and can remove it afterwards.
    const script = [
      "const holder = require('node:child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' });",
      'holder.unref();',
      'process.stdout.write(String(holder.pid));',
      'setInterval(() => {}, 1000);',
    ].join('');
    const outcome = await runSpawnOutcome(process.execPath, ['-e', script], {
      timeoutMs: 1_000,
      killGraceMs: 100,
    });
    const holderPid = Number(outcome.stdout);
    // The descendant still holds the inherited stdio open: the run settled on
    // the drain deadline, not on the descendant's exit.
    let stillAlive = false;
    try {
      process.kill(holderPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    } finally {
      if (Number.isInteger(holderPid) && holderPid > 0) {
        try {
          process.kill(holderPid, 'SIGKILL');
        } catch {
          // The descendant already exited.
        }
      }
    }

    expect(holderPid).toBeGreaterThan(0);
    expect(stillAlive).toBe(true);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.error).toContain('timeout');
  });
});

describe('runSpawnOutcome NUL refusal', () => {
  it('refuses a NUL byte in command, args, cwd, or env with spawn-error', async () => {
    const outcomes = await Promise.all([
      runSpawnOutcome('/bin/\0true', []),
      runSpawnOutcome('/bin/true', ['a\0b']),
      runSpawnOutcome('/bin/true', [], { cwd: '/tmp\0' }),
      runSpawnOutcome('/bin/true', [], { env: { 'NAME\0': 'value' } }),
      runSpawnOutcome('/bin/true', [], { env: { NAME: 'val\0ue' } }),
    ]);

    for (const outcome of outcomes) {
      expect(outcome.exitCode).toBeNull();
      expect(outcome.errorCode).toBe('spawn-error');
      expect(outcome.error).toContain('NUL byte');
    }
  });
});

describe('defaultSpawn', () => {
  it('forwards the review budget, output cap and kill grace to runSpawnOutcome', async () => {
    const received: SpawnRunOptions[] = [];
    const fakeRunner = async (
      _file: string,
      _args: readonly string[],
      options: SpawnRunOptions = {},
    ): Promise<SpawnRunOutcome> => {
      received.push(options);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };

    const result = await defaultSpawn('/bin/true', [], {}, { timeoutMs: 1234 }, fakeRunner);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      env: {},
      timeoutMs: 1234,
      maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
      killGraceMs: REVIEW_KILL_GRACE_MS,
    });
  });

  it('defaults the timeout to the review budget and surfaces a runner error as stderr', async () => {
    const received: SpawnRunOptions[] = [];
    const fakeRunner = async (
      _file: string,
      _args: readonly string[],
      options: SpawnRunOptions = {},
    ): Promise<SpawnRunOutcome> => {
      received.push(options);
      return {
        exitCode: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        error: 'command exceeded its budget and its process tree was killed',
      };
    };

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect(received[0]?.timeoutMs).toBe(DEFAULT_REVIEW_TIMEOUT_MS);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe('command exceeded its budget and its process tree was killed');
  });

  it('forwards the runner errorCode to the spawn result', async () => {
    const fakeRunner = async (): Promise<SpawnRunOutcome> => ({
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: 'spawn failed',
      errorCode: 'EACCES',
    });

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect(result.errorCode).toBe('EACCES');
  });

  it('omits errorCode from the spawn result when the runner outcome carries none', async () => {
    const fakeRunner = async (): Promise<SpawnRunOutcome> => ({
      exitCode: 0,
      signal: null,
      stdout: '',
      stderr: '',
    });

    const result = await defaultSpawn('/bin/true', [], {}, undefined, fakeRunner);

    expect('errorCode' in result).toBe(false);
    expect(result.errorCode).toBeUndefined();
  });
});
