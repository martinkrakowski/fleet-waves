/** Job protocol frame tests: each refusal is checked against its exact `DecodeErrorCode`. */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CANCEL_REASONS,
  FrameDecoder,
  MAX_ARTIFACT_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  MAX_LOG_CHUNK_BYTES,
  MAX_TTL_MS,
  decodeArtifactFrame,
  decodeCancelFrame,
  decodeJobFrame,
  decodeJobProtocolFrame,
  decodeLeaseGrantFrame,
  decodeLeaseRenewFrame,
  decodeLogChunkFrame,
  encodeArtifactFrame,
  encodeBytes,
  encodeCancelFrame,
  encodeFrame,
  encodeJobFrame,
  encodeLeaseGrantFrame,
  encodeLeaseRenewFrame,
  encodeLogChunkFrame,
} from '../index.js';

const ids = { jobId: 'job-1', leaseId: 'lease:1', epoch: 3 };
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const bytes = new TextEncoder().encode('hello');

const job = () => ({ v: 1, type: 'job', ...ids, verb: 'gate.run', args: { a: 1 }, expiresAt: 1000 });
const grant = () => ({ v: 1, type: 'lease.grant', ...ids, expiresAt: 1000, jobToken: 'tok' });
const renew = () => ({ v: 1, type: 'lease.renew', ...ids, jobToken: 'tok', requestedTtlMs: 5000 });
const cancel = () => ({ v: 1, type: 'cancel', ...ids, reason: 'operator' });
const log = () => ({ v: 1, type: 'log.chunk', ...ids, stream: 'stdout', offset: 0, data: encodeBytes(bytes) });
const artifact = () => ({
  v: 1, type: 'artifact', ...ids, name: 'out/a.txt', offset: 0, final: true, sha256: sha(bytes), data: encodeBytes(bytes),
});

const cases = [
  ['job', job, decodeJobFrame],
  ['lease.grant', grant, decodeLeaseGrantFrame],
  ['lease.renew', renew, decodeLeaseRenewFrame],
  ['cancel', cancel, decodeCancelFrame],
  ['log.chunk', log, decodeLogChunkFrame],
  ['artifact', artifact, decodeArtifactFrame],
] as const;

function refused(result: { ok: boolean; code?: string }, code: string): void {
  expect(result.ok).toBe(false);
  expect(result.code).toBe(code);
}

function through(frame: object): unknown {
  const out = new FrameDecoder().push(encodeFrame(frame));
  expect(out.error).toBeUndefined();
  return out.frames[0];
}

