import { describe, expect, it } from 'vitest';

import { MAX_DIAGNOSTIC_CHARS, diagnoseApiAnswer, decodeApiVerdict } from '../ApiReviewTransport.adapter.js';
import type { ApiReviewGenerateResult } from '../ApiReviewTransport.adapter.js';
import { readReviewDiagnostics } from '../../../domain/evidence-records.js';

const diagnose = (answer: ApiReviewGenerateResult, inputChars = 500) =>
  diagnoseApiAnswer(answer, decodeApiVerdict(answer.noObject === true ? undefined : answer.object), inputChars);

describe('diagnoseApiAnswer (REVCAPTURE-1)', () => {
  it('valid JSON with an empty findings list on FAIL', () => {
    const d = diagnose({ object: { result: 'fail', findings: [] }, finishReason: 'stop' });
    expect(d).toMatchObject({
      jsonParsed: true, verdictToken: 'FAIL', findingsDeclared: 0, findingsParsed: 0,
      finishReason: 'stop', truncated: false, inputChars: 500,
    });
    expect(d.responseChars).toBe(JSON.stringify({ result: 'fail', findings: [] }).length);
  });

  it('a truncated answer', () => {
    const d = diagnose({ object: { result: 'fail' }, finishReason: 'length' });
    expect(d.truncated).toBe(true);
    expect(d.finishReason).toBe('length');
  });

  it('an unparsable answer', () => {
    const d = diagnose({ object: undefined, noObject: true });
    expect(d).toMatchObject({ responseChars: 0, jsonParsed: false, verdictToken: 'NONE', findingsDeclared: null });
  });

  it('tells an empty answer from an unreadable one by its length', () => {
    expect(diagnose({ object: undefined, noObject: true, noObjectChars: 0 }).responseChars).toBe(0);
    expect(diagnose({ object: undefined, noObject: true, noObjectChars: 689 }).responseChars).toBe(689);
  });

  it('stops measuring an answer at the bound and never reads past it', () => {
    let reads = 0;
    const tail = { toJSON: () => { reads += 1; return 'read'; } };
    const d = diagnose({ object: { result: 'fail', findings: [], big: 'x'.repeat(MAX_DIAGNOSTIC_CHARS + 1), tail } });
    expect(d.responseChars).toBe(MAX_DIAGNOSTIC_CHARS);
    expect(reads).toBe(0);
    const escaped = { result: 'fail', findings: [], big: '"'.repeat(MAX_DIAGNOSTIC_CHARS - 100) };
    expect(diagnose({ object: escaped }).responseChars).toBe(MAX_DIAGNOSTIC_CHARS);
  });

  it('a missing verdict token', () => {
    expect(diagnose({ object: { findings: [] } }).verdictToken).toBe('NONE');
    expect(diagnose({ object: { result: 'banana', findings: [] } }).verdictToken).toBe('OTHER');
  });

  it('an unlisted finish reason is other; an oversize input count is kept as a number', () => {
    const d = diagnose({ object: { result: 'fail' }, finishReason: 'x'.repeat(50) }, 9_000_000);
    expect(d.finishReason).toBe('other');
    expect(d.inputChars).toBe(9_000_000);
  });

  it('hostile responses give safe defaults and never throw', () => {
    const throwing = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); } });
    const getter = { get result(): string { throw new Error('boom'); }, get findings(): unknown { throw new Error('boom'); } };
    const cyclic: Record<string, unknown> = { result: 'fail' };
    cyclic.self = cyclic;
    for (const object of [throwing, getter, cyclic, 42, 'text', null]) {
      const d = diagnose({ object, finishReason: { toString() { throw new Error('boom'); } } });
      expect(readReviewDiagnostics(d)).not.toBeNull();
    }
    expect(diagnose({ object: cyclic }).responseChars).toBe(0);
  });

  it('no string from any response field reaches the diagnostics', () => {
    const marker = 'UNIQUE-MARKER-7c1e';
    const object = {
      result: marker,
      findings: [{ severity: marker, summary: marker, filePath: marker, line: 1 }],
      extra: marker,
    };
    const d = diagnose({ object, finishReason: marker, warnings: [marker] });
    expect(JSON.stringify(d)).not.toContain(marker);
    const d2 = diagnose({ object: { result: 'fail', findings: [] }, finishReason: marker });
    expect(JSON.stringify(d2)).not.toContain(marker);
  });
});
