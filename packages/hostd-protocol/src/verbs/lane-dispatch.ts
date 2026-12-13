import type { DecodeResult } from '../errors.js';
import { fail, readClosedFields, readNestedFields } from './host-probe.js';

/**
 * The write verb that starts one lane session in a confined worktree. It names a
 * registered repository, a worktree, a brief reference inside that worktree, the
 * attempt, job and lease identifiers with the lease epoch, a seat and a timeout.
 * It carries no argument vector, shell command, environment, runner identity or
 * tenant field: the host agent builds its own launch from these typed values.
 */
export const LANE_DISPATCH_OUTCOMES = ['started', 'refused', 'blocked', 'runner-unavailable', 'unknown'] as const;
export type LaneDispatchOutcome = (typeof LANE_DISPATCH_OUTCOMES)[number];

export interface LaneDispatchSeat {
  readonly model: string;
  readonly agent?: string;
  readonly variant?: string;
}

export interface LaneDispatchArgs {
  readonly repository: string;
  readonly worktree: string;
  readonly briefRef: string;
  readonly attemptId: string;
  readonly jobId: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly seat: LaneDispatchSeat;
  readonly timeoutSeconds: number;
  readonly baseCommit: string;
}

export interface LaneDispatchResult {
  readonly outcome: LaneDispatchOutcome;
  readonly sessionId: string | null;
  readonly reason: string | null;
}

const ARGS_KEYS = [
  'repository',
  'worktree',
  'briefRef',
  'attemptId',
  'jobId',
  'leaseId',
  'epoch',
  'seat',
  'timeoutSeconds',
  'baseCommit',
] as const;
const SEAT_KEYS = ['model', 'agent', 'variant'] as const;
const RESULT_KEYS = ['outcome', 'sessionId', 'reason'] as const;
const MAX_TEXT_LENGTH = 128;
const MAX_WORKTREE_LENGTH = 1024;
const MAX_BRIEF_REF_LENGTH = 512;
const MAX_REASON_LENGTH = 512;
const MAX_TIMEOUT_SECONDS = 86_400;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const POLLUTING_NAMES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL_PATTERN.test(value);
}

function isRepository(value: unknown): value is string {
  return isText(value, MAX_TEXT_LENGTH) && !value.split('/').includes('..') && !POLLUTING_NAMES.includes(value);
}

function isWorktreePath(value: unknown): value is string {
  return (
    isText(value, MAX_WORKTREE_LENGTH) &&
    value.startsWith('/') &&
    value !== '/' &&
    !value.includes('//') &&
    !value.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

function isBriefRef(value: unknown): value is string {
  return (
    isText(value, MAX_BRIEF_REF_LENGTH) &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function decodeSeat(input: unknown): DecodeResult<LaneDispatchSeat> {
  const shape = readNestedFields(input, SEAT_KEYS);
  if (!shape.ok) return shape;
  const model = shape.value.get('model');
  const agent = shape.value.get('agent');
  const variant = shape.value.get('variant');
  if (!isText(model, MAX_TEXT_LENGTH)) return fail('invalid-field');
  if (shape.value.has('agent') && !isText(agent, MAX_TEXT_LENGTH)) return fail('invalid-field');
  if (shape.value.has('variant') && !isText(variant, MAX_TEXT_LENGTH)) return fail('invalid-field');
  return {
    ok: true,
    value: {
      model,
      ...(typeof agent === 'string' ? { agent } : {}),
      ...(typeof variant === 'string' ? { variant } : {}),
    },
  };
}

export function decodeLaneDispatchArgs(input: unknown): DecodeResult<LaneDispatchArgs> {
  const shape = readClosedFields(input, ARGS_KEYS);
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const repository = fields.get('repository');
  const worktree = fields.get('worktree');
  const briefRef = fields.get('briefRef');
  const attemptId = fields.get('attemptId');
  const jobId = fields.get('jobId');
  const leaseId = fields.get('leaseId');
  const epoch = fields.get('epoch');
  const timeoutSeconds = fields.get('timeoutSeconds');
  const baseCommit = fields.get('baseCommit');
  if (!isRepository(repository)) return fail('invalid-field');
  if (!isWorktreePath(worktree)) return fail('invalid-field');
  if (!isBriefRef(briefRef)) return fail('invalid-field');
  if (!matches(attemptId, ID_PATTERN) || !matches(jobId, ID_PATTERN) || !matches(leaseId, ID_PATTERN)) {
    return fail('invalid-field');
  }
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return fail('invalid-field');
  const seat = decodeSeat(fields.get('seat'));
  if (!seat.ok) return seat;
  if (
    typeof timeoutSeconds !== 'number' ||
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    return fail('invalid-field');
  }
  if (!matches(baseCommit, COMMIT_PATTERN)) return fail('invalid-field');
  return {
    ok: true,
    value: { repository, worktree, briefRef, attemptId, jobId, leaseId, epoch, seat: seat.value, timeoutSeconds, baseCommit },
  };
}

export function decodeLaneDispatchResult(input: unknown): DecodeResult<LaneDispatchResult> {
  const shape = readClosedFields(input, RESULT_KEYS);
  if (!shape.ok) return shape;
  const outcome = shape.value.get('outcome');
  const sessionId = shape.value.get('sessionId');
  const reason = shape.value.get('reason');
  if (typeof outcome !== 'string' || !(LANE_DISPATCH_OUTCOMES as readonly string[]).includes(outcome)) {
    return fail('invalid-field');
  }
  if (sessionId !== null && !isText(sessionId, MAX_TEXT_LENGTH)) return fail('invalid-field');
  if (reason !== null && !isText(reason, MAX_REASON_LENGTH)) return fail('invalid-field');
  if (outcome === 'started' && sessionId === null) return fail('invalid-field');
  return { ok: true, value: { outcome: outcome as LaneDispatchOutcome, sessionId, reason } };
}
