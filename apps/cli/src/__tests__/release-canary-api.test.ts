import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  children,
  envelope,
  type Fake,
  json,
  loginPath,
  makeFake,
  open,
  openReal,
  paths,
  ready,
  resetRun,
  TIMING,
  tokenPath,
  useChildren,
  useRunFolder,
  watch,
  withHungPath,
} from './release-canary-api.fixtures.js';

useRunFolder();

describe('release canary API start', () => {
  it('starts the API of the build on loopback with a fixed environment and a private token file', async () => {
    const fake = makeFake();
    let modeAtStart = 0;
    const original = fake.deps.start;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        modeAtStart = statSync(spec.env['FLEET_API_TOKEN_FILE'] ?? '').mode & 0o777;
        return original(spec);
      },
    };
    await ready(fake);
    const spec = fake.spec.current;
    expect(spec?.args).toEqual([join(paths.build, 'apps/api/.output/server/index.mjs')]);
    expect(spec?.env).toEqual({
      PATH: '/bin',
      HOME: '/home/x',
      TMPDIR: '/tmp/x',
      HOST: '127.0.0.1',
      NITRO_HOST: '127.0.0.1',
      PORT: '45123',
      FLEET_STATE_DIR: join(paths.runDir, 'state'),
      FLEET_INSTALLATION_FILE: join(paths.root, 'installation.json'),
      FLEET_API_TOKEN_FILE: tokenPath(),
      GH_CONFIG_DIR: join(paths.runDir, 'gh-config'),
    });
    expect(modeAtStart).toBe(0o600);
    expect(fake.tokenSeenByChild).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(join(paths.runDir, 'gh-config')).mode & 0o777).toBe(0o700);
    // Every request goes to the loopback address and the chosen port.
    expect(fake.urls.length).toBeGreaterThan(1);
    expect(fake.urls.every((url) => url.startsWith('http://127.0.0.1:45123/'))).toBe(true);
    expect(fake.urls.slice(0, 2).map((url) => new URL(url).pathname)).toEqual(['/health', '/v1/projects']);
  });

  it('reports a build without an API entry point as incomplete and starts no child', async () => {
    const fake = makeFake();
    rmSync(join(paths.build, 'apps/api/.output/server/index.mjs'));
    const result = await open(fake);
    expect(result).toEqual({ ok: false, reason: 'build-incomplete', cleanup: 'done', step: null });
    expect(fake.spec.current).toBeNull();
    expect(existsSync(tokenPath())).toBe(false);
  });

  it('removes the token file and the login code file once the API is ready', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
    // The child did read both before they were removed.
    expect(fake.tokenSeenByChild).not.toBeNull();
    await api.close();
  });

  it('removes the token file and ends the child when the start fails or takes too long', async () => {
    const died = makeFake({ dies: true });
    expect(await open(died)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);

    rmSync(join(paths.runDir, 'state'), { recursive: true });
    rmSync(join(paths.runDir, 'gh-config'), { recursive: true });
    const slow = makeFake({ neverReady: true });
    expect(await open(slow)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    // One question per pause, and a pause of `pollMs` takes at least a millisecond less than that: a slow machine
    // asks less often, never more often.
    expect(slow.urls.length).toBeGreaterThan(0);
    expect(slow.urls.length).toBeLessThanOrEqual(TIMING.readyMs / (TIMING.pollMs - 1) + 1);
    expect(slow.signals).toEqual(['SIGTERM']);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
  });

  it('removes the token file when the child cannot be started at all', async () => {
    const fake = makeFake();
    fake.deps = {
      ...fake.deps,
      start: () => {
        throw new Error('spawn failed');
      },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(existsSync(tokenPath())).toBe(false);
  });

  it('ends a child that ignores the first signal with the second one', async () => {
    const fake = makeFake({ neverReady: true, ignoreTerm: true });
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('reports a clean-up that left a file behind as incomplete', async () => {
    // The login code path holds a folder with a file in it: it cannot be removed as a file.
    const stuck = makeFake({ noLoginCode: true });
    const original = stuck.deps.start;
    stuck.deps = {
      ...stuck.deps,
      start: (spec) => {
        mkdirSync(loginPath(), { recursive: true });
        writeFileSync(join(loginPath(), 'inner'), 'x');
        return original(spec);
      },
    };
    const result = await open(stuck);
    expect(result).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'login-code-file' });
    expect(existsSync(tokenPath())).toBe(false);
    expect(stuck.signals).toEqual(['SIGTERM']);
  });

  it('reports a token file that could not be removed after a failed start as incomplete', async () => {
    const fake = makeFake({ dies: true });
    const original = fake.deps.start;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = original(spec);
        rmSync(tokenPath());
        mkdirSync(tokenPath());
        writeFileSync(join(tokenPath(), 'inner'), 'x');
        return child;
      },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'token-file' });
  });

  it('refuses a run folder that is not private, and starts no child', async () => {
    const fake = makeFake();
    chmodSync(paths.runDir, 0o755);
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.spec.current).toBeNull();
  });

  it('keeps a token file that was in the run folder before, and starts no child', async () => {
    const fake = makeFake();
    writeFileSync(tokenPath(), 'not from this run', { mode: 0o600 });
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.spec.current).toBeNull();
    expect(readFileSync(tokenPath(), 'utf8')).toBe('not from this run');
  });

  it('keeps a login code file in a state folder that was there before', async () => {
    const fake = makeFake();
    mkdirSync(join(paths.runDir, 'state'), { mode: 0o700 });
    writeFileSync(loginPath(), 'not from this run');
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.spec.current).toBeNull();
    expect(readFileSync(loginPath(), 'utf8')).toBe('not from this run');
  });

  it('removes the login code file although the token file cannot be removed, and names the first step', async () => {
    const fake = makeFake({ dies: true });
    const original = fake.deps.start;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = original(spec);
        rmSync(tokenPath());
        mkdirSync(tokenPath());
        writeFileSync(join(tokenPath(), 'inner'), 'x');
        return child;
      },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'token-file' });
    expect(existsSync(loginPath())).toBe(false);
  });

  it('reports a file as left behind when it cannot be shown to be gone', async () => {
    const fake = makeFake();
    const original = fake.deps.start;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = original(spec);
        // Without any permission on the folder, neither removing nor looking at the file works.
        chmodSync(join(paths.runDir, 'state'), 0o000);
        return child;
      },
    };
    try {
      expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'login-code-file' });
    } finally {
      chmodSync(join(paths.runDir, 'state'), 0o700);
    }
  });

  it.each([
    ['another answer of the health check', '/health', () => new Response(null, { status: 204 })],
    ['a project list with another status', '/v1/projects', () => json({ operationId: 'o', code: 'OK', result: { outcome: 'listed' } }, 201)],
    ['a refused project list with status 200', '/v1/projects', () => envelope({ outcome: 'rejected' })],
    ['a body that is not an answer of the API', '/v1/projects', () => new Response('<html></html>', { status: 200 })],
  ])('is not ready on %s', async (_name, path, answer) => {
    const fake = makeFake();
    const inner = fake.deps.fetch;
    fake.deps = {
      ...fake.deps,
      fetch: (url, init) => (new URL(url).pathname === path ? Promise.resolve(answer()) : inner(url, init)),
      timing: { ...TIMING, readyMs: 60 },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
  });

  it('stops waiting as soon as the child has ended', async () => {
    const fake = makeFake({ neverReady: true });
    const inner = fake.deps.fetch;
    fake.deps = {
      ...fake.deps,
      fetch: (url, init) => {
        // The child ends on its own while the first request is being made.
        fake.endChild('SIGKILL');
        return inner(url, init);
      },
      timing: { ...TIMING, readyMs: 120_000 },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.urls).toHaveLength(1);
  }, 30_000);

  it('does not put the token in a reason or in the result of a failed start', async () => {
    const fake = makeFake({ neverReady: true });
    const result = await open(fake);
    expect(fake.tokenSeenByChild).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain(fake.tokenSeenByChild ?? 'x');
  });
});

