import type { DecodeResult } from '../errors.js';
import { GATE_JOB_REF_PATTERN, decodeGatePollResult } from './gate-read.js';
import type { GatePollResult } from './gate-read.js';
import { fail, readClosedFields } from './host-probe.js';

/**
 * The write verb that starts one detached gate job. The command is a name the
 * host agent has registered, never a free-form string; the shape carries no
 * argument vector, environment or shell field.
 */
export interface GateStartArgs {
  readonly repository: string;
  readonly worktree: string;
  readonly command: string;
  readonly jobRef: string;
  readonly runId: string;
  readonly timeoutSeconds: number;
  readonly key: string;
}

export type GateStartResult = GatePollResult;

const ARGS_KEYS = ['repository', 'worktree', 'command', 'jobRef', 'runId', 'timeoutSeconds', 'key'] as const;
const MAX_TEXT_LENGTH = 128;
const MAX_WORKTREE_LENGTH = 1024;
const MAX_TIMEOUT_SECONDS = 86_400;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function isRepository(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TEXT_LENGTH &&
    !CONTROL_PATTERN.test(value) &&
    !value.split('/').includes('..')
  );
}

function isWorktreePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_WORKTREE_LENGTH &&
    value.startsWith('/') &&
    value !== '/' &&
    !CONTROL_PATTERN.test(value) &&
    !value.includes('//') &&
    !value.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

export function decodeGateStartArgs(input: unknown): DecodeResult<GateStartArgs> {
  const shape = readClosedFields(input, ARGS_KEYS);
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const repository = fields.get('repository');
  const worktree = fields.get('worktree');
  const command = fields.get('command');
  const jobRef = fields.get('jobRef');
  const runId = fields.get('runId');
  const timeoutSeconds = fields.get('timeoutSeconds');
  const key = fields.get('key');
  if (!isRepository(repository)) return fail('invalid-field');
  if (!isWorktreePath(worktree)) return fail('invalid-field');
  if (!matches(command, NAME_PATTERN)) return fail('invalid-field');
  if (!matches(jobRef, GATE_JOB_REF_PATTERN)) return fail('invalid-field');
  if (!matches(runId, NAME_PATTERN)) return fail('invalid-field');
  if (
    typeof timeoutSeconds !== 'number' ||
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    return fail('invalid-field');
  }
  if (!matches(key, KEY_PATTERN)) return fail('invalid-field');
  return { ok: true, value: { repository, worktree, command, jobRef, runId, timeoutSeconds, key } };
}

export function decodeGateStartResult(input: unknown): DecodeResult<GateStartResult> {
  return decodeGatePollResult(input);
}
