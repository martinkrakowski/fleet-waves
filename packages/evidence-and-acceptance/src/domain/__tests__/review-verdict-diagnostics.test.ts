/**
 * Unit tests for CB35: the pure diagnostic classifier of a reviewer reply that
 * could not be read. The classifier returns metadata only — one fixed reason
 * code, a clamped byte length and a clamped fence count, or a typed refusal.
 * It never returns reviewer text, a fence body, a path, or a secret-shaped
 * substring.
 *
 * The plain-data snapshot is a test-local double: the classifier takes the
 * snapshot helper as an argument, so this package needs no dependency on the
 * shared package. `types.isProxy` from `node:util` is the trusted detector.
 */

import { types } from 'node:util';
import { describe, expect, it } from 'vitest';

import {
  MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES,
  MAX_REVIEW_VERDICT_FENCE_COUNT,
  OPTION_SNAPSHOT_LIMITS,
  REVIEW_VERDICT_REASON_CODES,
  classifyReviewVerdictDiagnostics,
} from '../review-verdict-diagnostics.js';
import type { IsProxy, SnapshotPlainData } from '../review-verdict-diagnostics.js';

const jsonFence = (body: string): string => '```json\n' + body + '\n```';

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * A test-local stand-in for the shared plain-data guard. It reports the same
 * refusal tokens the shared helper reports for the shapes this suite uses: the
 * shape refusals first (a holey array, a lying length, a proxy), then the
 * limit refusals. The classifier only ever sees the token, never the value.
 */
const snapshotDouble: SnapshotPlainData = (value, isProxy, limits) => {
  const maxKeys = limits?.maxKeys ?? 0;
  const maxArrayLength = limits?.maxArrayLength ?? 0;
  const maxStringLength = limits?.maxStringLength ?? 0;
  try {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      return { ok: true, value };
    }
    if (typeof value === 'string') {
      return value.length > maxStringLength
        ? { ok: false, reason: 'too-long', path: null }
        : { ok: true, value };
    }
    if (typeof value !== 'object') {
      return { ok: false, reason: 'unsupported-type', path: null };
    }
    if (Array.isArray(value)) {
      let length = 0;
      try {
        length = value.length;
      } catch {
        return { ok: false, reason: 'hostile', path: null };
      }
      for (let index = 0; index < length; index += 1) {
        if (!(index in value)) {
          return { ok: false, reason: 'sparse-array', path: null };
        }
      }
      if (length > maxArrayLength) {
        return { ok: false, reason: 'too-many-items', path: null };
      }
      return { ok: true, value: [] };
    }
    if (isProxy(value)) {
      return { ok: false, reason: 'proxy', path: null };
    }
    if (Object.keys(value).length > maxKeys) {
      return { ok: false, reason: 'too-many-keys', path: null };
    }
    return { ok: true, value: {} };
  } catch {
    return { ok: false, reason: 'hostile', path: null };
  }
};

