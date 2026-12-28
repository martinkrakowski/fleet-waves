import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RegisterProjectProfileRequest } from '@fleet/operator-coordination';
import type { RegisterWorkOrderRequest } from '@fleet/work-execution';

import { MAX_CANARY_ANSWER_BYTES, type CanaryResponse } from '../release-canary-answer.js';
import type { CanaryApi } from '../release-canary-api.js';

import {
  envelope,
  json,
  makeFake,
  ready,
  resetRun,
  useRunFolder,
  watch,
  withHungPath,
} from './release-canary-api.fixtures.js';

const HEAD = 'a'.repeat(40);

const project: RegisterProjectProfileRequest = {
  projectId: 'proj-1',
  displayName: 'Sample',
  repository: 'sample-org/sample',
  designatedDispatcherHost: 'sample-host',
  policyRevision: 'policy-1',
  maxConcurrentLanes: 1,
  runnerCapabilities: {},
};
const order: RegisterWorkOrderRequest = {
  workOrderId: 'wo-1',
  projectId: 'proj-1',
  taskId: 'task-1',
  laneId: 'lane-1',
  repository: 'sample-org/sample',
  baseCommit: HEAD,
  ownedPaths: ['scripts/sample.mjs'],
  policyRevision: 'policy-1',
  prerequisiteWorkOrderIds: [],
};

useRunFolder();

