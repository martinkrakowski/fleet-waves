/**
 * `fleet-v2 conductor mutation-proof run|status`: runs the shadow mutation
 * proof of one job folder, and reads the state of one. No command creates a
 * job yet.
 *
 * A measurement only: the verdict decides no gate, no review and no merge. The
 * command takes no lease, writes no run record, journal entry, work order,
 * receipt or attention item, and everything it writes lies in the job folder
 * under the state directory.
 *
 * The job folder owns the state. `request.json` is only read here; `run` alone
 * writes `claimed` and `result.json`, each once. `status` reads the files and
 * the clock and stores nothing. Every answer is one JSON document with
 * `outcome`, `mode: "shadow"` and `measurementOnly: true`; it never shows a
 * path, an alias, the test command or an error text. Exit codes: 0 completed,
 * starting or running, 1 refused or unknown, 2 a usage error.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { RunMutationProofUseCase, type MutationProofPort } from '@fleet/evidence-and-acceptance';
import {
  MUTATION_MAX_WORK_SECONDS, LocalExecutor, SshExecutor, createMutationProofPort, isCalendarDateTime,
  readBoundedDenseArray, readExactPlainRecord, type CommandExecutorPort,
} from '@fleet/work-execution';

import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import { writeJsonAtomically } from './file-store.js';
import type { CliIo } from './index.js';

const USAGE = 'conductor mutation-proof run|status --job <uuid>';
/** The folder of the jobs, under the state directory. */
const JOB_ROOT = 'mutation-proofs';
const REQUEST_FILE = 'request.json';
const RESULT_FILE = 'result.json';
/** The file that claims a job for its one run. */
const CLAIMED_FILE = 'claimed';
/** The largest request and result this command reads; a bigger one is refused before it is parsed. */
const REQUEST_MAX_BYTES = 256 * 1024;
const RESULT_MAX_BYTES = 64 * 1024;
const MAX_SLOTS = 64;
const MAX_COMMAND_ENTRIES = 64;
const MAX_COMMAND_BYTES = 64 * 1024;

const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERDICTS = ['proves', 'vacuous', 'inconclusive', 'not-applicable'];
const REASONS = [
  'invalid-input', 'no-source-change', 'binary-source-only', 'baseline-not-green', 'mutated-run-broke',
  'no-tests-selected', 'test-failed-without-change', 'test-count-changed', 'binary-source-not-reverted',
  'test-passed-without-change', 'diff-read-failed', 'diff-too-large', 'diff-malformed',
  'baseline-run-failed', 'mutated-run-failed', 'runner-error',
];
const RUN_RESULTS = ['pass', 'fail', 'error', 'timeout'];

/** The options the port is built with. */
export interface MutationProofPortOptions {
  readonly executor: CommandExecutorPort;
  readonly gateSlot: { readonly path: string; readonly slots: number };
  readonly workSeconds: number;
}

export interface MutationProofSeams {
  /** Builds the shadow port the proof runs on. */
  readonly createPort?: (options: MutationProofPortOptions) => MutationProofPort;
  /** The clock, in epoch milliseconds. */
  readonly now?: () => number;
}

/** One job file, read once: every field was checked before the record was made. */
type JobFile = Record<string, unknown>;

/** The outcomes with exit code 0. */
const COMPLETED_OUTCOMES = new Set(['completed', 'starting', 'running']);

/** Prints the one answer of a call and answers with its exit code. */
function answer(io: CliIo, outcome: string, extra: Record<string, unknown> = {}): number {
  io.stdout(`${JSON.stringify({ outcome, mode: 'shadow', measurementOnly: true, ...extra })}\n`);
  return COMPLETED_OUTCOMES.has(outcome) ? 0 : 1;
}

/** Whether a worktree path is absolute, free of control characters and of empty, `.` or `..` segments. */
function isWorktreePath(value: string): boolean {
  if (!value.startsWith('/')) return false;
  // eslint-disable-next-line no-control-regex -- refusing control characters is the job here
  if (/[\u0000-\u001F\u007F]/.test(value)) return false;
  // The leading slash opens the path; every other segment must name a place.
  return !value.split('/').slice(1).some((segment) => segment === '' || segment === '.' || segment === '..');
}

/** Whether a test command is 1 to 64 entries without NUL, together at most 64 KiB. */
function isCommand(value: readonly unknown[]): boolean {
  if (value.length < 1 || value.length > MAX_COMMAND_ENTRIES) return false;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\u0000')) return false;
  }
  return Buffer.byteLength(value.join('\u0000'), 'utf8') <= MAX_COMMAND_BYTES;
}

/** The check one field of a job file must pass. */
type FieldCheck = (value: unknown) => boolean;

