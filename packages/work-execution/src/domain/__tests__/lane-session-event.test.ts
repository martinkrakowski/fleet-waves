import { types } from 'node:util';

import { describe, expect, it } from 'vitest';

import type { IsProxy } from '@fleet/shared';

import {
  createLaneSessionGapEvent,
  formatLaneSessionCursor,
  LANE_SESSION_EVENT_KINDS,
  LANE_SESSION_EVENT_LIMITS,
  LANE_SESSION_REDACTIONS,
  LANE_SESSION_SOURCE_KINDS,
  LANE_SESSION_STREAM_LIMITS,
  MAX_LANE_SESSION_CURSOR_LENGTH,
  parseLaneSessionCursor,
  parseLaneSessionEvent,
  validateLaneSessionEventStream,
  type LaneSessionEvent,
} from '../value-objects/LaneSessionEvent.vo.js';

const isProxy = types.isProxy;

/** A valid full event (with optional text). */
function validEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: { attemptId: 'attempt-1', kind: 'runner' },
    seq: 0,
    at: '2026-11-29T00:00:00.000Z',
    kind: 'status',
    summary: {},
    redaction: 'none',
    ...overrides,
  };
}

const SECRET_TOKEN = 'gh' + 'p_' + 'x'.repeat(36);

describe('parseLaneSessionEvent', () => {
  it('accepts a fully valid event and freezes the result', () => {
    const read = parseLaneSessionEvent(validEvent({ text: 'hello' }), isProxy);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.event).toEqual(validEvent({ text: 'hello' }));
      expect(Object.isFrozen(read.event)).toBe(true);
      expect(Object.isFrozen(read.event.source)).toBe(true);
      expect(Object.isFrozen(read.event.summary)).toBe(true);
    }
  });

  it('accepts an event without the optional text key', () => {
    const read = parseLaneSessionEvent(validEvent(), isProxy);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Object.hasOwn(read.event, 'text')).toBe(false);
    }
  });

  it('accepts every non-gap kind with both redactions and both sources', () => {
    for (const kind of LANE_SESSION_EVENT_KINDS) {
      if (kind === 'gap') {
        continue;
      }
      for (const redaction of LANE_SESSION_REDACTIONS) {
        for (const sourceKind of LANE_SESSION_SOURCE_KINDS) {
          const read = parseLaneSessionEvent(validEvent({
            kind,
            redaction,
            source: { attemptId: 'a1', kind: sourceKind },
            ...(kind === 'message' ? { text: 'ok' } : {}),
          }), isProxy);
          expect(read.ok).toBe(true);
        }
      }
    }
  });

  it('accepts text of exactly 65_536 characters', () => {
    const read = parseLaneSessionEvent(validEvent({ text: 'a'.repeat(65_536) }), isProxy);
    expect(read.ok).toBe(true);
  });

  it('refuses text of 65_537 characters', () => {
    const read = parseLaneSessionEvent(validEvent({ text: 'a'.repeat(65_537) }), isProxy);
    expect(read).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses null as malformed', () => {
    expect(parseLaneSessionEvent(null, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses undefined as malformed', () => {
    expect(parseLaneSessionEvent(undefined, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it.each([42, 'event', true, [], Symbol('x'), () => {}])(
    'refuses the wrong primitive/non-iterable %j as malformed',
    (value) => {
      expect(parseLaneSessionEvent(value, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    },
  );

  it('refuses a sparse array (array hole) as malformed', () => {
    const sparse: unknown[] = new Array(2);
    sparse[1] = validEvent();
    expect(parseLaneSessionEvent(sparse, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an event whose value is an accessor and never runs the getter', () => {
    let getterRuns = 0;
    const input: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(validEvent())) {
      Object.defineProperty(input, key, { value, enumerable: true, writable: true, configurable: true });
    }
    Object.defineProperty(input, 'seq', {
      enumerable: true,
      configurable: true,
      get() {
        getterRuns += 1;
        return 0;
      },
    });
    expect(parseLaneSessionEvent(input, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(getterRuns).toBe(0);
  });

  it('refuses a Proxy as malformed', () => {
    expect(parseLaneSessionEvent(new Proxy(validEvent(), {}), isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an array-like plain object { 0: ..., length: 1 } as malformed', () => {
    const arrayLike: Record<string, unknown> = { 0: validEvent(), length: 1 };
    expect(parseLaneSessionEvent(arrayLike, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an array with an enormous length before enumerating it', () => {
    const enormous: unknown[] = [];
    Object.defineProperty(enormous, 'length', { value: 2 ** 32 - 1 });
    expect(parseLaneSessionEvent(enormous, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a non-function isProxy as malformed (detector-threw)', () => {
    const read = parseLaneSessionEvent(validEvent(), 42 as never);
    expect(read).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an isProxy that throws as malformed (detector-threw)', () => {
    const read = parseLaneSessionEvent(validEvent(), () => {
      throw new Error('boom');
    });
    expect(read).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a top-level reserved key as malformed', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const input = validEvent();
      Object.defineProperty(input, key, { value: 'x', enumerable: true });
      expect(parseLaneSessionEvent(input, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a nested reserved key in source and summary as malformed', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const source: Record<string, unknown> = { attemptId: 'a', kind: 'runner' };
      Object.defineProperty(source, key, { value: 'x', enumerable: true });
      expect(parseLaneSessionEvent(validEvent({ source }), isProxy))
        .toEqual({ ok: false, reason: 'malformed' });

      const summary: Record<string, unknown> = {};
      Object.defineProperty(summary, key, { value: 'x', enumerable: true });
      expect(parseLaneSessionEvent(validEvent({ summary }), isProxy))
        .toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a missing required key and an extra key as malformed', () => {
    const missing = validEvent();
    delete (missing as Record<string, unknown>).summary;
    expect(parseLaneSessionEvent(missing, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(parseLaneSessionEvent(validEvent({ extra: 1 }), isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an explicit schemaVersion other than 1 as unknown-schema-version', () => {
    expect(parseLaneSessionEvent(validEvent({ schemaVersion: 2 }), isProxy))
      .toEqual({ ok: false, reason: 'unknown-schema-version' });
    expect(parseLaneSessionEvent(validEvent({ schemaVersion: 0 }), isProxy))
      .toEqual({ ok: false, reason: 'unknown-schema-version' });
  });

  it('refuses a malformed schemaVersion as malformed', () => {
    // An accessor schemaVersion is refused by the schema reader.
    const input: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(validEvent())) {
      Object.defineProperty(input, key, { value, enumerable: true, writable: true, configurable: true });
    }
    Object.defineProperty(input, 'schemaVersion', {
      get() {
        throw new Error('never run');
      },
      enumerable: true,
      configurable: true,
    });
    expect(parseLaneSessionEvent(input, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an unknown source kind as invalid-source', () => {
    expect(parseLaneSessionEvent(validEvent({ source: { attemptId: 'a', kind: 'other' } }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('refuses an attemptId longer than 128 characters as invalid-source', () => {
    expect(parseLaneSessionEvent(validEvent({ source: { attemptId: 'a'.repeat(129), kind: 'runner' } }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('refuses an attemptId containing a colon, whitespace or a control character as invalid-source', () => {
    for (const attemptId of ['a:b', 'a b', 'a\tb', 'a\nb', 'a\u0000b']) {
      expect(parseLaneSessionEvent(validEvent({ source: { attemptId, kind: 'runner' } }), isProxy))
        .toEqual({ ok: false, reason: 'invalid-source' });
    }
  });

  it('refuses an attemptId with a secret shape as invalid-source', () => {
    expect(parseLaneSessionEvent(validEvent({ source: { attemptId: SECRET_TOKEN, kind: 'runner' } }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('refuses NaN as malformed (the snapshot kernel refuses non-finite numbers)', () => {
    expect(parseLaneSessionEvent(validEvent({ seq: Number.NaN }), isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', null])(
    'refuses seq %j as invalid-seq',
    (seq) => {
      expect(parseLaneSessionEvent(validEvent({ seq }), isProxy)).toEqual({ ok: false, reason: 'invalid-seq' });
    },
  );

  it('refuses a non-canonical at as invalid-timestamp', () => {
    for (const at of ['2026-11-29', '2026-13-01T00:00:00.000Z', '2026-11-29T00:00:00Z', 42, null]) {
      expect(parseLaneSessionEvent(validEvent({ at }), isProxy))
        .toEqual({ ok: false, reason: 'invalid-timestamp' });
    }
  });

  it('refuses an unknown kind as invalid-kind', () => {
    expect(parseLaneSessionEvent(validEvent({ kind: 'note' }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-kind' });
  });

  it('refuses an unknown redaction as invalid-redaction', () => {
    expect(parseLaneSessionEvent(validEvent({ redaction: 'partial' }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-redaction' });
  });

  it('refuses a gap event whose redaction is not none as invalid-redaction', () => {
    expect(parseLaneSessionEvent(validEvent({
      kind: 'gap',
      redaction: 'redacted',
      summary: { missing: 1 },
      seq: 1,
    }), isProxy)).toEqual({ ok: false, reason: 'invalid-redaction' });
  });

  it('refuses summary fields that violate their bounds as invalid-summary', () => {
    const cases: Array<Record<string, unknown>> = [
      { tool: 't'.repeat(513) },
      { path: 'p\u0000' },
      { model: SECRET_TOKEN },
      { bytes: -1 },
      { elapsedMs: -0.5 },
      { exit: 1.5 },
      { missing: 0 },
      { missing: -1 },
      { missing: 1.5 },
    ];
    for (const summary of cases) {
      expect(parseLaneSessionEvent(validEvent({ summary }), isProxy))
        .toEqual({ ok: false, reason: 'invalid-summary' });
    }
  });

  it('refuses an infinite summary number as malformed (the snapshot kernel refuses non-finite numbers)', () => {
    expect(parseLaneSessionEvent(validEvent({ summary: { bytes: Number.POSITIVE_INFINITY } }), isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a gap event without summary.missing as invalid-summary', () => {
    expect(parseLaneSessionEvent(validEvent({ kind: 'gap', seq: 1, summary: {} }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-summary' });
  });

  it('refuses summary.missing on a non-gap event', () => {
    expect(parseLaneSessionEvent(validEvent({ summary: { missing: 1 } }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-summary' });
  });

  it('refuses a non-string text and a text with NUL or a secret shape as invalid-text', () => {
    expect(parseLaneSessionEvent(validEvent({ text: 42 }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-text' });
    expect(parseLaneSessionEvent(validEvent({ text: 'a\u0000b' }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-text' });
    expect(parseLaneSessionEvent(validEvent({ text: SECRET_TOKEN }), isProxy))
      .toEqual({ ok: false, reason: 'invalid-text' });
  });

  it('refuses text on a gap event as invalid-text', () => {
    expect(parseLaneSessionEvent(validEvent({
      kind: 'gap',
      seq: 1,
      summary: { missing: 1 },
      text: 'x',
    }), isProxy)).toEqual({ ok: false, reason: 'invalid-text' });
  });

  it('accepts the summary bounds at their limits', () => {
    const read = parseLaneSessionEvent(validEvent({
      summary: {
        tool: 't'.repeat(512),
        path: '/a/b',
        bytes: 0,
        exit: -1,
        elapsedMs: 0,
        model: 'm',
      },
    }), isProxy);
    expect(read.ok).toBe(true);
  });
});

describe('createLaneSessionGapEvent', () => {
  const gapInput = {
    source: { attemptId: 'attempt-1', kind: 'runner' },
    afterSeq: 4,
    missing: 3,
    at: '2026-11-29T00:00:00.000Z',
  };

  it('builds a gap event whose seq is the last missing seq and whose summary.missing covers afterSeq+1..seq', () => {
    const read = createLaneSessionGapEvent(gapInput, isProxy);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.event.seq).toBe(7);
      expect(read.event.summary).toEqual({ missing: 3 });
      expect(read.event.kind).toBe('gap');
      expect(read.event.redaction).toBe('none');
      expect(Object.hasOwn(read.event, 'text')).toBe(false);
    }
  });

  it('produces an event the stream validator accepts right after the afterSeq event', () => {
    const gap = createLaneSessionGapEvent(gapInput, isProxy);
    expect(gap.ok).toBe(true);
    const previous = parseLaneSessionEvent(validEvent({ seq: 4 }), isProxy);
    expect(previous.ok).toBe(true);
    if (gap.ok && previous.ok) {
      const stream = validateLaneSessionEventStream([previous.event, gap.event], isProxy);
      expect(stream.ok).toBe(true);
    }
  });

  it('refuses a malformed input key set as malformed', () => {
    expect(createLaneSessionGapEvent({ ...gapInput, extra: 1 }, isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
    const missing = { source: gapInput.source, afterSeq: 4, missing: 3 };
    expect(createLaneSessionGapEvent(missing, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses afterSeq below 0 or non-safe as invalid-seq', () => {
    for (const afterSeq of [-1, 1.5, '4', null]) {
      expect(createLaneSessionGapEvent({ ...gapInput, afterSeq }, isProxy))
        .toEqual({ ok: false, reason: 'invalid-seq' });
    }
  });

  it('refuses missing below 1 or non-safe as invalid-seq', () => {
    for (const missing of [0, -1, 1.5, '3', null]) {
      expect(createLaneSessionGapEvent({ ...gapInput, missing }, isProxy))
        .toEqual({ ok: false, reason: 'invalid-seq' });
    }
  });

  it('refuses a hostile input (Proxy, null) as malformed', () => {
    expect(createLaneSessionGapEvent(new Proxy(gapInput, {}), isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
    expect(createLaneSessionGapEvent(null, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('validateLaneSessionEventStream', () => {
  function eventAt(seq: number, overrides: Record<string, unknown> = {}): LaneSessionEvent {
    const read = parseLaneSessionEvent(validEvent({ seq, ...overrides }), isProxy);
    if (!read.ok) {
      throw new Error(`fixture refused: ${read.reason}`);
    }
    return read.event;
  }

  function gapAt(afterSeq: number, missing: number): LaneSessionEvent {
    const read = createLaneSessionGapEvent({
      source: { attemptId: 'attempt-1', kind: 'runner' },
      afterSeq,
      missing,
      at: '2026-11-29T00:00:00.000Z',
    }, isProxy);
    if (!read.ok) {
      throw new Error(`fixture refused: ${read.reason}`);
    }
    return read.event;
  }

  it('accepts a stream with contiguous seqs', () => {
    const stream = validateLaneSessionEventStream(
      [eventAt(0), eventAt(1), eventAt(2)],
      isProxy,
    );
    expect(stream.ok).toBe(true);
  });

  it('accepts a gap event as the first event of a stream', () => {
    const stream = validateLaneSessionEventStream([gapAt(0, 2)], isProxy);
    expect(stream.ok).toBe(true);
  });

  it('gap event covers the range after the previous seq through its own seq', () => {
    // previous seq 4, gap missing 3 covers 5..7 with seq 7.
    const stream = validateLaneSessionEventStream([eventAt(4), gapAt(4, 3), eventAt(8)], isProxy);
    expect(stream.ok).toBe(true);
  });

  it('refuses a gap whose missing count does not match the previous seq', () => {
    expect(validateLaneSessionEventStream([eventAt(4), gapAt(5, 2), eventAt(8)], isProxy))
      .toEqual({ ok: false, reason: 'unreported-gap' });
  });

  it('refuses a non-gap event with a skipped seq as unreported-gap', () => {
    expect(validateLaneSessionEventStream([eventAt(0), eventAt(2)], isProxy))
      .toEqual({ ok: false, reason: 'unreported-gap' });
  });

  it('refuses a non-gap event with a non-increasing seq as non-monotonic-seq', () => {
    expect(validateLaneSessionEventStream([eventAt(1), eventAt(1)], isProxy))
      .toEqual({ ok: false, reason: 'non-monotonic-seq' });
    expect(validateLaneSessionEventStream([eventAt(2), eventAt(1)], isProxy))
      .toEqual({ ok: false, reason: 'non-monotonic-seq' });
  });

  it('refuses a stream mixing sources as source-mismatch without an expectedSource', () => {
    const other = eventAt(1, { source: { attemptId: 'other', kind: 'conductor' } });
    expect(validateLaneSessionEventStream([eventAt(0), other], isProxy))
      .toEqual({ ok: false, reason: 'source-mismatch' });
  });

  it('refuses a stream that differs from the expectedSource as source-mismatch', () => {
    expect(validateLaneSessionEventStream(
      [eventAt(0)],
      isProxy,
      { attemptId: 'other', kind: 'runner' },
    )).toEqual({ ok: false, reason: 'source-mismatch' });
  });

  it('accepts a stream that matches the expectedSource', () => {
    expect(validateLaneSessionEventStream(
      [eventAt(0)],
      isProxy,
      { attemptId: 'attempt-1', kind: 'runner' },
    ).ok).toBe(true);
  });

  it('refuses a non-array events argument (including an array-like plain object) as malformed', () => {
    expect(validateLaneSessionEventStream({}, isProxy)).toEqual({ ok: false, reason: 'malformed' });
    expect(validateLaneSessionEventStream({ 0: validEvent(), length: 1 }, isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
    expect(validateLaneSessionEventStream(null, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a stream with an enormous array length as malformed', () => {
    const enormous: unknown[] = [];
    Object.defineProperty(enormous, 'length', { value: 4097 });
    expect(validateLaneSessionEventStream(enormous, isProxy)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('accepts a stream of 4096 full events', () => {
    const events: LaneSessionEvent[] = [];
    for (let seq = 0; seq < 4096; seq += 1) {
      events.push(eventAt(seq, { kind: seq % 2 === 0 ? 'status' : 'message', text: 'x' }));
    }
    const stream = validateLaneSessionEventStream(events, isProxy);
    expect(stream.ok).toBe(true);
    if (stream.ok) {
      expect(stream.events).toHaveLength(4096);
    }
  });

  it('refuses the first invalid element with its own reason', () => {
    expect(validateLaneSessionEventStream([validEvent({ kind: 'note' })], isProxy))
      .toEqual({ ok: false, reason: 'invalid-kind' });
    expect(validateLaneSessionEventStream([validEvent({ schemaVersion: 2 })], isProxy))
      .toEqual({ ok: false, reason: 'unknown-schema-version' });
  });

  it('refuses a stream element that is a Proxy or an accessor as malformed', () => {
    expect(validateLaneSessionEventStream([new Proxy(validEvent(), {})], isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
    const accessor: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(validEvent())) {
      Object.defineProperty(accessor, key, { value, enumerable: true, writable: true, configurable: true });
    }
    Object.defineProperty(accessor, 'seq', {
      get() {
        throw new Error('never run');
      },
      enumerable: true,
      configurable: true,
    });
    expect(validateLaneSessionEventStream([accessor], isProxy))
      .toEqual({ ok: false, reason: 'malformed' });
  });

  it('pins the snapshot limits', () => {
    expect(LANE_SESSION_EVENT_LIMITS).toEqual({
      maxDepth: 4,
      maxKeys: 16,
      maxArrayLength: 0,
      maxNodes: 64,
      maxStringLength: 65_536,
    });
    expect(LANE_SESSION_STREAM_LIMITS).toEqual({
      maxDepth: 5,
      maxKeys: 16,
      maxArrayLength: 4096,
      maxNodes: 262_144,
      maxStringLength: 65_536,
    });
  });
});

describe('lane session cursors', () => {
  it('round-trips format then parse for both source kinds', () => {
    for (const kind of LANE_SESSION_SOURCE_KINDS) {
      for (const seq of [0, 1, 4095, Number.MAX_SAFE_INTEGER]) {
        const formatted = formatLaneSessionCursor({ kind }, seq, isProxy);
        expect(formatted.ok).toBe(true);
        if (formatted.ok) {
          const parsed = parseLaneSessionCursor(formatted.cursor);
          expect(parsed).toEqual({ ok: true, kind, seq });
        }
      }
    }
  });

  it('formats cursor text as kind:seq', () => {
    expect(formatLaneSessionCursor({ kind: 'runner' }, 12, isProxy)).toEqual({ ok: true, cursor: 'runner:12' });
  });

  it('refuses formatting an unknown source kind as invalid-source', () => {
    expect(formatLaneSessionCursor({ kind: 'other' }, 1, isProxy)).toEqual({ ok: false, reason: 'invalid-source' });
    expect(formatLaneSessionCursor(null, 1, isProxy)).toEqual({ ok: false, reason: 'invalid-source' });
    expect(formatLaneSessionCursor('runner', 1, isProxy)).toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('reads the format source kind through its descriptor and never runs a getter', () => {
    let getterRuns = 0;
    const source = {
      get kind(): string {
        getterRuns += 1;
        return 'runner';
      },
    };
    expect(formatLaneSessionCursor(source, 1, isProxy)).toEqual({ ok: false, reason: 'invalid-source' });
    expect(getterRuns).toBe(0);
  });

  it('returns a typed refusal when the format source is a revoked Proxy', () => {
    const { proxy, revoke } = Proxy.revocable({ kind: 'runner' }, {});
    revoke();
    expect(() => formatLaneSessionCursor(proxy, 1, isProxy)).not.toThrow();
    expect(formatLaneSessionCursor(proxy, 1, isProxy)).toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('refuses a Proxy whose descriptor trap forges a valid enumerable kind, and never runs the trap', () => {
    let trapRuns = 0;
    const forgingProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor(target, key) {
          trapRuns += 1;
          if (key === 'kind') {
            return { value: 'runner', writable: true, enumerable: true, configurable: true };
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(formatLaneSessionCursor(forgingProxy, 1, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-source',
    });
    expect(trapRuns).toBe(0);
  });

  it('refuses a non-function format detector as invalid-source', () => {
    expect(formatLaneSessionCursor({ kind: 'runner' }, 1, undefined as unknown as IsProxy)).toEqual({
      ok: false,
      reason: 'invalid-source',
    });
  });

  it('refuses formatting a non-safe or negative seq as invalid-seq', () => {
    for (const seq of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(formatLaneSessionCursor({ kind: 'runner' }, seq, isProxy)).toEqual({ ok: false, reason: 'invalid-seq' });
    }
  });

  it('refuses a non-string, empty or over-long cursor as malformed', () => {
    for (const cursor of [42, null, '', 'r'.repeat(MAX_LANE_SESSION_CURSOR_LENGTH + 1)]) {
      expect(parseLaneSessionCursor(cursor)).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses a cursor with more than one colon as malformed', () => {
    expect(parseLaneSessionCursor('runner:1:2')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses an unknown or empty cursor kind as invalid-source', () => {
    expect(parseLaneSessionCursor('other:1')).toEqual({ ok: false, reason: 'invalid-source' });
    expect(parseLaneSessionCursor(':1')).toEqual({ ok: false, reason: 'invalid-source' });
  });

  it('refuses a cursor seq that is not canonical decimal or unsafe as invalid-seq', () => {
    for (const cursor of ['runner:', 'runner:-1', 'runner:01', 'runner:1.5', 'runner:abc', 'runner:99999999999999999999']) {
      expect(parseLaneSessionCursor(cursor)).toEqual({ ok: false, reason: 'invalid-seq' });
    }
  });
});