describe('release canary API close', () => {
  it('ends its own child on close and does nothing on a second close', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    expect(fake.signals).toEqual([]);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('sends the second signal when the child ignores the first, and reports a child that stays as incomplete', async () => {
    const fake = makeFake({ ignoreTerm: true });
    const api = await ready(fake);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);

    resetRun();
    const original = makeFake({ neverReady: true });
    const wrapped = original.deps;
    original.deps = {
      ...wrapped,
      // Signals have no effect, and the end is never reported.
      start: (spec) => ({
        handle: { ...wrapped.start(spec).handle, kill: () => true },
        exited: new Promise<void>(() => undefined),
      }),
    };
    const result = await open(original);
    expect(result).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'child' });
  });
});

describe('release canary API signals', () => {
  /** The fake child, but its end is never reported through `exited`. */
  function reportedLate(fake: Fake): void {
    const { start } = fake.deps;
    fake.deps = { ...fake.deps, start: (spec) => ({ ...start(spec), exited: new Promise<void>(() => undefined) }) };
  }

  it.each([
    ['an exit code', { exitCode: 0 }],
    ['a signal code', { signalCode: 'SIGKILL' as const }],
  ])('sends no signal to a child whose handle has %s although the end is reported late', async (_name, end) => {
    const fake = makeFake();
    reportedLate(fake);
    const api = await ready(fake);
    Object.assign(fake.handle, end);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual([]);
  });

  it('sends no second signal once the handle shows that the first one ended the child', async () => {
    const fake = makeFake();
    reportedLate(fake);
    const api = await ready(fake);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM']);
  });

  it('reports done when the handle shows the end after the second signal', async () => {
    const fake = makeFake({ ignoreTerm: true });
    reportedLate(fake);
    const api = await ready(fake);
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  /** The fake child with an `exited` that the test settles. */
  function settledByHand(fake: Fake): { resolve: () => void; reject: () => void } {
    const hand = { resolve: (): void => undefined, reject: (): void => undefined };
    const { start } = fake.deps;
    fake.deps = {
      ...fake.deps,
      start: (spec) => ({
        ...start(spec),
        exited: new Promise<void>((resolve, reject) => {
          hand.resolve = () => resolve();
          hand.reject = () => reject(new Error('no exit report'));
        }),
      }),
    };
    return hand;
  }

  it.each(['resolve', 'reject'] as const)('signals a running child whose end is reported early (%s), after ready', async (how) => {
    const fake = makeFake();
    const hand = settledByHand(fake);
    const api = await ready(fake);
    hand[how]();
    await Promise.resolve();
    expect(await api.close()).toBe('done');
    expect(fake.signals).toEqual(['SIGTERM']);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
  });

  it.each([
    ['resolves', () => Promise.resolve()],
    ['rejects', () => Promise.reject(new Error('no exit report'))],
  ])('ends a running child and removes both files when `exited` %s before ready', async (_name, exited) => {
    const fake = makeFake();
    const { start } = fake.deps;
    fake.deps = { ...fake.deps, start: (spec) => ({ ...start(spec), exited: exited() }) };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.signals).toEqual(['SIGTERM']);
    // The token was not sent: only the health check was asked.
    expect(fake.urls.map((url) => new URL(url).pathname)).toEqual(['/health']);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
  });

  it('handles a rejecting `exited` of a child that has no process id', async () => {
    const fake = makeFake();
    const { start } = fake.deps;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = start(spec);
        fake.handle.pid = undefined;
        return { ...child, exited: Promise.reject(new Error('spawn failed')) };
      },
    };
    // A rejection without a handler would fail the test run.
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.signals).toEqual([]);
  });

  it('asks nothing when the child has ended at once although the end is never reported', async () => {
    const fake = makeFake();
    reportedLate(fake);
    const { start } = fake.deps;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = start(spec);
        fake.handle.exitCode = 1;
        return child;
      },
      timing: { ...TIMING, readyMs: 120_000 },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.urls).toEqual([]);
    expect(fake.signals).toEqual([]);
  }, 30_000);

  it('sends no token when the child ends during the health check', async () => {
    const fake = makeFake();
    reportedLate(fake);
    const inner = fake.deps.fetch;
    fake.deps = {
      ...fake.deps,
      fetch: (url, init) => {
        fake.handle.exitCode = 1;
        return inner(url, init);
      },
      timing: { ...TIMING, readyMs: 120_000 },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.urls.map((url) => new URL(url).pathname)).toEqual(['/health']);
    expect(fake.inits.every((init) => init.headers['authorization'] === undefined)).toBe(true);
  }, 30_000);

  it.each([
    [
      'throws',
      (): boolean => {
        throw new Error('kill failed');
      },
    ],
    ['returns false', (): boolean => false],
  ])('reports incomplete and removes both files when `kill` %s and the child runs on', async (_name, kill) => {
    const fake = makeFake();
    const api = await ready(fake);
    let asked = 0;
    fake.handle.kill = () => {
      asked += 1;
      return kill();
    };
    expect(await api.close()).toBe('incomplete');
    expect(asked).toBe(2);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
  });

  it.each([
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['0', 0],
    ['-1', -1],
    ['undefined, as after a failed spawn', undefined],
  ])('refuses a child with the process id %s, and signals nothing', async (_name, pid) => {
    const fake = makeFake();
    const { start } = fake.deps;
    fake.deps = {
      ...fake.deps,
      start: (spec) => {
        const child = start(spec);
        fake.handle.pid = pid;
        return child;
      },
    };
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.signals).toEqual([]);
    expect(fake.urls).toEqual([]);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
  });
});

