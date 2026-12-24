import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_CANARY_ANSWER_BYTES,
  openCanaryApi,
  type CanaryApi,
  type CanaryChildSpec,
  type CanaryFetch,
  type CanaryResponse,
} from '../release-canary-api.js';

const HEAD = 'a'.repeat(40);
const TIMING = { readyMs: 400, pollMs: 5, callMs: 200, probeMs: 300, stopGraceMs: 30 };

interface Fake {
  readonly spec: { current: CanaryChildSpec | null };
  readonly signals: string[];
  readonly urls: string[];
  readonly inits: { headers: Record<string, string>; redirect: string; body?: string }[];
  tokenSeenByChild: string | null;
  /** The API's answers by path; a missing path is a 404 with the NOT_FOUND code. */
  routes: Map<string, () => CanaryResponse | Promise<CanaryResponse>>;
  up: boolean;
  endChild: (signal: string) => void;
  deps: Parameters<typeof openCanaryApi>[0]['deps'];
}

function json(body: unknown, status = 200): CanaryResponse {
  return new Response(JSON.stringify(body), { status });
}

function envelope(result: unknown, code = 'OK'): CanaryResponse {
  return json({ operationId: 'op-1', code, result });
}

interface FakeOptions {
  /** The fake child never comes up and ends at once. */
  readonly dies?: boolean;
  /** The fake child never comes up and keeps running. */
  readonly neverReady?: boolean;
  /** The fake child ignores SIGTERM. */
  readonly ignoreTerm?: boolean;
  /** The fake child writes no login code. */
  readonly noLoginCode?: boolean;
}

function makeFake(options: FakeOptions = {}): Fake {
  const fake: Fake = {
    spec: { current: null },
    signals: [],
    urls: [],
    inits: [],
    tokenSeenByChild: null,
    routes: new Map(),
    up: !options.neverReady && !options.dies,
    endChild: () => undefined,
    deps: undefined as never,
  };
  const fetchFake: CanaryFetch = async (url, init) => {
    fake.urls.push(url);
    fake.inits.push({ headers: { ...init.headers }, redirect: init.redirect, ...(init.body === undefined ? {} : { body: init.body }) });
    if (!fake.up) throw new Error('connection refused');
    const path = new URL(url).pathname;
    if (path === '/health') return new Response('{"ok":true}', { status: 200 });
    if (init.headers['authorization'] !== `Bearer ${fake.tokenSeenByChild}`) return new Response('{}', { status: 401 });
    const route = fake.routes.get(path);
    if (route !== undefined) return route();
    return json({ operationId: 'op-1', code: 'NOT_FOUND', result: null }, 404);
  };
  fake.routes.set('/v1/projects', () => envelope({ outcome: 'listed', projects: [] }));
  fake.deps = {
    start: (spec) => {
      fake.spec.current = spec;
      // The API reads the token once, at its start, and writes a login code.
      fake.tokenSeenByChild = readFileSync(spec.env['FLEET_API_TOKEN_FILE'] ?? '', 'utf8');
      if (!options.noLoginCode) {
        writeFileSync(join(spec.env['FLEET_STATE_DIR'] ?? '', 'web-login-code.json'), '{"code":"x"}', { mode: 0o600 });
      }
      let resolveExit: () => void = () => undefined;
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      if (options.dies) resolveExit();
      fake.signals.length = 0;
      fake.endChild = (signal) => {
        fake.signals.push(signal);
        if (signal === 'SIGKILL' || !options.ignoreTerm) resolveExit();
      };
      return { pid: 4242, exited };
    },
    fetch: fetchFake,
    signal: (pid, signal) => {
      expect(pid).toBe(4242);
      fake.endChild(signal);
    },
    freePort: () => Promise.resolve(45123),
    timing: TIMING,
  };
  return fake;
}

let root: string;
let build: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'canary-api-'));
  build = join(root, 'build');
  mkdirSync(join(build, 'apps/api/.output/server'), { recursive: true });
  writeFileSync(join(build, 'apps/api/.output/server/index.mjs'), '');
  runDir = join(root, 'run');
  mkdirSync(runDir, { mode: 0o700 });
  chmodSync(runDir, 0o700);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function open(fake: Fake) {
  return openCanaryApi({
    build,
    runDir,
    installationFile: join(root, 'installation.json'),
    baseEnv: { PATH: '/bin', HOME: '/home/x', TMPDIR: '/tmp/x', SECRET_THING: 'leak', FLEET_API_TOKEN: 'leak' },
    deps: fake.deps,
  });
}

