/**
 * `fleet-v2 trial`: record alternating arm assignments for work orders and
 * report what each arm of a recorded trial achieved.
 *
 * Arms are names only; the command changes no seats and routes no work. One
 * record per trial lives at `<stateDir>/trials/<name>.json`, installed by an
 * atomic temporary-file rename under an exclusive `<file>.lock`.
 *
 * The report is read-only: it reads the assignments, the attempts and the
 * runs of the state directory and writes nothing. A figure it cannot measure
 * is printed as `unknown`, never as a smaller number, and a store it cannot
 * read is refused whole.
 *
 * Every input of the report arrives at a boundary: the command line and the
 * trial file through the codec below, the stored records through the
 * work-execution ports. The attempt records are read again through
 * `readAttemptRecord`, the versioned reader that owns their type, before a
 * figure is computed; a record that does not read is an unreadable store, and
 * the whole report is refused.
 *
 * Hostile input is decoded once, at the boundary (`decodeTrialText` for the
 * file and `parseTrialArgs` for the command line), through one `createCodec`
 * schema. The byte and assignment bounds are read from the raw text before it
 * is parsed, so hostile bulk never reaches `JSON.parse`. Every hostile case
 * returns a typed refusal (`{ ok: false, reason, path }`) and exits 1; only
 * usage errors (a missing state directory or an unknown subcommand) throw
 * `CliUsageError` and exit 2.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, lstat, open, readFile, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { types } from 'node:util';

import { createCodec, type DecodeRefusalReason, type InferSchema, type RootCodecSchema, type Validated } from '@fleet/shared';
import {
  AttemptRepositoryAdapter,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  readAttemptRecord,
  type AttemptRecord,
  type LaneRunJournalEntryRecord,
  type LaneRunRecord,
} from '@fleet/work-execution';

import { CliUsageError } from './commands/payload.js';
import { FileLockTimeoutError, withFileLock, type FileLockOptions, type FileLockRefusalReason } from './file-store.js';
import type { CliIo } from './index.js';

export const TRIAL_MAX_BYTES = 256 * 1024;
export const TRIAL_MAX_ASSIGNMENTS = 1000;
const TRIAL_MAX_ARMS = 32;
/** How long an assign waits for another one; long enough for a slow disk sync. */
export const TRIAL_LOCK_WAIT_MS = 10_000;
const VALUE_FLAGS: ReadonlySet<string> = new Set(['trial', 'arms', 'work-order', 'json']);

export const TRIAL_HELP = `Usage: fleet-v2 trial assign --trial <name> --arms <a,b[,c]> --work-order <id>
       fleet-v2 trial list --trial <name>
       fleet-v2 trial report --trial <name>

Record which arm a work order belongs to, alternating: the arm with the fewest
assignments, ties by the order given. Asking again for the same work order
returns its recorded arm. The arm list is stored on first use; a later different
list is refused. Arms are names only: nothing changes seats or routes work.
The record is <state dir>/trials/<name>.json; a state directory is required.

The report (read-only) prints one row per arm of the recorded trial: the units
assigned to it, the units whose run record says merged, the merge rate, the fix
attempts per merged unit, the total measured cost, the cost per merged unit,
the mean minutes from the first attempt to the merge, and the parks. A figure
it cannot measure is printed as unknown; a store it cannot read is refused
whole, with no partial figures. It writes nothing.

An assign waits up to 10 seconds for another one. The lock of a process that is
gone is taken over. A 'lock-held' refusal names the lock file and the reason. If
it stays, make sure no assign is running, then remove the lock with:
  fleet-v2 state lock-clear <lock file> --yes --sole-writer

Exit codes: 0 completed, 1 refused, 2 usage error.`;

const NAME_SCHEMA = {
  kind: 'string',
  maxLength: 128,
  pattern: '[A-Za-z0-9][A-Za-z0-9._:@-]*',
} as const;

const ARMS_SCHEMA = {
  kind: 'array',
  maxItems: TRIAL_MAX_ARMS,
  items: NAME_SCHEMA,
} as const;

const ASSIGNMENTS_SCHEMA = {
  kind: 'array',
  maxItems: TRIAL_MAX_ASSIGNMENTS,
  items: {
    kind: 'object',
    exact: true,
    fields: { workOrder: NAME_SCHEMA, arm: NAME_SCHEMA },
  },
} as const;

/** The single schema for both the trial file and the command-line boundary. */
const TRIAL_BOUNDARY_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    schemaVersion: { optional: { kind: 'literal', value: 1 } },
    trial: { optional: NAME_SCHEMA },
    arms: { optional: ARMS_SCHEMA },
    workOrder: { optional: NAME_SCHEMA },
    assignments: { optional: ASSIGNMENTS_SCHEMA },
  },
} as const satisfies RootCodecSchema;

const TRIAL_CODEC = createCodec('cli.trial.boundary', TRIAL_BOUNDARY_SCHEMA, { isProxy: types.isProxy });

type TrialBoundary = Validated<InferSchema<typeof TRIAL_BOUNDARY_SCHEMA>>;

