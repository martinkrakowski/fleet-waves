import type { DecodeResult } from '../errors.js';
import { fail, isNonNegativeSafeInteger, readClosedFields, readList, readNestedFields } from './host-probe.js';

export const GATE_JOB_REF_PATTERN = /^[0-9a-f]{24}-(?:c[0-9]{1,6}|install)$/;

export const GATE_POLL_STATES = ['RUNNING', 'FINISHED', 'TIMEOUT', 'DIED', 'LOST', 'ERROR', 'EXISTS', 'NOTOOLS'] as const;
export type GatePollState = (typeof GATE_POLL_STATES)[number];

export const GATE_LIST_STATES = ['running', 'finished', 'timed-out', 'died', 'lost'] as const;
export type GateListState = (typeof GATE_LIST_STATES)[number];

export const GATE_LIST_MAX_ENTRIES = 512;
export const GATE_LIST_MAX_SKIPPED = 1_000_000;

export interface GatePollArgs {
  readonly jobRef: string;
}

export interface GatePollResult {
  readonly state: GatePollState;
  readonly start: number | null;
  readonly deadline: number | null;
  readonly code: number | null;
  readonly ended: number | null;
  readonly mac: string | null;
}

export interface GateListArgs {
  readonly prefixes: readonly string[];
}

export interface GateListEntry {
  readonly jobRef: string;
  readonly state: GateListState;
  readonly start: number;
  readonly deadline: number;
  readonly runId: string | null;
}

export interface GateListResult {
  readonly entries: readonly GateListEntry[];
  /** `true` when the listing may be incomplete; an agent that does not send the flag is treated as truncating. */
  readonly truncated: boolean;
  /** How many directory names the agent skipped while listing. */
  readonly skipped: number;
}

const POLL_ARGS_KEYS = ['jobRef'] as const;
const POLL_RESULT_KEYS = ['state', 'start', 'deadline', 'code', 'ended', 'mac'] as const;
const LIST_ARGS_KEYS = ['prefixes'] as const;
const LIST_RESULT_KEYS = ['entries', 'truncated', 'skipped'] as const;
const LIST_ENTRY_KEYS = ['jobRef', 'state', 'start', 'deadline', 'runId'] as const;
const PREFIX_PATTERN = /^[0-9a-f]{24}$/;
const MAX_MAC_LENGTH = 64;
const MAX_TEXT_LENGTH = 128;
const MAX_EXIT_CODE = 255;

function isPollState(value: unknown): value is GatePollState {
  return GATE_POLL_STATES.some((state) => state === value);
}

function isListState(value: unknown): value is GateListState {
  return GATE_LIST_STATES.some((state) => state === value);
}

function boundedText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT_LENGTH;
}

function nullableCount(value: unknown): value is number | null {
  return value === null || isNonNegativeSafeInteger(value);
}

export function decodeGatePollArgs(input: unknown): DecodeResult<GatePollArgs> {
  const shape = readClosedFields(input, POLL_ARGS_KEYS);
  if (!shape.ok) return shape;
  const jobRef = shape.value.get('jobRef');
  if (typeof jobRef !== 'string' || !GATE_JOB_REF_PATTERN.test(jobRef)) return fail('invalid-field');
  return { ok: true, value: { jobRef } };
}

export function decodeGatePollResult(input: unknown): DecodeResult<GatePollResult> {
  const shape = readClosedFields(input, POLL_RESULT_KEYS);
  if (!shape.ok) return shape;
  const { value: fields } = shape;
  const state = fields.get('state');
  const start = fields.get('start');
  const deadline = fields.get('deadline');
  const code = fields.get('code');
  const ended = fields.get('ended');
  const mac = fields.get('mac');
  if (!isPollState(state)) return fail('invalid-field');
  if (!nullableCount(start) || !nullableCount(deadline) || !nullableCount(ended)) return fail('invalid-field');
  if (code !== null && (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > MAX_EXIT_CODE)) {
    return fail('invalid-field');
  }
  if (mac !== null && (typeof mac !== 'string' || mac.length === 0 || mac.length > MAX_MAC_LENGTH)) {
    return fail('invalid-field');
  }
  return { ok: true, value: { state, start, deadline, code: code as number | null, ended, mac: mac as string | null } };
}

export function decodeGateListArgs(input: unknown): DecodeResult<GateListArgs> {
  const shape = readClosedFields(input, LIST_ARGS_KEYS);
  if (!shape.ok) return shape;
  const listed = readList(shape.value.get('prefixes'), GATE_LIST_MAX_ENTRIES);
  if (!listed.ok) return listed;
  const prefixes: string[] = [];
  for (const prefix of listed.value) {
    if (typeof prefix !== 'string' || !PREFIX_PATTERN.test(prefix)) return fail('invalid-field');
    prefixes.push(prefix);
  }
  return { ok: true, value: { prefixes } };
}

export function decodeGateListResult(input: unknown): DecodeResult<GateListResult> {
  const shape = readClosedFields(input, LIST_RESULT_KEYS);
  if (!shape.ok) return shape;
  const listed = readList(shape.value.get('entries'), GATE_LIST_MAX_ENTRIES);
  if (!listed.ok) return listed;
  const truncatedField = shape.value.get('truncated');
  if (truncatedField !== undefined && typeof truncatedField !== 'boolean') return fail('invalid-field');
  const truncated = truncatedField ?? true;
  const skippedField = shape.value.get('skipped');
  const skipped = skippedField === undefined ? 0 : skippedField;
  if (!isNonNegativeSafeInteger(skipped) || skipped > GATE_LIST_MAX_SKIPPED) return fail('invalid-field');
  const entries: GateListEntry[] = [];
  for (const item of listed.value) {
    const entry = readNestedFields(item, LIST_ENTRY_KEYS);
    if (!entry.ok) return entry;
    const jobRef = entry.value.get('jobRef');
    const state = entry.value.get('state');
    const start = entry.value.get('start');
    const deadline = entry.value.get('deadline');
    const runId = entry.value.get('runId');
    if (!boundedText(jobRef) || !isListState(state)) return fail('invalid-field');
    if (!isNonNegativeSafeInteger(start) || !isNonNegativeSafeInteger(deadline)) return fail('invalid-field');
    if (runId !== null && !boundedText(runId)) return fail('invalid-field');
    entries.push({ jobRef, state, start, deadline, runId });
  }
  return { ok: true, value: { entries, truncated, skipped } };
}