async function ready(fake: Fake): Promise<CanaryApi> {
  const result = await open(fake);
  if (!result.ok) throw new Error(`not ready: ${result.reason}`);
  return result.api;
}

function resetRun(): void {
  for (const name of ['state', 'gh-config', 'api-token']) rmSync(join(runDir, name), { recursive: true, force: true });
}

const tokenPath = () => join(runDir, 'api-token');
const loginPath = () => join(runDir, 'state', 'web-login-code.json');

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
    expect(spec?.args).toEqual([join(build, 'apps/api/.output/server/index.mjs')]);
    expect(spec?.env).toEqual({
      PATH: '/bin',
      HOME: '/home/x',
      TMPDIR: '/tmp/x',
      HOST: '127.0.0.1',
      NITRO_HOST: '127.0.0.1',
      PORT: '45123',
      FLEET_STATE_DIR: join(runDir, 'state'),
      FLEET_INSTALLATION_FILE: join(root, 'installation.json'),
      FLEET_API_TOKEN_FILE: tokenPath(),
      GH_CONFIG_DIR: join(runDir, 'gh-config'),
    });
    expect(modeAtStart).toBe(0o600);
    expect(fake.tokenSeenByChild).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(join(runDir, 'gh-config')).mode & 0o777).toBe(0o700);
    // Every request goes to the loopback address and the chosen port.
    expect(fake.urls.length).toBeGreaterThan(1);
    expect(fake.urls.every((url) => url.startsWith('http://127.0.0.1:45123/'))).toBe(true);
    expect(fake.urls.slice(0, 2).map((url) => new URL(url).pathname)).toEqual(['/health', '/v1/projects']);
  });

  it('reports a build without an API entry point as incomplete and starts no child', async () => {
    const fake = makeFake();
    rmSync(join(build, 'apps/api/.output/server/index.mjs'));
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

    rmSync(join(runDir, 'state'), { recursive: true });
    rmSync(join(runDir, 'gh-config'), { recursive: true });
    const slow = makeFake({ neverReady: true });
    const started = Date.now();
    expect(await open(slow)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(Date.now() - started).toBeLessThan(2000);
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
    chmodSync(runDir, 0o755);
    expect(await open(fake)).toEqual({ ok: false, reason: 'not-ready', cleanup: 'done', step: null });
    expect(fake.spec.current).toBeNull();
  });

  it('does not put the token in a reason or in the result of a failed start', async () => {
    const fake = makeFake({ neverReady: true });
    const result = await open(fake);
    expect(fake.tokenSeenByChild).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain(fake.tokenSeenByChild ?? 'x');
  });
});

