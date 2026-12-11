import { createHash } from 'node:crypto';
import {
  asNestedFailure,
  decodeBytes,
  decodeOpaque,
  encodeBytes,
  readShape,
  type BytesPayload,
  type JsonObject,
} from './envelope.js';
import type { DecodeErrorCode, DecodeResult } from './errors.js';

export const JOB_PROTOCOL_VERSION = 1;

export const MAX_JOB_ID_LENGTH = 128;
export const MAX_LEASE_ID_LENGTH = 128;
export const MAX_JOB_TOKEN_LENGTH = 512;
export const MAX_VERB_LENGTH = 128;
export const MAX_ARTIFACT_NAME_LENGTH = 256;
export const MAX_TTL_MS = 86_400_000;
/** Raw bytes per chunk: base64 plus envelope fields always fit within `MAX_FRAME_BYTES`. */
export const MAX_LOG_CHUNK_BYTES = 524_288;
export const MAX_ARTIFACT_CHUNK_BYTES = 524_288;

/** The closed set of reasons a cancel frame may carry. */
export const CANCEL_REASONS = ['operator', 'lease-expired', 'superseded', 'shutdown'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export const LOG_STREAMS = ['stdout', 'stderr'] as const;
export type LogStream = (typeof LOG_STREAMS)[number];

// An identifier starts alphanumeric, so '.', '..' and a leading '-' are refused.
const ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_JOB_ID_LENGTH - 1}}$`);
const LEASE_ID_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${MAX_LEASE_ID_LENGTH - 1}}$`);
const VERB_PATTERN = new RegExp(`^[a-z][a-z0-9.-]{0,${MAX_VERB_LENGTH - 1}}$`);
const TOKEN_PATTERN = new RegExp(`^[\\x21-\\x7e]{1,${MAX_JOB_TOKEN_LENGTH}}$`);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export interface JobFrame {
  readonly v: 1;
  readonly type: 'job';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly verb: string;
  readonly args: JsonObject;
  readonly expiresAt: number;
}

/** The job token travels only in `lease.grant` and `lease.renew`; other frames are bound by jobId, leaseId and epoch. */
export interface LeaseGrantFrame {
  readonly v: 1;
  readonly type: 'lease.grant';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly jobToken: string;
}

export interface LeaseRenewFrame {
  readonly v: 1;
  readonly type: 'lease.renew';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly jobToken: string;
  readonly requestedTtlMs: number;
}

export interface CancelFrame {
  readonly v: 1;
  readonly type: 'cancel';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly reason: CancelReason;
}

export interface LogChunkFrame {
  readonly v: 1;
  readonly type: 'log.chunk';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly stream: LogStream;
  readonly offset: number;
  readonly data: BytesPayload;
}

/** One artifact chunk; `sha256` is the digest of this frame's decoded bytes. */
export interface ArtifactFrame {
  readonly v: 1;
  readonly type: 'artifact';
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly name: string;
  readonly offset: number;
  readonly final: boolean;
  readonly sha256: string;
  readonly data: BytesPayload;
}

export type JobProtocolFrame =
  | JobFrame
  | LeaseGrantFrame
  | LeaseRenewFrame
  | CancelFrame
  | LogChunkFrame
  | ArtifactFrame;

const JOB_KEYS = ['v', 'type', 'jobId', 'leaseId', 'epoch', 'verb', 'args', 'expiresAt'] as const;
const GRANT_KEYS = ['v', 'type', 'jobId', 'leaseId', 'epoch', 'expiresAt', 'jobToken'] as const;
const RENEW_KEYS = ['v', 'type', 'jobId', 'leaseId', 'epoch', 'jobToken', 'requestedTtlMs'] as const;
const CANCEL_KEYS = ['v', 'type', 'jobId', 'leaseId', 'epoch', 'reason'] as const;
const LOG_KEYS = ['v', 'type', 'jobId', 'leaseId', 'epoch', 'stream', 'offset', 'data'] as const;
const ARTIFACT_KEYS = [
  'v', 'type', 'jobId', 'leaseId', 'epoch', 'name', 'offset', 'final', 'sha256', 'data',
] as const;
const ALL_FRAME_KEYS: readonly string[] = [
  ...new Set([...JOB_KEYS, ...GRANT_KEYS, ...RENEW_KEYS, ...CANCEL_KEYS, ...LOG_KEYS, ...ARTIFACT_KEYS]),
];

type Fields = ReadonlyMap<string, unknown>;

