import { types } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

vi.mock('../watch-stream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../watch-stream.js')>();
  return {
    ...actual,
    redactInPemContext: vi.fn(actual.redactInPemContext),
  };
});

import { redactInPemContext, WATCH_BUFFER_LIMITS } from '../watch-stream.js';
import { planWatchLogAppend, type WatchLogAppendInput } from '../watch-log-plan.js';

const DETECTOR = types.isProxy;
const CAP = 2_097_152;
const MAX_CHUNK_CHARS = 262_144;
const INVALID_INPUT = { ok: false, reason: 'invalid-input' } as const;
const CUT_LINE = '[watch log cut: size limit]\n';

/** Secret-shaped fixtures are assembled at run time, never stored literally. */
const SECRET = 'gh' + 'p_' + 'x'.repeat(36);
const KEY_HEADER = '-----' + 'BEGIN RSA ' + 'PRIVATE KEY' + '-----';
const KEY_FOOTER = '-----' + 'END RSA ' + 'PRIVATE KEY' + '-----';
const KEY_BODY = 'MIIEowIBAAKCAQEAx7' + 'Q'.repeat(40);
const CANONICAL_HEADER = '-----[REDACTED:private-key-block]-----';
const BODY_MARKER = '[REDACTED:private-key-body]';

function input(overrides: Partial<WatchLogAppendInput> = {}): WatchLogAppendInput {
  return {
    chunk: '',
    inPem: false,
    written: 0,
    capBytes: CAP,
    ...overrides,
  };
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** A plan that appended `appendText` to an empty log without cutting or dropping. */
function appended(appendText: string, inPem = false) {
  return {
    ok: true,
    appendText,
    inPem,
    written: bytes(appendText),
    cut: false,
    dropped: 0,
  };
}

function expectAccepted(candidate: unknown): void {
  expect(planWatchLogAppend(candidate, DETECTOR)).toEqual(appended('kept\n'));
}

describe('planWatchLogAppend', () => {
  it('splits whole lines, drops a carriage return before a line feed, and replaces one inside a line', () => {
    const result = planWatchLogAppend(input({ chunk: 'alpha\r\nbe\rta\n\ngamma\n' }), DETECTOR);

    expect(result).toEqual(appended('alpha\nbe\uFFFDta\n\ngamma\n'));
  });

  it('replaces unsafe controls while leaving ordinary text and tabs unchanged', () => {
    const chunk =
      'plain\ttext\nescape\u001B[31m nul\u0000 backspace\u0008 del\u007F c1\u0085 carriage\rreturn tab\there\n';

    const result = planWatchLogAppend(input({ chunk }), DETECTOR);

    expect(result).toEqual(
      appended(
        'plain\ttext\n'
          + 'escape\uFFFD[31m nul\uFFFD backspace\uFFFD del\uFFFD c1\uFFFD carriage\uFFFDreturn tab\there\n',
      ),
    );
  });

  it('replaces every listed bidi control and Unicode line separator', () => {
    const unsafe = [
      '\u061C',
      '\u200E',
      '\u200F',
      '\u202A',
      '\u202B',
      '\u202C',
      '\u202D',
      '\u202E',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
      '\u2028',
      '\u2029',
    ];
    const chunk = `${unsafe.map((char, index) => `${index}${char}`).join('|')}\n`;

    const result = planWatchLogAppend(input({ chunk }), DETECTOR);

    expect(result).toEqual(
      appended(`${unsafe.map((_char, index) => `${index}\uFFFD`).join('|')}\n`),
    );
  });

  it('redacts a secret before replacing the control character beside it', () => {
    const result = planWatchLogAppend(
      input({ chunk: `before ${SECRET}\u0000after\n` }),
      DETECTOR,
    );

    expect(result).toEqual(
      appended('before [REDACTED:github-token]\uFFFDafter\n'),
    );
  });

  it('keeps the parts of a split secret apart with one replacement', () => {
    const split = 10;
    const first = SECRET.slice(0, split);
    const second = SECRET.slice(split);
    const result = planWatchLogAppend(input({ chunk: `${first}\u0000${second}\n` }), DETECTOR);

    expect(result).toEqual(appended(`${first}\uFFFD${second}\n`));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appendText).not.toContain(SECRET);
  });

  it('counts replacement bytes when the replaced text no longer fits beside the cut sign', () => {
    const originalLine = 'a\u0000b\n';
    const capBytes = bytes(originalLine.repeat(10));
    const result = planWatchLogAppend(
      input({ chunk: originalLine.repeat(10), capBytes }),
      DETECTOR,
    );

    expect(result).toEqual({
      ok: true,
      appendText: `a\uFFFDb\n`.repeat(2) + CUT_LINE,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });
    expect(bytes(result.ok ? result.appendText : '')).toBeLessThanOrEqual(capBytes);
  });

  it('plans nothing for an empty chunk and keeps the key context', () => {
    for (const inPem of [true, false]) {
      expect(planWatchLogAppend(input({ inPem, written: 7 }), DETECTOR)).toEqual({
        ok: true,
        appendText: '',
        inPem,
        written: 7,
        cut: false,
        dropped: 0,
      });
    }
  });

  it('refuses a chunk that does not end in a line feed', () => {
    for (const chunk of ['alpha', 'alpha\nbeta', 'alpha\r', '\nx']) {
      expect(planWatchLogAppend(input({ chunk }), DETECTOR)).toEqual(INVALID_INPUT);
      expect(planWatchLogAppend(input({ chunk, written: CAP }), DETECTOR)).toEqual(INVALID_INPUT);
    }
  });

  it('replaces an over-long line with one sign and writes no fragment of it', () => {
    const long = 'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 1);
    const result = planWatchLogAppend(input({ chunk: `${long}\nkept\n` }), DETECTOR);

    expect(result).toEqual(
      appended('[watch line dropped: too long]\nkept\n'),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appendText).not.toContain(long.slice(0, 64));
    expect(result.appendText).not.toContain(long.slice(-64));
  });

  it('keeps plain lines readable in a log with several over-long lines and no key', () => {
    const long = 'y'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 1);
    const chunk = `first\n${long}\nbetween\n${long}\namong\n${long}\nafter\n`;
    const result = planWatchLogAppend(input({ chunk }), DETECTOR);

    expect(result).toEqual(
      appended(
        'first\n[watch line dropped: too long]\nbetween\n'
          + '[watch line dropped: too long]\namong\n'
          + '[watch line dropped: too long]\nafter\n',
      ),
    );
  });

  it('opens the key context from a header inside an over-long line, also after the line limit', () => {
    for (const long of [
      `${KEY_HEADER}${'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars)}`,
      `${'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars)}${KEY_HEADER}`,
    ]) {
      const result = planWatchLogAppend(
        input({ chunk: `${long}\n${KEY_BODY}\n` }),
        DETECTOR,
      );

      expect(result).toEqual(
        appended('[watch line dropped: too long]\n[REDACTED:private-key-body]\n', true),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.appendText).not.toContain(KEY_BODY);
      expect(result.appendText).not.toContain(KEY_HEADER);
    }
  });

  it('finds a key header at every offset around a window border', () => {
    const limit = WATCH_BUFFER_LIMITS.maxLineChars;
    for (let offset = -100; offset <= 100; offset += 1) {
      const long = `${'x'.repeat(limit + offset)}${KEY_HEADER}${'x'.repeat(200)}`;
      const result = planWatchLogAppend(
        input({ chunk: `${long}\n${KEY_BODY}\n` }),
        DETECTOR,
      );

      expect(result).toEqual(
        appended('[watch line dropped: too long]\n[REDACTED:private-key-body]\n', true),
      );
    }
  });

  it('keeps the key context open in the next call after a dropped line that opened it', () => {
    const long = `${'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars)}${KEY_HEADER}`;
    const first = planWatchLogAppend(input({ chunk: `${long}\n` }), DETECTOR);

    expect(first).toEqual(appended('[watch line dropped: too long]\n', true));

    const second = planWatchLogAppend(
      input({ chunk: `${KEY_BODY}\nplain\n`, inPem: true }),
      DETECTOR,
    );

    expect(second).toEqual(
      appended('[REDACTED:private-key-body]\n[REDACTED:private-key-body]\n', true),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.appendText).not.toContain(KEY_BODY);
    expect(second.appendText).not.toContain('plain');
  });

  it('leaves the key context closed after an over-long line that holds a complete key block', () => {
    const long = `${'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars)}${KEY_HEADER}${KEY_FOOTER}`;
    const result = planWatchLogAppend(
      input({ chunk: `${long}\nplain\n`, inPem: true }),
      DETECTOR,
    );

    expect(result).toEqual(appended('[watch line dropped: too long]\nplain\n'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appendText).not.toContain(KEY_HEADER);
    expect(result.appendText).not.toContain(KEY_FOOTER);
  });

  it('keeps an open key context open across an over-long line without a marker and closes it on a footer inside one', () => {
    const withoutMarker = 'z'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 50);
    const keptOpen = planWatchLogAppend(
      input({ chunk: `${withoutMarker}\n${KEY_BODY}\n`, inPem: true }),
      DETECTOR,
    );

    expect(keptOpen).toEqual(
      appended('[watch line dropped: too long]\n[REDACTED:private-key-body]\n', true),
    );

    const withFooter = `${'z'.repeat(WATCH_BUFFER_LIMITS.maxLineChars)}${KEY_FOOTER}`;
    const closed = planWatchLogAppend(
      input({ chunk: `${withFooter}\nplain\n`, inPem: true }),
      DETECTOR,
    );

    expect(closed).toEqual(appended('[watch line dropped: too long]\nplain\n'));
  });

  it('treats the key context as open when a window of the long line is refused', () => {
    vi.mocked(redactInPemContext).mockImplementationOnce(() => ({ ok: false }));
    const long = 'w'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 10);
    const result = planWatchLogAppend(input({ chunk: `${long}\nplain\n` }), DETECTOR);

    expect(result).toEqual(
      appended('[watch line dropped: too long]\n[REDACTED:private-key-body]\n', true),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appendText).not.toContain('plain');
  });

  it('counts the bytes of the sign against the cap', () => {
    const long = 'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 1);
    const signLine = '[watch line dropped: too long]\n';
    const capBytes = bytes(`${signLine}${CUT_LINE}`);
    const result = planWatchLogAppend(
      input({ chunk: `${long}\n${'y'.repeat(40)}\n`, capBytes }),
      DETECTOR,
    );

    expect(result).toEqual({
      ok: true,
      appendText: `${signLine}${CUT_LINE}`,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });
  });

  it('still refuses an over-long line without a line feed', () => {
    const long = 'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars + 1);

    expect(planWatchLogAppend(input({ chunk: long }), DETECTOR)).toEqual(INVALID_INPUT);
    expect(planWatchLogAppend(input({ chunk: `kept\n${long}` }), DETECTOR)).toEqual(
      INVALID_INPUT,
    );
    expect(planWatchLogAppend(input({ chunk: long, written: CAP }), DETECTOR)).toEqual(
      INVALID_INPUT,
    );
  });

  it('accepts a line of exactly the line limit', () => {
    const line = 'x'.repeat(WATCH_BUFFER_LIMITS.maxLineChars);

    expect(planWatchLogAppend(input({ chunk: `${line}\n` }), DETECTOR)).toEqual(
      appended(`${line}\n`),
    );
    expect(planWatchLogAppend(input({ chunk: `${line}\r\n` }), DETECTOR)).toEqual(
      appended(`${line}\n`),
    );
  });

  it('redacts every line before it becomes append text', () => {
    const result = planWatchLogAppend(
      input({ chunk: `before ${SECRET}\nafter ${SECRET}\n` }),
      DETECTOR,
    );

    expect(result).toEqual(
      appended('before [REDACTED:github-token]\nafter [REDACTED:github-token]\n'),
    );
  });

  it('drops a line the redaction refuses, counts it and treats the key context as open', () => {
    vi.mocked(redactInPemContext).mockImplementationOnce(() => ({ ok: false }));
    const followed = planWatchLogAppend(input({ chunk: `refused\n${KEY_BODY}\n` }), DETECTOR);

    expect(followed).toEqual({ ...appended(`${BODY_MARKER}\n`, true), dropped: 1 });

    vi.mocked(redactInPemContext).mockImplementationOnce(() => ({ ok: false }));
    const alone = planWatchLogAppend(input({ chunk: 'refused\n' }), DETECTOR);

    expect(alone).toEqual({ ...appended('', true), dropped: 1 });
  });

  it('redacts the base64 body lines of a private key block inside one chunk', () => {
    const result = planWatchLogAppend(
      input({ chunk: `${KEY_HEADER}\n${KEY_BODY}\n${KEY_FOOTER}\n` }),
      DETECTOR,
    );

    expect(result).toEqual(appended(`${CANONICAL_HEADER}\n${BODY_MARKER}\n${KEY_FOOTER}\n`));
  });

  it('keeps the private key context across calls so a body line in the next chunk stays redacted', () => {
    const first = planWatchLogAppend(input({ chunk: `${KEY_HEADER}\n` }), DETECTOR);

    expect(first).toEqual(appended(`${CANONICAL_HEADER}\n`, true));

    const second = planWatchLogAppend(
      input({ chunk: `${KEY_BODY}\n${KEY_FOOTER}\n`, inPem: true }),
      DETECTOR,
    );

    expect(second).toEqual(appended(`${BODY_MARKER}\n${KEY_FOOTER}\n`));
  });

  it('stops at the cap with one cut sign and then appends nothing', () => {
    const capBytes = bytes(`one\n${CUT_LINE}`);
    const cut = planWatchLogAppend(
      input({ chunk: `one\n${'x'.repeat(29)}\n`, capBytes }),
      DETECTOR,
    );

    expect(cut).toEqual({
      ok: true,
      appendText: `one\n${CUT_LINE}`,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });

    const after = planWatchLogAppend(
      input({ chunk: 'three\n', inPem: true, written: capBytes, capBytes }),
      DETECTOR,
    );

    expect(after).toEqual({
      ok: true,
      appendText: '',
      inPem: true,
      written: capBytes,
      cut: true,
      dropped: 0,
    });
  });

  it('never exceeds the cap when the cut sign cannot fit', () => {
    const result = planWatchLogAppend(input({ chunk: 'one\ntwo\n', capBytes: 7 }), DETECTOR);

    expect(result).toEqual({
      ok: true,
      appendText: '',
      inPem: false,
      written: 7,
      cut: true,
      dropped: 0,
    });
  });

  it('charges the bytes already written against the cap', () => {
    const written = 100;
    const fits = planWatchLogAppend(
      input({ chunk: 'one\ntwo\n', written, capBytes: written + 8 }),
      DETECTOR,
    );

    expect(fits).toEqual({ ...appended('one\ntwo\n'), written: written + 8 });

    const capBytes = written + bytes(`one\n${CUT_LINE}`);
    const cut = planWatchLogAppend(
      input({ chunk: `one\n${'x'.repeat(29)}\n`, written, capBytes }),
      DETECTOR,
    );

    expect(cut).toEqual({
      ok: true,
      appendText: `one\n${CUT_LINE}`,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });
  });

  it('counts bytes of multi-byte text against the cap', () => {
    const capBytes = bytes(`界\n${CUT_LINE}`);
    const cut = planWatchLogAppend(input({ chunk: '界\n'.repeat(10), capBytes }), DETECTOR);

    expect(cut).toEqual({
      ok: true,
      appendText: `界\n${CUT_LINE}`,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });
    expect(planWatchLogAppend(input({ chunk: '界\n界\n', capBytes: 8 }), DETECTOR)).toEqual(
      appended('界\n界\n'),
    );
  });

  it('refuses a hostile input as invalid-input', () => {
    const cases: unknown[] = [
      null,
      undefined,
      42,
      true,
      'input',
      () => undefined,
      {},
      [],
      new Array(2),
      { length: Number.MAX_SAFE_INTEGER, 0: 'x' },
      { ...input(), extra: true },
    ];

    for (const candidate of cases) {
      expect(planWatchLogAppend(candidate, DETECTOR)).toEqual(INVALID_INPUT);
    }
    expectAccepted(input({ chunk: 'kept\n' }));
  });

  it('refuses a getter-bearing input without invoking the getter', () => {
    let invoked = false;
    const candidate = { ...input({ chunk: 'kept\n' }) };
    expectAccepted(candidate);
    Object.defineProperty(candidate, 'chunk', {
      enumerable: true,
      get() {
        invoked = true;
        return 'kept\n';
      },
    });

    expect(planWatchLogAppend(candidate, DETECTOR)).toEqual(INVALID_INPUT);
    expect(invoked).toBe(false);
  });

  it('refuses a Proxy input before any trap runs', () => {
    let traps = 0;
    const count = (): void => {
      traps += 1;
    };
    const target = input({ chunk: 'kept\n' });
    const candidate = new Proxy(target, {
      get(...args) {
        count();
        return Reflect.get(...args);
      },
      ownKeys(object) {
        count();
        return Reflect.ownKeys(object);
      },
      getPrototypeOf(object) {
        count();
        return Reflect.getPrototypeOf(object);
      },
      getOwnPropertyDescriptor(object, key) {
        count();
        return Reflect.getOwnPropertyDescriptor(object, key);
      },
    });

    expect(planWatchLogAppend(candidate, DETECTOR)).toEqual(INVALID_INPUT);
    expect(traps).toBe(0);
    expectAccepted(target);
  });

  it('refuses prototype-polluting keys as invalid-input', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const candidate = { ...input({ chunk: 'kept\n' }) };
      expectAccepted(candidate);
      Object.defineProperty(candidate, key, {
        value: 'polluted',
        enumerable: true,
        configurable: true,
        writable: true,
      });

      expect(planWatchLogAppend(candidate, DETECTOR)).toEqual(INVALID_INPUT);
    }
  });

  it('refuses a missing or throwing detector as invalid-input', () => {
    const throwing = () => {
      throw new Error('detector must not be trusted');
    };
    const valid = input({ chunk: 'kept\n' });

    expect(planWatchLogAppend(valid, undefined as unknown as typeof DETECTOR)).toEqual(
      INVALID_INPUT,
    );
    expect(planWatchLogAppend(valid, throwing)).toEqual(INVALID_INPUT);
    expectAccepted(valid);
  });

  it('refuses invalid counters and field types as invalid-input', () => {
    const invalidCounters: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '0',
      null,
      undefined,
    ];

    for (const value of invalidCounters) {
      expect(planWatchLogAppend(input({ written: value as number }), DETECTOR)).toEqual(
        INVALID_INPUT,
      );
      expect(planWatchLogAppend(input({ capBytes: value as number }), DETECTOR)).toEqual(
        INVALID_INPUT,
      );
    }
    expect(planWatchLogAppend(input({ chunk: 42 as unknown as string }), DETECTOR)).toEqual(
      INVALID_INPUT,
    );
    expect(planWatchLogAppend(input({ inPem: 'false' as unknown as boolean }), DETECTOR)).toEqual(
      INVALID_INPUT,
    );

    // Short lines only, so that the size of the chunk is the sole difference.
    const largest = 'x\n'.repeat(MAX_CHUNK_CHARS / 2);
    expect(planWatchLogAppend(input({ chunk: largest }), DETECTOR)).toEqual(appended(largest));
    expect(planWatchLogAppend(input({ chunk: `${largest}x\n` }), DETECTOR)).toEqual(INVALID_INPUT);
  });

  it('refuses a private key context that is not a boolean as invalid-input', () => {
    for (const value of ['true', 1, null, undefined]) {
      expect(planWatchLogAppend(input({ inPem: value as unknown as boolean }), DETECTOR)).toEqual(
        INVALID_INPUT,
      );
    }
    expectAccepted(input({ chunk: 'kept\n' }));
  });

  it('writes the cut sign alone when nothing fits beside it', () => {
    const line = 'x'.repeat(40);
    const capBytes = bytes(CUT_LINE);

    const signOnly = planWatchLogAppend(input({ chunk: `${line}\n`, capBytes }), DETECTOR);

    expect(signOnly).toEqual({
      ok: true,
      appendText: CUT_LINE,
      inPem: false,
      written: capBytes,
      cut: true,
      dropped: 0,
    });

    const tooSmall = planWatchLogAppend(
      input({ chunk: `${line}\n`, capBytes: capBytes - 1 }),
      DETECTOR,
    );

    expect(tooSmall).toEqual({
      ok: true,
      appendText: '',
      inPem: false,
      written: capBytes - 1,
      cut: true,
      dropped: 0,
    });
  });

  it('keeps the counter of a log that is already above its cap', () => {
    const result = planWatchLogAppend(
      input({ chunk: 'one\n', inPem: true, written: 100, capBytes: 50 }),
      DETECTOR,
    );

    expect(result).toEqual({
      ok: true,
      appendText: '',
      inPem: true,
      written: 100,
      cut: true,
      dropped: 0,
    });
  });

  it('finds a key footer at every offset around a window border', () => {
    const limit = WATCH_BUFFER_LIMITS.maxLineChars;
    for (let offset = -100; offset <= 100; offset += 1) {
      const long = `${'x'.repeat(limit + offset)}${KEY_FOOTER}${'x'.repeat(200)}`;
      const result = planWatchLogAppend(
        input({ chunk: `${long}\nplain\n`, inPem: true }),
        DETECTOR,
      );

      expect(result).toEqual(appended('[watch line dropped: too long]\nplain\n'));
    }
  });

  it('counts a refused line also when the text is cut', () => {
    vi.mocked(redactInPemContext).mockImplementationOnce(() => ({ ok: false }));
    const capBytes = bytes(CUT_LINE);
    const result = planWatchLogAppend(
      input({ chunk: 'refused\nsecond\nthird\n', capBytes }),
      DETECTOR,
    );

    expect(result).toEqual({
      ok: true,
      appendText: CUT_LINE,
      inPem: true,
      written: capBytes,
      cut: true,
      dropped: 1,
    });
  });
});