describe('release canary API calls', () => {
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
            { kind: 'code-review', result: 'pass', candidateHeadSha: HEAD, findings: [] },
            { result: 'fail', candidateHeadSha: HEAD, findings: [{ severity: 'major' }] },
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

  /** The evidence answer for these review receipts, each a code review of the head. */
  const evidenceOf = (receipts: readonly object[]) => () =>
    envelope({
      outcome: 'found',
      assessment: {
        candidateHeadSha: HEAD,
        verificationReceipts: [],
        reviewReceipts: receipts.map((receipt) => ({ kind: 'code-review', candidateHeadSha: HEAD, ...receipt })),
      },
    });

  it('judges a review by the severities of its findings', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const cases = [
      ['fail', ['minor'], 'pass'],
      ['fail', ['nit', 'minor'], 'pass'],
      ['fail', ['minor', 'major'], 'fail'],
      ['fail', [], 'unknown'],
      ['pass', ['major'], 'fail'],
      ['pass', ['nit', 'blocker'], 'fail'],
      ['pass', ['minor'], 'pass'],
      ['pass', [], 'pass'],
      ['pending', ['minor'], 'pending'],
      ['unknown', ['major'], 'unknown'],
    ] as const;
    fake.routes.set(
      `/v1/heads/${HEAD}/evidence`,
      evidenceOf(cases.map(([result, severities]) => ({ result, findings: severities.map((severity) => ({ severity, summary: 's' })) }))),
    );
    expect(await api.readEvidence(HEAD)).toEqual({
      ok: true,
      value: {
        candidateHeadSha: HEAD,
        verificationReceipts: [],
        reviewReceipts: cases.map(([, , result]) => ({ kind: 'code-review', result, candidateHeadSha: HEAD })),
      },
    });
    await api.close();
  });

  it('reads a review without readable findings as unreadable', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const minor = { severity: 'minor' };
    const bad: readonly object[] = [
      {},
      { findings: null },
      { findings: 'minor' },
      { findings: { 0: minor, length: 1 } },
      { findings: ['minor'] },
      { findings: [minor, null] },
      { findings: [[minor]] },
      { findings: [{}] },
      { findings: [{ severity: 1 }] },
      { findings: [minor, { severity: 'critical' }] },
    ];
    for (const result of ['pass', 'fail', 'pending']) {
      for (const change of bad) {
        fake.routes.set(`/v1/heads/${HEAD}/evidence`, evidenceOf([{ result: 'pass', findings: [] }, { result, ...change }]));
        expect(await api.readEvidence(HEAD), `${result} ${JSON.stringify(change)}`).toEqual({ ok: false, reason: 'unreadable' });
      }
    }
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
    expect(await api.registerProject(project)).toEqual({ ok: false, reason: 'refused' });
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
      expect(await api.registerProject({ ...project, projectId: bad })).toEqual({ ok: false, reason: 'refused' });
      expect(await api.registerWorkOrder({ ...order, workOrderId: bad })).toEqual({ ok: false, reason: 'refused' });
    }
    for (const bad of ['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), `${'a'.repeat(39)}/`]) {
      expect(await api.readEvidence(bad)).toEqual({ ok: false, reason: 'refused' });
    }
    expect(fake.urls.length).toBe(before);
    await api.close();
  });

  it('reads a check that is about no host, and refuses a missing host or one of another type', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const probe = (check: object) => () => envelope({ outcome: 'probed', report: { checks: [check] } });
    fake.routes.set('/v1/projects/proj-1/probe', probe({ name: 'repository-answers', host: null, result: 'pass' }));
    expect(await api.probeProject('proj-1')).toEqual({
      ok: true,
      value: { checks: [{ name: 'repository-answers', host: null, result: 'pass' }] },
    });
    for (const check of [{ name: 'ssh', result: 'pass' }, { name: 'ssh', host: 3, result: 'pass' }]) {
      fake.routes.set('/v1/projects/proj-1/probe', probe(check));
      expect(await api.probeProject('proj-1')).toEqual({ ok: false, reason: 'unreadable' });
    }
    await api.close();
  });

  it('reads an attempt before its artifacts are collected, and without a usage record', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const attempt = (fields: object) => () =>
      envelope({ outcome: 'found', attempt: { state: 'running', sessionId: 's-1', artifacts: null, ...fields } });
    const empty = { state: 'running', sessionId: 's-1', headCommit: null, commitsSinceBase: [], costUsd: null };
    for (const fields of [{}, { usage: null }]) {
      fake.routes.set('/v1/attempts/att-1', attempt(fields));
      expect(await api.readAttempt('att-1')).toEqual({ ok: true, value: empty });
    }
    const wrong = [
      { usage: 'x' },
      { usage: 5 },
      { usage: [] },
      { usage: {} },
      { usage: { costUsd: '1' } },
      { artifacts: undefined },
      { artifacts: 'none' },
      { artifacts: [] },
      { artifacts: { commitsSinceBase: [] } },
    ];
    for (const fields of wrong) {
      fake.routes.set('/v1/attempts/att-1', attempt(fields));
      expect(await api.readAttempt('att-1')).toEqual({ ok: false, reason: 'unreadable' });
    }
    await api.close();
  });

  it('asks for one journal entry, and reads a run although a long journal comes with many fields', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const entry = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${String(index)}`, index]));
    const run = { runId: 'run-1', state: 'x', round: 1, parked: null, latestAttemptId: null };
    fake.routes.set('/v1/runs/run-1', () => envelope({ outcome: 'listed', run, journal: Array(200).fill(entry) }));
    expect(await api.readRun('run-1')).toEqual({ ok: true, value: run });
    expect(new URL(fake.urls.at(-1) ?? '').search).toBe('?journalLimit=1');
    await api.close();
  });

  it('reads an answer of many keys, many items and a long text that is within the byte limit', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const run = { runId: 'run-1', state: 'x', round: 1, parked: null, latestAttemptId: null };
    const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`k${String(index)}`, 0]));
    const extra = { wide, many: Array(100_000).fill(0), long: 'x'.repeat(200_000) };
    fake.routes.set('/v1/runs/run-1', () => envelope({ outcome: 'listed', run, extra }));
    expect(await api.readRun('run-1')).toEqual({ ok: true, value: run });
    await api.close();
  });

  it('gives up the body of an answer that it does not read', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    let cancelled = 0;
    const body = () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled += 1;
        },
      });
    fake.routes.set('/v1/runs/run-1', () => new Response(body(), { status: 500 }));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'error' });
    expect(cancelled).toBe(1);
    const headers = { 'content-length': String(MAX_CANARY_ANSWER_BYTES + 1) };
    fake.routes.set('/v1/runs/run-1', () => new Response(body(), { status: 200, headers }));
    expect(await api.readRun('run-1')).toEqual({ ok: false, reason: 'unreadable' });
    expect(cancelled).toBe(2);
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
      // Text that is not valid UTF-8 is unreadable as well, also where a lenient decoder would give a readable answer.
      const bytes = Buffer.from(JSON.stringify({ operationId: 'o', code: 'OK', result: runBody({ ...goodRun, state: '#' }) }));
      bytes[bytes.indexOf('#')] = 0xff;
      expect(await runWith(() => new Response(bytes, { status: 200 }))).toEqual(unreadable);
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
      // The declared size alone is enough to refuse an answer that is otherwise readable.
      const good = JSON.stringify({ operationId: 'o', code: 'OK', result: { outcome: 'listed', run: goodRun } });
      const headers = { 'content-length': String(MAX_CANARY_ANSWER_BYTES + 1) };
      expect(await runWith(() => new Response(good, { status: 200 }))).toMatchObject({ ok: true });
      const declared = await runWith(() => new Response(good, { status: 200, headers }));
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

describe('release canary API calls after the end', () => {
  const sendAll = (api: CanaryApi) =>
    Promise.all([
      api.registerProject(project),
      api.probeProject('proj-1'),
      api.registerWorkOrder(order),
      api.readRun('run-1'),
      api.readAttempt('att-1'),
      api.readEvidence('a'.repeat(40)),
    ]);
  const nothing = Array(6).fill({ ok: false, reason: 'error' });

  it('sends nothing for a call that is made after close', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const before = fake.urls.length;
    const closing = api.close();
    // Also while the child is still being ended.
    expect(await sendAll(api)).toEqual(nothing);
    expect(await closing).toBe('done');
    expect(await sendAll(api)).toEqual(nothing);
    expect(fake.urls).toHaveLength(before);
  });

  it('sends nothing for a call once the handle shows the end, although the end is reported late', async () => {
    const fake = makeFake();
    const { start } = fake.deps;
    fake.deps = { ...fake.deps, start: (spec) => ({ ...start(spec), exited: new Promise<void>(() => undefined) }) };
    const api = await ready(fake);
    const before = fake.urls.length;
    fake.handle.exitCode = 0;
    expect(await sendAll(api)).toEqual(nothing);
    expect(fake.urls).toHaveLength(before);
    await api.close();
  });

  it('sends nothing for a call that is made after the child has ended', async () => {
    const fake = makeFake();
    const api = await ready(fake);
    const before = fake.urls.length;
    fake.endChild('SIGKILL');
    await Promise.resolve();
    expect(await sendAll(api)).toEqual(nothing);
    expect(fake.urls).toHaveLength(before);
    await api.close();
  });
});

describe('release canary API default limits of the calls', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['a call', 10_000, '/v1/runs/run-1', (api: CanaryApi): Promise<unknown> => api.readRun('run-1')],
    ['the probe', 180_000, '/v1/projects/run-1/probe', (api: CanaryApi): Promise<unknown> => api.probeProject('run-1')],
  ])('gives %s %i ms and no more', async (_name, limit, path, send) => {
    const api = await ready(withHungPath(path));
    const answer = watch(send(api));
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(answer()).toBe('open');
    await vi.advanceTimersByTimeAsync(1);
    expect(answer()).toEqual({ ok: false, reason: 'timeout' });
  });

  it('leaves no timer behind after the start, a call and the close', async () => {
    const fake = withHungPath('/none');
    const api = await ready(fake);
    await api.readRun('run-1');
    expect(await api.close()).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });
});