export type TrialRefusalReason =
  | DecodeRefusalReason
  | 'too-large'
  | 'invalid-text'
  | 'invalid-arms'
  | 'changed-arms'
  | 'inconsistent-record'
  | 'lock-held'
  | 'lock-unavailable'
  | 'stores-unreadable'
  | 'trials-dir-unsafe'
  | 'trials-dir-unavailable'
  | 'trial-missing'
  | 'unreadable'
  | 'io-error';

export type TrialBoundaryResult<T> =
  | { readonly ok: true; readonly value: T }
  | TrialRefusal;

/** The lock file a refused assign waited for, and why it was not taken over. */
interface TrialLockHolder {
  readonly file: string;
  readonly reason: FileLockRefusalReason | 'busy';
}

interface TrialRefusal {
  readonly ok: false;
  readonly reason: TrialRefusalReason;
  readonly path: string | null;
  readonly lock?: TrialLockHolder;
}

interface TrialAssignment {
  readonly workOrder: string;
  readonly arm: string;
}

interface TrialRecord {
  readonly schemaVersion: 1;
  readonly arms: readonly string[];
  readonly assignments: readonly TrialAssignment[];
}

interface AssignInput {
  readonly trial: string;
  readonly arms: readonly string[];
  readonly workOrder: string;
}

interface AssignOutcome {
  readonly outcome: 'recorded';
  readonly trial: string;
  readonly workOrder: string;
  readonly arm: string;
}

export interface TrialCliOptions {
  readonly stateDir?: string;
  /** Lock wait and probes for tests; production uses `TRIAL_LOCK_WAIT_MS` and the system probes. */
  readonly lock?: FileLockOptions;
}

function refuse(reason: TrialRefusalReason, path: string | null): TrialRefusal {
  return { ok: false, reason, path };
}

export type TrialBoundaryKind = 'record' | 'assign' | 'list' | 'report';

function requiredFieldsFor(kind: TrialBoundaryKind): readonly string[] {
  if (kind === 'record') return ['schemaVersion', 'arms', 'assignments'];
  if (kind === 'assign') return ['trial', 'arms', 'workOrder'];
  return ['trial'];
}

function decodeTrialValue(value: unknown, kind: TrialBoundaryKind): TrialBoundaryResult<TrialBoundary> {
  const decoded = TRIAL_CODEC.decode(value);
  if (!decoded.ok) return decoded;
  for (const field of requiredFieldsFor(kind)) {
    if (!Object.hasOwn(decoded.value, field)) return refuse('missing-key', field);
  }
  return decoded;
}

/** One JSON string read from raw text: its decoded value and the index after it. */
interface RawJsonString {
  readonly value: string;
  readonly next: number;
}

/** One open container while raw JSON text is scanned. */
type RawJsonFrame =
  | {
      readonly kind: 'object';
      expect: 'key-or-close' | 'colon' | 'value' | 'comma-or-close';
      key: string | null;
    }
  | {
      readonly kind: 'array';
      expect: 'value-or-close' | 'comma-or-close';
      elements: number;
      readonly assignments: boolean;
    };

/** The array bounds a raw text carries before it is parsed. */
interface RawJsonBounds {
  /** Elements of the top-level `assignments` array; null when the text holds none. */
  readonly assignments: number | null;
  /** Elements of the largest array anywhere in the text. */
  readonly maxElements: number;
}

/** The open containers of a scan and what the closed ones held. */
interface RawJsonScan {
  readonly stack: RawJsonFrame[];
  assignments: number | null;
  maxElements: number;
}

/** The innermost open container, or undefined when none is open. */
function topJsonFrame(scan: RawJsonScan): RawJsonFrame | undefined {
  return scan.stack[scan.stack.length - 1];
}

