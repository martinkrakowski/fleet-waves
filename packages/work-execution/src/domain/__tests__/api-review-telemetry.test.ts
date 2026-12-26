/**
 * The `api` seat's review span (APIRV3b): `apiReviewSpan` maps one untrusted
 * API review event to a closed `review` LLM span under the attempt identity.
 * Every refusal returns null; the diff, brief and finding text of a review
 * never reach the span, and the encoded payload passes every redaction check.
 */

import { createHmac } from 'node:crypto';
import * as types from 'node:util/types';
import { describe, expect, it } from 'vitest';
import {
  attemptIdentity,
  attemptTraceRoot,
  reviewReceiptIdentity,
  runTraceRoot,
  telemetryHashInput,
  telemetrySpanId,
  telemetryTraceId,
  type TelemetryHmac,
} from '../run-telemetry-ids.js';
import { RUN_TELEMETRY_ATTRIBUTES, TELEMETRY_SEAT_TOOLS } from '../run-telemetry-attributes.js';
import { apiReviewSpan } from '../run-telemetry-spans.js';
import { TELEMETRY_REDACTION_CHECKS, redactionChecks } from '../run-telemetry-redaction.js';
import { encodeOtlpTraces } from '../../infrastructure/adapters/OtlpJsonEncoder.helper.js';

const SALT = 'example-telemetry-salt-0123456789abcdef0123456789abcdef';
const hmac: TelemetryHmac = (message) => createHmac('sha256', SALT).update(message, 'utf8').digest();
const RUN_ID = 'run-01JB0000000000000000000000';
const CALL_ID = 'call-api-0001';
const ATTEMPT_ID = 'attempt-api-0001';
const MODEL = 'example-review-model';
const PROVIDER = 'openrouter';
const NOW_ISO = '2026-12-11T10:00:04+00:00';

const EXPECTED_RUN_TELEMETRY_ATTRIBUTE_KEYS = [
  'openinference.span.kind', 'fleet.telemetry.schema', 'tag.tags', 'fleet.run.id', 'fleet.work_order.digest',
  'session.id', 'fleet.attempt.digest', 'fleet.prior_attempt.digest', 'fleet.project', 'fleet.step', 'fleet.state',
  'fleet.round', 'fleet.seat.index', 'fleet.seat.role', 'fleet.tier', 'fleet.attempt.kind', 'fleet.fix_number',
  'fleet.outcome', 'fleet.reason_code', 'fleet.stop_reason', 'fleet.park.reason', 'fleet.park.qualifier',
  'fleet.gate.result', 'fleet.review.kind', 'fleet.review.result', 'fleet.ci.result', 'fleet.stop.mode',
  'fleet.review.findings.blocker', 'fleet.review.findings.major', 'fleet.review.findings.minor',
  'fleet.review.findings.nit', 'fleet.gate.exit_code', 'fleet.ambiguous_results', 'fleet.usage.steps',
  'fleet.seat.model', 'fleet.seat.provider', 'agent.name', 'fleet.seat.tool', 'fleet.seat.billing',
  'fleet.seat.label_digest', 'llm.invocation_parameters', 'llm.model_name', 'llm.provider',
  'llm.token_count.prompt', 'llm.token_count.completion', 'llm.token_count.total',
  'llm.token_count.prompt_details.cache_read', 'llm.token_count.prompt_details.cache_write',
  'llm.token_count.completion_details.reasoning', 'fleet.usage.source', 'fleet.usage.wall_seconds', 'llm.cost.total',
  'fleet.cost.estimate_usd', 'fleet.cost.basis', 'fleet.pr.number', 'fleet.head12',
  'fleet.guard.call_point', 'fleet.guard.outcome', 'fleet.guard.exit_code', 'fleet.guard.duration_ms',
  'fleet.guard.failed_checks',
];

function validEvent(): Record<string, unknown> {
  return {
    callId: CALL_ID,
    attemptId: ATTEMPT_ID,
    runId: RUN_ID,
    model: MODEL,
    provider: PROVIDER,
    outcome: 'ok',
    kind: 'code-review',
    result: 'pass',
    inputTokens: 1200,
    outputTokens: 310,
    wallSeconds: 4.25,
    nowIso: NOW_ISO,
  };
}

