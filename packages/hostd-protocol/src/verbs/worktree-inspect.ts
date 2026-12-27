import { decodeBytes } from '../envelope.js';
import type { DecodeResult } from '../errors.js';
import { INSPECTION_RULES_VERSION } from '../git-clone-pins.js';
import { fail, isPosixAbsolutePath, readClosedFields, readList } from './host-probe.js';

export interface WorktreeInspectArgs {
  readonly worktree: string;
  readonly existsPaths: readonly string[];
  /** The inspection rules the caller relies on; an agent with other rules refuses. */
  readonly rules?: number;
}

export interface WorktreeInspectResult {
  readonly head: string;
  readonly status: Uint8Array;
  readonly exists: readonly boolean[];
}

const ARGS_KEYS = ['worktree', 'existsPaths', 'rules'] as const;
const RESULT_KEYS = ['head', 'status', 'exists'] as const;
const MAX_EXISTS_PATHS = 256;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

function isRelativeProbePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  if (WINDOWS_DRIVE_PREFIX.test(value)) return false;
  return !value.split('/').some((segment) => segment === '.' || segment === '..');
}

export function decodeWorktreeInspectArgs(input: unknown): DecodeResult<WorktreeInspectArgs> {
  const shape = readClosedFields(input, ARGS_KEYS);
  if (!shape.ok) return shape;
  const worktree = shape.value.get('worktree');
  if (!isPosixAbsolutePath(worktree)) return fail('invalid-field');
  const listed = readList(shape.value.get('existsPaths'), MAX_EXISTS_PATHS);
  if (!listed.ok) return listed;
  const existsPaths: string[] = [];
  for (const path of listed.value) {
    if (!isRelativeProbePath(path)) return fail('invalid-field');
    existsPaths.push(path);
  }
  // Absent from a caller older than the rules version.
  const rules = shape.value.get('rules');
  if (rules === undefined) return { ok: true, value: { worktree, existsPaths } };
  if (rules !== INSPECTION_RULES_VERSION) return fail('invalid-field');
  return { ok: true, value: { worktree, existsPaths, rules } };
}

export function decodeWorktreeInspectResult(input: unknown): DecodeResult<WorktreeInspectResult> {
  const shape = readClosedFields(input, RESULT_KEYS);
  if (!shape.ok) return shape;
  const head = shape.value.get('head');
  if (typeof head !== 'string' || head.length === 0) return fail('invalid-field');
  const status = decodeBytes(shape.value.get('status'));
  if (!status.ok) return status.code === 'not-an-object' ? fail('invalid-field') : status;
  const listed = readList(shape.value.get('exists'), MAX_EXISTS_PATHS);
  if (!listed.ok) return listed;
  const exists: boolean[] = [];
  for (const flag of listed.value) {
    if (typeof flag !== 'boolean') return fail('invalid-field');
    exists.push(flag);
  }
  return { ok: true, value: { head, status: status.value, exists } };
}
