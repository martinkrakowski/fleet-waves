import { describe, expect, it } from 'vitest';

import { LANE_DIFF_SECRET_PATTERNS, namedSecretPatterns } from '@fleet/shared';

import type { LaneSessionEvent } from '../../domain/value-objects/LaneSessionEvent.vo.js';

import {
  mapAgyRunFiles,
  type AgyRunEventFiles,
  type MapAgyRunFilesInput,
  type MapAgyRunFilesResult,
} from './AgyRunEventMapper.helper.js';

const AT = '2026-12-22T10:00:00.000Z';
const MAX_OUT_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_ERR_CHARS = 65_536;

function input(
  overrides: Partial<Omit<MapAgyRunFilesInput, 'files'>> = {},
  files: Partial<AgyRunEventFiles> = {},
): MapAgyRunFilesInput {
  return {
    attemptId: 'attempt-1',
    files: { lock: null, out: null, err: null, last: null, ...files },
    contentPolicy: 'summaries',
    observedAtIso: AT,
    ...overrides,
  };
}

/** The same input with `contentPolicy` omitted, exercising the default policy. */
function withoutPolicy(value: MapAgyRunFilesInput): MapAgyRunFilesInput {
  return { attemptId: value.attemptId, files: value.files, observedAtIso: value.observedAtIso };
}

function lockText(model = 'model-a'): string {
  return ['1234', 'Tue Dec 22 00:00:00 2026', model, 'full', 'abcdef'].join('\n') + '\n';
}

function lastLine(
  end = '2026-12-22T10:00:05Z',
  exit = 0,
  secs = 5,
): string {
  return `end=${end} exit=${exit} secs=${secs} tokens=42 denied=1 model=model-a mode=full before=0123456789abcdef0123456789abcdef01234567\n`;
}

function eventsOf(result: MapAgyRunFilesResult): readonly LaneSessionEvent[] {
  if (result.outcome !== 'mapped') {
    throw new Error(`expected mapped, got ${result.outcome}: ${result.reason}`);
  }
  return result.events;
}

function expectRefusal(result: MapAgyRunFilesResult, reason: string): void {
  expect(result).toEqual({ outcome: 'unavailable', reason });
}

function kinds(events: readonly LaneSessionEvent[]): string[] {
  return events.map((event) => event.kind);
}

/** A string of exactly `bytes` UTF-8 bytes using multibyte characters. */
function multibyteAtBytes(bytes: number): string {
  return '€'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
}

const TEXT_ROWS: readonly { readonly field: 'err' | 'response'; readonly kind: 'error' | 'message' }[] = [
  { field: 'err', kind: 'error' },
  { field: 'response', kind: 'message' },
];

function fullFilesFor(field: 'err' | 'response', text: string): Partial<AgyRunEventFiles> {
  return field === 'err'
    ? { err: text }
    : { out: JSON.stringify({ response: text }) };
}

function textEvent(
  result: MapAgyRunFilesResult,
  kind: 'error' | 'message',
): LaneSessionEvent | undefined {
  return eventsOf(result).find((event) => event.kind === kind);
}

function matchesAnySecretShape(text: string): boolean {
  return [...LANE_DIFF_SECRET_PATTERNS, ...namedSecretPatterns()]
    .some((pattern) => pattern.regex.test(text));
}

