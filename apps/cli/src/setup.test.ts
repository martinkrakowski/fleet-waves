import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliIo } from './index.js';
import { DEFAULT_WEB_PORT, SETUP_BUILD_COMMAND, SETUP_MESSAGES } from './setup-input.js';
import type { SetupChild, SetupChildExit, SetupChildSpec } from './setup-lifecycle.js';
import { setupCommand, type SetupOptions, type SetupTiming } from './setup.js';

interface FakeChildConfig {
  readonly ignoreTerm?: boolean;
  readonly ignoreKill?: boolean;
}

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

class FakeChild implements SetupChild {
  readonly spec: SetupChildSpec;
  readonly pid = 1000;
  readonly killed: Array<'SIGTERM' | 'SIGKILL'> = [];
  readonly report: PassThrough | undefined;
  readonly exited: Promise<SetupChildExit>;
  ended = false;
  released = false;
  private readonly ignoreTerm: boolean;
  private readonly ignoreKill: boolean;
  private resolveExit: (exit: SetupChildExit) => void = () => {};

  constructor(spec: SetupChildSpec, config: FakeChildConfig = {}) {
    this.spec = spec;
    this.ignoreTerm = config.ignoreTerm === true;
    this.ignoreKill = config.ignoreKill === true;
    this.report = spec.name === 'web' ? new PassThrough() : undefined;
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  finish(exit: SetupChildExit = { code: 0, signal: null }): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.resolveExit(exit);
  }

  release(): void {
    this.released = true;
  }

  pushLine(line: string): void {
    this.report?.write(`${line}\n`);
  }

  pushRaw(text: string): void {
    this.report?.write(text);
  }

  kill(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.killed.push(signal);
    if (signal === 'SIGTERM' && !this.ignoreTerm) {
      this.finish({ code: null, signal });
    }
    if (signal === 'SIGKILL' && !this.ignoreKill) {
      this.finish({ code: null, signal });
    }
  }
}

interface HarnessOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly timing?: Partial<SetupTiming>;
  readonly exists?: (path: string) => boolean;
  readonly resolveNext?: (root: string) => string | undefined;
  readonly childConfig?: (spec: SetupChildSpec) => FakeChildConfig;
  readonly spawn?: SetupOptions['spawn'];
}

interface Harness {
  readonly options: SetupOptions;
  readonly io: CliIo;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly spawned: FakeChild[];
  readonly createdDirs: string[];
  /** False when nothing listens, where a real process would have died. */
  triggerSignal(name?: (typeof STOP_SIGNALS)[number]): boolean;
  signalDisposed(): boolean;
  api(): FakeChild;
  web(): FakeChild;
}

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-setup-test-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await delay(2);
  }
}

function createHarness(options: HarnessOptions = {}): Harness {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const spawned: FakeChild[] = [];
  const createdDirs: string[] = [];
  const signals = new EventEmitter();
  let counter = 0;
  const makeTempDirectory = (): string => {
    counter += 1;
    const dir = mkdtempSync(join(root, `run-${String(counter)}-`));
    createdDirs.push(dir);
    return dir;
  };
  const spawn: SetupOptions['spawn'] =
    options.spawn ??
    ((spec) => {
      const child = new FakeChild(spec, options.childConfig?.(spec) ?? {});
      spawned.push(child);
      return child;
    });
  const setupOptions: SetupOptions = {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    repositoryRoot: root,
    exists: options.exists ?? (() => true),
    resolveNext: options.resolveNext ?? (() => '/fixture/next/dist/bin/next'),
    spawn,
    makeTempDirectory,
    signals,
    timing: {
      readyMs: 1000,
      idleMs: 1000,
      stopGraceMs: 10,
      socketPollMs: 1,
      ...(options.timing ?? {}),
    },
  };
  return {
    options: setupOptions,
    io: {
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    },
    stdout,
    stderr,
    spawned,
    createdDirs,
    triggerSignal: (name = 'SIGINT') => signals.emit(name),
    signalDisposed: () => STOP_SIGNALS.every((name) => signals.listenerCount(name) === 0),
    api: () => {
      const api = spawned.find((child) => child.spec.name === 'api');
      if (api === undefined) {
        throw new Error('api child was not spawned');
      }
      return api;
    },
    web: () => {
      const web = spawned.find((child) => child.spec.name === 'web');
      if (web === undefined) {
        throw new Error('web child was not spawned');
      }
      return web;
    },
  };
}

