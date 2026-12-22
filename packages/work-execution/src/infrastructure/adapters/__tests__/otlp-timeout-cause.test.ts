/**
 * OTEL-TIMEOUT-1: why a telemetry export ends as `timeout`, and what one
 * timed-out batch does to the rest of a backlog.
 *
 * The send path is exercised through its two injected seams — the adapter's
 * `OtlpPost` (a fake post) and the transport's `fetchImpl` — so nothing here
 * reaches the network, the filesystem, a clock or a console. No endpoint,
 * token, salt, span content or span id appears in a fixture or in an
 * assertion message: the spans are built at run time and every assertion
 * reads a disposition.
 */

import { describe, expect, it } from 'vitest';
import { spanDispositionText } from '../../../domain/run-telemetry-ids.js';
import { TelemetrySpan, type TelemetrySpanInput } from '../../../domain/run-telemetry.js';
import {
  OtlpHttpRunTelemetryAdapter,
  type OtlpPost,
  type OtlpPostOutcome,
} from '../OtlpHttpRunTelemetryAdapter.adapter.js';
import { createFetchOtlpPost } from '../OtlpHttpTransport.helper.js';

const RESOURCE = { serviceVersion: '0.0.0-test', projectName: 'fleet-v2' };
const ROUTE = 'collector' as const;

let spanCounter = 0;

/** A branded, encodable span whose id is unique per call and never asserted on. */
function makeSpan(): TelemetrySpan {
  spanCounter += 1;
  const input: TelemetrySpanInput = {
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: spanCounter.toString(16).padStart(16, '0'),
    parentSpanId: null,
    name: 'lane-run',
    kind: 'CHAIN',
    startIso: '2026-01-01T00:00:00Z',
    endIso: '2026-01-01T00:01:00Z',
    status: { code: 'ok', reasonCode: null },
    attributes: {},
    events: [],
  };
  const span = TelemetrySpan.build(input);
  expect(span).not.toBeNull();
  return span as TelemetrySpan;
}

/** The disposition texts of a result, in input order. */
function dispositionsOf(result: { readonly dispositions: readonly { readonly disposition: unknown }[] }): (string | null)[] {
  return result.dispositions.map((entry) => spanDispositionText(entry.disposition));
}

// ---------------------------------------------------------------------------
// The transport's three causes of a `timeout`, through an injected fetch.
// ---------------------------------------------------------------------------

/** A token reader over a token built from fragments: no token literal, never logged. */
function tokenReader(): { ok: true; token: string } {
  return { ok: true, token: ['fixture', 'bearer', 'value'].join('-') };
}

/**
 * A loopback URL for the fake transport. The fetch is injected, so no
 * connection is ever made and the address names no configured endpoint.
 */
function loopbackUrl(): URL {
  return new URL('http://127.0.0.1:9/v1/traces');
}

interface FakeFetch {
  readonly fetchImpl: typeof fetch;
  readonly calls: () => number;
}

/** A fetch that never answers and rejects once its signal aborts. */
function fakeFetchThatNeverAnswers(): FakeFetch {
  let calls = 0;
  const fetchImpl = ((_input: unknown, init?: { readonly signal?: AbortSignal | null }) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal ?? null;
      const fail = (): void => {
        reject(signal?.reason ?? new Error('aborted'));
      };
      if (signal?.aborted === true) {
        fail();
        return;
      }
      signal?.addEventListener('abort', fail, { once: true });
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls: () => calls };
}

