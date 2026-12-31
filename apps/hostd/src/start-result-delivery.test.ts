import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpClient, HttpRequest, HttpResponse, RunnerAuth } from './pull-transport.js';
import { createStartResultDelivery, type StartResultDelivery } from './start-result-delivery.js';
import { createStartResultOutbox, type StartResultOutbox } from './start-result-outbox.js';

const SERVER = 'https://runner.example.test';
const CREDENTIAL = 'runner-credential-canary-aaaaaaaaaaaaaaaaaaaa';
const STARTED = { outcome: 'started', sessionId: 'ses_abc123', reason: null } as const;

/** The outbox is on a real disk: a busy host may need far longer than the second `vi.waitFor` allows by itself. */
const waitUntil = (check: () => unknown): Promise<unknown> => vi.waitFor(check, { timeout: 20_000 });
vi.setConfig({ testTimeout: 30_000 });

let dir = '';
let tick = 0;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'start-result-delivery-'));
  tick = 0;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const outboxDir = (): string => path.join(dir, 'outbox');

/** Entries get increasing times relative to the clock, so the oldest is always the one put first. */
const clock = (): number => {
  tick += 1;
  return 1_700_000_000_000 + tick;
};

const makeOutbox = (over: Record<string, unknown> = {}): StartResultOutbox =>
  createStartResultOutbox({ directory: outboxDir(), now: clock, ...over });

const reply = (status: number, body: Uint8Array = new Uint8Array()): HttpResponse => ({ status, body });

const auth: RunnerAuth = { credentialHeaders: async () => ({ authorization: `Bearer ${CREDENTIAL}` }) };

const yieldingSleep = (_ms: number): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A sleep every pass waits on until the test releases it, so a pass boundary is observable. */
function gatedSleep() {
  const waits: Array<{ ms: number; release: () => void }> = [];
  let open = false;
  const sleep = (ms: number): Promise<void> =>
    open ? yieldingSleep(ms) : new Promise((resolve) => { waits.push({ ms, release: resolve }); });
  const drain = async (): Promise<void> => {
    while (waits.length > 0) waits.shift()?.release();
  };
  const openUp = (): void => {
    open = true;
    void drain();
  };
  return { sleep, waits, drain, openUp };
}

function clientOf(handler: (request: HttpRequest, n: number) => Promise<HttpResponse> | HttpResponse) {
  const requests: HttpRequest[] = [];
  const client: HttpClient = {
    request: vi.fn(async (request: HttpRequest) => {
      requests.push(request);
      return handler(request, requests.length);
    }),
  };
  return { client, requests };
}

function makeDelivery(
  client: HttpClient,
  outbox: StartResultOutbox,
  over: Partial<{ sleep: (ms: number) => Promise<void>; requestTimeoutMs: number; report: (line: string) => void; auth: RunnerAuth }> = {},
): { delivery: StartResultDelivery; reports: string[] } {
  const reports: string[] = [];
  const delivery = createStartResultDelivery({
    outbox,
    client,
    auth,
    baseUrl: SERVER,
    sleep: yieldingSleep,
    requestTimeoutMs: 1_000,
    report: (line) => reports.push(line),
    ...over,
  });
  return { delivery, reports };
}

const put = async (outbox: StartResultOutbox, jobId: string, over: Record<string, unknown> = {}): Promise<void> => {
  await outbox.put({ jobId, leaseId: `${jobId}.l1`, epoch: 1, result: STARTED, ...over });
};

const jobIds = (requests: readonly HttpRequest[]): string[] =>
  requests.map((request) => JSON.parse(Buffer.from(request.body).toString('utf8'))['jobId'] as string);

/** Starts the delivery, waits for the given condition, then stops it with one last pass. */
async function runUntil(delivery: StartResultDelivery, condition: () => void): Promise<void> {
  delivery.start();
  await waitUntil(condition);
  await delivery.stop(5_000);
}