function withoutKey(event: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...event };
  delete copy[key];
  return copy;
}

function nonNull<T>(value: T | null): T {
  expect(value).not.toBeNull();
  return value as T;
}

function callInputOf() {
  return nonNull(telemetryHashInput(CALL_ID));
}

function attemptInputOf() {
  return nonNull(telemetryHashInput(ATTEMPT_ID));
}

describe('apiReviewSpan mapping (APIRV3b)', () => {
  it('maps a run-scoped review to an exact allow-listed API LLM span under the attempt identity', () => {
    const built = nonNull(apiReviewSpan(hmac, validEvent(), types.isProxy));

    const root = nonNull(runTraceRoot(RUN_ID));
    expect(built.name).toBe('review');
    expect(built.kind).toBe('LLM');
    expect(built.traceId).toBe(telemetryTraceId(hmac, root));
    expect(built.spanId).toBe(telemetrySpanId(hmac, root, nonNull(reviewReceiptIdentity(callInputOf()))));
    expect(built.parentSpanId).toBe(telemetrySpanId(hmac, root, nonNull(attemptIdentity(attemptInputOf()))));
    expect(built.attributes).toEqual({
      'openinference.span.kind': 'LLM',
      'fleet.telemetry.schema': 1,
      'fleet.seat.tool': 'api',
      'fleet.seat.billing': 'metered',
      'fleet.seat.model': MODEL,
      'llm.model_name': MODEL,
      'fleet.outcome': 'ok',
      'fleet.usage.wall_seconds': 4.25,
      'fleet.run.id': RUN_ID,
      'llm.provider': PROVIDER,
      'fleet.review.kind': 'code-review',
      'fleet.review.result': 'pass',
      'llm.token_count.prompt': 1200,
      'llm.token_count.completion': 310,
      'llm.token_count.total': 1510,
    });
    expect(built.status).toEqual({ code: 'ok', reasonCode: null });
    expect(built.events).toEqual([]);
  });

  it('derives the start and end instants from the call time and wall seconds', () => {
    const built = apiReviewSpan(hmac, validEvent(), types.isProxy);
    expect(built?.endIso).toBe('2026-12-11T10:00:04.000Z');
    expect(built?.startIso).toBe('2026-12-11T09:59:59.750Z');
  });

  it('maps a hand-run review with runId null to the attempt trace and omits the absent optional attributes', () => {
    const built = nonNull(
      apiReviewSpan(hmac, { ...withoutKey(validEvent(), 'provider'), runId: null, kind: null, result: null, inputTokens: null, outputTokens: null }, types.isProxy),
    );

    const root = nonNull(attemptTraceRoot(attemptInputOf()));
    expect(built.traceId).toBe(telemetryTraceId(hmac, root));
    expect(built.parentSpanId).toBe(telemetrySpanId(hmac, root, nonNull(attemptIdentity(attemptInputOf()))));
    expect(built.spanId).toBe(telemetrySpanId(hmac, root, nonNull(reviewReceiptIdentity(callInputOf()))));
    expect(Object.keys(built.attributes).sort()).toEqual([
      'fleet.outcome',
      'fleet.seat.billing',
      'fleet.seat.model',
      'fleet.seat.tool',
      'fleet.telemetry.schema',
      'fleet.usage.wall_seconds',
      'llm.model_name',
      'openinference.span.kind',
    ]);
  });

  it('omits llm.provider when provider is absent and never emits the provider value api', () => {
    const absent = apiReviewSpan(hmac, withoutKey(validEvent(), 'provider'), types.isProxy);
    expect(absent).not.toBeNull();
    expect(absent?.attributes).not.toHaveProperty('llm.provider');

    const apiProvider = apiReviewSpan(hmac, { ...validEvent(), provider: 'api' }, types.isProxy);
    expect(apiProvider).toBeNull();
  });

  it('keeps exact-key mapping: extra event fields are dropped, not copied into the span', () => {
    const event = { ...validEvent(), transport: 'api', diff: 'CANARY-DIFF-EXTRA', brief: 'CANARY-BRIEF-EXTRA', findingSummary: 'CANARY-FINDING-EXTRA' };
    const span = apiReviewSpan(hmac, event, types.isProxy);
    expect(span).not.toBeNull();
    const serialized = JSON.stringify(span);
    expect(serialized).not.toContain('CANARY-DIFF-EXTRA');
    expect(serialized).not.toContain('CANARY-BRIEF-EXTRA');
    expect(serialized).not.toContain('CANARY-FINDING-EXTRA');
    expect(serialized).not.toContain('transport');
  });

  it('parents the span under the attempt identity in the run trace, not under its own review identity', () => {
    const built = nonNull(apiReviewSpan(hmac, validEvent(), types.isProxy));
    const root = nonNull(runTraceRoot(RUN_ID));
    expect(built.parentSpanId).toBe(telemetrySpanId(hmac, root, nonNull(attemptIdentity(attemptInputOf()))));
    expect(built.parentSpanId).not.toBe(built.spanId);
  });
});