describe('release canary API calls', () => {
  const project = { projectId: 'proj-1' };
  const order = { workOrderId: 'wo-1' };

  it('reads a refused registration as refused although the status is 200', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    fake.routes.set('/v1/projects', () => envelope({ outcome: 'rejected', reason: 'invalid-request' }));
    expect(await api.registerProject(project)).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/work-orders', () => envelope({ outcome: 'rejected', reason: 'x' }));
    expect(await api.registerWorkOrder(order)).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/projects', () => envelope({ outcome: 'registered' }, 'INVALID_REQUEST'));
    expect(await api.registerProject(project)).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/projects', () => envelope({ outcome: 'registered' }));
    expect(await api.registerProject(project)).toEqual({ ok: true, value: { outcome: 'registered' } });
    await api.close();
  });

  it('reads a registered work order only when the answer names the id that was sent', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    fake.routes.set('/v1/work-orders', () => envelope({ outcome: 'registered', workOrder: { id: 'wo-1' } }));
    expect(await api.registerWorkOrder(order)).toEqual({ ok: true, value: { workOrderId: 'wo-1' } });
    fake.routes.set('/v1/work-orders', () => envelope({ outcome: 'registered', workOrder: { id: 'wo-2' } }));
    expect(await api.registerWorkOrder(order)).toEqual({ ok: false, reason: 'unreadable' });
    await api.close();
  });

  it('sends the registration as a post with the token and does not follow a redirect', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    fake.routes.set('/v1/projects', () => envelope({ outcome: 'registered' }));
    await api.registerProject(project);
    const last = fake.inits[fake.inits.length - 1];
    expect(last?.body).toBe(JSON.stringify(project));
    expect(last?.redirect).toBe('manual');
    expect(last?.headers['authorization']).toBe(`Bearer ${fake.tokenSeenByChild}`);
    fake.routes.set('/v1/projects', () => new Response('', { status: 302, headers: { location: 'http://elsewhere/' } }));
    expect(await api.registerProject(project)).toEqual({ ok: false, reason: 'refused' });
    expect(fake.urls.some((url) => url.includes('elsewhere'))).toBe(false);
    await api.close();
  });

  it('reads a probe, a run, an attempt and the evidence of a head', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    fake.routes.set('/v1/projects/proj-1/probe', () =>
      envelope({ outcome: 'probed', extra: 1, report: { checks: [{ name: 'ssh', host: 'h', result: 'pass', more: 1 }] } }),
    );
    expect(await api.probeProject('proj-1')).toEqual({
      ok: true,
      value: { checks: [{ name: 'ssh', host: 'h', result: 'pass' }] },
    });
    fake.routes.set('/v1/runs/run-1', () =>
      envelope({
        outcome: 'listed',
        run: { runId: 'run-1', state: 'parked', round: 2, parked: { reason: 'gate-failed', other: 1 }, latestAttemptId: 'att-1', junk: true },
        journal: [],
      }),
    );
    expect(await api.readRun('run-1')).toEqual({
      ok: true,
      value: { runId: 'run-1', state: 'parked', round: 2, parked: { reason: 'gate-failed' }, latestAttemptId: 'att-1' },
    });
    fake.routes.set('/v1/attempts/att-1', () =>
      envelope({
        outcome: 'found',
        attempt: {
          state: 'collected',
          sessionId: null,
          artifacts: { headCommit: HEAD, commitsSinceBase: [HEAD], notes: 'n' },
          usage: { costUsd: 0.5, tokens: 3 },
        },
      }),
    );
    expect(await api.readAttempt('att-1')).toEqual({
      ok: true,
      value: { state: 'collected', sessionId: null, headCommit: HEAD, commitsSinceBase: [HEAD], costUsd: 0.5 },
    });
    fake.routes.set(`/v1/heads/${HEAD}/evidence`, () =>
      envelope({
        outcome: 'found',
        assessment: {
          candidateHeadSha: HEAD,
          verificationReceipts: [{ procedureName: 'gate', result: 'pass', candidateHeadSha: HEAD, exitCode: 0 }],
          reviewReceipts: [
            { kind: 'code-review', result: 'pass', candidateHeadSha: HEAD },
            { result: 'fail', candidateHeadSha: HEAD },
          ],
        },
      }),
    );
    expect(await api.readEvidence(HEAD)).toEqual({
      ok: true,
      value: {
        candidateHeadSha: HEAD,
        verificationReceipts: [{ procedureName: 'gate', result: 'pass', candidateHeadSha: HEAD }],
        reviewReceipts: [
          { kind: 'code-review', result: 'pass', candidateHeadSha: HEAD },
          { kind: 'code-review', result: 'fail', candidateHeadSha: HEAD },
        ],
      },
    });
    await api.close();
  });

  it('gives an empty value for an answer that says the thing was not found', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    // No route: the fake answers 404 with the NOT_FOUND code.
    expect(await api.readRun('run-9')).toEqual({ ok: true, value: null });
    expect(await api.readAttempt('att-9')).toEqual({ ok: true, value: null });
    expect(await api.readEvidence(HEAD)).toEqual({ ok: true, value: null });
    expect(await api.probeProject('proj-9')).toEqual({ ok: true, value: null });
    fake.routes.set('/v1/runs/run-8', () => envelope({ outcome: 'not-found', runId: 'run-8' }));
    expect(await api.readRun('run-8')).toEqual({ ok: true, value: null });
    // A 404 with another code, and a not-found registration, are never an empty value.
    fake.routes.set('/v1/runs/run-7', () => json({ operationId: 'o', code: 'OTHER', result: null }, 404));
    expect(await api.readRun('run-7')).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/projects', () => json({ operationId: 'o', code: 'NOT_FOUND', result: null }, 404));
    expect(await api.registerProject({ projectId: 'proj-1' })).toEqual({ ok: false, reason: 'refused' });
    await api.close();
  });

  it('separates a refusal by the server from a failure of the server', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    fake.routes.set('/v1/runs/run-1', () => new Response('x', { status: 401 }));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/runs/run-1', () => new Response('x', { status: 500 }));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'error' });
    fake.routes.set('/v1/runs/run-1', () => envelope({ outcome: 'unknown', reason: 'x' }));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'refused' });
    fake.routes.set('/v1/runs/run-1', () => Promise.reject(new Error('reset')));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'error' });
    await api.close();
  });

  it('gives up on a call that does not answer in time', async () => {
    const hung = makeFake();
    const inner = hung.deps.fetch;
    hung.deps = {
      ...hung.deps,
      fetch: (url, init) =>
        new URL(url).pathname === '/v1/runs/run-1'
          ? new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(new Error('aborted')));
            })
          : inner(url, init),
    };
    const api = await ready(hung);
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'timeout' });
    await api.close();
  });

  it('refuses an id or a head of the wrong shape before a call is made', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const before = fake.urls.length;
    for (const bad of ['', '../x', 'a/b', '-x', 'a b', 'x'.repeat(129)]) {
      expect(await api.readRun(bad)).toEqual({ ok: false, reason: 'refused' });
      expect(await api.readAttempt(bad)).toEqual({ ok: false, reason: 'refused' });
      expect(await api.probeProject(bad)).toEqual({ ok: false, reason: 'refused' });
      expect(await api.registerProject({ projectId: bad })).toEqual({ ok: false, reason: 'refused' });
      expect(await api.registerWorkOrder({ workOrderId: bad })).toEqual({ ok: false, reason: 'refused' });
    }
    for (const bad of ['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), `${'a'.repeat(39)}/`]) {
      expect(await api.readEvidence(bad)).toEqual({ ok: false, reason: 'refused' });
    }
    expect(fake.urls.length).toBe(before);
    await api.close();
  });

  describe('hostile answers', () => {
    const runBody = (run: unknown) => ({ outcome: 'listed', run });
    const goodRun = { runId: 'run-1', state: 'x', round: 1, parked: null, latestAttemptId: null };

    async function runWith(body: () => CanaryResponse) {
      resetRun();
      const fake = makeFake();
      const api = await ready(fake);
      fake.routes.set('/v1/runs/run-1', body);
      const result = await api.readRun('run-1');
      await api.close();
      return result;
    }

    it('reads an answer that is too large, does not parse or lacks a field as unreadable', async () => {
      const unreadable = { ok: false, reason: 'unreadable' };
      const padding = 'x'.repeat(MAX_CANARY_ANSWER_BYTES);
      expect(await runWith(() => envelope({ ...runBody(goodRun), padding }))).toEqual(unreadable);
      expect(await runWith(() => new Response('{ not json', { status: 200 }))).toEqual(unreadable);
      expect(await runWith(() => new Response('null', { status: 200 }))).toEqual(unreadable);
      expect(await runWith(() => new Response('[]', { status: 200 }))).toEqual(unreadable);
      expect(await runWith(() => json({ code: 'OK', result: runBody(goodRun) }))).toEqual(unreadable);
      expect(await runWith(() => json({ operationId: 'o', code: 'OK' }))).toEqual(unreadable);
      expect(await runWith(() => json({ operationId: 'o', code: 'OK', result: 'text' }))).toEqual(unreadable);
      expect(await runWith(() => json({ operationId: 'o', code: 'OK', result: null }))).toEqual(unreadable);
      expect(await runWith(() => json({ operationId: 'o', code: 5, result: null }))).toEqual(unreadable);
      for (const key of ['runId', 'state', 'round', 'parked', 'latestAttemptId']) {
        const rest = Object.fromEntries(Object.entries(goodRun).filter(([name]) => name !== key));
        expect(await runWith(() => envelope(runBody(rest)))).toEqual(unreadable);
      }
      expect(await runWith(() => envelope(runBody(null)))).toEqual(unreadable);
      expect(await runWith(() => envelope(runBody({ ...goodRun, round: '1' })))).toEqual(unreadable);
      expect(await runWith(() => envelope(runBody({ ...goodRun, state: 7 })))).toEqual(unreadable);
      expect(await runWith(() => envelope(runBody({ ...goodRun, parked: {} })))).toEqual(unreadable);
      // Text that is not valid UTF-8 is unreadable as well.
      expect(await runWith(() => new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }))).toEqual(unreadable);
    });

    it('stops reading an answer at the limit, whatever its declared size', async () => {
      let pulled = 0;
      const chunk = new Uint8Array(64 * 1024).fill(0x20);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      const result = await runWith(() => new Response(stream, { status: 200 }));
      expect(result).toEqual({ ok: false, reason: 'unreadable' });
      expect(pulled).toBeLessThan(MAX_CANARY_ANSWER_BYTES + 4 * 64 * 1024);
      // The declared size alone is enough to refuse.
      const declared = await runWith(() => new Response('{}', { status: 200, headers: { 'content-length': String(MAX_CANARY_ANSWER_BYTES + 1) } }));
      expect(declared).toEqual({ ok: false, reason: 'unreadable' });
    });

    it('ignores an unknown key and never copies it', async () => {
      const result = await runWith(() => envelope({ ...runBody({ ...goodRun, surprise: { deep: 1 } }), another: 1 }));
      expect(result).toEqual({ ok: true, value: { runId: 'run-1', state: 'x', round: 1, parked: null, latestAttemptId: null } });
      expect(Object.keys((result as { value: object }).value).sort()).toEqual(['latestAttemptId', 'parked', 'round', 'runId', 'state']);
    });

    it('reads a reserved key anywhere in an answer as unreadable', async () => {
      const unreadable = { ok: false, reason: 'unreadable' };
      const withKey = (text: string) => () => new Response(text, { status: 200 });
      const base = '{"operationId":"o","code":"OK","result":{"outcome":"listed","run":{"runId":"run-1","state":"x","round":1,"parked":null,"latestAttemptId":null%S},"%T":1}}';
      expect(await runWith(withKey(base.replace('%S', '').replace('%T', 'x')))).toEqual({
        ok: true,
        value: { runId: 'run-1', state: 'x', round: 1, parked: null, latestAttemptId: null },
      });
      for (const name of ['__proto__', 'constructor', 'prototype']) {
        expect(await runWith(withKey(base.replace('%S', '').replace('%T', name)))).toEqual(unreadable);
        expect(await runWith(withKey(base.replace('%S', `,"${name}":{}`).replace('%T', 'x')))).toEqual(unreadable);
      }
      const nested = '{"operationId":"o","code":"OK","result":{"outcome":"listed","run":{"runId":"run-1","state":"x","round":1,"parked":null,"latestAttemptId":null},"list":[{"a":{"__proto__":{"x":1}}}]}}';
      expect(await runWith(withKey(nested))).toEqual(unreadable);
    });

    it('reads an object where an array is declared as unreadable', async () => {
      const fake = makeFake();
      const api = await ready(fake);
      const arrayLike = { 0: { name: 'ssh', host: 'h', result: 'pass' }, length: 1 };
      fake.routes.set('/v1/projects/proj-1/probe', () => envelope({ outcome: 'probed', report: { checks: arrayLike } }));
      expect(await api.probeProject('proj-1')).toEqual({ ok: false, reason: 'unreadable' });
      fake.routes.set('/v1/projects/proj-1/probe', () => envelope({ outcome: 'probed', report: { checks: [{ name: 'ssh', host: 'h' }] } }));
      expect(await api.probeProject('proj-1')).toEqual({ ok: false, reason: 'unreadable' });
      fake.routes.set('/v1/attempts/att-1', () =>
        envelope({
          outcome: 'found',
          attempt: { state: 's', sessionId: null, artifacts: { headCommit: null, commitsSinceBase: { 0: HEAD, length: 1 } }, usage: { costUsd: null } },
        }),
      );
      expect(await api.readAttempt('att-1')).toEqual({ ok: false, reason: 'unreadable' });
      fake.routes.set(`/v1/heads/${HEAD}/evidence`, () =>
        envelope({ outcome: 'found', assessment: { candidateHeadSha: HEAD, verificationReceipts: {}, reviewReceipts: [] } }),
      );
      expect(await api.readEvidence(HEAD)).toEqual({ ok: false, reason: 'unreadable' });
      await api.close();
    });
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
      start: (spec) => ({ pid: wrapped.start(spec).pid, exited: new Promise<void>(() => undefined) }),
      signal: () => undefined,
    };
    const result = await open(original);
    expect(result).toEqual({ ok: false, reason: 'not-ready', cleanup: 'incomplete', step: 'child' });
  });
});
