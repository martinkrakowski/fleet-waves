import { describe, expect, it } from 'vitest';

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
/** The domain's per-event text bound. */
const MAX_EVENT_TEXT_CHARS = 65_536;
const MAX_ERR_CHARS = MAX_EVENT_TEXT_CHARS;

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

/** The same input with `contentPolicy` omitted, exercising the default policy. */
function withoutPolicy(value: MapAgyRunFilesInput): MapAgyRunFilesInput {
  return { attemptId: value.attemptId, files: value.files, observedAtIso: value.observedAtIso };
}

/** A string of exactly `bytes` UTF-8 bytes using multibyte characters. */
function multibyteAtBytes(bytes: number): string {
  return '€'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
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
    expect(events.map((event) => event.kind)).toEqual(['status', 'status']);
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
    expect(events.map((event) => event.kind)).toEqual(['status']);
    expect(events.some((event) => event.summary.exit !== undefined || event.summary.elapsedMs !== undefined)).toBe(false);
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
      expect(events.map((event) => event.kind)).toEqual(['status', 'gap']);
      expect(events[1]?.summary.missing).toBe(1);
      expect(events.some((event) => event.kind === 'status' && event.summary.exit !== undefined)).toBe(false);
    }
  });

  it('does not report completion for last-line fields the producer cannot write', () => {
    const malformedLines = [
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=evil before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=bad',
      `end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=model-a mode=full before=${'A'.repeat(40)}`,
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=?1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=?? denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=-bad mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=0 model=bad model mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=-1 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=256 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=01 secs=1 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=01 tokens=1 denied=0 model=model-a mode=full before=none',
      'end=2026-12-22T10:00:05Z exit=0 secs=1 tokens=1 denied=01 model=model-a mode=full before=none',
    ];
    for (const finalLine of malformedLines) {
      const events = eventsOf(mapAgyRunFiles(input({}, { last: [lastLine(), finalLine].join('\n') })));
      expect(events.map((event) => event.kind)).toEqual(['status', 'gap']);
      expect(events.some((event) => event.kind === 'status' && event.summary.exit !== undefined)).toBe(false);
    }
  });

  it('refuses out text that is not the expected object', () => {
    const badOut = [
      '{not json',
      '[]',
      'null',
      '42',
      '"text"',
      '{}',
      '{"denied_actions":[]}',
      '{"denied_actions":[{"action":"read_file"}]}',
      '{"response":"ok","denied_actions":{}}',
      '{"response":"ok","denied_actions":{"0":{"action":"read_file"},"length":1}}',
    ];
    for (const out of badOut) {
      expectRefusal(mapAgyRunFiles(input({}, { out })), 'invalid-out');
    }
    // While the lock exists the writer may still be producing out: skip it.
    for (const out of ['{not json', '[]', 'null']) {
      const events = eventsOf(mapAgyRunFiles(input({}, { lock: lockText(), out })));
      expect(events.map((event) => event.kind)).toEqual(['status']);
    }
    // An absent denied_actions is valid and means no tool calls.
    const events = eventsOf(mapAgyRunFiles(input({}, { out: '{"response":"done"}' })));
    expect(events.map((event) => event.kind)).toEqual(['status', 'message']);
  });

  it('maps out denied actions and err text with contiguous seq', () => {
    const out = JSON.stringify({
      response: 'Changed a.ts',
      denied_actions: [{ action: 'read_file' }, { action: 'command', extra: 1 }],
      usage: { total_tokens: 20 },
    });
    const events = eventsOf(mapAgyRunFiles(
      input({ contentPolicy: 'full' }, { lock: lockText(), out, err: 'warning line' }),
    ));
    expect(events.map((event) => event.kind)).toEqual(['status', 'error', 'tool-call', 'tool-call', 'message']);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.every((event) => event.at === AT)).toBe(true);
    expect(events[1]?.text).toBe('warning line');
    expect(events[2]?.summary).toEqual({ tool: 'read_file' });
    expect(events[3]?.summary).toEqual({ tool: 'command' });
    expect(events[4]?.text).toBe('Changed a.ts');
  });

  it('carries no text under summaries', () => {
    const files: Partial<AgyRunEventFiles> = {
      lock: lockText(),
      out: JSON.stringify({ response: 'body text', denied_actions: [{ action: 'read_file' }] }),
      err: 'stderr text',
    };
    for (const candidate of [withoutPolicy(input({}, files)), input({ contentPolicy: 'summaries' }, files)]) {
      const events = eventsOf(mapAgyRunFiles(candidate));
      expect(events.length).toBeGreaterThan(2);
      expect(events.every((event) => event.text === undefined)).toBe(true);
      expect(events.every((event) => event.redaction === 'none')).toBe(true);
    }
    const full = eventsOf(mapAgyRunFiles(input({ contentPolicy: 'full' }, files)));
    expect(full.some((event) => event.text !== undefined)).toBe(true);
  });

  it('withholds a secret-shaped line by name', () => {
    // Assembled at run time so no secret-shaped literal appears in this file.
    const key = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const files: Partial<AgyRunEventFiles> = {
      lock: lockText(),
      out: JSON.stringify({ response: `safe line\n${key} in config` }),
      err: `plain error\n${key} in error`,
    };
    const full = mapAgyRunFiles(input({ contentPolicy: 'full' }, files));
    const events = eventsOf(full);
    const error = events.find((event) => event.kind === 'error');
    const message = events.find((event) => event.kind === 'message');
    expect(error?.redaction).toBe('redacted');
    expect(error?.text).toContain('plain error');
    expect(error?.text).toContain('[line withheld: secret-shaped (aws-access-key)]');
    expect(message?.redaction).toBe('redacted');
    expect(message?.text).toContain('safe line');
    expect(message?.text).toContain('[line withheld: secret-shaped (aws-access-key)]');
    expect(JSON.stringify(full)).not.toContain(key);

    const summaries = eventsOf(mapAgyRunFiles(input({}, files)));
    expect(summaries.every((event) => event.text === undefined)).toBe(true);
  });

  it('withholds a secret-shaped tool name under summaries', () => {
    const toolName = ['ghp', `_${'a'.repeat(24)}`].join('');
    const out = JSON.stringify({ response: 'done', denied_actions: [{ action: 'read_file' }, { action: toolName }] });
    for (const candidate of [
      withoutPolicy(input({}, { out })),
      input({ contentPolicy: 'summaries' }, { out }),
      input({ contentPolicy: 'full' }, { out }),
    ]) {
      const result = mapAgyRunFiles(candidate);
      const events = eventsOf(result);
      const calls = events.filter((event) => event.kind === 'tool-call');
      expect(calls).toHaveLength(2);
      expect(calls[0]?.summary.tool).toBe('read_file');
      expect(calls[1]?.summary.tool).toBe('[withheld: secret-shaped (github-token)]');
      expect(calls[1]?.redaction).toBe('redacted');
      expect(JSON.stringify(result)).not.toContain(toolName);
    }
  });

  it('withholds a secret-shaped model name under both policies', () => {
    const model = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    for (const candidate of [
      withoutPolicy(input({}, { lock: lockText(model) })),
      input({ contentPolicy: 'summaries' }, { lock: lockText(model) }),
      input({ contentPolicy: 'full' }, { lock: lockText(model) }),
    ]) {
      const result = mapAgyRunFiles(candidate);
      const events = eventsOf(result);
      expect(events[0]?.kind).toBe('status');
      expect(events[0]?.summary.model).toBe('[withheld: secret-shaped (aws-access-key)]');
      expect(events[0]?.redaction).toBe('redacted');
      expect(JSON.stringify(result)).not.toContain(model);
    }
  });

  it('refuses an oversized out, lock or last text', () => {
    const outAtLimit = JSON.stringify({ response: multibyteAtBytes(MAX_OUT_BYTES - Buffer.byteLength('{"response":""}')) });
    expect(Buffer.byteLength(outAtLimit, 'utf8')).toBe(MAX_OUT_BYTES);
    expect(eventsOf(mapAgyRunFiles(input({}, { out: outAtLimit }))).map((event) => event.kind))
      .toEqual(['status', 'message']);
    expectRefusal(mapAgyRunFiles(input({}, { out: `${outAtLimit}x` })), 'oversized-out');
    // Checked before parsing: malformed but oversized text is a size refusal.
    expectRefusal(mapAgyRunFiles(input({}, { out: multibyteAtBytes(MAX_OUT_BYTES + 1) })), 'oversized-out');

    const lockAtLimit = multibyteAtBytes(MAX_FILE_BYTES);
    expect(Buffer.byteLength(lockAtLimit, 'utf8')).toBe(MAX_FILE_BYTES);
    expect(eventsOf(mapAgyRunFiles(input({}, { lock: lockAtLimit })))[0]?.kind).toBe('status');
    expectRefusal(mapAgyRunFiles(input({}, { lock: `${lockAtLimit}x` })), 'oversized-lock');

    const lastAtLimit = multibyteAtBytes(MAX_FILE_BYTES);
    expect(Buffer.byteLength(lastAtLimit, 'utf8')).toBe(MAX_FILE_BYTES);
    expect(eventsOf(mapAgyRunFiles(input({}, { last: lastAtLimit }))).map((event) => event.kind))
      .toEqual(['status', 'gap']);
    expectRefusal(mapAgyRunFiles(input({}, { last: `${lastAtLimit}x` })), 'oversized-last');
  });

  it('reports a gap for an oversized err text', () => {
    const tail = 'B'.repeat(MAX_ERR_CHARS);
    const events = eventsOf(mapAgyRunFiles(
      input({ contentPolicy: 'full' }, { err: `${'A'.repeat(1000)}${tail}` }),
    ));
    expect(events.map((event) => event.kind)).toEqual(['status', 'gap', 'error']);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(events[1]?.summary.missing).toBe(1);
    expect(events[2]?.text).toBe(tail);
    expect(events[2]?.text?.startsWith('A')).toBe(false);

    const summaries = eventsOf(mapAgyRunFiles(input({}, { err: `${'A'.repeat(1000)}${tail}` })));
    expect(summaries.map((event) => event.kind)).toEqual(['status', 'gap', 'error']);
    expect(summaries.every((event) => event.text === undefined)).toBe(true);
  });

  it('maps a response longer than the event text bound to a message with its final characters', () => {
    const tail = 'B'.repeat(MAX_EVENT_TEXT_CHARS);
    const out = JSON.stringify({ response: `A${tail}` });
    const full = eventsOf(mapAgyRunFiles(input({ contentPolicy: 'full' }, { out })));
    expect(full.map((event) => event.kind)).toEqual(['status', 'message']);
    expect(full.map((event) => event.seq)).toEqual([1, 2]);
    expect(full[1]?.text).toBe(tail);
    expect(full[1]?.redaction).toBe('none');

    // The same sequence under both policies: only the carried text differs.
    const summaries = eventsOf(mapAgyRunFiles(input({}, { out })));
    expect(summaries.map((event) => event.kind)).toEqual(['status', 'message']);
    expect(summaries.map((event) => event.seq)).toEqual([1, 2]);
    expect(summaries.every((event) => event.text === undefined)).toBe(true);

    const atLimit = 'B'.repeat(MAX_EVENT_TEXT_CHARS);
    const atLimitEvents = eventsOf(mapAgyRunFiles(
      input({ contentPolicy: 'full' }, { out: JSON.stringify({ response: atLimit }) }),
    ));
    expect(atLimitEvents.map((event) => event.kind)).toEqual(['status', 'message']);
    expect(atLimitEvents[1]?.text).toBe(atLimit);
  });

  it('refuses a non-canonical observed timestamp', () => {
    for (const observedAtIso of ['2026-12-22T10:00:00Z', 'not-a-date', '', '2026-02-30T10:00:00.000Z']) {
      expectRefusal(mapAgyRunFiles(input({ observedAtIso })), 'invalid-timestamp');
    }
  });

  it('refuses a missing field, null, wrong type, extra key or reserved key', () => {
    const valid = input();
    expectRefusal(mapAgyRunFiles(null), 'invalid-input');
    expectRefusal(mapAgyRunFiles(42), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, observedAtIso: undefined }), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, extra: 'x' }), 'invalid-input');
    expectRefusal(mapAgyRunFiles({ ...valid, contentPolicy: null }), 'invalid-content-policy');
    expectRefusal(mapAgyRunFiles({ ...valid, contentPolicy: 'raw' }), 'invalid-content-policy');
    expectRefusal(mapAgyRunFiles({ ...valid, attemptId: 1 }), 'invalid-attempt-id');
    expectRefusal(mapAgyRunFiles({ ...valid, files: { ...valid.files, extra: null } }), 'invalid-files');
    expectRefusal(mapAgyRunFiles({ ...valid, files: { ...valid.files, out: 5 } }), 'invalid-files');
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const withTopLevelKey = JSON.parse(
        `{"attemptId":"attempt-1","files":{"lock":null,"out":null,"err":null,"last":null},"observedAtIso":"${AT}","${key}":{"polluted":true}}`,
      ) as unknown;
      expectRefusal(mapAgyRunFiles(withTopLevelKey), 'invalid-input');
      const withOutKey = input({}, {
        out: `{"response":"ok","${key}":{"polluted":true}}`,
      });
      expectRefusal(mapAgyRunFiles(withOutKey), 'invalid-out');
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
      mapAgyRunFiles(input({}, { out: '{"response":42}' })),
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
    expect(events.map((event) => event.kind)).toEqual(['status', 'tool-call', 'tool-call', 'message']);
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
});
