import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_MESSAGES } from './setup-input.js';
import {
  createLineReader,
  createStopSignal,
  createTokenDirectory,
  defaultSpawn,
  stopChildren,
  watchChild,
  type SetupChild,
  type SetupChildExit,
} from './setup-lifecycle.js';

const chmod = vi.hoisted(() => ({ fail: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: (path: string, mode: number): void => {
      if (chmod.fail) {
        throw new Error('chmod refused');
      }
      actual.chmodSync(path, mode);
    },
  };
});

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-setup-life-'));
});

afterEach(() => {
  chmod.fail = false;
  rmSync(root, { recursive: true, force: true });
});

function makeDirectory(): string {
  return mkdtempSync(join(root, 'run-'));
}

/** A child that ends only on the signals named in `endsOn`. */
function fakeChild(endsOn: readonly string[]): SetupChild & { readonly killed: string[] } {
  const killed: string[] = [];
  let finish: (exit: SetupChildExit) => void = () => {};
  const exited = new Promise<SetupChildExit>((resolve) => {
    finish = resolve;
  });
  return {
    killed,
    exited,
    kill(signal) {
      killed.push(signal);
      if (endsOn.includes(signal)) {
        finish({ code: null, signal });
      }
    },
  };
}

describe('createTokenDirectory', () => {
  it('writes a mode-600 token into a mode-700 directory', () => {
    const dir = makeDirectory();
    // Start wider than required, so the mode below comes from the call.
    chmodSync(dir, 0o755);
    const result = createTokenDirectory(() => dir);
    if (!result.ok) {
      throw new Error(result.message);
    }
    expect(result.prepared.socketPath).toBe(join(dir, 'api.sock'));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(result.prepared.tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(result.prepared.tokenPath, 'utf8')).toBe(result.prepared.token);
    expect(result.prepared.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('removes the directory it made when its mode cannot be set', () => {
    const dir = makeDirectory();
    chmod.fail = true;
    expect(createTokenDirectory(() => dir)).toEqual({
      ok: false,
      message: SETUP_MESSAGES.tempDirectoryFailed,
    });
    expect(existsSync(dir)).toBe(false);
  });

  it('removes the directory when the token file cannot be written', () => {
    const dir = makeDirectory();
    writeFileSync(join(dir, 'token'), 'already-there');
    expect(createTokenDirectory(() => dir)).toEqual({
      ok: false,
      message: SETUP_MESSAGES.tokenWriteFailed,
    });
    expect(existsSync(dir)).toBe(false);
  });
});

describe('createLineReader', () => {
  it('splits lines across chunks, drops a carriage return and reports the end', async () => {
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    stream.write('30');
    stream.write('00\r\nactiv');
    stream.end('ity\n');
    expect(await reader.next()).toEqual({ kind: 'line', text: '3000' });
    expect(await reader.next()).toEqual({ kind: 'line', text: 'activity' });
    expect(await reader.next()).toEqual({ kind: 'closed' });
    reader.dispose();
  });

  it('refuses an unfinished line over 256 bytes and reads nothing after it', async () => {
    const stream = new PassThrough();
    const reader = createLineReader(stream);
    stream.write('a'.repeat(257));
    stream.end('\nactivity\n');
    expect(await reader.next()).toEqual({ kind: 'too-long' });
    expect(await reader.next()).toEqual({ kind: 'closed' });
    reader.dispose();
  });
});

describe('child processes', () => {
  it('keeps the first stop reason', async () => {
    const stop = createStopSignal();
    stop.trigger({ kind: 'signal' });
    stop.trigger({ kind: 'child-exit' });
    expect(await stop.promise).toEqual({ kind: 'signal' });
  });

  it('sends SIGKILL only to a child that outlives SIGTERM', async () => {
    const stop = createStopSignal();
    const polite = fakeChild(['SIGTERM']);
    const stubborn = fakeChild(['SIGKILL']);
    await stopChildren([watchChild(polite, stop), watchChild(stubborn, stop)], 10);
    expect(polite.killed).toEqual(['SIGTERM']);
    expect(stubborn.killed).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('returns although a child never reports its end', async () => {
    const stop = createStopSignal();
    const silent = fakeChild([]);
    await stopChildren([watchChild(silent, stop)], 10);
    expect(silent.killed).toEqual(['SIGTERM', 'SIGKILL']);
    expect(stop.reason).toBeNull();
  });

  it('closes the pipe on release while a process of the child still holds it', async () => {
    const holder = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], "
      + "{ detached: true, stdio: ['ignore', 'ignore', 'ignore', 3] }).unref()";
    const child = defaultSpawn({
      name: 'web',
      command: process.execPath,
      args: ['-e', holder],
      cwd: root,
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    const report = child.report as PassThrough;
    expect(await child.exited).toEqual({ code: 0, signal: null });
    expect(report.readableEnded).toBe(false);
    child.release?.();
    expect(report.destroyed).toBe(true);
  });

  it('reads the fourth pipe of a spawned child and its exit code', async () => {
    const child = defaultSpawn({
      name: 'web',
      command: process.execPath,
      args: ['-e', "require('node:fs').writeSync(3, '4123\\n')"],
      cwd: root,
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
    const reader = createLineReader(child.report);
    expect(await reader.next()).toEqual({ kind: 'line', text: '4123' });
    expect(await child.exited).toEqual({ code: 0, signal: null });
    reader.dispose();
  });
});