describe('job protocol frames', () => {
  it.each(cases)('round-trips a %s frame through framing and both decoders', (_name, make, decode) => {
    const wire = through(make());
    const typed = decode(wire);
    expect(typed.ok).toBe(true);
    expect(typed.ok && typed.value).toEqual(make());
    const dispatched = decodeJobProtocolFrame(wire);
    expect(dispatched.ok && dispatched.value).toEqual(make());
  });

  it('round-trips every encoder output', () => {
    const frames = [
      encodeJobFrame({ ...ids, verb: 'gate.run', args: {}, expiresAt: 5 }),
      encodeLeaseGrantFrame({ ...ids, expiresAt: 5, jobToken: 't' }),
      encodeLeaseRenewFrame({ ...ids, jobToken: 't', requestedTtlMs: MAX_TTL_MS }),
      encodeCancelFrame({ ...ids, reason: 'shutdown' }),
      encodeLogChunkFrame({ ...ids, stream: 'stderr', offset: 7, data: bytes }),
      encodeArtifactFrame({ ...ids, name: 'a', offset: 0, final: false, data: bytes }),
    ];
    for (const frame of frames) {
      const decoded = decodeJobProtocolFrame(through(frame));
      expect(decoded.ok && decoded.value).toEqual(frame);
    }
    expect(frames[5]).toMatchObject({ sha256: sha(bytes) });
  });

  it('accepts boundary values', () => {
    expect(decodeLeaseRenewFrame({ ...renew(), requestedTtlMs: 1 }).ok).toBe(true);
    expect(decodeLeaseRenewFrame({ ...renew(), requestedTtlMs: MAX_TTL_MS }).ok).toBe(true);
    expect(decodeJobFrame({ ...job(), jobId: 'a'.repeat(128) }).ok).toBe(true);
    for (const reason of CANCEL_REASONS) expect(decodeCancelFrame({ ...cancel(), reason }).ok).toBe(true);
    const empty = new Uint8Array(0);
    expect(decodeLogChunkFrame({ ...log(), data: encodeBytes(empty) }).ok).toBe(true);
  });

  it('refuses null, non-objects, array-likes, and Proxies with not-an-object', () => {
    for (const input of [null, undefined, 1, 'x', [], { length: 1, 0: 'a' }, new Proxy({}, {}), Object.create({})]) {
      for (const [, , decode] of cases) refused(decode(input), 'not-an-object');
      refused(decodeJobProtocolFrame(input), 'not-an-object');
    }
  });

  it('accepts a valid id and the 512-character token boundary', () => {
    expect(decodeJobFrame({ ...job(), jobId: 'a.b-c_d:1'.replace('_', '.') }).ok).toBe(true);
    expect(decodeLeaseGrantFrame({ ...grant(), jobToken: 'a'.repeat(512) }).ok).toBe(true);
    expect(decodeLeaseGrantFrame({ ...grant(), jobToken: '!~' }).ok).toBe(true);
  });

  it('refuses an oversize base64 string before decoding it', () => {
    const b64 = 'A'.repeat(Math.ceil(MAX_LOG_CHUNK_BYTES / 3) * 4 + 4);
    refused(decodeLogChunkFrame({ ...log(), data: { bytes: 0, b64 } }), 'invalid-field');
  });

  it('never invokes Proxy traps and refuses a getter nested in data', () => {
    let trapped = 0;
    const handler = new Proxy({}, { get: () => () => { trapped += 1; } });
    const proxy = new Proxy({}, handler as ProxyHandler<object>);
    for (const [, , decode] of cases) refused(decode(proxy), 'not-an-object');
    refused(decodeJobProtocolFrame(proxy), 'not-an-object');
    const nested = { bytes: 5 } as Record<string, unknown>;
    Object.defineProperty(nested, 'b64', { enumerable: true, get: () => { trapped += 1; return 'aGVsbG8='; } });
    expect(decodeLogChunkFrame({ ...log(), data: nested }).ok).toBe(false);
    expect(trapped).toBe(0);
  });

  it('refuses non-1 protocol version with unsupported-version even with extra keys', () => {
    for (const v of [0, 2, Number.NaN]) {
      for (const [, make, decode] of cases) refused(decode({ ...make(), v, extra: 1 }), 'unsupported-version');
      refused(decodeJobProtocolFrame({ ...job(), v, extra: 1 }), 'unsupported-version');
    }
  });

  it('refuses unknown keys, symbols, and __proto__ with unknown-key', () => {
    for (const [, make, decode] of cases) {
      refused(decode({ ...make(), extra: 1 }), 'unknown-key');
      refused(decode({ ...make(), [Symbol('s')]: 1 }), 'unknown-key');
      refused(decode(JSON.parse(`${JSON.stringify(make()).slice(0, -1)},"__proto__":{}}`)), 'unknown-key');
    }
    refused(decodeJobProtocolFrame({ ...job(), extra: 1 }), 'unknown-key');
  });

  it('refuses a key that belongs to another frame type with unknown-key', () => {
    refused(decodeCancelFrame({ ...cancel(), jobToken: 't' }), 'unknown-key');
  });

  it('refuses throwing getters without invoking them', () => {
    let invoked = false;
    const getter = { ...job() } as Record<string, unknown>;
    Object.defineProperty(getter, 'jobId', { enumerable: true, get: () => { invoked = true; throw new Error('x'); } });
    refused(decodeJobFrame(getter), 'invalid-field');
    refused(decodeJobProtocolFrame(getter), 'invalid-field');
    const hidden = { ...job() } as Record<string, unknown>;
    Object.defineProperty(hidden, 'verb', { enumerable: false, value: 'run' });
    refused(decodeJobFrame(hidden), 'invalid-field');
    expect(invoked).toBe(false);
  });

  it('refuses wrong types, missing fields, and oversize or malformed values with invalid-field', () => {
    const bad: [string, () => Record<string, unknown>, Record<string, unknown>][] = [
      ['job', job, { jobId: '' }],
      ['job', job, { jobId: 'a'.repeat(129) }],
      ['job', job, { jobId: 'a/b' }],
      ['job', job, { jobId: '.' }],
      ['job', job, { jobId: '..' }],
      ['job', job, { jobId: '-rf' }],
      ['job', job, { leaseId: '..' }],
      ['job', job, { leaseId: '-x' }],
      ['job', job, { leaseId: 'a b' }],
      ['job', job, { verb: 'Bad' }],
      ['job', job, { verb: 'a'.repeat(129) }],
      ['job', job, { epoch: -1 }],
      ['job', job, { epoch: 1.5 }],
      ['job', job, { epoch: 1e308 }],
      ['job', job, { expiresAt: -1 }],
      ['job', job, { args: [] }],
      ['job', job, { args: 'x' }],
      ['lease.grant', grant, { jobToken: '' }],
      ['lease.grant', grant, { jobToken: 'a'.repeat(513) }],
      ['lease.grant', grant, { jobToken: 'a\r\nb' }],
      ['lease.grant', grant, { jobToken: 'a b' }],
      ['lease.grant', grant, { jobToken: 'a\u0001b' }],
      ['lease.grant', grant, { jobToken: 'a\u007fb' }],
      ['lease.renew', renew, { jobToken: 'a\nb' }],
      ['lease.grant', grant, { expiresAt: '1' }],
      ['lease.renew', renew, { requestedTtlMs: 0 }],
      ['lease.renew', renew, { requestedTtlMs: MAX_TTL_MS + 1 }],
      ['lease.renew', renew, { requestedTtlMs: -5 }],
      ['cancel', cancel, { reason: 'because' }],
      ['cancel', cancel, { reason: '' }],
      ['log.chunk', log, { stream: 'stdin' }],
      ['log.chunk', log, { offset: -1 }],
      ['log.chunk', log, { offset: 1e308 }],
      ['log.chunk', log, { data: null }],
      ['log.chunk', log, { data: 'x' }],
      ['artifact', artifact, { name: '' }],
      ['artifact', artifact, { name: '/abs' }],
      ['artifact', artifact, { name: 'a/../b' }],
      ['artifact', artifact, { name: '..' }],
      ['artifact', artifact, { name: './a' }],
      ['artifact', artifact, { name: 'a//b' }],
      ['artifact', artifact, { name: 'a\\b' }],
      ['artifact', artifact, { name: 'a\0b' }],
      ['artifact', artifact, { name: 'a\nb' }],
      ['artifact', artifact, { name: 'a'.repeat(257) }],
      ['artifact', artifact, { sha256: sha(bytes).toUpperCase() }],
      ['artifact', artifact, { sha256: 'abc' }],
      ['artifact', artifact, { final: 'yes' }],
      ['artifact', artifact, { offset: -1 }],
    ];
    for (const [type, make, patch] of bad) {
      const input = { ...make(), ...patch };
      refused(decodeJobProtocolFrame(input), 'invalid-field');
      const decode = cases.find(([name]) => name === type)![2];
      refused(decode(input), 'invalid-field');
    }
    for (const [name, make, decode] of cases) {
      const missing: Record<string, unknown> = { ...make() };
      delete missing['jobId'];
      refused(decode(missing), 'invalid-field');
      expect(name).toBeTruthy();
    }
    refused(decodeJobFrame({ ...job(), type: 'cancel' }), 'invalid-field');
    refused(decodeJobProtocolFrame({ v: 1 }), 'invalid-field');
    refused(decodeJobProtocolFrame({ v: 1, type: 'nope' }), 'invalid-field');
    refused(decodeJobProtocolFrame({ v: 1, type: 7 }), 'invalid-field');
  });

  it('enforces byte payload caps and 1 MiB frame cap', () => {
    const big = new Uint8Array(MAX_LOG_CHUNK_BYTES + 1);
    expect(() => encodeLogChunkFrame({ ...ids, stream: 'stdout', offset: 0, data: big })).toThrow(RangeError);
    expect(() => encodeArtifactFrame({ ...ids, name: 'a', offset: 0, final: true, data: new Uint8Array(MAX_ARTIFACT_CHUNK_BYTES + 1) })).toThrow(RangeError);
    refused(decodeLogChunkFrame({ ...log(), data: encodeBytes(big) }), 'invalid-field');
    const bigArtifact = new Uint8Array(MAX_ARTIFACT_CHUNK_BYTES + 1);
    refused(decodeArtifactFrame({ ...artifact(), data: encodeBytes(bigArtifact), sha256: sha(bigArtifact) }), 'invalid-field');
    const maxLog = encodeLogChunkFrame({ ...ids, stream: 'stdout', offset: 0, data: new Uint8Array(MAX_LOG_CHUNK_BYTES).fill(255) });
    const maxArtifact = encodeArtifactFrame({ ...ids, name: 'a'.repeat(256), offset: 2 ** 53 - 1, final: true, data: new Uint8Array(MAX_ARTIFACT_CHUNK_BYTES).fill(255) });
    expect(encodeFrame(maxLog).byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES + 1);
    expect(encodeFrame(maxArtifact).byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES + 1);
    expect(() => encodeFrame({ ...maxLog, pad: 'x'.repeat(MAX_FRAME_BYTES) })).toThrow(RangeError);
    const out = new FrameDecoder().push(new Uint8Array(MAX_FRAME_BYTES + 1).fill(97));
    expect(out.error).toBe('frame-too-long');
  });

  it('refuses invalid encoder input with TypeError', () => {
    expect(() => encodeJobFrame({ ...ids, verb: 'BAD', args: {}, expiresAt: 1 })).toThrow(TypeError);
    expect(() => encodeLeaseRenewFrame({ ...ids, jobToken: 't', requestedTtlMs: 0 })).toThrow(TypeError);
    expect(() => encodeArtifactFrame({ ...ids, name: '../x', offset: 0, final: true, data: bytes })).toThrow(TypeError);
  });

  it('refuses bytes mismatch and artifact sha256 mismatch with bytes-mismatch', () => {
    refused(decodeLogChunkFrame({ ...log(), data: { bytes: 4, b64: encodeBytes(bytes).b64 } }), 'bytes-mismatch');
    refused(decodeLogChunkFrame({ ...log(), data: { bytes: 5, b64: 'aGVsbG8' } }), 'bytes-mismatch');
    refused(decodeArtifactFrame({ ...artifact(), data: { bytes: 4, b64: encodeBytes(bytes).b64 } }), 'bytes-mismatch');
    refused(decodeArtifactFrame({ ...artifact(), sha256: sha(new Uint8Array([1])) }), 'bytes-mismatch');
    refused(decodeJobProtocolFrame({ ...artifact(), sha256: 'a'.repeat(64) }), 'bytes-mismatch');
  });
});