describe('release canary API default limits', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits 60 seconds for the API to be ready', async () => {
    const result = watch(open(withHungPath('/health')));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(result()).toBe('open');
    await vi.advanceTimersByTimeAsync(1000);
    expect(result()).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
  });

  it('waits 10 seconds after each signal', async () => {
    const api = await ready(withHungPath('/none', { ignoreTerm: true }));
    const answer = watch(api.close());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(answer()).toBe('open');
    await vi.advanceTimersByTimeAsync(1);
    expect(answer()).toBe('done');
  });

  it('leaves no timer behind after the start and the close', async () => {
    const fake = withHungPath('/none');
    const api = await ready(fake);
    expect(await api.close()).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('release canary API with a real child', () => {
  useChildren();

  it('starts a real server, reads from it and ends it on close with the first signal', async () => {
    const byNumber = vi.spyOn(process, 'kill');
    const api = await openReal(false, 20_000);
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(loginPath())).toBe(false);
    expect(await api.readRun('run-1')).toEqual({ ok: true, value: null });
    expect(await api.close()).toBe('done');
    expect(children).toHaveLength(1);
    expect(children[0]?.signalCode).toBe('SIGTERM');
    // The child was stopped through its handle, never by a process number.
    expect(byNumber).not.toHaveBeenCalled();
    byNumber.mockRestore();
  }, 90_000);

  it.each([
    ['ends on the first signal', false, 'SIGTERM'],
    ['ignores the first signal', true, 'SIGKILL'],
  ])('stops a real server that %s, although its end was reported early', async (_name, ignoreTerm, last) => {
    let report = (): void => undefined;
    const api = await openReal(ignoreTerm, 3000, () => new Promise<void>((resolve) => (report = () => resolve())));
    report();
    await Promise.resolve();
    expect(children[0]?.exitCode).toBeNull();
    expect(children[0]?.signalCode).toBeNull();
    expect(await api.close()).toBe('done');
    expect(children[0]?.signalCode).toBe(last);
  }, 90_000);

  it('ends a real server that ignores the first signal with the second one', async () => {
    const api = await openReal(true, 3000);
    expect(await api.close()).toBe('done');
    expect(children[0]?.signalCode).toBe('SIGKILL');
  }, 90_000);
});