describe('mapAgyRunFiles', () => {
  it('maps a running lane to a status without an error', () => {
    const events = eventsOf(mapAgyRunFiles(input({}, { lock: lockText(), out: '', err: '' })));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      seq: 1,
      at: AT,
      kind: 'status',
      redaction: 'none',
      summary: { model: 'model-a' },
    });
    expect(events[0]?.text).toBeUndefined();
  });

  it('maps the completion status with exit, elapsed time and end timestamp', () => {
    const events = eventsOf(mapAgyRunFiles(input({}, { last: lastLine('2026-12-22T10:00:05Z', 3, 7) })));
    expect(kinds(events)).toEqual(['status', 'status']);
    expect(events[1]).toMatchObject({
      seq: 2,
      at: '2026-12-22T10:00:05.000Z',
      kind: 'status',
      redaction: 'none',
      summary: { exit: 3, elapsedMs: 7000 },
    });
  });

  it('ignores the last line while lock is present', () => {
    const events = eventsOf(mapAgyRunFiles(input({}, { lock: lockText(), last: lastLine() })));
    expect(kinds(events)).toEqual(['status']);
    expect(events.some((event) => event.summary.exit !== undefined || event.summary.elapsedMs !== undefined)).toBe(false);
    // Without the lock the very same line is used, so the test cannot pass on a constant.
    const finished = eventsOf(mapAgyRunFiles(input({}, { last: lastLine() })));
    expect(finished[1]?.summary).toEqual({ exit: 0, elapsedMs: 5000 });
  });

  it('refuses an unknown content policy', () => {
    for (const contentPolicy of [null, 'raw', 42, ['summaries']]) {
      expectRefusal(mapAgyRunFiles({ ...input(), contentPolicy }), 'invalid-content-policy');
    }
    expect(kinds(eventsOf(mapAgyRunFiles(input())))).toEqual(['status']);
    expect(mapAgyRunFiles(input({ contentPolicy: 'summaries' })).outcome).toBe('mapped');
  });

  it('carries no text in any event', () => {
    const response = 'response body sample';
    const err = 'stderr sample text';
    const files: Partial<AgyRunEventFiles> = {
      lock: lockText(),
      out: JSON.stringify({ response, denied_actions: [{ action: 'read_file' }] }),
      err,
    };
    for (const candidate of [withoutPolicy(input({}, files)), input({ contentPolicy: 'summaries' }, files)]) {
      const result = mapAgyRunFiles(candidate);
      const events = eventsOf(result);
      expect(kinds(events)).toEqual(['status', 'error', 'tool-call', 'message']);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(response);
      expect(serialized).not.toContain(err);
      expect(events.every((event) => event.text === undefined)).toBe(true);
      expect(events.every((event) => event.redaction === 'none')).toBe(true);
    }
  });

  it('does not report an earlier run as complete when the final line is malformed', () => {
    const malformedEnds = [
      'end=not-a-date exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-02-30T00:00:00Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05.000Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'garbage',
    ];
    for (const finalLine of malformedEnds) {
      const events = eventsOf(mapAgyRunFiles(input({}, { last: [lastLine(), finalLine].join('\n') })));
      expect(kinds(events)).toEqual(['status', 'gap']);
      expect(events[1]?.summary.missing).toBe(1);
      expect(events.some((event) => event.kind === 'status' && event.summary.exit !== undefined)).toBe(false);
    }
  });

  it('does not report completion for last-line fields the producer cannot write', () => {
    const malformedLines = [
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=evil before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=bad',
      'end=2026-12-22T10:00:05Z exit=-1 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=256 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
    ];
    for (const finalLine of malformedLines) {
      const events = eventsOf(mapAgyRunFiles(input({}, { last: [lastLine(), finalLine].join('\n') })));
      expect(kinds(events)).toEqual(['status', 'gap']);
      expect(events.some((event) => event.kind === 'status' && event.summary.exit !== undefined)).toBe(false);
    }
  });

  it('keeps the error and completion events when out is not JSON', () => {
    const outTexts = ['something went wrong', '{"conversation_id":"c1","response":"cut'];
    for (const out of outTexts) {
      const events = eventsOf(mapAgyRunFiles(input({}, { out, err: 'stderr text', last: lastLine() })));
      expect(kinds(events)).toEqual(['status', 'error', 'gap', 'status']);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
      expect(events[2]?.summary.missing).toBe(1);
      expect(events[3]?.summary.exit).toBe(0);
    }
  });

  it('skips unfinished out text while lock is present', () => {
    for (const out of ['{not json', '[]', 'null']) {
      const events = eventsOf(mapAgyRunFiles(input({}, { lock: lockText(), out })));
      expect(kinds(events)).toEqual(['status']);
    }
    // The same text without a lock is not silently dropped: it becomes a gap.
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { out: '{not json' }))))).toEqual(['status', 'gap']);
  });

  it('refuses out text that is not the expected object', () => {
    const badOut = [
      '[]',
      'null',
      '42',
      '"text"',
      '{}',
      '{"denied_actions":[]}',
      '{"denied_actions":[{"action":"read_file"}]}',
      '{"response":"ok","denied_actions":{}}',
      '{"response":"ok","denied_actions":{"0":{"action":"read_file"},"length":1}}',
      '{"response":42}',
    ];
    for (const out of badOut) {
      expectRefusal(mapAgyRunFiles(input({}, { out })), 'invalid-out');
    }
    // An absent denied_actions is valid and means no tool calls.
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { out: '{"response":"done"}' })))))
      .toEqual(['status', 'message']);
  });

  it('withholds a secret-shaped tool or model name', () => {
    // Assembled at run time so no secret-shaped literal appears in this file.
    const toolName = ['ghp', `_${'a'.repeat(24)}`].join('');
    const model = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const out = JSON.stringify({
      response: 'done',
      denied_actions: [{ action: 'read_file' }, { action: toolName }],
    });
    const result = mapAgyRunFiles(input({}, { lock: lockText(model), out }));
    const events = eventsOf(result);
    const calls = events.filter((event) => event.kind === 'tool-call');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.summary.tool).toBe('read_file');
    expect(calls[0]?.redaction).toBe('none');
    expect(calls[1]?.summary.tool).toBe('[withheld: secret-shaped (github-token)]');
    expect(calls[1]?.redaction).toBe('redacted');
    expect(events[0]?.summary.model).toBe('[withheld: secret-shaped (aws-access-key)]');
    expect(events[0]?.redaction).toBe('redacted');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(toolName);
    expect(serialized).not.toContain(model);
  });

  it('refuses an oversized out, lock or last text', () => {
    const outAtLimit = JSON.stringify({ response: multibyteAtBytes(MAX_OUT_BYTES - Buffer.byteLength('{"response":""}')) });
    expect(Buffer.byteLength(outAtLimit, 'utf8')).toBe(MAX_OUT_BYTES);
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { out: outAtLimit }))))).toEqual(['status', 'message']);
    expectRefusal(mapAgyRunFiles(input({}, { out: `${outAtLimit}x` })), 'oversized-out');
    // Checked before parsing: malformed but oversized text is a size refusal.
    expectRefusal(mapAgyRunFiles(input({}, { out: multibyteAtBytes(MAX_OUT_BYTES + 1) })), 'oversized-out');

    const lockAtLimit = multibyteAtBytes(MAX_FILE_BYTES);
    expect(Buffer.byteLength(lockAtLimit, 'utf8')).toBe(MAX_FILE_BYTES);
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { lock: lockAtLimit }))))).toEqual(['status']);
    expectRefusal(mapAgyRunFiles(input({}, { lock: `${lockAtLimit}x` })), 'oversized-lock');

    const lastAtLimit = multibyteAtBytes(MAX_FILE_BYTES);
    expect(Buffer.byteLength(lastAtLimit, 'utf8')).toBe(MAX_FILE_BYTES);
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { last: lastAtLimit }))))).toEqual(['status', 'gap']);
    expectRefusal(mapAgyRunFiles(input({}, { last: `${lastAtLimit}x` })), 'oversized-last');
  });

  it('reports a gap for an oversized err text', () => {
    // Exactly at the bound: no gap.
    expect(kinds(eventsOf(mapAgyRunFiles(input({}, { err: 'A'.repeat(MAX_ERR_CHARS) })))))
      .toEqual(['status', 'error']);

    const events = eventsOf(mapAgyRunFiles(
      input({}, { err: `${'A'.repeat(1000)}${'B'.repeat(MAX_ERR_CHARS)}` }),
    ));
    expect(kinds(events)).toEqual(['status', 'gap', 'error']);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]?.summary.missing).toBe(1);
    expect(events[2]?.text).toBeUndefined();
  });

  it('refuses more events than one stream may hold', () => {
    const actions = (count: number): { action: string }[] =>
      Array.from({ length: count }, () => ({ action: 'read_file' }));
    const atLimit = JSON.stringify({ response: 'done', denied_actions: actions(4094) });
    expect(eventsOf(mapAgyRunFiles(input({}, { out: atLimit })))).toHaveLength(4096);
    const overLimit = JSON.stringify({ response: 'done', denied_actions: actions(4095) });
    expectRefusal(mapAgyRunFiles(input({}, { out: overLimit })), 'invalid-stream');
  });

  it('refuses a non-canonical observed timestamp', () => {
    for (const observedAtIso of ['2026-12-22T10:00:00Z', 'not-a-date', '', '2026-02-30T10:00:00.000Z']) {
      expectRefusal(mapAgyRunFiles(input({ observedAtIso })), 'invalid-timestamp');
    }
  });

  it('refuses a missing field, null, wrong type or extra key', () => {
    const valid = input();
    expectRefusal(mapAgyRunFiles(null), 'invalid-input');
    expectRefusal(mapAgyRunFiles(42), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, observedAtIso: undefined }), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, extra: 'x' }), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, attemptId: 1 }), 'invalid-attempt-id');
    expectRefusal(mapAgyRunFiles({ ...valid, files: { ...valid.files, extra: null } }), 'invalid-files');
    expectRefusal(mapAgyRunFiles({ ...valid, files: { ...valid.files, out: 5 } }), 'invalid-files');
    expectRefusal(
      mapAgyRunFiles({ ...valid, files: { lock: null, out: null, err: null } }),
      'invalid-files',
    );
  });

  it('refuses a reserved key in the input or at any depth of out', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const withTopLevelKey = JSON.parse(
        `{"attemptId":"attempt-1","files":{"lock":null,"out":null,"err":null,"last":null},"observedAtIso":"${AT}","${key}":{"polluted":true}}`,
      ) as unknown;
      expectRefusal(mapAgyRunFiles(withTopLevelKey), 'invalid-input');
      const outs = [
        `{"response":"ok","${key}":{"polluted":true}}`,
        `{"response":"ok","node":{"deep":[{"${key}":1}]}}`,
        `{"response":"ok","denied_actions":[{"action":"read_file","${key}":{"polluted":true}}]}`,
      ];
      for (const out of outs) {
        expectRefusal(mapAgyRunFiles(input({}, { out })), 'invalid-out');
      }
    }
  });

  it('refuses an array-like denied_actions and malformed entries', () => {
    expectRefusal(
      mapAgyRunFiles(input({}, { out: '{"response":"ok","denied_actions":{"0":{"action":"read_file"},"length":1}}' })),
      'invalid-out',
    );
    expectRefusal(
      mapAgyRunFiles(input({}, { out: '{"response":"ok","denied_actions":[{"action":42}]}' })),
      'invalid-out',
    );
    expectRefusal(
      mapAgyRunFiles(input({}, { out: '{"response":"ok","denied_actions":[{"tool":"read_file"}]}' })),
      'invalid-out',
    );
  });

  it('drops a denied action with a control character or over-long action name', () => {
    const out = JSON.stringify({
      response: 'done',
      denied_actions: [
        { action: 'read_file' },
        { action: `bad${String.fromCharCode(7)}action` },
        { action: 'a'.repeat(513) },
        { action: 'a'.repeat(512) },
      ],
    });
    const events = eventsOf(mapAgyRunFiles(input({}, { out })));
    expect(kinds(events)).toEqual(['status', 'tool-call', 'tool-call', 'message']);
    expect(events[1]?.summary.tool).toBe('read_file');
    expect(events[2]?.summary.tool).toBe('a'.repeat(512));
  });

  it('keeps contiguous seq with seq 1 a status when the lock disappears', () => {
    const out = JSON.stringify({ response: 'done', denied_actions: [{ action: 'read_file' }] });
    const running = eventsOf(mapAgyRunFiles(input({}, { lock: lockText(), out, err: 'line' })));
    const finished = eventsOf(mapAgyRunFiles(input({}, { out, err: 'line', last: lastLine() })));
    expect(running[0]?.kind).toBe('status');
    expect(finished[0]?.kind).toBe('status');
    expect(running.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(finished.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(finished.slice(1, 4).map((event) => event.kind))
      .toEqual(running.slice(1, 4).map((event) => event.kind));
    expect(finished[4]?.kind).toBe('status');
  });

  it('screens the whole text before cutting it', () => {
    // Assembled at run time so no secret-shaped literal appears in this file.
    const key = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const text = 'a'.repeat(100) + '\n' + key + '\n' + 'b'.repeat(65_525);
    expect(key).toHaveLength(20);
    expect(text.slice(-MAX_ERR_CHARS).startsWith(key.slice(-10))).toBe(true);
    for (const row of TEXT_ROWS) {
      const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, text)));
      expect(result.outcome).toBe('mapped');
      const event = textEvent(result, row.kind);
      expect(event?.redaction).toBe('redacted');
      expect(event?.text).toHaveLength(MAX_ERR_CHARS);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(key);
      expect(serialized).not.toContain(key.slice(-10));
    }
  });

  it('drops a text whose match spans a line feed, and keeps a port at the end of a line', () => {
    // Assembled at run time so no URL with embedded credentials appears in this file.
    const across = ['http://localhost:port-8090', 'yarn@4'].join(String.fromCharCode(10));
    const cutInside = 'a'.repeat(100) + across + 'b'.repeat(MAX_ERR_CHARS - 7);
    for (const row of TEXT_ROWS) {
      for (const text of [across, cutInside]) {
        const files = { ...fullFilesFor(row.field, text), last: lastLine() };
        const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, files));
        const events = eventsOf(result);
        const event = events.find((entry) => entry.kind === row.kind);
        expect(event?.text).toBeUndefined();
        expect(event?.redaction).toBe('redacted');
        expect(events[0]?.kind).toBe('status');
        expect(events[events.length - 1]).toMatchObject({ kind: 'status', summary: { exit: 0 } });
      }
      const port = ['http://localhost:8090', 'yarn@4'].join(String.fromCharCode(10));
      const kept = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, port)));
      expect(textEvent(kept, row.kind)?.text).toBe(port);
      // No single line of the sample matches on its own.
      for (const line of across.split('\n')) {
        const single = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, line)));
        expect(textEvent(single, row.kind)?.text).toBe(line);
      }
    }
  });

  it('drops a text that matches only after the cut', () => {
    const token = ['eyJ' + 'a'.repeat(20), 'a'.repeat(10), 'a'.repeat(MAX_ERR_CHARS - 35)].join('.');
    expect(token).toHaveLength(MAX_ERR_CHARS);
    const text = `x${token}`;
    expect(matchesAnySecretShape(text)).toBe(false);
    expect(matchesAnySecretShape(text.slice(-MAX_ERR_CHARS))).toBe(true);
    for (const row of TEXT_ROWS) {
      const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, text)));
      expect(result.outcome).toBe('mapped');
      const event = textEvent(result, row.kind);
      expect(event?.text).toBeUndefined();
      expect(event?.redaction).toBe('redacted');
    }
  });

  it('withholds a secret-shaped line by name', () => {
    // Assembled at run time so no secret-shaped literal appears in this file.
    const key = ['ghp', `_${'a'.repeat(20)}`].join('');
    const text = ['first line', `prefix ${key} suffix`, 'last line'].join('\n');
    const expected = [
      'first line',
      '[line withheld: secret-shaped (github-token)]',
      'last line',
    ].join('\n');
    for (const row of TEXT_ROWS) {
      const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, text)));
      const event = textEvent(result, row.kind);
      expect(event?.text).toBe(expected);
      expect(event?.redaction).toBe('redacted');
      expect(JSON.stringify(result)).not.toContain(key);
    }
  });

  it('drops a text with a NUL character', () => {
    const text = `first line\n${String.fromCharCode(0)}\nlast line`;
    for (const row of TEXT_ROWS) {
      const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, text)));
      expect(result.outcome).toBe('mapped');
      const event = textEvent(result, row.kind);
      expect(event?.text).toBeUndefined();
      expect(event?.redaction).toBe('redacted');
    }
  });

  it('carries the final characters of a long text', () => {
    const exact = 'c'.repeat(MAX_ERR_CHARS);
    const long = 'a'.repeat(MAX_ERR_CHARS) + 'b'.repeat(100);
    for (const row of TEXT_ROWS) {
      const atBound = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, exact)));
      expect(textEvent(atBound, row.kind)?.text).toBe(exact);
      expect(textEvent(atBound, row.kind)?.redaction).toBe('none');
      expect(kinds(eventsOf(atBound))).not.toContain('gap');

      const overBound = mapAgyRunFiles(input({ contentPolicy: 'full' }, fullFilesFor(row.field, long)));
      expect(textEvent(overBound, row.kind)?.text).toBe(long.slice(-MAX_ERR_CHARS));
      expect(textEvent(overBound, row.kind)?.redaction).toBe('none');
    }
  });

  it('gives the same sequence under both policies and text only under full', () => {
    const err = 'stderr sample text';
    const response = 'response body sample';
    const files: Partial<AgyRunEventFiles> = {
      out: JSON.stringify({ response, denied_actions: [{ action: 'read_file' }] }),
      err,
      last: lastLine(),
    };
    const summaries = eventsOf(mapAgyRunFiles(input({ contentPolicy: 'summaries' }, files)));
    const defaulted = eventsOf(mapAgyRunFiles(withoutPolicy(input({}, files))));
    const full = eventsOf(mapAgyRunFiles(input({ contentPolicy: 'full' }, files)));
    const sequence = (events: readonly LaneSessionEvent[]): string[] =>
      events.map((event) => `${event.seq}:${event.kind}`);
    expect(sequence(summaries)).toEqual(['1:status', '2:error', '3:tool-call', '4:message', '5:status']);
    expect(sequence(defaulted)).toEqual(sequence(summaries));
    expect(sequence(full)).toEqual(sequence(summaries));
    for (const event of [...summaries, ...defaulted]) {
      expect(event.text).toBeUndefined();
      expect(event.redaction).toBe('none');
    }
    expect(full.map((event) => event.text)).toEqual([undefined, err, undefined, response, undefined]);
    expect(full.every((event) => event.text !== undefined || event.redaction === 'none')).toBe(true);
  });

  it('withholds a key block as one group of lines', () => {
    // Markers and body are assembled at run time from dummy data.
    const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const footer = ['-----END', 'PRIVATE KEY-----'].join(' ');
    const body = ['Q'.repeat(64), 'R'.repeat(64)];
    const held = '[line withheld: secret-shaped (private-key-block)]';
    const cases: readonly { readonly lines: readonly string[]; readonly expected: readonly string[] }[] = [
      { lines: ['before', header, ...body, footer, 'after'], expected: ['before', held, 'after'] },
      { lines: ['before', header, ...body], expected: ['before', held] },
      { lines: [...body, footer, 'after'], expected: [held, 'after'] },
      {
        lines: [header, ...body, footer, 'between', ...body, footer, 'after'],
        expected: [held, 'after'],
      },
      {
        lines: [...body, `${footer}${header}`, ...body, footer, 'after'],
        expected: [held, 'after'],
      },
    ];
    for (const row of TEXT_ROWS) {
      for (const sample of cases) {
        const files = fullFilesFor(row.field, sample.lines.join('\n'));
        const event = textEvent(mapAgyRunFiles(input({ contentPolicy: 'full' }, files)), row.kind);
        expect(event?.text).toBe(sample.expected.join('\n'));
        expect(event?.redaction).toBe('redacted');
      }
    }
  });

  it('withholds both parts of a key block divided between the two texts', () => {
    const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const footer = ['-----END', 'PRIVATE KEY-----'].join(' ');
    const head = 'Q'.repeat(64);
    const tail = 'R'.repeat(64);
    const result = mapAgyRunFiles(input({ contentPolicy: 'full' }, {
      err: [header, head].join('\n'),
      out: JSON.stringify({ response: [tail, footer].join('\n') }),
    }));
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(head);
    expect(serialized).not.toContain(tail);
    for (const row of TEXT_ROWS) {
      expect(textEvent(result, row.kind)?.text)
        .toBe('[line withheld: secret-shaped (private-key-block)]');
    }
  });
});