const isText: FieldCheck = (value) => typeof value === 'string';
const isMoment: FieldCheck = (value) => typeof value === 'string' && isCalendarDateTime(value);
const isCount = (min: number, max: number): FieldCheck =>
  (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isLiteral = <T>(expected: T): FieldCheck => (value) => value === expected;
const isOneOf = (values: readonly string[]): FieldCheck =>
  (value) => typeof value === 'string' && values.includes(value);
/** The host of a request: an exact record of a transport and its alias. */
const isHost: FieldCheck = (value) => {
  const host = readExactPlainRecord(value, ['transport', 'sshAlias']);
  if (host === null) return false;
  if (host['transport'] === 'local') return host['sshAlias'] === null;
  return host['transport'] === 'ssh' && typeof host['sshAlias'] === 'string' && host['sshAlias'].length > 0;
};
/** The gate slot of a request: an exact record of a program and a slot count. */
const isGateSlot: FieldCheck = (value) => {
  const slot = readExactPlainRecord(value, ['path', 'slots']);
  return slot !== null && typeof slot['path'] === 'string' && slot['path'].startsWith('/')
    && isCount(1, MAX_SLOTS)(slot['slots']);
};
/** The test command of a request: a dense array of the entries the command may run. */
const isCommandFile: FieldCheck = (value) => {
  const dense = readBoundedDenseArray(value, MAX_COMMAND_ENTRIES);
  return dense !== null && dense.length >= 1 && isCommand(dense.array);
};
/** One measured test run of a result: an exact record of a result word and a count. */
const isTestRun: FieldCheck = (value) => {
  const run = readExactPlainRecord(value, ['result', 'testCount']);
  return run !== null && isOneOf(RUN_RESULTS)(run['result']) && isCount(0, Number.MAX_SAFE_INTEGER)(run['testCount']);
};

/** The fields every job file carries: the shadow mode and the job it belongs to. */
const SHADOW_FIELDS: Record<string, FieldCheck> = {
  version: isLiteral(1),
  mode: isLiteral('shadow'),
  measurementOnly: isLiteral(true),
  jobId: isText,
};

/** The fields of the request, each with the check it must pass. */
const REQUEST_FIELDS: Record<string, FieldCheck> = {
  ...SHADOW_FIELDS,
  startedAtIso: isMoment,
  deadlineAtIso: isMoment,
  host: isHost,
  gateSlot: isGateSlot,
  workSeconds: isCount(1, MUTATION_MAX_WORK_SECONDS),
  worktreePath: (value) => typeof value === 'string' && isWorktreePath(value),
  baseCommit: (value) => typeof value === 'string' && BASE_COMMIT_PATTERN.test(value),
  testCommand: isCommandFile,
};

/** The fields of the result, each with the check it must pass. */
const RESULT_FIELDS: Record<string, FieldCheck> = {
  ...SHADOW_FIELDS,
  finishedAtIso: isMoment,
  verdict: isOneOf(VERDICTS),
  reason: isOneOf(REASONS),
  sourceSections: isCount(0, Number.MAX_SAFE_INTEGER),
  binarySourceSections: isCount(0, Number.MAX_SAFE_INTEGER),
  baseline: (value) => value === null || isTestRun(value),
  mutated: (value) => value === null || isTestRun(value),
};

/** One job file: the text is parsed, the record must carry exactly the declared keys, and every field must pass. */
function decodeJobFile(text: string, fields: Record<string, FieldCheck>): JobFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const record = readExactPlainRecord(parsed, Object.keys(fields));
  if (record === null) return null;
  for (const [key, check] of Object.entries(fields)) {
    if (!check(record[key])) return null;
  }
  return record;
}

type FileRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'text'; readonly text: string };

/** The text of a file, bounded: a link, a big file and an unreadable one are all refused. */
function readBoundedFile(path: string, maxBytes: number): FileRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return { kind: 'invalid' };
    const buffer = Buffer.alloc(maxBytes + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    return size > maxBytes ? { kind: 'invalid' } : { kind: 'text', text: buffer.toString('utf8', 0, size) };
  } catch {
    return { kind: 'invalid' };
  } finally {
    closeSync(fd);
  }
}

/** Claims a job for its one run: the file is created exclusively, so a second run finds it. */
function claimJob(folder: string): 'claimed' | 'already-claimed' | 'state-unreadable' {
  try {
    // The `wx` flag creates the file or fails, also on a link that is there already.
    writeFileSync(join(folder, CLAIMED_FILE), '', { flag: 'wx', mode: 0o600 });
    return 'claimed';
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'already-claimed' : 'state-unreadable';
  }
}

/** The request of a job, or null when the job folder does not hold one this command accepts. */
function readRequest(folder: string, jobId: string): JobFile | null {
  const text = readBoundedFile(join(folder, REQUEST_FILE), REQUEST_MAX_BYTES);
  if (text.kind !== 'text') return null;
  const record = decodeJobFile(text.text, REQUEST_FIELDS);
  return record !== null && record['jobId'] === jobId ? record : null;
}

/** Whether a path is there as the wanted plain kind; a link and anything else is unusable. */
function entryState(path: string, kind: 'file' | 'folder'): 'missing' | 'unusable' | 'present' {
  try {
    const stat = lstatSync(path);
    return (kind === 'file' ? stat.isFile() : stat.isDirectory()) ? 'present' : 'unusable';
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unusable';
  }
}

