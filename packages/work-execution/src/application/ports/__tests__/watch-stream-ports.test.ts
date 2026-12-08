import { types } from 'node:util';
import { describe, expect, it } from 'vitest';
import { WATCH_BUFFER_LIMITS } from '../../../domain/watch-stream.js';
import {
  parseLaneStreamTailRequest,
  sanitizeWatchLines,
  type LaneStreamTailPort,
  type LaneStreamTailResult,
} from '../out/LaneStreamTailPort.out-port.js';
import {
  parseWatchLaneRunRequest,
  type WatchLaneRunPort,
  type WatchLaneRunResult,
} from '../in/WatchLaneRunPort.in-port.js';
import * as inBarrel from '../in/index.js';
import * as outBarrel from '../out/index.js';

const isProxy = types.isProxy;
const RUN_ID = 'run-01M99REXMDAZHQZGS7WVPMDCDS';
const SECRET_CANARY = `ghp_${'a'.repeat(24)}`;

const parsers = [
  ['parseLaneStreamTailRequest', parseLaneStreamTailRequest],
  ['parseWatchLaneRunRequest', parseWatchLaneRunRequest],
] as const;

function ownKeyObject(key: string, value: unknown): unknown {
  const target: Record<string, unknown> = { runId: RUN_ID };
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return target;
}

describe('watch-stream port barrels', () => {
  it('re-exports the new parsers from the port barrels', () => {
    expect(inBarrel.parseWatchLaneRunRequest).toBe(parseWatchLaneRunRequest);
    expect(outBarrel.parseLaneStreamTailRequest).toBe(parseLaneStreamTailRequest);
    expect(outBarrel.sanitizeWatchLines).toBe(sanitizeWatchLines);
  });
});