/** Read one JSON escape sequence; the index after it, or null when the text holds none. */
function readJsonEscape(text: string, index: number): RawJsonString | null {
  const ch = text[index];
  switch (ch) {
    case '"': return { value: '"', next: index + 1 };
    case '\\': return { value: '\\', next: index + 1 };
    case '/': return { value: '/', next: index + 1 };
    case 'b': return { value: '\b', next: index + 1 };
    case 'f': return { value: '\f', next: index + 1 };
    case 'n': return { value: '\n', next: index + 1 };
    case 'r': return { value: '\r', next: index + 1 };
    case 't': return { value: '\t', next: index + 1 };
    case 'u': {
      const hex = text.slice(index + 1, index + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      return { value: String.fromCharCode(Number.parseInt(hex, 16)), next: index + 5 };
    }
    default: return null;
  }
}

/** Read one JSON string; the index after it, or null when the text holds none. */
function readJsonString(text: string, start: number): RawJsonString | null {
  let index = start + 1;
  let value = '';
  while (index < text.length) {
    const ch = text[index];
    if (ch === '"') return { value, next: index + 1 };
    if (ch === '\\') {
      const escape = readJsonEscape(text, index + 1);
      if (escape === null) return null;
      value += escape.value;
      index = escape.next;
      continue;
    }
    if (ch < ' ') return null;
    value += ch;
    index += 1;
  }
  return null;
}

/** True for one ASCII digit. */
function isJsonDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/** Read one JSON number; the index after it, or null when the text holds none. */
function readJsonNumber(text: string, start: number): number | null {
  let index = start;
  if (text[index] === '-') index += 1;
  const integer = index;
  while (isJsonDigit(text[index])) index += 1;
  if (index === integer) return null;
  if (text[index] === '.') {
    index += 1;
    const fraction = index;
    while (isJsonDigit(text[index])) index += 1;
    if (index === fraction) return null;
  }
  if (text[index] === 'e' || text[index] === 'E') {
    index += 1;
    if (text[index] === '+' || text[index] === '-') index += 1;
    const exponent = index;
    while (isJsonDigit(text[index])) index += 1;
    if (index === exponent) return null;
  }
  return index;
}

/** Start one JSON value: a container is opened, a scalar is read; the index after it. */
function startJsonValue(text: string, index: number, scan: RawJsonScan, assignments: boolean): number | null {
  const ch = text[index];
  if (ch === '{') {
    scan.stack.push({ kind: 'object', expect: 'key-or-close', key: null });
    return index + 1;
  }
  if (ch === '[') {
    scan.stack.push({ kind: 'array', expect: 'value-or-close', elements: 0, assignments });
    return index + 1;
  }
  if (ch === '"') {
    const value = readJsonString(text, index);
    return value === null ? null : value.next;
  }
  if (ch === 't') return text.startsWith('true', index) ? index + 4 : null;
  if (ch === 'f') return text.startsWith('false', index) ? index + 5 : null;
  if (ch === 'n') return text.startsWith('null', index) ? index + 4 : null;
  return readJsonNumber(text, index);
}

/** Close the innermost container and record what it held. */
function closeJsonFrame(scan: RawJsonScan): void {
  const frame = scan.stack.pop();
  if (frame === undefined || frame.kind !== 'array') return;
  if (frame.elements > scan.maxElements) scan.maxElements = frame.elements;
  if (frame.assignments) scan.assignments = frame.elements;
}

/** Advance one object container: its key, its colon, its value or its closing brace. */
function stepJsonObject(text: string, index: number, scan: RawJsonScan): number | null {
  const frame = topJsonFrame(scan);
  if (frame === undefined || frame.kind !== 'object') return null;
  const ch = text[index];
  if (frame.expect === 'key-or-close') {
    if (ch === '}') {
      closeJsonFrame(scan);
      return index + 1;
    }
    if (ch !== '"') return null;
    const key = readJsonString(text, index);
    if (key === null) return null;
    frame.expect = 'colon';
    frame.key = key.value;
    return key.next;
  }
  if (frame.expect === 'colon') {
    if (ch !== ':') return null;
    frame.expect = 'value';
    return index + 1;
  }
  if (frame.expect === 'value') {
    frame.expect = 'comma-or-close';
    const assignments = scan.stack.length === 1 && frame.key === 'assignments';
    return startJsonValue(text, index, scan, assignments);
  }
  if (ch === ',') {
    frame.expect = 'key-or-close';
    return index + 1;
  }
  if (ch === '}') {
    closeJsonFrame(scan);
    return index + 1;
  }
  return null;
}

/** Advance one array container: its element, its separator or its closing bracket. */
function stepJsonArray(text: string, index: number, scan: RawJsonScan): number | null {
  const frame = topJsonFrame(scan);
  if (frame === undefined || frame.kind !== 'array') return null;
  const ch = text[index];
  if (ch === ']') {
    closeJsonFrame(scan);
    return index + 1;
  }
  if (frame.expect === 'value-or-close') {
    frame.elements += 1;
    frame.expect = 'comma-or-close';
    return startJsonValue(text, index, scan, false);
  }
  if (ch === ',') {
    frame.expect = 'value-or-close';
    return index + 1;
  }
  return null;
}

/**
 * Scan raw JSON text for the array bounds the schema declares, without
 * building the document: the elements of the top-level `assignments` array
 * and the elements of the largest array in the text. The scan reads the text
 * only, so an over-long assignment list is known before it is parsed. `null`
 * means the text is not a JSON document this scan reads; the caller then
 * parses it and lets the codec refuse it.
 */
function scanJsonBounds(text: string): RawJsonBounds | null {
  const scan: RawJsonScan = { stack: [], assignments: null, maxElements: 0 };
  let index = 0;
  let rootDone = false;
  while (index < text.length) {
    const ch = text[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }
    const frame = topJsonFrame(scan);
    if (frame === undefined) {
      if (rootDone) return null;
      const next = startJsonValue(text, index, scan, false);
      if (next === null) return null;
      index = next;
      rootDone = scan.stack.length === 0;
      continue;
    }
    const next = frame.kind === 'object'
      ? stepJsonObject(text, index, scan)
      : stepJsonArray(text, index, scan);
    if (next === null) return null;
    index = next;
    rootDone = scan.stack.length === 0;
  }
  if (scan.stack.length !== 0) return null;
  return { assignments: scan.assignments, maxElements: scan.maxElements };
}

/**
 * The bound the raw text carries before it is parsed: the `assignments` array
 * of the document and the largest array in it. Over the assignment ceiling is
 * a typed refusal, reached before any parse work.
 */
function preParseBound(text: string): { readonly reason: TrialRefusalReason; readonly path: string | null } | null {
  const bounds = scanJsonBounds(text);
  if (bounds === null) return null;
  if (bounds.assignments !== null && bounds.assignments > TRIAL_MAX_ASSIGNMENTS) {
    return { reason: 'out-of-bounds', path: 'assignments' };
  }
  if (bounds.maxElements > TRIAL_MAX_ASSIGNMENTS) return { reason: 'out-of-bounds', path: null };
  return null;
}

/**
 * Decode one bounded JSON text through the single boundary schema: the bytes
 * and the assignment count are read from the raw text before `JSON.parse`,
 * and the schema refuses every other shape. Typed refusal on failure.
 */
export function decodeTrialText(
  text: string,
  kind: TrialBoundaryKind = 'record',
): TrialBoundaryResult<TrialBoundary> {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > TRIAL_MAX_BYTES) {
    return refuse('too-large', null);
  }
  const bound = preParseBound(text);
  if (bound !== null) return refuse(bound.reason, bound.path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse('invalid-text', null);
  }
  return decodeTrialValue(parsed, kind);
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function applyJsonCandidate(candidate: Record<string, unknown>, raw: string): TrialRefusalReason | null {
  if (Buffer.byteLength(raw, 'utf8') > TRIAL_MAX_BYTES) return 'too-large';
  // The assignment bound is read from the raw text, so an over-long list is
  // refused before the text is parsed.
  const bound = preParseBound(raw);
  if (bound !== null) return bound.reason;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'invalid-text';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'wrong-type';
  for (const key of Object.keys(parsed)) {
    defineOwn(candidate, key, (parsed as Record<string, unknown>)[key]);
  }
  return null;
}

function applyFlag(
  candidate: Record<string, unknown>,
  token: string,
  next: string | undefined,
): { readonly nextIndex: number; readonly refusal?: TrialRefusalReason } {
  const body = token.slice(2);
  const separator = body.indexOf('=');
  const key = separator === -1 ? body : body.slice(0, separator);
  if (!VALUE_FLAGS.has(key)) {
    // An unknown or reserved flag name reaches the schema as an own key so the
    // schema refuses it with a typed result.
    defineOwn(candidate, key, true);
    return { nextIndex: 1 };
  }
  const raw = separator === -1 ? next : body.slice(separator + 1);
  if (raw === undefined) return { nextIndex: 1, refusal: 'missing-key' };
  if (key === 'json') {
    const refusal = applyJsonCandidate(candidate, raw);
    return { nextIndex: separator === -1 ? 2 : 1, ...(refusal === null ? {} : { refusal }) };
  }
  const name = key === 'work-order' ? 'workOrder' : key;
  defineOwn(candidate, name, key === 'arms' ? raw.split(',') : raw);
  return { nextIndex: separator === -1 ? 2 : 1 };
}

interface ParsedArgs {
  readonly subcommand: 'assign' | 'list' | 'report';
  readonly boundary: TrialBoundary;
}

/** Decode the command-line boundary through the same schema as the file. */
function parseTrialArgs(argv: readonly string[]): TrialBoundaryResult<ParsedArgs> {
  const subcommand = argv[0];
  if (subcommand !== 'assign' && subcommand !== 'list' && subcommand !== 'report') {
    throw new CliUsageError('trial: usage');
  }
  const candidate: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) return refuse('unknown-key', null);
    const step = applyFlag(candidate, token, argv[index + 1]);
    if (step.refusal !== undefined) return refuse(step.refusal, null);
    index += step.nextIndex - 1;
  }
  const text = JSON.stringify(candidate);
  if (Buffer.byteLength(text, 'utf8') > TRIAL_MAX_BYTES) return refuse('too-large', null);
  const decoded = decodeTrialValue(candidate, subcommand);
  return decoded.ok ? { ok: true, value: { subcommand, boundary: decoded.value } } : decoded;
}

