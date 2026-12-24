/** The fake build, the fake child and the run folder that the tests of the release canary API share. */

import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, vi } from 'vitest';

import type { CanaryFetch, CanaryResponse } from '../release-canary-answer.js';
import {
  openCanaryApi,
  type CanaryApi,
  type CanaryApiDeps,
  type CanaryChild,
  type CanaryChildSpec,
} from '../release-canary-api.js';

export const TIMING = { readyMs: 400, pollMs: 5, callMs: 200, probeMs: 300, stopGraceMs: 30 };

export interface Fake {
  readonly spec: { current: CanaryChildSpec | null };
  readonly signals: string[];
  readonly urls: string[];
  readonly inits: { headers: Record<string, string>; redirect: string; body?: string }[];
  tokenSeenByChild: string | null;
  /** The API's answers by path; a missing path is a 404 with the NOT_FOUND code. */
  routes: Map<string, () => CanaryResponse | Promise<CanaryResponse>>;
  up: boolean;
  endChild: (signal: 'SIGTERM' | 'SIGKILL') => void;
  /** The handle of the fake child, as the start function returns it. */
  handle: FakeHandle;
  deps: Parameters<typeof openCanaryApi>[0]['deps'];
}

export function json(body: unknown, status = 200): CanaryResponse {
  return new Response(JSON.stringify(body), { status });
}

export function envelope(result: unknown, code = 'OK'): CanaryResponse {
  return json({ operationId: 'op-1', code, result });
}

export interface FakeHandle {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: 'SIGTERM' | 'SIGKILL' | null;
  kill: (signal: 'SIGTERM' | 'SIGKILL') => boolean;
}

export interface FakeOptions {
  /** The fake child never comes up and ends at once. */
  readonly dies?: boolean;
  /** The fake child never comes up and keeps running. */
  readonly neverReady?: boolean;
  /** The fake child ignores SIGTERM. */
  readonly ignoreTerm?: boolean;
  /** The fake child writes no login code. */
  readonly noLoginCode?: boolean;
}

export function makeFake(options: FakeOptions = {}): Fake {
  const fake: Fake = {
    spec: { current: null },
    signals: [],
    urls: [],
    inits: [],
    tokenSeenByChild: null,
    routes: new Map(),
    up: !options.neverReady && !options.dies,
    endChild: () => undefined,
    handle: undefined as never,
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
      const handle: FakeHandle = {
        pid: 4242,
        exitCode: null,
        signalCode: null,
        kill: (signal) => {
          fake.endChild(signal);
          return true;
        },
      };
      if (options.dies) {
        handle.exitCode = 1;
        resolveExit();
      }
      fake.signals.length = 0;
      fake.endChild = (signal) => {
        fake.signals.push(signal);
        if (signal !== 'SIGKILL' && options.ignoreTerm) return;
        handle.signalCode = signal;
        resolveExit();
      };
      fake.handle = handle;
      return { handle, exited };
    },
    fetch: fetchFake,
    freePort: () => Promise.resolve(45123),
    timing: TIMING,
  };
  return fake;
}

/** The folders of one test, made new for each. */
export const paths = { root: '', build: '', runDir: '' };

export function useRunFolder(): void {
  beforeEach(() => {
    paths.root = mkdtempSync(join(tmpdir(), 'canary-api-'));
    paths.build = join(paths.root, 'build');
    mkdirSync(join(paths.build, 'apps/api/.output/server'), { recursive: true });
    writeFileSync(join(paths.build, 'apps/api/.output/server/index.mjs'), '');
    paths.runDir = join(paths.root, 'run');
    mkdirSync(paths.runDir, { mode: 0o700 });
    chmodSync(paths.runDir, 0o700);
  });

  afterEach(() => {
    rmSync(paths.root, { recursive: true, force: true });
  });
}