/** Let pipe data and promise chains run; uses no timer, so fake timers are fine. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolveTurn) => {
      setImmediate(resolveTurn);
    });
  }
}

function stdoutHasUrl(stdout: readonly string[]): boolean {
  return stdout.some((line) => line.startsWith('http://'));
}

async function startReady(
  harness: Harness,
  port = 3000,
): Promise<{ readonly pending: Promise<number> }> {
  const pending = setupCommand(['--ui', '--web-port', String(port)], harness.io, harness.options);
  await waitFor(() => harness.spawned.length === 2, 'children');
  harness.web().pushLine(String(port));
  await waitFor(() => stdoutHasUrl(harness.stdout), 'setup URL');
  return { pending };
}

describe('setupCommand', () => {
  it('refuses bad arguments', async () => {
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['missing --ui', []],
      ['missing value', ['--ui', '--web-port']],
      ['unknown flag', ['--ui', '--bogus']],
      ['repeated flag', ['--ui', '--ui']],
      ['repeated port', ['--ui', '--web-port', '3000', '--web-port', '3001']],
      ['port zero', ['--ui', '--web-port', '0']],
      ['port above range', ['--ui', '--web-port', '65536']],
      ['port text', ['--ui', '--web-port', 'abc']],
      ['null port text', ['--ui', '--web-port', 'null']],
      ['wrong type for ui', ['--ui=yes']],
      ['non-flag text', ['not-a-flag']],
      ['reserved __proto__', ['--ui', '--__proto__']],
      ['reserved constructor', ['--ui', '--constructor']],
      ['reserved prototype', ['--ui', '--prototype']],
    ];
    const protoBefore = JSON.stringify(Object.getOwnPropertyDescriptor(Object.prototype, '__proto__'));
    for (const [label, argv] of cases) {
      const harness = createHarness();
      const code = await setupCommand(argv, harness.io, harness.options);
      expect(code, label).toBe(2);
      expect(harness.stderr, label).toEqual([`${SETUP_MESSAGES.invalidArguments}\n`]);
      expect(harness.stdout, label).toEqual([]);
      expect(harness.spawned, label).toEqual([]);
      expect(harness.createdDirs, label).toEqual([]);
    }
    expect(JSON.stringify(Object.getOwnPropertyDescriptor(Object.prototype, '__proto__'))).toBe(protoBefore);

    const longHarness = createHarness();
    const tooLong = 'a'.repeat(257);
    const code = await setupCommand(['--ui', '--web-port', tooLong], longHarness.io, longHarness.options);
    expect(code).toBe(2);
    expect(longHarness.stderr).toEqual([`${SETUP_MESSAGES.argumentTooLong}\n`]);
    expect(longHarness.spawned).toEqual([]);
    expect(longHarness.createdDirs).toEqual([]);
  });

  it('prints help without building or spawning', async () => {
    const harness = createHarness();
    const code = await setupCommand(['--help'], harness.io, harness.options);
    expect(code).toBe(0);
    expect(harness.stdout.join('')).toContain('Usage: fleet-v2 setup --ui');
    expect(harness.stderr).toEqual([]);
    expect(harness.spawned).toEqual([]);
    expect(harness.createdDirs).toEqual([]);
  });

  it('refuses a deployment and a missing build', async () => {
    const deployment = createHarness({ env: { FLEET_DEPLOYMENT: 'staging' } });
    expect(await setupCommand(['--ui'], deployment.io, deployment.options)).toBe(1);
    expect(deployment.stderr).toEqual([`${SETUP_MESSAGES.deploymentSet}\n`]);
    expect(deployment.stdout).toEqual([]);
    expect(deployment.spawned).toEqual([]);
    expect(deployment.createdDirs).toEqual([]);

    const buildCases: readonly (readonly [string, HarnessOptions])[] = [
      ['missing api entry', { exists: (path) => !path.endsWith('server/index.mjs') }],
      ['missing web build', { exists: (path) => !path.endsWith('BUILD_ID') }],
      ['missing next binary', { resolveNext: () => undefined }],
    ];
    for (const [label, override] of buildCases) {
      const harness = createHarness(override);
      expect(await setupCommand(['--ui'], harness.io, harness.options), label).toBe(2);
      expect(harness.stderr.join(''), label).toContain(SETUP_BUILD_COMMAND);
      expect(harness.stderr.join(''), label).toBe(`${SETUP_MESSAGES.buildMissing}\n`);
      expect(harness.stdout, label).toEqual([]);
      expect(harness.spawned, label).toEqual([]);
      expect(harness.createdDirs, label).toEqual([]);
    }
  });

  it('cleans up on every failed start', async () => {
    // A socket path of 104 bytes or more is refused and the directory removed.
    const longDir = join(root, 'a'.repeat(40), 'b'.repeat(40));
    const longHarness = createHarness();
    const longCode = await setupCommand(['--ui'], longHarness.io, {
      ...longHarness.options,
      makeTempDirectory: () => {
        mkdirSync(longDir, { recursive: true, mode: 0o700 });
        return longDir;
      },
    });
    expect(longCode).toBe(1);
    expect(longHarness.stderr).toEqual([`${SETUP_MESSAGES.socketPathTooLong}\n`]);
    expect(longHarness.spawned).toEqual([]);
    expect(existsSync(longDir)).toBe(false);

    // A token write failure removes the directory and starts nothing.
    const tokenDir = join(root, 'token-fail');
    const tokenHarness = createHarness();
    const tokenCode = await setupCommand(['--ui'], tokenHarness.io, {
      ...tokenHarness.options,
      makeTempDirectory: () => {
        mkdirSync(tokenDir, { mode: 0o700 });
        writeFileSync(join(tokenDir, 'token'), 'already-there');
        return tokenDir;
      },
    });
    expect(tokenCode).toBe(1);
    expect(tokenHarness.stderr).toEqual([`${SETUP_MESSAGES.tokenWriteFailed}\n`]);
    expect(tokenHarness.spawned).toEqual([]);
    expect(existsSync(tokenDir)).toBe(false);

    // A temporary directory failure is refused without spawning.
    const tempHarness = createHarness();
    const tempCode = await setupCommand(['--ui'], tempHarness.io, {
      ...tempHarness.options,
      makeTempDirectory: () => {
        throw new Error('no temp');
      },
    });
    expect(tempCode).toBe(1);
    expect(tempHarness.stderr).toEqual([`${SETUP_MESSAGES.tempDirectoryFailed}\n`]);
    expect(tempHarness.spawned).toEqual([]);

    // A spawn failure stops the child already started and removes the directory.
    const started: FakeChild[] = [];
    const spawnHarness = createHarness({
      spawn: (spec) => {
        if (spec.name === 'web') {
          throw new Error('spawn refused');
        }
        const child = new FakeChild(spec);
        started.push(child);
        return child;
      },
    });
    const spawnCode = await setupCommand(['--ui'], spawnHarness.io, spawnHarness.options);
    expect(spawnCode).toBe(1);
    expect(started.map((child) => child.killed)).toEqual([['SIGTERM']]);
    expect(spawnHarness.stderr).toEqual([`${SETUP_MESSAGES.spawnFailed}\n`]);
    expect(spawnHarness.createdDirs).toHaveLength(1);
    expect(existsSync(spawnHarness.createdDirs[0] ?? '')).toBe(false);

    // A child ending before ready is exit 1, stops the other child and removes the directory.
    const early = createHarness();
    const earlyPending = setupCommand(['--ui'], early.io, early.options);
    await waitFor(() => early.spawned.length === 2, 'early children');
    early.api().finish({ code: 1, signal: null });
    expect(await earlyPending).toBe(1);
    expect(early.stderr).toEqual([`${SETUP_MESSAGES.childEnded}\n`]);
    expect(early.web().killed).toContain('SIGTERM');
    expect(existsSync(early.createdDirs[0] ?? '')).toBe(false);

    // A bad port line is exit 1, cleans up both children and removes the directory.
    const badPort = createHarness();
    const badPortPending = setupCommand(['--ui'], badPort.io, badPort.options);
    await waitFor(() => badPort.spawned.length === 2, 'bad-port children');
    badPort.web().pushLine('not-a-port');
    expect(await badPortPending).toBe(1);
    expect(badPort.stderr).toEqual([`${SETUP_MESSAGES.invalidLine}\n`]);
    expect(badPort.api().killed).toContain('SIGTERM');
    expect(existsSync(badPort.createdDirs[0] ?? '')).toBe(false);

    // The ready limit refuses, cleans up and removes the directory.
    const slow = createHarness({ timing: { readyMs: 30, stopGraceMs: 5 } });
    const slowPending = setupCommand(['--ui'], slow.io, slow.options);
    expect(await slowPending).toBe(1);
    expect(slow.stderr).toEqual([`${SETUP_MESSAGES.readyTimeout}\n`]);
    expect(slow.api().killed).toContain('SIGTERM');
    expect(slow.web().killed).toContain('SIGTERM');
    expect(existsSync(slow.createdDirs[0] ?? '')).toBe(false);
  });

  it('refuses hostile web pipe lines and cleans up', async () => {
    const lines: ReadonlyArray<readonly [string, string]> = [
      ['unparseable text', 'not-a-line'],
      ['missing field', ''],
      ['null', 'null'],
      ['wrong type', '{"port":3000}'],
      ['reserved __proto__', '__proto__'],
      ['reserved constructor', 'constructor'],
      ['reserved prototype', 'prototype'],
    ];
    for (const [label, line] of lines) {
      const harness = createHarness();
      const pending = setupCommand(['--ui'], harness.io, harness.options);
      await waitFor(() => harness.spawned.length === 2, `${label} children`);
      harness.web().pushLine(line);
      expect(await pending, label).toBe(1);
      expect(harness.stderr, label).toEqual([`${SETUP_MESSAGES.invalidLine}\n`]);
      expect(harness.api().killed, label).toContain('SIGTERM');
      expect(existsSync(harness.createdDirs[0] ?? ''), label).toBe(false);
    }

    const longHarness = createHarness();
    const longPending = setupCommand(['--ui'], longHarness.io, longHarness.options);
    await waitFor(() => longHarness.spawned.length === 2, 'long-line children');
    longHarness.web().pushRaw(`${'a'.repeat(257)}\n`);
    expect(await longPending).toBe(1);
    expect(longHarness.stderr).toEqual([`${SETUP_MESSAGES.lineTooLong}\n`]);
    expect(existsSync(longHarness.createdDirs[0] ?? '')).toBe(false);
  });

  it('scrubs and sets the child environments and token modes', async () => {
    const explicitState = join(root, 'explicit-state');
    const harness = createHarness({
      env: {
        PATH: '/usr/bin',
        FLEET_TEST_CANARY: 'kept',
        FLEET_API_TOKEN_FILE: '/secret/api',
        FLEET_API_SERVICE_TOKEN_FILE: '/secret/service',
        FLEET_API_URL: 'https://example.invalid',
        NEXT_PUBLIC_FLEET_API_URL: 'https://example.invalid/web',
        HOST: '0.0.0.0',
        PORT: '9999',
        HOSTNAME: 'parent-host',
        FLEET_SETUP_API_SOCKET: '/parent/api.sock',
        FLEET_SETUP_PORT_FD: '7',
        NITRO_HOST: '0.0.0.0',
        NITRO_PORT: '9998',
        FLEET_STATE_DIR: '/parent/state',
      },
      stateDir: explicitState,
    });
    const { pending } = await startReady(harness, 3456);
    const dir = harness.createdDirs[0] ?? '';
    const tokenPath = join(dir, 'token');
    const token = readFileSync(tokenPath, 'utf8');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(harness.stdout).toEqual([`http://127.0.0.1:3456/settings#token=${token}\n`]);

    const api = harness.api();
    const web = harness.web();
    expect(api.spec.env.FLEET_SETUP_MODE).toBe('1');
    expect(web.spec.env.FLEET_SETUP_MODE).toBe('1');
    expect(api.spec.env.FLEET_SETUP_TOKEN_FILE).toBe(tokenPath);
    expect(web.spec.env.FLEET_SETUP_TOKEN_FILE).toBe(tokenPath);
    expect(api.spec.env.NITRO_UNIX_SOCKET).toBe(join(dir, 'api.sock'));
    expect(api.spec.env.FLEET_STATE_DIR).toBe(resolve(explicitState));
    expect(api.spec.env.FLEET_TEST_CANARY).toBe('kept');
    expect(web.spec.env.FLEET_TEST_CANARY).toBe('kept');
    expect(api.spec.args).toEqual([join(root, 'apps/api/.output/server/index.mjs')]);
    expect(web.spec.args).toEqual([
      '/fixture/next/dist/bin/next',
      'start',
      '-H',
      '127.0.0.1',
      '-p',
      '3456',
    ]);
    // Neither child writes to this command's stdout.
    expect(api.spec.stdio).toEqual(['ignore', 'ignore', 'inherit']);
    expect(web.spec.stdio).toEqual(['ignore', 'ignore', 'inherit', 'pipe']);
    expect('FLEET_SETUP_API_SOCKET' in api.spec.env).toBe(false);
    expect('FLEET_SETUP_PORT_FD' in api.spec.env).toBe(false);

    for (const removed of [
      'FLEET_API_TOKEN_FILE',
      'FLEET_API_SERVICE_TOKEN_FILE',
      'FLEET_API_URL',
      'NEXT_PUBLIC_FLEET_API_URL',
      'HOST',
      'NITRO_HOST',
      'NITRO_PORT',
    ]) {
      expect(removed in api.spec.env, removed).toBe(false);
      expect(removed in web.spec.env, removed).toBe(false);
    }
    expect('PORT' in api.spec.env).toBe(false);
    expect('HOSTNAME' in api.spec.env).toBe(false);
    expect('FLEET_STATE_DIR' in web.spec.env).toBe(false);
    expect(web.spec.env.HOSTNAME).toBe('127.0.0.1');
    expect(web.spec.env.PORT).toBe('3456');
    expect(web.spec.env.FLEET_SETUP_API_SOCKET).toBe(join(dir, 'api.sock'));
    expect(web.spec.env.FLEET_SETUP_PORT_FD).toBe('3');
    for (const spec of [api.spec, web.spec]) {
      expect(spec.args).not.toContain(token);
      expect(Object.values(spec.env)).not.toContain(token);
    }

    harness.triggerSignal();
    expect(await pending).toBe(0);
    expect(harness.stderr).toEqual([]);
    expect(harness.api().killed).toContain('SIGTERM');
    expect(harness.web().killed).toContain('SIGTERM');
    expect(harness.signalDisposed()).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('propagates FLEET_STATE_DIR from the environment to the API child only', async () => {
    const envState = join(root, 'env-state');
    const harness = createHarness({ env: { FLEET_STATE_DIR: envState } });
    const { pending } = await startReady(harness);
    expect(harness.api().spec.env.FLEET_STATE_DIR).toBe(resolve(envState));
    expect('FLEET_STATE_DIR' in harness.web().spec.env).toBe(false);
    expect(harness.web().spec.env.PORT).toBe(String(DEFAULT_WEB_PORT));
    harness.triggerSignal();
    expect(await pending).toBe(0);
  });

  it('stops both children and removes the directory', async () => {
    // A signal stops both children, cleans up once and exits 0.
    const signalled = createHarness();
    const { pending: signalledPending } = await startReady(signalled, 3210);
    signalled.triggerSignal();
    signalled.triggerSignal();
    expect(await signalledPending).toBe(0);
    expect(signalled.stderr).toEqual([]);
    expect(signalled.api().killed).toEqual(['SIGTERM']);
    expect(signalled.web().killed).toEqual(['SIGTERM']);
    expect(signalled.signalDisposed()).toBe(true);
    expect(existsSync(signalled.createdDirs[0] ?? '')).toBe(false);

    // A child ending after start stops the other child and exits 1.
    const childEnded = createHarness();
    const { pending: childEndedPending } = await startReady(childEnded);
    childEnded.api().finish({ code: 0, signal: null });
    expect(await childEndedPending).toBe(1);
    expect(childEnded.stderr).toEqual([`${SETUP_MESSAGES.childEnded}\n`]);
    expect(childEnded.web().killed).toContain('SIGTERM');
    expect(existsSync(childEnded.createdDirs[0] ?? '')).toBe(false);

    // A stubborn child gets SIGKILL after the short grace period.
    const stubborn = createHarness({
      timing: { stopGraceMs: 10 },
      childConfig: (spec) => (spec.name === 'web' ? { ignoreTerm: true } : {}),
    });
    const { pending: stubbornPending } = await startReady(stubborn);
    stubborn.triggerSignal();
    expect(await stubbornPending).toBe(0);
    expect(stubborn.api().killed).toEqual(['SIGTERM']);
    expect(stubborn.web().killed).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(stubborn.createdDirs[0] ?? '')).toBe(false);

    // The idle limit exits 0 and removes the directory.
    const idle = createHarness({ timing: { idleMs: 40, stopGraceMs: 5 } });
    const { pending: idlePending } = await startReady(idle);
    expect(await idlePending).toBe(0);
    expect(idle.stderr).toEqual([]);
    expect(idle.api().killed).toContain('SIGTERM');
    expect(idle.web().killed).toContain('SIGTERM');
    expect(existsSync(idle.createdDirs[0] ?? '')).toBe(false);

    // An invalid line after ready stops both children and exits 1.
    const badAfterReady = createHarness();
    const { pending: badAfterReadyPending } = await startReady(badAfterReady);
    badAfterReady.web().pushLine('3000');
    expect(await badAfterReadyPending).toBe(1);
    expect(badAfterReady.stderr).toEqual([`${SETUP_MESSAGES.invalidLine}\n`]);
    expect(badAfterReady.api().killed).toContain('SIGTERM');
    expect(existsSync(badAfterReady.createdDirs[0] ?? '')).toBe(false);
  });

  it('restarts the idle limit on an activity line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const harness = createHarness({ timing: { idleMs: 1000 } });
      let code: number | undefined;
      void setupCommand(['--ui'], harness.io, harness.options).then((result) => {
        code = result;
      });
      harness.web().pushLine('3000');
      await settle();
      expect(stdoutHasUrl(harness.stdout)).toBe(true);
      await vi.advanceTimersByTimeAsync(999);
      harness.web().pushLine('activity');
      await settle();
      await vi.advanceTimersByTimeAsync(999);
      await settle();
      expect(code).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(code).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'keeps listening during clean-up after %s and a repeated signal changes nothing',
    async (name) => {
      const harness = createHarness({
        timing: { stopGraceMs: 30 },
        childConfig: () => ({ ignoreTerm: true }),
      });
      const { pending } = await startReady(harness);
      expect(harness.triggerSignal(name)).toBe(true);
      await waitFor(() => harness.api().killed.includes('SIGTERM'), 'SIGTERM');
      expect(harness.api().ended).toBe(false);
      expect(harness.triggerSignal(name)).toBe(true);
      expect(await pending).toBe(0);
      for (const child of [harness.api(), harness.web()]) {
        expect(child.killed).toEqual(['SIGTERM', 'SIGKILL']);
        expect(child.ended).toBe(true);
        expect(child.released).toBe(true);
      }
      expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
      expect(harness.signalDisposed()).toBe(true);
    },
  );

  it('returns and releases a child that never reports its end', async () => {
    const harness = createHarness({
      timing: { stopGraceMs: 5 },
      childConfig: () => ({ ignoreTerm: true, ignoreKill: true }),
    });
    const { pending } = await startReady(harness);
    harness.triggerSignal();
    expect(await pending).toBe(0);
    expect(harness.api().ended).toBe(false);
    expect(harness.api().released).toBe(true);
    expect(harness.web().released).toBe(true);
    expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
  });

  it('stops on a signal that arrives before the web server is ready', async () => {
    const harness = createHarness();
    const pending = setupCommand(['--ui'], harness.io, harness.options);
    await waitFor(() => harness.spawned.length === 2, 'children');
    harness.triggerSignal();
    expect(await pending).toBe(0);
    expect(harness.stdout).toEqual([]);
    expect(harness.stderr).toEqual([]);
    expect(harness.api().killed).toEqual(['SIGTERM']);
    expect(harness.web().killed).toEqual(['SIGTERM']);
    expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
  });

  it('stops the API child when the web child ends first', async () => {
    const harness = createHarness();
    const { pending } = await startReady(harness);
    harness.web().finish({ code: 1, signal: null });
    expect(await pending).toBe(1);
    expect(harness.stderr).toEqual([`${SETUP_MESSAGES.childEnded}\n`]);
    expect(harness.api().killed).toEqual(['SIGTERM']);
    expect(harness.web().killed).toEqual([]);
    expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
  });

  it('waits for the start limit when the pipe closes before ready', async () => {
    const harness = createHarness({ timing: { readyMs: 30 } });
    const pending = setupCommand(['--ui'], harness.io, harness.options);
    await waitFor(() => harness.spawned.length === 2, 'children');
    harness.web().report?.end();
    expect(await pending).toBe(1);
    expect(harness.stderr).toEqual([`${SETUP_MESSAGES.readyTimeout}\n`]);
    expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
  });

  it('keeps running when the pipe closes after ready, until a signal', async () => {
    const harness = createHarness();
    const { pending } = await startReady(harness);
    let done = false;
    void pending.then(() => {
      done = true;
    });
    harness.web().report?.end();
    await settle();
    expect(done).toBe(false);
    expect(harness.api().killed).toEqual([]);
    harness.triggerSignal();
    expect(await pending).toBe(0);
    expect(existsSync(harness.createdDirs[0] ?? '')).toBe(false);
  });

  it('starts the web child in the directory whose build it checked', async () => {
    const checked: string[] = [];
    const harness = createHarness({
      exists: (path) => {
        checked.push(path);
        return true;
      },
    });
    const { pending } = await startReady(harness);
    const buildId = checked.find((path) => path.endsWith('BUILD_ID')) ?? '';
    expect(buildId).toBe(join(root, 'apps', 'web', '.next', 'BUILD_ID'));
    expect(harness.web().spec.cwd).toBe(dirname(dirname(buildId)));
    expect(harness.api().spec.cwd).toBe(root);
    harness.triggerSignal();
    expect(await pending).toBe(0);
  });
});