function hasRecordFields(boundary: TrialBoundary): boolean {
  return boundary.schemaVersion !== undefined || boundary.assignments !== undefined;
}

function readAssignInput(boundary: TrialBoundary): TrialBoundaryResult<AssignInput> {
  const { trial, arms, workOrder } = boundary;
  if (trial === undefined) return refuse('missing-key', 'trial');
  if (arms === undefined) return refuse('missing-key', 'arms');
  if (workOrder === undefined) return refuse('missing-key', 'workOrder');
  if (arms.length === 0 || new Set(arms).size !== arms.length) return refuse('invalid-arms', 'arms');
  return { ok: true, value: { trial, arms, workOrder } };
}

/** The name of one trial: the only field the list and the report read. */
function readNamedTrialInput(boundary: TrialBoundary): TrialBoundaryResult<{ readonly trial: string }> {
  const { trial, schemaVersion, arms, workOrder, assignments } = boundary;
  if (trial === undefined) return refuse('missing-key', 'trial');
  if (schemaVersion !== undefined) return refuse('unknown-key', 'schemaVersion');
  if (arms !== undefined) return refuse('unknown-key', 'arms');
  if (workOrder !== undefined) return refuse('unknown-key', 'workOrder');
  if (assignments !== undefined) return refuse('unknown-key', 'assignments');
  return { ok: true, value: { trial } };
}

function trialFilePath(stateDir: string, trial: string): string {
  return join(stateDir, 'trials', `${trial}.json`);
}