describe('classifyReviewVerdictDiagnostics', () => {
  it('empty or whitespace-only text is empty-output', () => {
    expect(classifyReviewVerdictDiagnostics('', types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'empty-output',
      byteLength: 0,
      fenceCount: 0,
    });
    expect(classifyReviewVerdictDiagnostics('\n\t', types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'empty-output',
      byteLength: 2,
      fenceCount: 0,
    });
    expect(classifyReviewVerdictDiagnostics(' \n\t', types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'empty-output',
      byteLength: 3,
      fenceCount: 0,
    });
  });

  it('text with no json fence is missing-json-fence', () => {
    const prose = 'I read the diff and the change looks fine to me.';
    expect(classifyReviewVerdictDiagnostics(prose, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'missing-json-fence',
      byteLength: bytes(prose),
      fenceCount: 0,
    });
    expect(classifyReviewVerdictDiagnostics('{', types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'missing-json-fence',
      byteLength: 1,
      fenceCount: 0,
    });
    // A json fence inside a closed untrusted block is data, not a fence.
    const untrusted = [
      '<<<UNTRUSTED nonce=0123456789abcdef label="diff">>>',
      jsonFence('{"verdict":"PASS"}'),
      '<<<END UNTRUSTED nonce=0123456789abcdef>>>',
    ].join('\n');
    expect(classifyReviewVerdictDiagnostics(untrusted, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'missing-json-fence',
      byteLength: bytes(untrusted),
      fenceCount: 0,
    });
    // The same json fence outside the untrusted pair still counts.
    const outside = untrusted + '\n' + jsonFence('{"verdict":"PASS"}');
    expect(classifyReviewVerdictDiagnostics(outside, types.isProxy, snapshotDouble)).toEqual({
      kind: 'readable',
      byteLength: bytes(outside),
      fenceCount: 1,
    });
  });

  it('an unclosed untrusted block is truncated-fence', () => {
    const unclosed = [
      '<<<UNTRUSTED nonce=0123456789abcdef label="diff">>>',
      jsonFence('{"verdict":"PASS"}'),
    ].join('\n');
    expect(classifyReviewVerdictDiagnostics(unclosed, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'truncated-fence',
      byteLength: bytes(unclosed),
      fenceCount: 0,
    });
  });

  it('two or more json fences are multiple-json-fences and the count is clamped', () => {
    const two = jsonFence('{"verdict":"PASS"}') + '\n\n' + jsonFence('{"verdict":"FAIL"}');
    expect(classifyReviewVerdictDiagnostics(two, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'multiple-json-fences',
      byteLength: bytes(two),
      fenceCount: 2,
    });
    const forty = Array.from({ length: 40 }, () => jsonFence('{}')).join('\n');
    expect(classifyReviewVerdictDiagnostics(forty, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'multiple-json-fences',
      byteLength: bytes(forty),
      fenceCount: MAX_REVIEW_VERDICT_FENCE_COUNT,
    });
    expect(MAX_REVIEW_VERDICT_FENCE_COUNT).toBe(32);
  });

  it('an unclosed fence is truncated-fence', () => {
    const unclosedJson = '```json\n{"verdict":"PASS"}';
    expect(classifyReviewVerdictDiagnostics(unclosedJson, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'truncated-fence',
      byteLength: bytes(unclosedJson),
      fenceCount: 0,
    });
    const unclosedTs = '```ts\nconst value = 1;';
    expect(classifyReviewVerdictDiagnostics(unclosedTs, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'truncated-fence',
      byteLength: bytes(unclosedTs),
      fenceCount: 0,
    });
  });

  it('a glued json fence with a verdict object is readable', () => {
    const glued = '```json\n{"verdict":"PASS","findings":[]}```';
    expect(classifyReviewVerdictDiagnostics(glued, types.isProxy, snapshotDouble)).toEqual({
      kind: 'readable',
      byteLength: bytes(glued),
      fenceCount: 1,
    });
  });

  it('malformed json inside one fence is invalid-json', () => {
    for (const body of ['{', '{"verdict":', 'not json at all']) {
      const text = jsonFence(body);
      expect(classifyReviewVerdictDiagnostics(text, types.isProxy, snapshotDouble), body).toEqual({
        kind: 'diagnostic',
        reasonCode: 'invalid-json',
        byteLength: bytes(text),
        fenceCount: 1,
      });
    }
  });

  it('duplicate keys are invalid-json', () => {
    const text = jsonFence('{"verdict":"FAIL","verdict":"PASS"}');
    expect(classifyReviewVerdictDiagnostics(text, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'invalid-json',
      byteLength: bytes(text),
      fenceCount: 1,
    });
  });

  it('a non-object json root is non-object-root', () => {
    for (const body of ['[]', 'null', '"PASS"', '1', 'true']) {
      const text = jsonFence(body);
      expect(classifyReviewVerdictDiagnostics(text, types.isProxy, snapshotDouble), body).toEqual({
        kind: 'diagnostic',
        reasonCode: 'non-object-root',
        byteLength: bytes(text),
        fenceCount: 1,
      });
    }
  });

  it('an object without verdict is missing-verdict-field', () => {
    for (const body of ['{}', '{"findings":[]}', '{"Verdict":"PASS"}']) {
      const text = jsonFence(body);
      expect(classifyReviewVerdictDiagnostics(text, types.isProxy, snapshotDouble), body).toEqual({
        kind: 'diagnostic',
        reasonCode: 'missing-verdict-field',
        byteLength: bytes(text),
        fenceCount: 1,
      });
    }
    expect(REVIEW_VERDICT_REASON_CODES).toEqual([
      'empty-output',
      'missing-json-fence',
      'multiple-json-fences',
      'truncated-fence',
      'invalid-json',
      'non-object-root',
      'missing-verdict-field',
    ]);
  });

  it('one object with verdict is readable and copies no reviewer text', () => {
    for (const body of [
      '{"verdict":"PASS","findings":[]}',
      '{"findings":[],"verdict":"FAIL"}',
      '{"verdict":null}',
    ]) {
      const text = jsonFence(body);
      expect(classifyReviewVerdictDiagnostics(text, types.isProxy, snapshotDouble), body).toEqual({
        kind: 'readable',
        byteLength: bytes(text),
        fenceCount: 1,
      });
    }
    const proseToken = 'ZEBRAFISHTOKEN';
    const secretToken = 'sk-' + 'a'.repeat(24);
    const withText =
      'Some prose with ' + proseToken + ' and ' + secretToken + '\n\n' +
      jsonFence('{"verdict":"PASS","note":"' + secretToken + '"}');
    const result = classifyReviewVerdictDiagnostics(withText, types.isProxy, snapshotDouble);
    expect(result.kind).toBe('readable');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(proseToken);
    expect(serialized).not.toContain(secretToken);
    // A "__proto__" key is data: it never reaches an object prototype.
    const polluting = jsonFence('{"__proto__":{"polluted":true},"verdict":"PASS"}');
    expect(classifyReviewVerdictDiagnostics(polluting, types.isProxy, snapshotDouble)).toEqual({
      kind: 'readable',
      byteLength: bytes(polluting),
      fenceCount: 1,
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('non-strings are refused as not-string', () => {
    const values: readonly unknown[] = [
      null,
      undefined,
      1,
      false,
      1n,
      Symbol('reply'),
      () => undefined,
      {},
      [],
      Object('boxed'),
    ];
    for (const value of values) {
      expect(classifyReviewVerdictDiagnostics(value, types.isProxy, snapshotDouble)).toEqual({
        kind: 'refused',
        reason: 'not-string',
        byteLength: 0,
        fenceCount: 0,
      });
    }
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(() => classifyReviewVerdictDiagnostics(revoked.proxy, types.isProxy, snapshotDouble)).not.toThrow();
    expect(classifyReviewVerdictDiagnostics(revoked.proxy, types.isProxy, snapshotDouble)).toEqual({
      kind: 'refused',
      reason: 'not-string',
      byteLength: 0,
      fenceCount: 0,
    });
  });

  it('an over-long string is refused as too-large', () => {
    const overlong = 'a'.repeat(512_001);
    expect(classifyReviewVerdictDiagnostics(overlong, types.isProxy, snapshotDouble)).toEqual({
      kind: 'refused',
      reason: 'too-large',
      byteLength: MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES,
      fenceCount: 0,
    });
    expect(MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES).toBe(512_000);
    // Under the character cap, over the byte cap: the size is clamped.
    const wide = '\u{1F44D}'.repeat(130_000);
    expect(classifyReviewVerdictDiagnostics(wide, types.isProxy, snapshotDouble)).toEqual({
      kind: 'diagnostic',
      reasonCode: 'missing-json-fence',
      byteLength: MAX_REVIEW_VERDICT_DIAGNOSTIC_BYTES,
      fenceCount: 0,
    });
  });

  it('null, undefined, wrong primitives, array holes, hostile getters, proxies, lying length, prototype-polluting keys, and large options are refused', () => {
    // The snapshot runs once, with the shared limits, before the reply is read.
    const secretToken = 'sk-' + 'b'.repeat(24);
    const calls: { value: unknown; isProxy: unknown; limits: unknown }[] = [];
    const recordingDouble: SnapshotPlainData = (value, isProxy, limits) => {
      calls.push({ value, isProxy, limits });
      return { ok: false, reason: 'proxy', path: secretToken };
    };
    const readableReply = jsonFence('{"verdict":"PASS"}');
    const recorded = classifyReviewVerdictDiagnostics(readableReply, types.isProxy, recordingDouble);
    expect(calls.length).toBe(1);
    expect(calls[0]?.value).toEqual({});
    expect(calls[0]?.isProxy).toBe(types.isProxy);
    expect(calls[0]?.limits).toBe(OPTION_SNAPSHOT_LIMITS);
    expect((calls[0]?.limits as { maxKeys: number }).maxKeys).toBe(0);
    expect(OPTION_SNAPSHOT_LIMITS).toEqual({
      maxDepth: 1,
      maxKeys: 0,
      maxArrayLength: 0,
      maxNodes: 4,
      maxStringLength: 0,
    });
    // The options refusal wins: the readable reply was never classified.
    expect(recorded).toEqual({
      kind: 'refused',
      reason: 'proxy',
      byteLength: 0,
      fenceCount: 0,
    });
    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain('path');
    expect(serialized).not.toContain(secretToken);

    // A throwing snapshot is a hostile-options refusal, never a throw.
    const throwingDouble: SnapshotPlainData = () => {
      throw new Error('snapshot exploded');
    };
    expect(classifyReviewVerdictDiagnostics('text', types.isProxy, throwingDouble)).toEqual({
      kind: 'refused',
      reason: 'hostile-options',
      byteLength: 0,
      fenceCount: 0,
    });

    // An own getter on the options object is never read.
    let reads = 0;
    const getterOptions = Object.defineProperty({}, 'secret', {
      get() {
        reads += 1;
        return 'value';
      },
      enumerable: true,
    });
    const accessorDouble: SnapshotPlainData = () => ({ ok: false, reason: 'accessor', path: null });
    expect(classifyReviewVerdictDiagnostics('text', types.isProxy, accessorDouble, getterOptions)).toEqual({
      kind: 'refused',
      reason: 'accessor',
      byteLength: 0,
      fenceCount: 0,
    });
    expect(reads).toBe(0);

    // Every hostile options shape is a refusal with an allowlisted reason.
    const lyingLength = new Proxy([] as unknown[], {
      get(target, key) {
        if (key === 'length') {
          throw new Error('lying length');
        }
        return Reflect.get(target, key);
      },
    });
    const proxyOptions = new Proxy({}, {});
    const nullPrototype = Object.create(null) as Record<string, unknown>;
    nullPrototype['__proto__'] = { polluted: true };
    const tenKeys = Object.fromEntries(
      Array.from({ length: 10 }, (_unused, index) => ['key' + index, index]),
    );
    const hostileOptions: { value: unknown; reason: string }[] = [
      { value: () => undefined, reason: 'unsupported-type' },
      { value: 'text', reason: 'too-long' },
      { value: new Array(3), reason: 'sparse-array' },
      { value: lyingLength, reason: 'hostile' },
      { value: proxyOptions, reason: 'proxy' },
      { value: nullPrototype, reason: 'too-many-keys' },
      { value: tenKeys, reason: 'too-many-keys' },
    ];
    for (const hostile of hostileOptions) {
      const outcome = classifyReviewVerdictDiagnostics('text', types.isProxy, snapshotDouble, hostile.value);
      expect(outcome.kind, String(hostile.reason)).toBe('refused');
      expect(outcome, String(hostile.reason)).toEqual({
        kind: 'refused',
        reason: hostile.reason,
        byteLength: 0,
        fenceCount: 0,
      });
    }
    // A successful snapshot that is not an empty object is hostile-options.
    for (const value of [42, null, true]) {
      const outcome = classifyReviewVerdictDiagnostics('text', types.isProxy, snapshotDouble, value);
      expect(outcome.kind).toBe('refused');
      expect(outcome).toEqual({
        kind: 'refused',
        reason: 'hostile-options',
        byteLength: 0,
        fenceCount: 0,
      });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // An omitted options object is the only accepted shape: the reply is
    // classified, and `undefined` means "omitted", never a hostile value.
    const omitted = classifyReviewVerdictDiagnostics(
      jsonFence('{"verdict":"PASS"}'),
      types.isProxy,
      snapshotDouble,
      undefined,
    );
    expect(omitted.kind).toBe('readable');
  });

  it('a fence that is not the single trailing json body is unclassified', () => {
    // Non-blank text after the closing fence.
    const withProse = jsonFence('{"verdict":"PASS"}') + '\nsome trailing prose';
    expect(classifyReviewVerdictDiagnostics(withProse, types.isProxy, snapshotDouble)).toEqual({
      kind: 'refused',
      reason: 'unclassified',
      byteLength: bytes(withProse),
      fenceCount: 1,
    });
    // An uppercase info string names a json fence but is not the json fence.
    const upperCase = '```JSON\n{"verdict":"PASS"}\n```';
    expect(classifyReviewVerdictDiagnostics(upperCase, types.isProxy, snapshotDouble)).toEqual({
      kind: 'refused',
      reason: 'unclassified',
      byteLength: bytes(upperCase),
      fenceCount: 1,
    });
    // A json fence that is not the last fence of the reply.
    const notLast = jsonFence('{"verdict":"PASS"}') + '\n```ts\nconst value = 1;\n```';
    expect(classifyReviewVerdictDiagnostics(notLast, types.isProxy, snapshotDouble)).toEqual({
      kind: 'refused',
      reason: 'unclassified',
      byteLength: bytes(notLast),
      fenceCount: 1,
    });
  });

  it('a missing or throwing detector is refused and is never treated as success', () => {
    for (const badDetector of [undefined, null, {}, 'no']) {
      let calls = 0;
      const double: SnapshotPlainData = () => {
        calls += 1;
        return { ok: true, value: {} };
      };
      const result = classifyReviewVerdictDiagnostics(
        jsonFence('{"verdict":"PASS"}'),
        badDetector as unknown as IsProxy,
        double,
      );
      expect(result).toEqual({
        kind: 'refused',
        reason: 'detector-rejected',
        byteLength: 0,
        fenceCount: 0,
      });
      expect(calls).toBe(0);
    }
    const detectorThrew: SnapshotPlainData = () => ({
      ok: false,
      reason: 'detector-threw',
      path: null,
    });
    expect(classifyReviewVerdictDiagnostics('text', types.isProxy, detectorThrew)).toEqual({
      kind: 'refused',
      reason: 'detector-threw',
      byteLength: 0,
      fenceCount: 0,
    });
    const notAFunction = classifyReviewVerdictDiagnostics(
      'text',
      types.isProxy,
      'no' as unknown as SnapshotPlainData,
    );
    expect(notAFunction).toEqual({
      kind: 'refused',
      reason: 'detector-rejected',
      byteLength: 0,
      fenceCount: 0,
    });
  });
});
