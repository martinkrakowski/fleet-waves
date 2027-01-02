import { describe, it, expect, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

import { expireOpenSpawnRuns, runSpawnOutcome } from '../spawn-run.js';
import type { SpawnRunOptions } from '../spawn-run.js';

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
 * A shell that starts a grandchild in its own process group, writes the
 * grandchild's pid to `$1` and waits. The shell itself exits on SIGTERM.
 */
function parentScript(redirect: string, ignoresTerm = true): string {
  const start = `sleep 30 ${redirect} &`;
  const spawnGrandchild = ignoresTerm ? `trap '' TERM; ${start} trap - TERM` : start;
  return `${spawnGrandchild}\necho $! > "$1"; wait`;
}

function startParent(script: string, pidFile: string, options: SpawnRunOptions) {
  return runSpawnOutcome('/bin/sh', ['-c', script, 'sh', pidFile], {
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
    process.kill(pid, 0);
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
    ['redirected-stdio', REDIRECTED],
  ])(
    'kills a TERM-ignoring %s grandchild in the detached process group after the direct child exits on timeout',
    async (_kind, redirect) => {
      await withPidFiles(['pid'], async ([pidFile]) => {
        const outcome = await withHeldTimeout(pidFile!, () =>
          startParent(parentScript(redirect), pidFile!, { timeoutMs: RUN_TIMEOUT_MS }));
        await expectGone(await readPid(pidFile!));
        expect(outcome.exitCode).toBeNull();
        expect(outcome.signal).toBe('SIGKILL');
        expect(outcome.errorCode).toBe('timeout');
      });
    },
  );

  it('settles in a standalone process when the drain timer is the only handle left', async () => {
    await withPidFiles(['pid'], async ([pidFile]) => {
      const { stdout } = await runStandalone(
        pidFile!,
        ['-c', parentScript(REDIRECTED), 'sh', pidFile!],
        { timeoutMs: RUN_TIMEOUT_MS, killGraceMs: 100 },
      );
      expect(JSON.parse(stdout)).toMatchObject({ signal: 'SIGKILL', errorCode: 'timeout' });
      await expectGone(await readPid(pidFile!));
    });
  });

  it('expireOpenSpawnRuns kills TERM-ignoring grandchildren in open runs and leaves later runs alone', async () => {
    await withPidFiles(['piped', 'redirected'], async ([piped, redirected]) => {
      const open = [
        startParent(parentScript(PIPE_HOLDING), piped!, { timeoutMs: 20_000 }),
        startParent(parentScript(REDIRECTED), redirected!, { timeoutMs: 20_000 }),
      ];
      const pids = [await readPid(piped!), await readPid(redirected!)];

      expireOpenSpawnRuns();
      const later = runSpawnOutcome('/bin/sh', ['-c', 'sleep 0.3; echo done']);

      for (const outcome of await Promise.all(open)) {
        expect(outcome.exitCode).toBeNull();
        expect(outcome.signal).toBe('SIGKILL');
        expect(outcome.errorCode).toBe('timeout');
        expect(outcome.error).toContain('ended before');
      }
      for (const pid of pids) await expectGone(pid);
      const finished = await later;
      expect(finished.exitCode).toBe(0);
      expect(finished.stdout).toBe('done\n');
      expect(finished.errorCode).toBeUndefined();
    });
  });

  it('honors killProcessTree false by signaling only the direct child', async () => {
    await withPidFiles(['pid'], async ([pidFile]) => {
      // The grandchild would die on SIGTERM, so its survival shows it got none.
      const outcome = await withHeldTimeout(pidFile!, () => startParent(parentScript(REDIRECTED, false), pidFile!, {
        timeoutMs: RUN_TIMEOUT_MS,
        killProcessTree: false,
      }));
      const pid = await readPid(pidFile!);
      expect(outcome.errorCode).toBe('timeout');
      expect(() => process.kill(pid, 0)).not.toThrow();
    });
  });

  it('refuses NUL bytes in command, arguments, cwd, and env without spawning', async () => {
    const nul = String.fromCharCode(0);
    const outcomes = await Promise.all([
      runSpawnOutcome(`/bin/ec${nul}ho`, []),
      runSpawnOutcome('/bin/echo', [`a${nul}b`]),
      runSpawnOutcome('/bin/echo', [], { cwd: `/tmp${nul}x` }),
      runSpawnOutcome('/bin/echo', [], { env: { K: `v${nul}` } }),
    ]);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ exitCode: null, signal: null, errorCode: 'spawn-error' });
      expect(outcome.error).toContain('NUL byte');
    }
  });
});