describe('telemetry allow-list (APIRV3b)', () => {
  it('keeps RUN_TELEMETRY_ATTRIBUTES at exactly its 61 keys in plan order', () => {
    expect(Object.keys(RUN_TELEMETRY_ATTRIBUTES)).toEqual(EXPECTED_RUN_TELEMETRY_ATTRIBUTE_KEYS);
    expect(Object.keys(RUN_TELEMETRY_ATTRIBUTES)).toHaveLength(61);
  });

  it('lists api among the seat tools', () => {
    expect(TELEMETRY_SEAT_TOOLS).toEqual(['opencode', 'agy', 'review-cli', 'grok', 'claude', 'api']);
  });
});

describe('apiReviewSpan redaction (APIRV3b)', () => {
  it('keeps the diff, brief and finding text out of the span and passes every redaction check on the encoded payload', () => {
    const canaries = ['CANARY-DIFF-7731', 'CANARY-BRIEF-7732', 'CANARY-FINDING-7733'];
    const event = {
      ...validEvent(),
      transport: 'api',
      diff: canaries[0],
      brief: canaries[1],
      findingSummary: canaries[2],
    };
    const span = apiReviewSpan(hmac, event, types.isProxy);
    expect(span).not.toBeNull();
    const built = span as NonNullable<typeof span>;

    const serialized = JSON.stringify(built);
    const attributesSerialized = JSON.stringify(built.attributes);
    for (const canary of canaries) {
      expect(serialized).not.toContain(canary);
      expect(attributesSerialized).not.toContain(canary);
    }

    const encoded = encodeOtlpTraces([built], { serviceVersion: '1.2.3', projectName: 'fleet-v2' });
    expect(encoded.refused).toEqual([]);
    expect(encoded.payload).not.toBeNull();
    const report = redactionChecks(encoded.payload as Uint8Array, canaries);
    expect(report.checks.map((check) => check.check)).toEqual([...TELEMETRY_REDACTION_CHECKS]);
    expect(report.pass).toBe(true);
    for (const check of report.checks) {
      expect(check.pass).toBe(true);
    }
  });
});