describe.each(parsers)('%s', (_name, parse) => {
  it('refuses non-function or throwing isProxy detector with invalid-detector', () => {
    const request = { runId: RUN_ID };
    for (const detector of [
      undefined,
      null,
      'detector',
      {},
      () => {
        throw new Error('detector failure');
      },
    ]) {
      expect(parse(request, detector as never)).toEqual({ ok: false, reason: 'invalid-detector' });
    }
  });

  it('refuses null and undefined request with invalid-request', () => {
    expect(parse(null, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
    expect(parse(undefined, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses non-plain-object request with invalid-request', () => {
    class Custom {
      runId = RUN_ID;
    }
    for (const raw of [
      'text',
      42,
      true,
      [],
      [RUN_ID],
      new Custom(),
      new Map(),
      new Date(0),
      () => ({ runId: RUN_ID }),
      Object.create({ runId: RUN_ID }) as unknown,
    ]) {
      expect(parse(raw, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
    }
  });

  it('refuses Proxy and revoked Proxy request with invalid-request', () => {
    expect(parse(new Proxy({ runId: RUN_ID }, {}), isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    const revocable = Proxy.revocable({ runId: RUN_ID }, {});
    revocable.revoke();
    expect(parse(revocable.proxy, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses request with throwing getter with invalid-request', () => {
    const throwing = {
      get runId(): string {
        throw new Error('getter must never run');
      },
    };
    expect(parse(throwing, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
    const accessor = Object.defineProperty({ runId: RUN_ID }, 'cursor', {
      get: () => 1,
      enumerable: true,
    });
    expect(parse(accessor, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses extra keys, symbol keys, and prototype-polluting keys with invalid-request', () => {
    expect(parse({ runId: RUN_ID, extra: 1 }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(parse({ runId: RUN_ID, cursor: 1, extra: 1 }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    expect(parse({ runId: RUN_ID, [Symbol('hidden')]: 1 }, isProxy)).toEqual({
      ok: false,
      reason: 'invalid-request',
    });
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(parse(ownKeyObject(key, {}), isProxy)).toEqual({
        ok: false,
        reason: 'invalid-request',
      });
    }
    const hidden = Object.defineProperty({ runId: RUN_ID }, 'cursor', {
      value: 1,
      enumerable: false,
    });
    expect(parse(hidden, isProxy)).toEqual({ ok: false, reason: 'invalid-request' });
  });

  it('refuses missing, non-string, or malformed runId with invalid-run-id', () => {
    for (const raw of [
      {},
      { cursor: 1 },
      { runId: undefined },
      { runId: null },
      { runId: 7 },
      { runId: {} },
      { runId: '' },
      { runId: 'run-' },
      { runId: RUN_ID.toLowerCase() },
      { runId: `${RUN_ID}x` },
      { runId: ` ${RUN_ID}` },
      { runId: `${RUN_ID}\n` },
      { runId: 'run-81M99REXMDAZHQZGS7WVPMDCDS' },
      { runId: '../etc/passwd' },
      { runId: 'x'.repeat(1000) },
    ]) {
      expect(parse(raw, isProxy)).toEqual({ ok: false, reason: 'invalid-run-id' });
    }
  });

  it('refuses invalid cursor values including -0, NaN, and negative numbers with invalid-cursor', () => {
    for (const cursor of [
      '1',
      null,
      undefined,
      true,
      {},
      NaN,
      Infinity,
      -Infinity,
      -0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.MAX_VALUE,
    ]) {
      expect(parse({ runId: RUN_ID, cursor }, isProxy)).toEqual({
        ok: false,
        reason: 'invalid-cursor',
      });
    }
  });

  it('never echoes input values into a refusal', () => {
    const result = parse({ runId: SECRET_CANARY, cursor: 'also-secret' }, isProxy);
    expect(JSON.stringify(result)).not.toContain(SECRET_CANARY);
    expect(JSON.stringify(result)).not.toContain('also-secret');
  });

  it('accepts valid request with runId and optional cursor 0 or positive safe integer', () => {
    expect(parse({ runId: RUN_ID }, isProxy)).toEqual({ ok: true, request: { runId: RUN_ID } });
    expect(parse({ runId: RUN_ID, cursor: 0 }, isProxy)).toEqual({
      ok: true,
      request: { runId: RUN_ID, cursor: 0 },
    });
    expect(parse({ runId: RUN_ID, cursor: 41 }, isProxy)).toEqual({
      ok: true,
      request: { runId: RUN_ID, cursor: 41 },
    });
    expect(parse({ cursor: Number.MAX_SAFE_INTEGER, runId: RUN_ID }, isProxy)).toEqual({
      ok: true,
      request: { runId: RUN_ID, cursor: Number.MAX_SAFE_INTEGER },
    });
    const nullPrototype = Object.assign(Object.create(null) as object, { runId: RUN_ID });
    expect(parse(nullPrototype, isProxy)).toEqual({ ok: true, request: { runId: RUN_ID } });
  });

  it('returns a frozen request that is detached from the input', () => {
    const raw = { runId: RUN_ID, cursor: 3 };
    const result = parse(raw, isProxy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.isFrozen(result.request)).toBe(true);
      expect(result.request).not.toBe(raw);
    }
  });
});

describe('sanitizeWatchLines', () => {
  it('sanitizeWatchLines refuses invalid or throwing detector with invalid-detector', () => {
    for (const detector of [
      undefined,
      null,
      'detector',
      () => {
        throw new Error('detector failure');
      },
    ]) {
      expect(sanitizeWatchLines(['line'], detector as never)).toEqual({
        ok: false,
        reason: 'invalid-detector',
      });
    }
  });

  it('sanitizeWatchLines refuses null, non-array, sparse, proxy, getter, and oversized batches with invalid-lines', () => {
    const sparse = ['a', 'b'];
    delete sparse[0];
    const holey = new Array<string>(3);
    const revocable = Proxy.revocable(['a'], {});
    revocable.revoke();
    const getter = ['a'];
    Object.defineProperty(getter, 0, {
      get: () => {
        throw new Error('getter must never run');
      },
      enumerable: true,
    });
    const polluted = ['a'] as string[] & Record<string, unknown>;
    Object.defineProperty(polluted, '__proto__', { value: 'x', enumerable: true });
    const invalid: unknown[] = [
      null,
      undefined,
      'line',
      42,
      { 0: 'a', length: 1 },
      { length: 1_000_000_000 },
      Object.create(null),
      sparse,
      holey,
      new Proxy(['a'], {}),
      revocable.proxy,
      getter,
      polluted,
      new Array<string>(WATCH_BUFFER_LIMITS.maxLines + 1).fill('x'),
      new Array<string>(1_000_000_000),
    ];
    for (const lines of invalid) {
      expect(sanitizeWatchLines(lines, isProxy)).toEqual({ ok: false, reason: 'invalid-lines' });
    }
  });

  it('sanitizeWatchLines refuses non-string element with non-string-line', () => {
    for (const lines of [[1], ['a', null], ['a', undefined, 'b'], [{}], [['nested']], [true]]) {
      expect(sanitizeWatchLines(lines, isProxy)).toEqual({
        ok: false,
        reason: 'non-string-line',
      });
    }
  });

  it('sanitizeWatchLines redacts secret-shaped tokens and preserves safe lines with accurate redactedCount', () => {
    const result = sanitizeWatchLines(
      ['plain output', `token=${SECRET_CANARY} end`, '', 'another safe line', `${SECRET_CANARY}`],
      isProxy,
    );
    expect(result).toEqual({
      ok: true,
      lines: [
        'plain output',
        'token=[REDACTED:github-token] end',
        '',
        'another safe line',
        '[REDACTED:github-token]',
      ],
      redactedCount: 2,
    });
    expect(JSON.stringify(result)).not.toContain(SECRET_CANARY);
    expect(sanitizeWatchLines([], isProxy)).toEqual({ ok: true, lines: [], redactedCount: 0 });
    const full = new Array<string>(WATCH_BUFFER_LIMITS.maxLines).fill('x');
    const accepted = sanitizeWatchLines(full, isProxy);
    expect(accepted.ok && accepted.lines.length).toBe(WATCH_BUFFER_LIMITS.maxLines);
  });
});

describe('port result contracts', () => {
  it('port result unions distinguish ok from not-found, cursor-expired, unavailable, refused, and budget-exhausted', async () => {
    const tailResults: readonly LaneStreamTailResult[] = [
      { outcome: 'ok', lines: ['a'], nextCursor: 1, eof: false },
      { outcome: 'not-found' },
      { outcome: 'cursor-expired', earliestCursor: 10 },
      { outcome: 'unavailable', reason: 'unreadable' },
      { outcome: 'unavailable', reason: 'transport-error' },
      { outcome: 'unavailable', reason: 'timeout' },
    ];
    const watchResults: readonly WatchLaneRunResult[] = [
      {
        outcome: 'ok',
        exitCode: 0,
        lines: ['a'],
        nextCursor: 1,
        eof: true,
        redactedCount: 0,
      },
      { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-request' },
      { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-run-id' },
      { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-cursor' },
      { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-detector' },
      { outcome: 'not-found', exitCode: 1 },
      { outcome: 'cursor-expired', exitCode: 1, earliestCursor: 10 },
      { outcome: 'unavailable', exitCode: 1, reason: 'unreadable' },
      { outcome: 'unavailable', exitCode: 1, reason: 'transport-error' },
      { outcome: 'unavailable', exitCode: 1, reason: 'timeout' },
      { outcome: 'budget-exhausted', exitCode: 1 },
    ];

    let index = 0;
    const tailPort: LaneStreamTailPort = {
      tailLaneStream: () => Promise.resolve(tailResults[index++]!),
    };
    const watchPort: WatchLaneRunPort = {
      watchLaneRun: () => Promise.resolve(watchResults[index++]!),
    };

    index = 0;
    const tailOutcomes: string[] = [];
    for (let i = 0; i < tailResults.length; i += 1) {
      tailOutcomes.push((await tailPort.tailLaneStream({ runId: RUN_ID })).outcome);
    }
    expect(tailOutcomes).toEqual([
      'ok',
      'not-found',
      'cursor-expired',
      'unavailable',
      'unavailable',
      'unavailable',
    ]);

    index = 0;
    const exitCodes = new Map<string, Set<number>>();
    for (let i = 0; i < watchResults.length; i += 1) {
      const result = await watchPort.watchLaneRun({ runId: RUN_ID });
      const codes = exitCodes.get(result.outcome) ?? new Set<number>();
      codes.add(result.exitCode);
      exitCodes.set(result.outcome, codes);
    }
    expect(Object.fromEntries([...exitCodes].map(([k, v]) => [k, [...v]]))).toEqual({
      ok: [0],
      refused: [1],
      'not-found': [1],
      'cursor-expired': [1],
      unavailable: [1],
      'budget-exhausted': [1],
    });
  });
});