/** The first field of a decoded file that belongs to the command line only, or null. */
function foreignRecordField(value: TrialBoundary): string | null {
  if (value.trial !== undefined) return 'trial';
  return value.workOrder === undefined ? null : 'workOrder';
}

/** True for a non-empty list of distinct arms where every row names one and no work order appears twice. */
function consistentRecord(arms: readonly string[], assignments: readonly TrialAssignment[]): boolean {
  const listed = new Set(arms);
  return listed.size > 0
    && listed.size === arms.length
    && assignments.every((row) => listed.has(row.arm))
    && new Set(assignments.map((row) => row.workOrder)).size === assignments.length;
}

function missingRecordPath(value: TrialBoundary): string {
  if (value.schemaVersion === undefined) return 'schemaVersion';
  if (value.arms === undefined) return 'arms';
  return 'assignments';
}

/** Read and decode one trial file; a missing file is a known `null`, never an empty record. */
async function readTrialRecord(filePath: string): Promise<TrialBoundaryResult<TrialRecord | null>> {
  let text: string;
  try {
    const stat = await lstat(filePath);
    if (stat.size > TRIAL_MAX_BYTES) return refuse('too-large', null);
    if (!stat.isFile()) return refuse('unreadable', null);
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { ok: true, value: null };
    return refuse('unreadable', null);
  }
  const decoded = decodeTrialText(text, 'record');
  if (!decoded.ok) return decoded;
  const value = decoded.value;
  if (value.schemaVersion !== 1 || value.arms === undefined || value.assignments === undefined) {
    return refuse('missing-key', missingRecordPath(value));
  }
  const foreign = foreignRecordField(value);
  if (foreign !== null) return refuse('unknown-key', foreign);
  if (!consistentRecord(value.arms, value.assignments)) return refuse('inconsistent-record', null);
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      arms: [...value.arms],
      assignments: value.assignments.map((row) => ({ workOrder: row.workOrder, arm: row.arm })),
    },
  };
}

/** Install one record through a private temporary file and an atomic rename. */
async function writeTrialRecord(filePath: string, record: TrialRecord): Promise<TrialRefusalReason | null> {
  if (record.assignments.length > TRIAL_MAX_ASSIGNMENTS) return 'out-of-bounds';
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text, 'utf8') > TRIAL_MAX_BYTES) return 'too-large';
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, filePath);
    return null;
  } catch {
    return 'io-error';
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await unlink(temp).catch(() => undefined);
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Null when `<state dir>/trials` is a real folder or absent; a link or any other file there is refused. */
async function trialsDirRefusal(stateDir: string): Promise<TrialRefusal | null> {
  try {
    return (await lstat(join(stateDir, 'trials'))).isDirectory() ? null : refuse('trials-dir-unsafe', null);
  } catch (error) {
    return isMissing(error) ? null : refuse('trials-dir-unavailable', null);
  }
}

/** Make the trials folder, judged before anything is written and again once it exists. */
async function ensureTrialsDir(stateDir: string): Promise<TrialRefusal | null> {
  const before = await trialsDirRefusal(stateDir);
  if (before !== null) return before;
  try {
    await mkdir(join(stateDir, 'trials'), { recursive: true });
  } catch {
    return refuse('trials-dir-unavailable', null);
  }
  return await trialsDirRefusal(stateDir);
}

/**
 * Hold the exclusive lock file for the read-decide-write section. The shared
 * file lock takes over the lock of a process that is gone, never one of a live
 * or unknown holder; that wait ends in a refusal that names the lock file.
 */
async function withTrialLock<T>(
  lockPath: string,
  lock: FileLockOptions | undefined,
  fn: () => Promise<TrialBoundaryResult<T>>,
): Promise<TrialBoundaryResult<T>> {
  try {
    return await withFileLock(lockPath, fn, { timeoutMs: TRIAL_LOCK_WAIT_MS, ...lock });
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) return refuse('lock-unavailable', null);
    return { ...refuse('lock-held', null), lock: { file: lockPath, reason: error.reason ?? 'busy' } };
  }
}

function sameArms(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((arm, index) => arm === right[index]);
}

/** Fewest assignments wins; strict `<` keeps ties in the order the arms were given. */
function pickArm(arms: readonly string[], assignments: readonly TrialAssignment[]): string {
  const counts = new Map<string, number>();
  for (const arm of arms) counts.set(arm, 0);
  for (const row of assignments) {
    const count = counts.get(row.arm);
    if (count !== undefined) counts.set(row.arm, count + 1);
  }
  let chosen = arms[0] ?? '';
  let lowest = counts.get(chosen) ?? 0;
  for (let index = 1; index < arms.length; index += 1) {
    const arm = arms[index] ?? '';
    const count = counts.get(arm) ?? 0;
    if (count < lowest) {
      lowest = count;
      chosen = arm;
    }
  }
  return chosen;
}

