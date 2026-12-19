/**
 * The shadow pull client against the answers of the REAL runner-job handlers and the real envelope the routes
 * wrap them in (`{ operationId, code: 'OK', result }`), not a hand-made shape. Only the HTTP glue is replaced by a
 * fetch function; the handlers, the lease store and the envelope are the API's own.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ShadowPendingEntry } from '@fleet/work-execution';

import { envelope, newOperationId } from '../work/errors.js';
import {
  handleCancelRunnerJob,
  handleGetRunnerJobStatus,
  handleSubmitRunnerJob,
  type RunnerJobDeps,
  type RunnerRegistry,
} from './runner-jobs.js';
import { resetLeaseStore, type LeaseStore } from './runner-leases.js';
import { ShadowLedgerFileAdapter } from '@fleet/work-execution';

import { ShadowPullClient, type ShadowPullFetch } from '../../../../cli/src/shadow-pull-client.js';
import { ShadowPullObserver } from '../../../../cli/src/shadow-pull-observer.js';

const TOKEN = 'B'.repeat(40);
const registry: RunnerRegistry = {
  resolveRunnerTarget: (repository) => (repository === 'owner/repository' ? { runnerId: 'runner-1', hostScope: 'scope-1' } : null),
};

function pending(): ShadowPendingEntry {
  return {
    kind: 'shadow-pending',
    attemptId: 'attempt-1',
    runId: 'run-1',
    jobId: 'attempt-1.s1',
    leaseId: 'attempt-1.s1.l1',
    epoch: 1,
    runnerId: 'runner-1',
    baseCommit: 'a'.repeat(40),
    sshSessionId: 'session-1',
    at: '2026-12-19T10:00:00.000Z',
    repository: 'owner/repository',
    worktree: '/tmp/fleet-shadow-worktree',
    briefRef: 'brief.md',
    seat: { agent: 'opencode', model: 'model-1', variant: null },
    timeoutSeconds: 60,
  };
}

describe('ShadowPullClient against the real runner-job handlers', () => {
  let dir = '';
  let store: LeaseStore;
  const submitted: unknown[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fleet-v2-shadow-real-'));
    store = resetLeaseStore();
    submitted.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function tokenFile(): string {
    const path = join(dir, 'token');
    writeFileSync(path, `${TOKEN}\n`, { mode: 0o600, encoding: 'utf8' });
    chmodSync(path, 0o600);
    return path;
  }

  /** The routes' own composition: the handler's answer, the status it sets, and `envelope(..., "OK", body)`. */
  function routeAnswer(answer: { readonly status: number; readonly body: Readonly<Record<string, unknown>> }): Response {
    const body = answer.status >= 400 ? { error: answer.body.error } : envelope(newOperationId(), 'OK', answer.body);
    return new Response(JSON.stringify(body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }

  function client(deps: Partial<RunnerJobDeps> = {}): ShadowPullClient {
    const all: RunnerJobDeps = { store, registry, ...deps };
    const fetchImpl: ShadowPullFetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.pathname === '/v1/runner-jobs') {
        const body: unknown = JSON.parse(String(init?.body));
        submitted.push(body);
        return routeAnswer(handleSubmitRunnerJob(body, all));
      }
      const cancel = /^\/v1\/runner-jobs\/([^/]+)\/cancel$/.exec(url.pathname);
      if (method === 'POST' && cancel !== null) return routeAnswer(handleCancelRunnerJob(decodeURIComponent(cancel[1]!), all));
      const status = /^\/v1\/runner-jobs\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && status !== null) return routeAnswer(handleGetRunnerJobStatus(decodeURIComponent(status[1]!), all));
      return new Response('{}', { status: 404 });
    };
    return new ShadowPullClient({
      baseUrl: 'https://api.example.test',
      operateTokenFile: tokenFile(),
      readTokenFile: tokenFile(),
      registryPath: join(dir, 'registry.json'),
      fetchImpl,
      fileMode: async () => 0o600,
    });
  }

  it('submit is confirmed from the real 202 answer and the real handler accepts the client request body', async () => {
    const result = await client().submit(pending());
    expect(result).toEqual({ outcome: 'submitted', jobId: 'attempt-1.s1' });
    expect(submitted).toHaveLength(1);
    expect(store.outcomeOf('attempt-1.s1').state).toBe('pending');
  });

  it('status reads the real pending answer and the real complete answer, and cancel maps the real answers', async () => {
    const c = client();
    await c.submit(pending());
    expect(await c.status('attempt-1.s1')).toEqual({ ok: true, state: 'pending', outcome: 'pending' });

    const started = { ok: true, result: { outcome: 'started', sessionId: 'ses_1', reason: null } };
    const done = client({ readOutcome: () => ({ state: 'complete', bytes: Buffer.from(JSON.stringify(started)) }) });
    expect(await done.status('attempt-1.s1')).toEqual({ ok: true, state: 'completed', outcome: 'started' });

    const refused = { ok: true, result: { outcome: 'refused', sessionId: null, reason: 'not allowed' } };
    const rejected = client({ readOutcome: () => ({ state: 'complete', bytes: Buffer.from(JSON.stringify(refused)) }) });
    expect(await rejected.status('attempt-1.s1')).toMatchObject({ ok: true, state: 'refused' });

    // A queued job is dropped by its cancel; the status read of the dropped job is the real 404.
    expect(await c.cancel('attempt-1.s1')).toEqual({ ok: true, outcome: 'cancelled' });
    expect(await c.status('attempt-1.s1')).toEqual({ ok: false, reason: 'not-found' });
    expect(await c.cancel('attempt-1.s1')).toEqual({ ok: true, outcome: 'not-live' });
  });

  it('an unknown repository is the real 404 and is a typed refusal, never a submitted job', async () => {
    const result = await client().submit({ ...pending(), repository: 'owner/other' });
    expect(result.outcome).not.toBe('submitted');
  });

  it('a hand-made { ok: true, result } wrapper is not an answer of the real routes and confirms nothing', async () => {
    const fetchImpl: ShadowPullFetch = async () =>
      new Response(JSON.stringify({ ok: true, result: { jobId: 'attempt-1.s1', status: 'queued' } }), { status: 202 });
    const c = new ShadowPullClient({
      baseUrl: 'https://api.example.test',
      operateTokenFile: tokenFile(),
      readTokenFile: tokenFile(),
      registryPath: join(dir, 'registry.json'),
      fetchImpl,
      fileMode: async () => 0o600,
    });
    expect(await c.submit(pending())).toEqual({ outcome: 'unknown', reason: 'submit-unconfirmed' });
  });
  it('the real submit route is not idempotent (a second submit of one job id is a 409), so an observer whose answer was lost asks first and records the job once', async () => {
    // The real handler: a second submit of the same job id is refused as a duplicate.
    const body = {
      repository: 'owner/repository', worktree: '/tmp/fleet-shadow-worktree', briefRef: 'brief.md', attemptId: 'attempt-1',
      jobId: 'attempt-1.s1', leaseId: 'attempt-1.s1.l1', epoch: 1, seat: { model: 'model-1', agent: 'opencode' },
      timeoutSeconds: 60, baseCommit: 'a'.repeat(40),
    };
    expect(handleSubmitRunnerJob(body, { store, registry }).status).toBe(202);
    expect(handleSubmitRunnerJob(body, { store, registry }).status).toBe(409);
    store = resetLeaseStore();

    const stateDir = join(dir, 'state');
    const ledger = new ShadowLedgerFileAdapter({ stateDir });
    const appended = await ledger.appendPending({
      attemptId: 'attempt-1', runId: 'run-1', runnerId: 'runner-1', baseCommit: 'a'.repeat(40), sshSessionId: 'session-1',
      at: new Date().toISOString(), repository: 'owner/repository', worktree: '/tmp/fleet-shadow-worktree',
      briefRef: 'brief.md', seat: { agent: 'opencode', model: 'model-1', variant: null }, timeoutSeconds: 60,
    });
    expect(appended.ok).toBe(true);

    // Pass 1: the server accepts the submit, but its answer never arrives within the observer's budget.
    let postCalls = 0;
    const lost: ShadowPullFetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'POST' && url.pathname === '/v1/runner-jobs') {
        postCalls += 1;
        handleSubmitRunnerJob(JSON.parse(String(init?.body)), { store, registry });
        return await new Promise<Response>(() => undefined);
      }
      return routeAnswer(handleGetRunnerJobStatus(decodeURIComponent(url.pathname.split('/').pop() ?? ''), { store, registry }));
    };
    const observe = (fetchImpl: ShadowPullFetch, totalTimeoutMs: number) => {
      const api = new ShadowPullClient({
        baseUrl: 'https://api.example.test', operateTokenFile: tokenFile(), readTokenFile: tokenFile(),
        registryPath: join(dir, 'registry.json'), fetchImpl, fileMode: async () => 0o600, timeoutMs: totalTimeoutMs,
      });
      return new ShadowPullObserver({ ledger, producer: api, admission: { check: async () => ({ outcome: 'admitted', reasonCode: null }) }, totalTimeoutMs }).observe();
    };
    expect((await observe(lost, 100)).outcome).toBe('capped');
    expect(postCalls).toBe(1);
    expect(store.outcomeOf('attempt-1.s1').state).toBe('pending');

    // Pass 2: the job id is asked about first; the held job is recorded once and never submitted again.
    const second = await observe(
      async (input, init) => {
        const url = new URL(String(input));
        if ((init?.method ?? 'GET') === 'POST') {
          postCalls += 1;
          return routeAnswer(handleSubmitRunnerJob(JSON.parse(String(init?.body)), { store, registry }));
        }
        return routeAnswer(handleGetRunnerJobStatus(decodeURIComponent(url.pathname.split('/').pop() ?? ''), { store, registry }));
      },
      1_500,
    );
    expect(postCalls).toBe(1);
    expect(second.errors).toEqual([]);
    const entries = await ledger.readEntries();
    expect(entries.ok && entries.entries.filter((entry) => entry.kind === 'shadow-submitted')).toHaveLength(1);
    expect(entries.ok && entries.entries.filter((entry) => entry.kind === 'shadow-result')).toHaveLength(0);
  });
});