export function open(fake: Fake) {
  return openCanaryApi({
    build: paths.build,
    runDir: paths.runDir,
    installationFile: join(paths.root, 'installation.json'),
    baseEnv: { PATH: '/bin', HOME: '/home/x', TMPDIR: '/tmp/x', SECRET_THING: 'leak', FLEET_API_TOKEN: 'leak' },
    deps: fake.deps,
  });
}

export async function ready(fake: Fake): Promise<CanaryApi> {
  const result = await open(fake);
  if (!result.ok) throw new Error(`not ready: ${result.reason}`);
  return result.api;
}

export function resetRun(): void {
  for (const name of ['state', 'gh-config', 'api-token']) rmSync(join(paths.runDir, name), { recursive: true, force: true });
}

export const tokenPath = () => join(paths.runDir, 'api-token');
export const loginPath = () => join(paths.runDir, 'state', 'web-login-code.json');

/** The default limits with a fake clock; one path never answers until its request is given up. */
export function withHungPath(path: string, options: FakeOptions = {}): Fake {
  const fake = makeFake(options);
  const inner = fake.deps.fetch;
  fake.deps = {
    ...fake.deps,
    // No override: every limit is the default one.
    timing: {},
    fetch: (url, init) =>
      new URL(url).pathname === path
        ? new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted')));
          })
        : inner(url, init),
  };
  vi.useFakeTimers();
  return fake;
}

/** The value of a promise, or `open` while it has none. */
export function watch<T>(promise: Promise<T>): () => T | 'open' {
  let value: T | 'open' = 'open';
  void promise.then((result) => {
    value = result;
  });
  return () => value;
}

export const children: ChildProcess[] = [];

export function useChildren(): void {
  afterEach(() => {
    // Only the children that these tests started, should a test have failed before the helper ended them.
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });
}

/** A small HTTP server in the place of the built API. It reads the token once and writes a login code. */
const serverScript = (ignoreTerm: boolean) => `
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
const token = readFileSync(process.env.FLEET_API_TOKEN_FILE, 'utf8');
writeFileSync(process.env.FLEET_STATE_DIR + '/web-login-code.json', '{}', { mode: 0o600 });
createServer((request, response) => {
  const open = request.url === '/health';
  if (!open && request.headers.authorization !== 'Bearer ' + token) return response.writeHead(401).end();
  const result = request.url === '/v1/projects' ? { outcome: 'listed' } : { outcome: 'not-found' };
  response.end(JSON.stringify({ operationId: 'o', code: 'OK', result }));
}).listen(Number(process.env.PORT), process.env.HOST);
`;

/** Only the two parts that a caller must supply: the child is stopped through its own handle, the port is default. */
function realDeps(stopGraceMs: number, reported: (ended: Promise<void>) => Promise<void>): CanaryApiDeps {
  const start = (spec: CanaryChildSpec): CanaryChild => {
    const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: { ...spec.env }, stdio: 'ignore' });
    children.push(child);
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    return { handle: child, exited: reported(exited) };
  };
  return { start, fetch: (url, init) => fetch(url, init), timing: { pollMs: 20, stopGraceMs } };
}

/** `reported` gives what the helper gets as `exited`; by default the real end of the child. */
export async function openReal(
  ignoreTerm: boolean,
  stopGraceMs: number,
  reported: (ended: Promise<void>) => Promise<void> = (ended) => ended,
): Promise<CanaryApi> {
  writeFileSync(join(paths.build, 'apps/api/.output/server/index.mjs'), serverScript(ignoreTerm));
  const result = await openCanaryApi({
    build: paths.build,
    runDir: paths.runDir,
    installationFile: join(paths.root, 'installation.json'),
    baseEnv: { PATH: process.env['PATH'], HOME: paths.root, TMPDIR: paths.root },
    deps: realDeps(stopGraceMs, reported),
  });
  if (!result.ok) throw new Error(`not ready: ${result.reason}`);
  return result.api;
}