describe('createStartResultDelivery', () => {
  it('keeps the entry on 401 and a network error and ends the pass', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const { client, requests } = clientOf(() => reply(401));
    const gate = gatedSleep();
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));
    // The pass ended on the refusal: the second entry was not sent in that pass.
    expect(jobIds(requests)).toEqual(['attempt-1.p1']);
    gate.openUp();
    await waitUntil(() => expect(new Set(jobIds(requests))).toEqual(new Set(['attempt-1.p1', 'attempt-2.p2'])));
    await delivery.stop(5_000);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1', 'attempt-2.p2']);

    const failing = makeOutbox();
    await put(failing, 'attempt-1.p1');
    await put(failing, 'attempt-2.p2');
    const { client: throwing, requests: thrown } = clientOf(() => {
      throw new Error('connection refused');
    });
    const failGate = gatedSleep();
    const { delivery: second } = makeDelivery(throwing, failing, { sleep: failGate.sleep });
    second.start();
    await waitUntil(() => expect(thrown.length).toBe(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobIds(thrown)).toEqual(['attempt-1.p1']);
    failGate.openUp();
    await waitUntil(() => expect(new Set(jobIds(thrown))).toEqual(new Set(['attempt-1.p1', 'attempt-2.p2'])));
    await second.stop(5_000);
    expect((await failing.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
  });

  it('keeps the entry on 404 and sends the next one', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(404));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(2));
    await new Promise((resolve) => setImmediate(resolve));
    // Both went in one pass: a 404 keeps its entry but does not hold the others back.
    expect(jobIds(requests)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    await delivery.stop(5_000);
  });

  it('puts the entry aside on 409 and reports one fixed code', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const { client, requests } = clientOf(() => reply(409));
    const { delivery, reports } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(2));
    expect(jobIds(requests).slice(0, 2)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    // Set aside on disk, never removed: nothing is listed and each entry keeps its second name.
    expect(await outbox.list()).toEqual([]);
    const names = await readdir(outboxDir());
    expect(names.filter((name) => name.endsWith('.conflict'))).toHaveLength(2);
    expect(reports.filter((line) => line.includes('start-result-conflict'))).toHaveLength(2);
    for (const line of reports) expect(line).not.toContain('attempt-');
  });

  it('removes the entry on 200, 400 and 413', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    await put(outbox, 'attempt-3.p3');
    const statuses = [200, 400, 413];
    const { client, requests } = clientOf((_request, n) => reply(statuses[n - 1] ?? 200));
    const { delivery, reports } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(3));
    expect(jobIds(requests)).toEqual(['attempt-1.p1', 'attempt-2.p2', 'attempt-3.p3']);
    expect(await outbox.list()).toEqual([]);
    expect(await readdir(outboxDir())).toEqual([]);
    // 400 and 413 dropped an unconfirmed result, so each was reported once; 200 was accepted.
    expect(reports.filter((line) => line.includes('start-result-dropped'))).toHaveLength(2);
    for (const line of reports) expect(line).not.toContain('attempt-');
  });

  it('keeps the entry on 503 and sends the next one', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(503));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobIds(requests)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    await delivery.stop(5_000);
  });

  it('sends at most 16 requests in a pass when every answer is 404', async () => {
    const outbox = makeOutbox();
    for (let i = 1; i <= 20; i += 1) await put(outbox, `attempt-${i}.p${i}`);
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(404));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(16));
    // The pass is over: nothing else is sent until it is released.
    await new Promise((resolve) => setImmediate(resolve));
    expect(requests.length).toBe(16);
    gate.openUp();
    await waitUntil(() => expect(new Set(jobIds(requests)).size).toBe(20));
    await delivery.stop(5_000);
  });

  it('reaches every entry over several passes and a new one first', async () => {
    const outbox = makeOutbox();
    for (let i = 1; i <= 16; i += 1) await put(outbox, `attempt-${i}.p${i}`);
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(404));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(16));
    await put(outbox, 'attempt-99.p99');
    delivery.wake();
    // The new entry was never tried, so it goes first in the next pass.
    await waitUntil(() => expect(requests.length).toBeGreaterThanOrEqual(17));
    expect(jobIds(requests)[16]).toBe('attempt-99.p99');
    gate.openUp();
    await waitUntil(() => expect(new Set(jobIds(requests)).size).toBe(17));
    await delivery.stop(5_000);
  });

  it('reports one fixed code when an entry was dropped', async () => {
    const outbox = makeOutbox({ maxQuarantined: 1 });
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const { client, requests } = clientOf(() => reply(409));
    const { delivery, reports } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(2));
    expect(reports.filter((line) => line.includes('start-result-dropped'))).toHaveLength(1);
    // Both entries were set aside; the bound of the set aside entries removed the older one.
    expect(await outbox.list()).toEqual([]);
    expect((await readdir(outboxDir())).filter((name) => name.endsWith('.conflict'))).toHaveLength(1);
  });

  it('doubles the wait up to a minute and starts at once for a new result', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(404));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(requests.length).toBe(1));
    let sent = 1;
    for (const expected of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      await waitUntil(() => expect(gate.waits.length).toBeGreaterThan(0));
      expect(gate.waits[0]?.ms).toBe(expected);
      gate.waits.shift()?.release();
      sent += 1;
      await waitUntil(() => expect(requests.length).toBe(sent));
    }
    // A new entry ends the wait at once: the gate stays shut and the next pass still starts.
    await put(outbox, 'attempt-2.p2');
    delivery.wake();
    await waitUntil(() => expect(jobIds(requests)).toContain('attempt-2.p2'));
    await delivery.stop(5_000);
  });

  it('makes no request while the outbox is empty', async () => {
    const outbox = makeOutbox();
    const list = vi.spyOn(outbox, 'list');
    const { client, requests } = clientOf(() => reply(200));
    const { delivery } = makeDelivery(client, outbox);
    delivery.start();
    await waitUntil(() => expect(list).toHaveBeenCalledTimes(1));
    delivery.wake();
    await waitUntil(() => expect(list).toHaveBeenCalledTimes(2));
    expect(await outbox.list()).toEqual([]);
    expect(requests).toEqual([]);
    // The same delivery was at work all the time: with an entry the next wake-up makes the first request.
    await put(outbox, 'attempt-1.p1');
    delivery.wake();
    await waitUntil(() => expect(jobIds(requests)).toEqual(['attempt-1.p1']));
    await delivery.stop(5_000);
  });

  it('makes one pass for one wake-up', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const gate = gatedSleep();
    const { client, requests } = clientOf(() => reply(404));
    const { delivery } = makeDelivery(client, outbox, { sleep: gate.sleep });
    delivery.start();
    await waitUntil(() => expect(gate.waits).toHaveLength(1));
    delivery.wake();
    await waitUntil(() => expect(gate.waits).toHaveLength(2));
    expect(requests).toHaveLength(2);
    // The wake-up also starts the wait anew at one second.
    expect(gate.waits.map((wait) => wait.ms)).toEqual([1_000, 1_000]);
    await delivery.stop(0);
  });

  it('reports a 409 once also when the entry cannot be set aside', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const quarantine = vi.fn(async () => ({ ok: false, dropped: 0 }));
    const { client, requests } = clientOf(() => reply(409));
    const { delivery, reports } = makeDelivery(client, { ...outbox, quarantine });
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(3));
    expect(quarantine.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(reports).toEqual(['fleet-hostd: start-result-conflict']);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1']);
  });

  it('goes on with the next entry and the next pass when a report fails', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'job-1');
    await put(outbox, 'job-2');
    const { client, requests } = clientOf((_request, n) => reply(n === 1 ? 409 : n === 2 ? 400 : 200));
    const report = vi.fn((): void => {
      throw new Error('report failed');
    });
    const { delivery } = makeDelivery(client, outbox, { report });
    delivery.start();
    await waitUntil(() => expect(report).toHaveBeenCalledTimes(2));
    await put(outbox, 'job-3');
    delivery.wake();
    await waitUntil(() => expect(jobIds(requests)).toEqual(['job-1', 'job-2', 'job-3']));
    await delivery.stop(5_000);
    await expect(outbox.list()).resolves.toEqual([]);
  });

  it('goes on after the store failed to list its entries', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const list = vi.fn(outbox.list).mockRejectedValueOnce(new Error('unreadable'));
    const { client, requests } = clientOf(() => reply(200));
    const { delivery } = makeDelivery(client, { ...outbox, list });
    await runUntil(delivery, () => expect(jobIds(requests)).toEqual(['attempt-1.p1']));
    expect(await outbox.list()).toEqual([]);
  });

  it('aborts the request under way when it stops and sends the untried result in the last pass', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    // The first request never answers and ignores its abort, as a client at its worst.
    const { client, requests } = clientOf((_request, n) => (n === 1 ? new Promise(() => undefined) : reply(200)));
    const { delivery } = makeDelivery(client, outbox, { requestTimeoutMs: 2_000_000 });
    delivery.start();
    await waitUntil(() => expect(requests).toHaveLength(1));
    await put(outbox, 'attempt-2.p2');
    await delivery.stop(1_000_000);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(jobIds(requests)).toEqual(['attempt-1.p1', 'attempt-2.p2', 'attempt-1.p1']);
    expect(await outbox.list()).toEqual([]);
  });

  describe('with one deadline for the whole stop', () => {
    const entry = { v: 1, jobId: 'attempt-1.p1', leaseId: 'attempt-1.p1.l1', epoch: 1, at: 1, result: STARTED } as const;
    const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
    const memoryOutbox = (over: Partial<StartResultOutbox> = {}): StartResultOutbox => ({
      put: async () => ({ state: 'stored', dropped: 0 }),
      list: async () => [entry],
      remove: async () => true,
      quarantine: async () => ({ ok: true, dropped: 0 }),
      ...over,
    });

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Asks for a stop of five seconds and expects it to end at exactly that time, not before. */
    async function expectStopAtFiveSeconds(delivery: StartResultDelivery): Promise<void> {
      let ended = false;
      void delivery.stop(5_000).then(() => {
        ended = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toBe(true);
    }

    it('ends at the deadline when a request of the loop and one of the last pass never answer', async () => {
      const { client, requests } = clientOf(() => never());
      const { delivery } = makeDelivery(client, memoryOutbox(), { requestTimeoutMs: 30_000 });
      delivery.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);
      await expectStopAtFiveSeconds(delivery);
      expect(requests).toHaveLength(2);
      expect(requests.map((request) => request.signal.aborted)).toEqual([true, true]);
    });

    it('ends at the deadline when the store holds the loop and sends nothing when the store answers later', async () => {
      let answer: ((entries: readonly (typeof entry)[]) => void) | undefined;
      const list = vi.fn(() => new Promise<readonly (typeof entry)[]>((resolve) => { answer = resolve; }));
      const { client, requests } = clientOf(() => reply(200));
      const { delivery } = makeDelivery(client, memoryOutbox({ list }));
      delivery.start();
      await expectStopAtFiveSeconds(delivery);
      // Never two passes at once: the loop's pass was still open, so no last pass began.
      expect(list).toHaveBeenCalledTimes(1);
      answer?.([entry]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests).toEqual([]);
      expect(list).toHaveBeenCalledTimes(1);
    });

    it('counts the time the loop takes to end towards the last pass', async () => {
      const list = vi
        .fn(async (): Promise<readonly (typeof entry)[]> => [entry])
        .mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve([entry]), 3_000); }));
      const { client, requests } = clientOf(() => never());
      const { delivery } = makeDelivery(client, memoryOutbox({ list }), { requestTimeoutMs: 30_000 });
      delivery.start();
      await expectStopAtFiveSeconds(delivery);
      // The loop sent nothing after the stop; the one request is that of the last pass, and it was aborted.
      expect(requests).toHaveLength(1);
      expect(requests[0]?.signal.aborted).toBe(true);
    });

    it('reports a dropped result also when its removal ends after the deadline', async () => {
      let removed: ((gone: boolean) => void) | undefined;
      const remove = vi.fn(() => new Promise<boolean>((resolve) => { removed = resolve; }));
      const { client } = clientOf(() => reply(400));
      const { delivery, reports } = makeDelivery(client, memoryOutbox({ remove }));
      await expectStopAtFiveSeconds(delivery);
      expect(reports).toEqual([]);
      removed?.(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(reports).toEqual(['fleet-hostd: start-result-dropped']);
    });

    it('ends at the deadline when the credential, the removal or the setting aside never answers', async () => {
      const credentialHeaders = vi.fn(() => never<Record<string, string>>());
      const remove = vi.fn(() => never<boolean>());
      const quarantine = vi.fn(() => never<{ ok: boolean; dropped: number }>());
      const cases = [
        { status: 200, outbox: memoryOutbox(), over: { auth: { credentialHeaders } }, step: credentialHeaders },
        { status: 200, outbox: memoryOutbox({ remove }), over: {}, step: remove },
        { status: 409, outbox: memoryOutbox({ quarantine }), over: {}, step: quarantine },
      ];
      for (const { status, outbox, over, step } of cases) {
        const { client } = clientOf(() => reply(status));
        const { delivery } = makeDelivery(client, outbox, { requestTimeoutMs: 30_000, ...over });
        await expectStopAtFiveSeconds(delivery);
        expect(step).toHaveBeenCalledTimes(1);
      }
    });
  });

  it('an answer longer than 4 KiB is a network error and keeps the entry', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const { client, requests } = clientOf(() => reply(200, new Uint8Array(4 * 1024 + 1)));
    const { delivery } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(1));
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1']);
  });

  it('an answer with no status or a status of a wrong type is a network error and keeps the entry', async () => {
    for (const answer of [null, {}, { status: '200' }, { status: 200.5 }]) {
      const outbox = makeOutbox();
      await put(outbox, 'attempt-1.p1');
      const { client, requests } = clientOf(() => answer as unknown as HttpResponse);
      const { delivery } = makeDelivery(client, outbox);
      await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(1));
      expect(requests.length).toBeGreaterThanOrEqual(1);
      expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1']);
    }
  });

  it('other fields of the answer are ignored and the status decides', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    await put(outbox, 'attempt-2.p2');
    const { client, requests } = clientOf((request) => {
      const answer: Record<string, unknown> = { '0': 'ignored', extra: 'ignored', nested: { deep: true } };
      const jobId = JSON.parse(Buffer.from(request.body).toString('utf8'))['jobId'] as string;
      answer['status'] = jobId === 'attempt-1.p1' ? 404 : 200;
      answer['body'] = new Uint8Array();
      return answer as unknown as HttpResponse;
    });
    const { delivery } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(2));
    // 404 keeps, 200 removes: only the status decided.
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1']);
  });

  it('a reserved key in the answer is never used as a key', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const { client, requests } = clientOf(() => {
      const answer: Record<string, unknown> = { body: new Uint8Array() };
      for (const name of ['__proto__', 'constructor', 'prototype']) {
        Object.defineProperty(answer, name, { value: 'x', enumerable: true, configurable: true, writable: true });
      }
      answer['status'] = 200;
      return answer as unknown as HttpResponse;
    });
    const { delivery } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(1));
    expect(await outbox.list()).toEqual([]);
  });

  it('an array-like answer is a network error and keeps the entry', async () => {
    const outbox = makeOutbox();
    await put(outbox, 'attempt-1.p1');
    const { client, requests } = clientOf(() => {
      const answer: Record<string, unknown> = { 0: 'first', length: 1, status: 200, body: new Uint8Array() };
      return answer as unknown as HttpResponse;
    });
    const { delivery } = makeDelivery(client, outbox);
    await runUntil(delivery, () => expect(requests.length).toBeGreaterThanOrEqual(1));
    expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1']);
  });

  it('a credential that is not one authorization header is refused and ends the pass', async () => {
    const credentials = [
      async (): Promise<Record<string, string>> => ({ authorization: 'a', 'x-other': 'b' }),
      async (): Promise<Record<string, string>> => undefined as never,
      async (): Promise<Record<string, string>> => {
        throw new Error('refused');
      },
    ];
    for (const credential of credentials) {
      const outbox = makeOutbox();
      await put(outbox, 'attempt-1.p1');
      await put(outbox, 'attempt-2.p2');
      const { client, requests } = clientOf(() => reply(200));
      const { delivery } = makeDelivery(client, outbox, { auth: { credentialHeaders: credential } });
      delivery.start();
      for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
      await delivery.stop(5_000);
      expect(requests).toEqual([]);
      expect((await outbox.list()).map((entry) => entry.jobId)).toEqual(['attempt-1.p1', 'attempt-2.p2']);
    }
  });
});
