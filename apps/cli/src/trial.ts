/**
 * `fleet-v2 trial`: record alternating arm assignments for work orders.
 *
 * Arms are names only; the command changes no seats and routes no work. One
 * record per trial lives at `<stateDir>/trials/<name>.json`, installed by an
 * atomic temporary-file rename under an exclusive `<file>.lock`.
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

Record which arm a work order belongs to, alternating: the arm with the fewest
assignments, ties by the order given. Asking again for the same work order
returns its recorded arm. The arm list is stored on first use; a later different
list is refused. Arms are names only: nothing changes seats or routes work.
The record is <state dir>/trials/<name>.json; a state directory is required.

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

export type TrialBoundaryKind = 'record' | 'assign' | 'list';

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
  readonly subcommand: 'assign' | 'list';
  readonly boundary: TrialBoundary;
}

/** Decode the command-line boundary through the same schema as the file. */
function parseTrialArgs(argv: readonly string[]): TrialBoundaryResult<ParsedArgs> {
  const subcommand = argv[0];
  if (subcommand !== 'assign' && subcommand !== 'list') {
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

function readListInput(boundary: TrialBoundary): TrialBoundaryResult<{ readonly trial: string }> {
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

function emitRefusal(io: CliIo, reason: TrialRefusalReason, lock?: TrialLockHolder): number {
  io.stdout(`${JSON.stringify({ outcome: 'refused', reason, ...(lock === undefined ? {} : { lock }) })}\n`);
  return 1;
}

function isHelp(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

/**
 * `fleet-v2 trial assign ... | list ...`. Throws `CliUsageError` for usage
 * errors; every hostile or store failure returns a typed refusal document and
 * exits 1 without writing a record.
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
    const input = readListInput(parsed.value.boundary);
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
  if (hasRecordFields(parsed.value.boundary)) return emitRefusal(io, 'unknown-key');
  const input = readAssignInput(parsed.value.boundary);
  if (!input.ok) return emitRefusal(io, input.reason);
  const result = await assignInTrial(stateDir, input.value, options.lock);
  if (!result.ok) return emitRefusal(io, result.reason, result.lock);
  io.stdout(`${JSON.stringify(result.value)}\n`);
  return 0;
}