async function assignToExisting(
  filePath: string,
  input: AssignInput,
  record: TrialRecord,
): Promise<TrialBoundaryResult<AssignOutcome>> {
  if (!sameArms(record.arms, input.arms)) return refuse('changed-arms', 'arms');
  const found = record.assignments.find((row) => row.workOrder === input.workOrder);
  if (found !== undefined) {
    return { ok: true, value: { outcome: 'recorded', trial: input.trial, workOrder: input.workOrder, arm: found.arm } };
  }
  const arm = pickArm(record.arms, record.assignments);
  const next: TrialRecord = {
    schemaVersion: 1,
    arms: record.arms,
    assignments: [...record.assignments, { workOrder: input.workOrder, arm }],
  };
  const failure = await writeTrialRecord(filePath, next);
  if (failure !== null) return refuse(failure, null);
  return { ok: true, value: { outcome: 'recorded', trial: input.trial, workOrder: input.workOrder, arm } };
}

async function assignInTrial(
  stateDir: string,
  input: AssignInput,
  lock: FileLockOptions | undefined,
): Promise<TrialBoundaryResult<AssignOutcome>> {
  const unusable = await ensureTrialsDir(stateDir);
  if (unusable !== null) return unusable;
  const filePath = trialFilePath(stateDir, input.trial);
  return await withTrialLock(`${filePath}.lock`, lock, async () => {
    const existing = await readTrialRecord(filePath);
    if (!existing.ok) return existing;
    if (existing.value !== null) return await assignToExisting(filePath, input, existing.value);
    const arm = input.arms[0] ?? '';
    const next: TrialRecord = {
      schemaVersion: 1,
      arms: input.arms,
      assignments: [{ workOrder: input.workOrder, arm }],
    };
    const failure = await writeTrialRecord(filePath, next);
    if (failure !== null) return refuse(failure, null);
    return { ok: true, value: { outcome: 'recorded', trial: input.trial, workOrder: input.workOrder, arm } };
  });
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

/** The rows one work order contributes: its attempts, its runs and their journal entries. */
export interface TrialWorkOrderRows {
  readonly arm: string;
  readonly attempts: readonly AttemptRecord[];
  readonly runs: readonly LaneRunRecord[];
  readonly journalEntries: readonly LaneRunJournalEntryRecord[];
}

/**
 * One arm's row of the report. A figure that cannot be measured is the word
 * `unknown`, never a smaller number: an unmeasured cost, an arm without a
 * merged unit, a merged unit without an attempt and an attempt time that does
 * not parse are all unknown.
 */
export interface TrialArmSummary {
  readonly arm: string;
  readonly units: number;
  readonly merged: number;
  readonly mergeRate: number;
  readonly fixAttemptsPerMergedUnit: number | 'unknown';
  readonly totalMeasuredCostUsd: number | 'unknown';
  readonly costPerMergedUnitUsd: number | 'unknown';
  readonly meanMinutesToMerge: number | 'unknown';
  readonly parks: number;
}

/** The word a figure the report cannot measure carries. */
const UNKNOWN = 'unknown';

/** A number rounded to the digits it is printed with, so no float noise is shown. */
function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** The measured cost of one attempt, or null when it was never measured. */
function measuredCostUsd(attempt: AttemptRecord): number | null {
  const cost = attempt.usage?.costUsd;
  return typeof cost === 'number' ? cost : null;
}

/**
 * The arm's measured cost: the sum of its attempts' costs, or unknown when one
 * of them was not measured or a merged unit has no attempt on record.
 */
function totalMeasuredCost(attempts: readonly AttemptRecord[], attemptsMissing: boolean): number | 'unknown' {
  if (attemptsMissing) return UNKNOWN;
  let total = 0;
  for (const attempt of attempts) {
    const cost = measuredCostUsd(attempt);
    if (cost === null) return UNKNOWN;
    total += cost;
  }
  return roundTo(total, 6);
}

/** The share of the arm's units that merged; an arm without a unit has no merge. */
function mergeRateOf(merged: number, units: number): number {
  return units === 0 ? 0 : roundTo(merged / units, 4);
}

/** The fix attempts the arm's merged units took, per merged unit; unknown when one of them has no attempt on record. */
function fixAttemptsPerMergedUnit(mergedFacts: readonly WorkOrderFacts[], attemptsMissing: boolean): number | 'unknown' {
  if (mergedFacts.length === 0 || attemptsMissing) return UNKNOWN;
  const fixAttempts = mergedFacts.reduce((sum, fact) => sum + fact.fixAttempts, 0);
  return roundTo(fixAttempts / mergedFacts.length, 4);
}

/** The arm's measured cost per merged unit. */
function costPerMergedUnit(total: number | 'unknown', merged: number): number | 'unknown' {
  if (typeof total !== 'number' || merged === 0) return UNKNOWN;
  return roundTo(total / merged, 6);
}

/**
 * The mean minutes from the first attempt to the merge, over the merged units
 * of the arm. A merged unit whose span cannot be measured makes the mean
 * unknown: a mean over the units that happen to have one is never the arm's
 * mean.
 */
function meanMinutesToMerge(spans: readonly (number | null)[]): number | 'unknown' {
  if (spans.length === 0) return UNKNOWN;
  let total = 0;
  for (const span of spans) {
    if (span === null) return UNKNOWN;
    total += span;
  }
  return roundTo(total / spans.length, 2);
}

/** The last conduct entry of one run in journal append order, and the state it names. */
function lastConductEntry(
  runId: string,
  entries: readonly LaneRunJournalEntryRecord[],
): LaneRunJournalEntryRecord | null {
  let last: LaneRunJournalEntryRecord | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'conduct' || entry.runId !== runId) continue;
    last = entry;
  }
  return last;
}