describe('the OTLP send path: why a batch times out (OTEL-TIMEOUT-1)', () => {
  it('names the cause of a timed out batch', async () => {
    // Three causes end a request without an answer, and the transport reports
    // all three as the one `timeout` outcome: the per-request limit, a call
    // deadline already reached, and an abort of the combined stop signal.
    const perRequestLimit = fakeFetchThatNeverAnswers();
    const limited = createFetchOtlpPost({
      url: loopbackUrl(),
      tokenReader: tokenReader,
      fetchImpl: perRequestLimit.fetchImpl,
      timeoutMs: 20,
    });
    expect(await limited(new Uint8Array())).toEqual({ kind: 'timeout' });
    expect(perRequestLimit.calls()).toBe(1);

    const reachedDeadline = fakeFetchThatNeverAnswers();
    const deadline = createFetchOtlpPost({
      url: loopbackUrl(),
      tokenReader: tokenReader,
      fetchImpl: reachedDeadline.fetchImpl,
      deadlineMs: () => 0,
      nowMs: () => 1,
    });
    expect(await deadline(new Uint8Array())).toEqual({ kind: 'timeout' });
    // A deadline already reached posts nothing at all.
    expect(reachedDeadline.calls()).toBe(0);

    const stopped = fakeFetchThatNeverAnswers();
    const controller = new AbortController();
    controller.abort();
    const stopSignal = createFetchOtlpPost({
      url: loopbackUrl(),
      tokenReader: tokenReader,
      fetchImpl: stopped.fetchImpl,
      stopSignal: controller.signal,
    });
    expect(await stopSignal(new Uint8Array())).toEqual({ kind: 'timeout' });

    // At the adapter a plain `timeout` outcome — with no deadline and no stop
    // — is a request timeout: the `timeout` error kind, the batch's spans left
    // `pending` and the counter that names it.
    const adapter = new OtlpHttpRunTelemetryAdapter({
      post: async () => ({ kind: 'timeout' }),
      route: ROUTE,
      resource: RESOURCE,
    });
    const result = await adapter.send([makeSpan(), makeSpan()], null);
    expect(result.errorKind).toBe('timeout');
    expect(dispositionsOf(result)).toEqual(['pending', 'pending']);
    expect(adapter.takeCounters()).toEqual({ queueDrops: 0, errorKinds: { timeout: 1 } });
  });

  it('does not leave the rest of a backlog unsent after one timed out batch', async () => {
    // A backlog of two batches: the first one times out, the second one is a
    // separate request and is still posted, so its spans are not stranded
    // behind the timed-out batch.
    let calls = 0;
    const post: OtlpPost = async () => {
      calls += 1;
      if (calls === 1) {
        return { kind: 'timeout' };
      }
      return { kind: 'http', status: 200, retryAfterSeconds: null, rejectedSpans: 0 };
    };
    const adapter = new OtlpHttpRunTelemetryAdapter({
      post,
      route: ROUTE,
      resource: RESOURCE,
      maxBatchSpans: 2,
    });
    const result = await adapter.send([makeSpan(), makeSpan(), makeSpan(), makeSpan()], null);
    // The timed-out batch stays `pending`: nothing is attributable to it.
    expect(dispositionsOf(result)).toEqual(['pending', 'pending', 'exported@collector', 'exported@collector']);
    expect(result.errorKind).toBe('timeout');
    // The second batch was posted.
    expect(calls).toBe(2);
    expect(adapter.takeCounters()).toEqual({ queueDrops: 0, errorKinds: { timeout: 1 } });
  });

  it('keeps a confirmed single-span rejection rejected across a request timeout and a later accepted batch', async () => {
    // A single-span 400 is a confirmed rejection of that span. A following
    // request timeout ends only the timed-out request; it must not reopen the
    // rejected span as `pending`, and an accepted batch after the timeout must
    // not cause the rejection to be retried without `--retry-rejected`.
    let calls = 0;
    const post: OtlpPost = async () => {
      calls += 1;
      if (calls === 1) {
        return { kind: 'http', status: 400, retryAfterSeconds: null, rejectedSpans: null };
      }
      if (calls === 2) {
        return { kind: 'timeout' };
      }
      return { kind: 'http', status: 200, retryAfterSeconds: null, rejectedSpans: 0 };
    };
    const adapter = new OtlpHttpRunTelemetryAdapter({
      post,
      route: ROUTE,
      resource: RESOURCE,
      maxBatchSpans: 1,
    });
    const result = await adapter.send([makeSpan(), makeSpan(), makeSpan()], null);
    expect(dispositionsOf(result)).toEqual(['rejected:http-4xx', 'pending', 'exported@collector']);
    expect(result.errorKind).toBe('timeout');
    expect(calls).toBe(3);
    expect(adapter.takeCounters()).toEqual({ queueDrops: 0, errorKinds: { timeout: 1 } });
  });

  it('returns an interrupted split’s earlier 4xx results to pending and still sends the next batch', async () => {
    // A multi-span 400 is split into single-span requests. The two explicit
    // 4xx results from that split are provisional until a later 2xx confirms
    // the receiver. A request timeout interrupts the split, so those results
    // return to `pending`; it does not strand the next independent batch.
    let calls = 0;
    const post: OtlpPost = async () => {
      calls += 1;
      if (calls === 1) {
        return { kind: 'http', status: 400, retryAfterSeconds: null, rejectedSpans: null };
      }
      if (calls === 2 || calls === 3) {
        return { kind: 'http', status: 400, retryAfterSeconds: null, rejectedSpans: null };
      }
      if (calls === 4) {
        return { kind: 'timeout' };
      }
      return { kind: 'http', status: 200, retryAfterSeconds: null, rejectedSpans: 0 };
    };
    const adapter = new OtlpHttpRunTelemetryAdapter({
      post,
      route: ROUTE,
      resource: RESOURCE,
      maxBatchSpans: 3,
    });
    const result = await adapter.send([makeSpan(), makeSpan(), makeSpan(), makeSpan()], null);
    expect(dispositionsOf(result)).toEqual(['pending', 'pending', 'pending', 'exported@collector']);
    expect(result.errorKind).toBe('timeout');
    expect(calls).toBe(5);
    expect(adapter.takeCounters()).toEqual({ queueDrops: 0, errorKinds: { timeout: 1 } });
  });

  it('stops the call on a deadline or stop-signal timeout, posts nothing more and leaves the backlog pending', async () => {
    // A timeout that follows an expired call deadline or an aborted stop signal
    // is a call-ending cause, not a request timeout: the batch loop must not
    // continue past the deadline or during shutdown, so later batches are never
    // posted and every unsent span stays `pending`.
    let deadlineCalls = 0;
    const deadlineAdapter = new OtlpHttpRunTelemetryAdapter({
      post: async () => {
        deadlineCalls += 1;
        return { kind: 'timeout' };
      },
      route: ROUTE,
      resource: RESOURCE,
      maxBatchSpans: 1,
      nowMs: () => 1,
    });
    const deadlineResult = await deadlineAdapter.send([makeSpan(), makeSpan(), makeSpan()], { atMs: 0 });
    expect(dispositionsOf(deadlineResult)).toEqual(['pending', 'pending', 'pending']);
    expect(deadlineResult.errorKind).toBe('timeout');
    expect(deadlineCalls).toBe(1);

    let stopCalls = 0;
    const controller = new AbortController();
    controller.abort();
    const stopAdapter = new OtlpHttpRunTelemetryAdapter({
      post: async () => {
        stopCalls += 1;
        return { kind: 'timeout' };
      },
      route: ROUTE,
      resource: RESOURCE,
      maxBatchSpans: 1,
      stopSignal: controller.signal,
    });
    const stopResult = await stopAdapter.send([makeSpan(), makeSpan(), makeSpan()], null);
    expect(dispositionsOf(stopResult)).toEqual(['pending', 'pending', 'pending']);
    expect(stopResult.errorKind).toBe('timeout');
    expect(stopCalls).toBe(1);
  });

  it('leaves every span pending when the fake post throws or answers an unknown shape', async () => {
    const throwing = new OtlpHttpRunTelemetryAdapter({
      post: async () => {
        throw new Error('post failed');
      },
      route: ROUTE,
      resource: RESOURCE,
    });
    const thrown = await throwing.send([makeSpan(), makeSpan()], null);
    expect(thrown.errorKind).toBe('network');
    expect(dispositionsOf(thrown)).toEqual(['pending', 'pending']);

    const unknown = new OtlpHttpRunTelemetryAdapter({
      post: async () => ({ kind: 'not-a-shape' }) as unknown as OtlpPostOutcome,
      route: ROUTE,
      resource: RESOURCE,
    });
    const answered = await unknown.send([makeSpan(), makeSpan()], null);
    expect(answered.errorKind).toBe('network');
    expect(dispositionsOf(answered)).toEqual(['pending', 'pending']);
  });
});