function fail(code: DecodeErrorCode): { readonly ok: false; readonly code: DecodeErrorCode } {
  return { ok: false, code };
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function idField(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function leaseIdField(value: unknown): value is string {
  return typeof value === 'string' && LEASE_ID_PATTERN.test(value);
}

function tokenField(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

function validName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ARTIFACT_NAME_LENGTH) return false;
  if (value.startsWith('/') || value.includes('\\') || CONTROL_PATTERN.test(value)) return false;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function reader<T>(
  keys: readonly string[],
  type: string,
  build: (fields: Fields) => DecodeResult<T>,
): (input: unknown) => DecodeResult<T> {
  return (input) => {
    const shape = readShape(input, keys, 'v');
    if (!shape.ok) return shape;
    if (shape.value.get('v') !== JOB_PROTOCOL_VERSION || shape.value.get('type') !== type) return fail('invalid-field');
    for (const key of keys) if (!shape.value.has(key)) return fail('invalid-field');
    return build(shape.value);
  };
}

function common(fields: Fields): { jobId: string; leaseId: string; epoch: number } | undefined {
  const jobId = fields.get('jobId');
  const leaseId = fields.get('leaseId');
  const epoch = fields.get('epoch');
  if (!idField(jobId) || !leaseIdField(leaseId) || !nonNegativeInteger(epoch)) return undefined;
  return { jobId, leaseId, epoch };
}

export const decodeJobFrame = reader<JobFrame>(JOB_KEYS, 'job', (fields) => {
  const base = common(fields);
  const verb = fields.get('verb');
  const expiresAt = fields.get('expiresAt');
  if (base === undefined || typeof verb !== 'string' || !VERB_PATTERN.test(verb) || !nonNegativeInteger(expiresAt)) {
    return fail('invalid-field');
  }
  const args = decodeOpaque(fields.get('args'));
  if (!args.ok) return args;
  return { ok: true, value: { v: 1, type: 'job', ...base, verb, args: args.value, expiresAt } };
});

export const decodeLeaseGrantFrame = reader<LeaseGrantFrame>(GRANT_KEYS, 'lease.grant', (fields) => {
  const base = common(fields);
  const expiresAt = fields.get('expiresAt');
  const jobToken = fields.get('jobToken');
  if (base === undefined || !nonNegativeInteger(expiresAt) || !tokenField(jobToken)) return fail('invalid-field');
  return { ok: true, value: { v: 1, type: 'lease.grant', ...base, expiresAt, jobToken } };
});

export const decodeLeaseRenewFrame = reader<LeaseRenewFrame>(RENEW_KEYS, 'lease.renew', (fields) => {
  const base = common(fields);
  const jobToken = fields.get('jobToken');
  const requestedTtlMs = fields.get('requestedTtlMs');
  if (base === undefined || !tokenField(jobToken) || !nonNegativeInteger(requestedTtlMs)) return fail('invalid-field');
  if (requestedTtlMs <= 0 || requestedTtlMs > MAX_TTL_MS) return fail('invalid-field');
  return { ok: true, value: { v: 1, type: 'lease.renew', ...base, jobToken, requestedTtlMs } };
});

export const decodeCancelFrame = reader<CancelFrame>(CANCEL_KEYS, 'cancel', (fields) => {
  const base = common(fields);
  const reason = CANCEL_REASONS.find((candidate) => candidate === fields.get('reason'));
  if (base === undefined || reason === undefined) return fail('invalid-field');
  return { ok: true, value: { v: 1, type: 'cancel', ...base, reason } };
});

function decodeChunk(raw: unknown, limit: number): DecodeResult<Uint8Array> {
  const shape = readShape(raw, ['bytes', 'b64']);
  if (shape.ok) {
    const b64 = shape.value.get('b64');
    if (typeof b64 === 'string' && b64.length > Math.ceil(limit / 3) * 4) return fail('invalid-field');
  }
  const bytes = decodeBytes(raw);
  if (!bytes.ok) return fail(asNestedFailure(bytes.code));
  if (bytes.value.byteLength > limit) return fail('invalid-field');
  return bytes;
}

export const decodeLogChunkFrame = reader<LogChunkFrame>(LOG_KEYS, 'log.chunk', (fields) => {
  const base = common(fields);
  const stream = LOG_STREAMS.find((candidate) => candidate === fields.get('stream'));
  const offset = fields.get('offset');
  if (base === undefined || stream === undefined || !nonNegativeInteger(offset)) return fail('invalid-field');
  const decoded = decodeChunk(fields.get('data'), MAX_LOG_CHUNK_BYTES);
  if (!decoded.ok) return decoded;
  return { ok: true, value: { v: 1, type: 'log.chunk', ...base, stream, offset, data: encodeBytes(decoded.value) } };
});

export const decodeArtifactFrame = reader<ArtifactFrame>(ARTIFACT_KEYS, 'artifact', (fields) => {
  const base = common(fields);
  const name = fields.get('name');
  const offset = fields.get('offset');
  const final = fields.get('final');
  const sha256 = fields.get('sha256');
  if (base === undefined || !validName(name) || !nonNegativeInteger(offset) || typeof final !== 'boolean') {
    return fail('invalid-field');
  }
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return fail('invalid-field');
  const decoded = decodeChunk(fields.get('data'), MAX_ARTIFACT_CHUNK_BYTES);
  if (!decoded.ok) return decoded;
  if (createHash('sha256').update(decoded.value).digest('hex') !== sha256) return fail('bytes-mismatch');
  return {
    ok: true,
    value: { v: 1, type: 'artifact', ...base, name, offset, final, sha256, data: encodeBytes(decoded.value) },
  };
});

const DECODERS: Readonly<Record<JobProtocolFrame['type'], (input: unknown) => DecodeResult<JobProtocolFrame>>> = {
  job: decodeJobFrame,
  'lease.grant': decodeLeaseGrantFrame,
  'lease.renew': decodeLeaseRenewFrame,
  cancel: decodeCancelFrame,
  'log.chunk': decodeLogChunkFrame,
  artifact: decodeArtifactFrame,
};

export function decodeJobProtocolFrame(input: unknown): DecodeResult<JobProtocolFrame> {
  const shape = readShape(input, ALL_FRAME_KEYS, 'v');
  if (!shape.ok) return shape;
  const type = shape.value.get('type');
  const known = (Object.keys(DECODERS) as JobProtocolFrame['type'][]).find((candidate) => candidate === type);
  if (known === undefined) return fail('invalid-field');
  return DECODERS[known](input);
}

function checked<T>(result: DecodeResult<T>): T {
  if (!result.ok) throw new TypeError(`invalid job protocol frame: ${result.code}`);
  return result.value;
}

function assertChunk(data: Uint8Array, limit: number): void {
  if (data.byteLength > limit) throw new RangeError('chunk exceeds the byte limit');
}

export type JobFrameInput = Omit<JobFrame, 'v' | 'type'>;
export type LeaseGrantFrameInput = Omit<LeaseGrantFrame, 'v' | 'type'>;
export type LeaseRenewFrameInput = Omit<LeaseRenewFrame, 'v' | 'type'>;
export type CancelFrameInput = Omit<CancelFrame, 'v' | 'type'>;
export type LogChunkFrameInput = Omit<LogChunkFrame, 'v' | 'type' | 'data'> & { readonly data: Uint8Array };
export type ArtifactFrameInput = Omit<ArtifactFrame, 'v' | 'type' | 'data' | 'sha256'> & {
  readonly data: Uint8Array;
};

export function encodeJobFrame(input: JobFrameInput): JobFrame {
  return checked(decodeJobFrame({ ...input, v: 1, type: 'job' }));
}

export function encodeLeaseGrantFrame(input: LeaseGrantFrameInput): LeaseGrantFrame {
  return checked(decodeLeaseGrantFrame({ ...input, v: 1, type: 'lease.grant' }));
}

export function encodeLeaseRenewFrame(input: LeaseRenewFrameInput): LeaseRenewFrame {
  return checked(decodeLeaseRenewFrame({ ...input, v: 1, type: 'lease.renew' }));
}

export function encodeCancelFrame(input: CancelFrameInput): CancelFrame {
  return checked(decodeCancelFrame({ ...input, v: 1, type: 'cancel' }));
}

export function encodeLogChunkFrame(input: LogChunkFrameInput): LogChunkFrame {
  assertChunk(input.data, MAX_LOG_CHUNK_BYTES);
  return checked(decodeLogChunkFrame({ ...input, v: 1, type: 'log.chunk', data: encodeBytes(input.data) }));
}

export function encodeArtifactFrame(input: ArtifactFrameInput): ArtifactFrame {
  assertChunk(input.data, MAX_ARTIFACT_CHUNK_BYTES);
  const sha256 = createHash('sha256').update(input.data).digest('hex');
  return checked(
    decodeArtifactFrame({ ...input, v: 1, type: 'artifact', sha256, data: encodeBytes(input.data) }),
  );
}