/** What one run contributes: whether it says it merged, when, and how often it parked. */
interface RunFacts {
  readonly merged: boolean;
  readonly mergedAtIso: string | null;
  readonly parks: number;
}

function runFacts(run: LaneRunRecord, entries: readonly LaneRunJournalEntryRecord[]): RunFacts {
  const last = lastConductEntry(run.runId, entries);
  const merged = last !== null && last.state === 'merged';
  return {
    merged,
    mergedAtIso: merged && last !== null ? last.recordedAtIso : null,
    parks: run.parkCount,
  };
}

/** What one work order contributes to its arm. */
interface WorkOrderFacts {
  readonly merged: boolean;
  readonly mergedAtIso: string | null;
  readonly firstAttemptAtIso: string | null;
  readonly attempts: number;
  readonly fixAttempts: number;
  readonly parks: number;
}

/**
 * The time of the earliest attempt of a work order, or null when it has none or
 * one of the times does not parse: that attempt may be the earliest.
 */
function firstAttemptAtIso(attempts: readonly AttemptRecord[]): string | null {
  let earliest: { readonly at: string; readonly ms: number } | null = null;
  for (const attempt of attempts) {
    const ms = Date.parse(attempt.createdAtIso);
    if (!Number.isFinite(ms)) return null;
    if (earliest === null || ms < earliest.ms) earliest = { at: attempt.createdAtIso, ms };
  }
  return earliest?.at ?? null;
}

/**
 * A work order's runs follow each other and arrive oldest first, so the first
 * merged run is the unit's first merge. The attempts and parks of all its runs count.
 */
function workOrderFacts(row: TrialWorkOrderRows): WorkOrderFacts {
  const runs = row.runs.map((run) => runFacts(run, row.journalEntries));
  const mergedRun = runs.find((facts) => facts.merged) ?? null;
  return {
    merged: mergedRun !== null,
    mergedAtIso: mergedRun?.mergedAtIso ?? null,
    firstAttemptAtIso: firstAttemptAtIso(row.attempts),
    attempts: row.attempts.length,
    fixAttempts: row.attempts.filter((attempt) => attempt.kind === 'fix').length,
    parks: runs.reduce((sum, facts) => sum + facts.parks, 0),
  };
}

/** The minutes from a work order's first attempt to its merge, or null when it has no such span. */
function minutesToMerge(facts: WorkOrderFacts): number | null {
  if (!facts.merged || facts.mergedAtIso === null || facts.firstAttemptAtIso === null) return null;
  const ms = Date.parse(facts.mergedAtIso) - Date.parse(facts.firstAttemptAtIso);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return ms / 60_000;
}

function summariseArm(arm: string, rows: readonly TrialWorkOrderRows[]): TrialArmSummary {
  const facts = rows.map(workOrderFacts);
  const mergedFacts = facts.filter((fact) => fact.merged);
  const merged = mergedFacts.length;
  // A merged unit took at least one attempt: none on record is a gap, not a 0.
  const attemptsMissing = mergedFacts.some((fact) => fact.attempts === 0);
  const total = totalMeasuredCost(rows.flatMap((row) => row.attempts), attemptsMissing);
  const spans = mergedFacts.map((fact) => minutesToMerge(fact));
  return {
    arm,
    units: rows.length,
    merged,
    mergeRate: mergeRateOf(merged, rows.length),
    fixAttemptsPerMergedUnit: fixAttemptsPerMergedUnit(mergedFacts, attemptsMissing),
    totalMeasuredCostUsd: total,
    costPerMergedUnitUsd: costPerMergedUnit(total, merged),
    meanMinutesToMerge: meanMinutesToMerge(spans),
    parks: facts.reduce((sum, fact) => sum + fact.parks, 0),
  };
}

/**
 * The report's one pure step: the arms of a trial, summarised over the rows
 * read. It reads nothing and writes nothing.
 */
export function summariseTrialArms(
  arms: readonly string[],
  rows: readonly TrialWorkOrderRows[],
): readonly TrialArmSummary[] {
  return arms.map((arm) => summariseArm(arm, rows.filter((row) => row.arm === arm)));
}

/**
 * A store the report cannot use: the whole report is refused, never a part of
 * it. The reason is one word; the value that failed is never echoed.
 */
class TrialStoreUnreadableError extends Error {
  constructor() {
    super('a store the trial report reads could not be read');
    this.name = 'TrialStoreUnreadableError';
  }
}

/**
 * The attempt records of one work order, each read again through
 * `readAttemptRecord`, the versioned reader that owns the type. A record that
 * does not read is not a figure: the store is unreadable, and the report is
 * refused whole.
 */
function validatedAttempts(attempts: readonly AttemptRecord[]): readonly AttemptRecord[] {
  return attempts.map((attempt) => {
    const read = readAttemptRecord(attempt);
    if (!read.ok) throw new TrialStoreUnreadableError();
    return read.record;
  });
}