describe('apiReviewSpan hostile input (APIRV3b)', () => {
  it('apiReviewSpan returns null on null and undefined event', () => {
    expect(apiReviewSpan(hmac, null, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, undefined, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on non-plain or non-iterable input', () => {
    const inputs: unknown[] = [
      new Map([['callId', CALL_ID]]),
      new Set(),
      [validEvent()],
      Object.create(validEvent()),
      Object.create(null),
      'review',
      42,
    ];
    for (const input of inputs) {
      expect(apiReviewSpan(hmac, input, types.isProxy)).toBeNull();
    }
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on sparse array input', () => {
    // maxArrayLength is 0, so any non-empty array is refused before its holes are read.
    const sparse: unknown[] = [];
    sparse.length = 2;
    expect(apiReviewSpan(hmac, { ...validEvent(), model: sparse }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on wrong primitive types for model, outcome, tokens, and wallSeconds', () => {
    const wrong: Record<string, unknown>[] = [
      { model: 42 },
      { outcome: 1 },
      { inputTokens: '1200' },
      { outputTokens: true },
      { wallSeconds: '4.25' },
      { model: MODEL, outcome: 'ok', inputTokens: 1200, outputTokens: 310, wallSeconds: 'NaN' },
    ];
    for (const override of wrong) {
      expect(apiReviewSpan(hmac, { ...validEvent(), ...override }, types.isProxy)).toBeNull();
    }
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null without invoking a throwing getter', () => {
    let reads = 0;
    const event: Record<string, unknown> = withoutKey(validEvent(), 'model');
    Object.defineProperty(event, 'model', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        throw new Error('getter must not run');
      },
    });
    expect(apiReviewSpan(hmac, event, types.isProxy)).toBeNull();
    expect(reads).toBe(0);
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on a Proxy wrapping a valid-looking record', () => {
    let traps = 0;
    const counted = (): void => {
      traps += 1;
    };
    const handler: ProxyHandler<Record<string, unknown>> = {
      get: (target, key, receiver) => {
        counted();
        return Reflect.get(target, key, receiver);
      },
      ownKeys: (target) => {
        counted();
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor: (target, key) => {
        counted();
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf: (target) => {
        counted();
        return Reflect.getPrototypeOf(target);
      },
    };
    const proxied = new Proxy(validEvent(), handler);
    expect(apiReviewSpan(hmac, proxied, types.isProxy)).toBeNull();
    expect(traps).toBe(0);
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on an array-like object with an enormous length', () => {
    const arrayLike = Object.assign(Object.create(Array.prototype) as object, { length: 4_294_967_295 });
    expect(apiReviewSpan(hmac, arrayLike, types.isProxy)).toBeNull();

    const hugeField: unknown[] = [];
    hugeField.length = 4_294_967_295;
    expect(apiReviewSpan(hmac, { ...validEvent(), model: hugeField }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on __proto__, constructor, and prototype keys', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const event = validEvent();
      Object.defineProperty(event, key, { value: 'polluted', enumerable: true, writable: true, configurable: true });
      expect(apiReviewSpan(hmac, event, types.isProxy)).toBeNull();
    }
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan rejects oversized input within bounded work', () => {
    const tooWide: Record<string, unknown> = validEvent();
    for (let index = 0; index < 26; index += 1) {
      tooWide[`extra${index}`] = index;
    }
    expect(apiReviewSpan(hmac, tooWide, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, { ...validEvent(), diff: 'x'.repeat(4097) }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, { ...validEvent(), nested: { deeper: { deepest: 1 } } }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, { ...validEvent(), model: 'm'.repeat(129) }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('apiReviewSpan returns null on an explicit undefined field but accepts the same field absent', () => {
    expect(apiReviewSpan(hmac, { ...validEvent(), provider: undefined }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, { ...validEvent(), runId: undefined }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, withoutKey(validEvent(), 'runId'), types.isProxy)).not.toBeNull();
  });
});

describe('apiReviewSpan refusals (APIRV3b)', () => {
  it.each([
    ['empty callId', { callId: '' }],
    ['numeric callId', { callId: 7 }],
    ['malformed runId', { runId: 'not a run id' }],
    ['secret-shaped model', { model: 'https://user:pw@host/model' }],
    ['empty model', { model: '' }],
    ['unknown outcome', { outcome: 'weird' }],
    ['unknown kind', { kind: 'bogus' }],
    ['unknown result', { result: 'maybe' }],
    ['negative inputTokens', { inputTokens: -1 }],
    ['fractional outputTokens', { outputTokens: 1.5 }],
    ['negative wallSeconds', { wallSeconds: -1 }],
    ['invalid nowIso', { nowIso: '2026-13-40T00:00:00Z' }],
    ['unzoned nowIso', { nowIso: '2026-12-11T10:00:04' }],
  ])('returns null on %s', (_label, override) => {
    expect(apiReviewSpan(hmac, { ...validEvent(), ...override }, types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });

  it('returns null when the hmac throws, returns a short digest, or returns a non-byte value', () => {
    const throwing: TelemetryHmac = () => {
      throw new Error('hmac unavailable');
    };
    const short: TelemetryHmac = () => new Uint8Array(8);
    const wrongType = ((): TelemetryHmac => () => 'not bytes' as unknown as Uint8Array)();
    expect(apiReviewSpan(throwing, validEvent(), types.isProxy)).toBeNull();
    expect(apiReviewSpan(short, validEvent(), types.isProxy)).toBeNull();
    expect(apiReviewSpan(wrongType, validEvent(), types.isProxy)).toBeNull();
    expect(apiReviewSpan(hmac, validEvent(), types.isProxy)).not.toBeNull();
  });
});