/** A job both verbs may go on with, or the refusal that answers instead. */
type JobOpen =
  | { readonly refusal: 'not-found' | 'state-unreadable' }
  | { readonly folder: string; readonly request: JobFile; readonly claimed: boolean };

function openJob(stateDir: string, jobId: string): JobOpen {
  const root = join(stateDir, JOB_ROOT);
  const folder = join(root, jobId);
  for (const path of [root, folder]) {
    const state = entryState(path, 'folder');
    if (state !== 'present') return { refusal: state === 'missing' ? 'not-found' : 'state-unreadable' };
  }
  const request = readRequest(folder, jobId);
  const claim = entryState(join(folder, CLAIMED_FILE), 'file');
  if (request === null || claim === 'unusable') return { refusal: 'state-unreadable' };
  return { folder, request, claimed: claim === 'present' };
}

/** The measurement of one proof; a throw of the proof itself is a runner error without its text. */
async function measure(request: JobFile, seams: MutationProofSeams): Promise<JobFile> {
  try {
    const host = request['host'] as JobFile;
    const alias = host['sshAlias'];
    const executor: CommandExecutorPort = host['transport'] === 'ssh' && typeof alias === 'string'
      ? new SshExecutor({ host: alias })
      : new LocalExecutor();
    const port = (seams.createPort ?? createMutationProofPort)({
      executor,
      gateSlot: request['gateSlot'] as { readonly path: string; readonly slots: number },
      workSeconds: request['workSeconds'] as number,
    });
    const result = await new RunMutationProofUseCase({ port }).runMutationProof({
      worktreePath: request['worktreePath'] as string,
      baseCommit: request['baseCommit'] as string,
      testCommand: request['testCommand'] as readonly string[],
    });
    return {
      verdict: result.verdict,
      reason: result.reason,
      sourceSections: result.sourceSections,
      binarySourceSections: result.binarySourceSections,
      baseline: result.baseline,
      mutated: result.mutated,
    };
  } catch {
    return {
      verdict: 'inconclusive',
      reason: 'runner-error',
      sourceSections: 0,
      binarySourceSections: 0,
      baseline: null,
      mutated: null,
    };
  }
}

/** Runs the proof of one job and writes its result. */
async function runProof(stateDir: string, jobId: string, io: CliIo, seams: MutationProofSeams): Promise<number> {
  const job = openJob(stateDir, jobId);
  if ('refusal' in job) return answer(io, job.refusal, { jobId });
  const claim = claimJob(job.folder);
  if (claim !== 'claimed') return answer(io, claim, { jobId });
  const now = seams.now ?? Date.now;
  if (now() > Date.parse(job.request['deadlineAtIso'] as string)) return answer(io, 'expired', { jobId });
  const measurement = await measure(job.request, seams);
  // The clock is read after the proof: the stamp is its end, not its beginning.
  const finishedAtIso = new Date(now()).toISOString();
  try {
    await writeJsonAtomically(join(job.folder, RESULT_FILE), {
      version: 1, mode: 'shadow', measurementOnly: true, jobId, finishedAtIso, ...measurement,
    });
  } catch {
    return answer(io, 'state-unwritable', { jobId });
  }
  return answer(io, 'completed', { jobId, finishedAtIso, ...measurement });
}

/** Reads the state of one job and writes nothing. */
function statusProof(stateDir: string, jobId: string, io: CliIo, seams: MutationProofSeams): number {
  const job = openJob(stateDir, jobId);
  if ('refusal' in job) return answer(io, job.refusal, { jobId });
  const read = readBoundedFile(join(job.folder, RESULT_FILE), RESULT_MAX_BYTES);
  if (read.kind !== 'missing') {
    const result = read.kind === 'text' ? decodeJobFile(read.text, RESULT_FIELDS) : null;
    if (result === null || result['jobId'] !== jobId) return answer(io, 'state-unreadable', { jobId });
    return answer(io, 'completed', { ...result, version: undefined });
  }
  const nowMs = (seams.now ?? Date.now)();
  if (nowMs > Date.parse(job.request['deadlineAtIso'] as string)) return answer(io, 'lost', { jobId });
  return answer(io, job.claimed ? 'running' : 'starting', { jobId });
}

/** `fleet-v2 conductor mutation-proof run|status --job <uuid>`. */
export async function mutationProofCommand(
  argv: readonly string[],
  io: CliIo,
  options: ConductorCliOptions,
  seams: MutationProofSeams = {},
): Promise<number> {
  const [verb, flag, jobId = ''] = argv;
  const { stateDir } = options;
  const known = (verb === 'run' || verb === 'status') && flag === '--job' && argv.length === 3;
  if (!known || !JOB_ID_PATTERN.test(jobId) || stateDir === undefined) {
    io.stderr(`${USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  return verb === 'run' ? runProof(stateDir, jobId, io, seams) : statusProof(stateDir, jobId, io, seams);
}