/**
 * The rows of every assigned work order, read from the state directory's own
 * stores. The command line and the trial file reach this point through the
 * boundary the command already owns; the records arrive through the
 * work-execution ports, and the attempt records through their own reader.
 */
async function readTrialRows(stateDir: string, record: TrialRecord): Promise<TrialWorkOrderRows[]> {
  const attempts = new AttemptRepositoryAdapter({ stateDir, readOnly: true });
  const runs = new LaneRunRepositoryAdapter({ stateDir, readOnly: true });
  const journal = new LaneRunJournalAdapter({ stateDir, readOnly: true });
  const assigned = new Set(record.assignments.map((row) => row.workOrder));
  const runsByWorkOrder = new Map<string, LaneRunRecord[]>();
  for (const run of (await runs.list())) {
    if (!assigned.has(run.workOrderId)) continue;
    const own = runsByWorkOrder.get(run.workOrderId) ?? [];
    own.push(run);
    runsByWorkOrder.set(run.workOrderId, own);
  }
  const entriesByRun = await journal.listForRuns(
    [...runsByWorkOrder.values()].flat().map((run) => run.runId),
  );
  const rows: TrialWorkOrderRows[] = [];
  for (const assignment of record.assignments) {
    const ownRuns = runsByWorkOrder.get(assignment.workOrder) ?? [];
    rows.push({
      arm: assignment.arm,
      attempts: validatedAttempts(await attempts.listAttemptsByWorkOrder(assignment.workOrder)),
      runs: ownRuns,
      journalEntries: ownRuns.flatMap((run) => entriesByRun.get(run.runId) ?? []),
    });
  }
  return rows;
}

/** `fleet-v2 trial report --trial <name>`: one row per arm of the recorded trial. */
async function reportTrial(trial: string, io: CliIo, stateDir: string): Promise<number> {
  const unusable = await trialsDirRefusal(stateDir);
  if (unusable !== null) return emitRefusal(io, unusable.reason);
  const record = await readTrialRecord(trialFilePath(stateDir, trial));
  if (!record.ok) return emitRefusal(io, record.reason);
  if (record.value === null) return emitRefusal(io, 'trial-missing');
  let rows: readonly TrialWorkOrderRows[];
  try {
    rows = await readTrialRows(stateDir, record.value);
  } catch {
    // A store that cannot be read is refused whole: no arm is printed. A
    // record that does not read is such a store.
    return emitRefusal(io, 'stores-unreadable');
  }
  io.stdout(`${JSON.stringify({
    outcome: 'reported',
    trial,
    arms: summariseTrialArms(record.value.arms, rows),
  })}\n`);
  return 0;
}

function emitRefusal(io: CliIo, reason: TrialRefusalReason, lock?: TrialLockHolder): number {
  io.stdout(`${JSON.stringify({ outcome: 'refused', reason, ...(lock === undefined ? {} : { lock }) })}\n`);
  return 1;
}

function isHelp(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

/**
 * `fleet-v2 trial assign ... | list ... | report ...`. Throws `CliUsageError`
 * for usage errors; every hostile or store failure returns a typed refusal
 * document and exits 1 without writing a record.
 */
export async function trialCommand(
  argv: readonly string[],
  io: CliIo,
  options: TrialCliOptions = {},
): Promise<number> {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new CliUsageError('trial: usage');
  }
  if (isHelp(argv)) {
    io.stdout(`${TRIAL_HELP}\n`);
    return 0;
  }
  const stateDir = options.stateDir;
  if (typeof stateDir !== 'string' || stateDir.trim() === '') {
    throw new CliUsageError('trial requires a state directory');
  }
  const parsed = parseTrialArgs(argv);
  if (!parsed.ok) return emitRefusal(io, parsed.reason);
  if (parsed.value.subcommand === 'list') {
    const input = readNamedTrialInput(parsed.value.boundary);
    if (!input.ok) return emitRefusal(io, input.reason);
    const unusable = await trialsDirRefusal(stateDir);
    if (unusable !== null) return emitRefusal(io, unusable.reason);
    const record = await readTrialRecord(trialFilePath(stateDir, input.value.trial));
    if (!record.ok) return emitRefusal(io, record.reason);
    if (record.value === null) return emitRefusal(io, 'trial-missing');
    io.stdout(`${JSON.stringify({
      outcome: 'listed',
      trial: input.value.trial,
      arms: record.value.arms,
      assignments: record.value.assignments,
    })}\n`);
    return 0;
  }
  if (parsed.value.subcommand === 'report') {
    // The command line arrives decoded: the report names one trial and reads
    // nothing else from the arguments.
    const input = readNamedTrialInput(parsed.value.boundary);
    if (!input.ok) return emitRefusal(io, input.reason);
    return await reportTrial(input.value.trial, io, stateDir);
  }
  if (hasRecordFields(parsed.value.boundary)) return emitRefusal(io, 'unknown-key');
  const input = readAssignInput(parsed.value.boundary);
  if (!input.ok) return emitRefusal(io, input.reason);
  const result = await assignInTrial(stateDir, input.value, options.lock);
  if (!result.ok) return emitRefusal(io, result.reason, result.lock);
  io.stdout(`${JSON.stringify(result.value)}\n`);
  return 0;
}
