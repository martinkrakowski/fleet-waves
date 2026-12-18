/**
 * `fleet-v2 conductor review-job run --job <dir> --request-id <id> --attempt <id> --head <sha> --kind <kind>`:
 * the body of one detached review job. The already-redacted review request arrives on standard input; the
 * verb refuses unless the request's id, attempt, head and kind equal its argv and the job directory's own
 * record, then makes the SAME composed `reviewRequest.requestReview` call the pass would make and records
 * the outcome KIND with fixed codes in the job's `exit` file (written by rename). It never records reply
 * text or findings, takes no lock beyond what `requestReview` takes, and never edits the lane-run record or
 * the run journal. The job's exit is not a review result: only the receipt recorded for the request id
 * decides. Exit codes: 0 an exit was recorded for the outcome, 1 refused or the exit could not be recorded,
 * 2 usage error.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
  formatReviewJobExit,
  REVIEW_JOB_EXIT_DETAIL_PATTERN,
  REVIEW_JOB_REQUEST_ID_PATTERN,
  REVIEW_NO_RECEIPT_REASONS,
  REVIEW_REQUEST_REFUSALS,
  REVIEW_JOB_MAX_REQUEST_BYTES,
  snapshotPlainDataRecord,
  type ReviewJobExit,
  type ReviewJobExitReason,
  type ReviewRequest,
  type ReviewRequestResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const USAGE =
  'conductor review-job run takes --job <abs dir> --request-id <review-ULID> --attempt <id> --head <40 hex> --kind <kind> and the request on stdin';
const FLAGS = ['--job', '--request-id', '--attempt', '--head', '--kind'] as const;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const KINDS: readonly string[] = ['brief-check', 'brief-verify', 'code-review', 'pre-merge'];

/** Test seams; production reads the process's standard input. */
export interface ReviewJobRunSeams {
  /** The whole standard input, at most `maxBytes`; null when it is longer or unreadable. */
  readonly readStdin?: (maxBytes: number) => Promise<string | null>;
}

interface JobArgs {
  readonly job: string;
  readonly requestId: string;
  readonly attemptId: string;
  readonly head: string;
  readonly kind: string;
}

function parseArgs(argv: readonly string[]): JobArgs | null {
  if (argv[0] !== 'run' || argv.length !== 1 + FLAGS.length * 2) return null;
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !(FLAGS as readonly string[]).includes(flag) || values.has(flag) || value.startsWith('-')) {
      return null;
    }
    values.set(flag, value);
  }
  const job = values.get('--job') ?? '';
  const requestId = values.get('--request-id') ?? '';
  const attemptId = values.get('--attempt') ?? '';
  const head = values.get('--head') ?? '';
  const kind = values.get('--kind') ?? '';
  const valid =
    job.startsWith('/') && !job.endsWith('/') && basename(job) === requestId && REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId) &&
    ATTEMPT_ID_PATTERN.test(attemptId) && HEAD_PATTERN.test(head) && KINDS.includes(kind);
  return valid ? { job, requestId, attemptId, head, kind } : null;
}

async function readProcessStdin(maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      const part = chunk as Buffer;
      size += part.length;
      if (size > maxBytes) return null;
      chunks.push(part);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** True when the directory is a real directory of this user, closed to group and other, whose `meta` names the argv. */
function jobDirectoryMatches(args: JobArgs): boolean {
  try {
    const stat = lstatSync(args.job);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return false;
    const exitStat = (() => {
      try {
        return lstatSync(join(args.job, 'exit'));
      } catch {
        return null;
      }
    })();
    if (exitStat !== null) return false;
    const meta = readFileSync(join(args.job, 'meta'), 'utf8').split('\n');
    const fields = (meta[0] ?? '').split(' ');
    return meta.length === 2 && meta[1] === '' && fields.length === 6 && fields[2] === args.requestId && fields[3] === args.attemptId && fields[4] === args.head && fields[5] === args.kind;
  } catch {
    return false;
  }
}

/** The request when it is plain data naming exactly the argv's request id, attempt, head and kind. */
function requestOf(raw: string | null, args: JobArgs): ReviewRequest | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = snapshotPlainDataRecord(parsed);
  if (record === null) return null;
  const same =
    record.requestId === args.requestId && record.attemptId === args.attemptId &&
    record.candidateHeadSha === args.head && record.kind === args.kind;
  return same ? (parsed as ReviewRequest) : null;
}

function codeOrNull(value: unknown, allowed: readonly string[]): ReviewJobExitReason | null {
  return typeof value === 'string' && allowed.includes(value) ? (value as ReviewJobExitReason) : null;
}

function detailOrNull(value: unknown): string | null {
  return typeof value === 'string' && REVIEW_JOB_EXIT_DETAIL_PATTERN.test(value) ? value : null;
}

/** The outcome kind and fixed codes of a result; never reply text, findings or a receipt id. */
export function exitOfResult(result: ReviewRequestResult): ReviewJobExit {
  switch (result.outcome) {
    case 'receipt':
      return { kind: 'receipt', reason: null, detail: null };
    case 'no-receipt': {
      const reason = codeOrNull(result.reason, REVIEW_NO_RECEIPT_REASONS);
      return reason === null
        ? { kind: 'error', reason: 'threw', detail: null }
        : { kind: 'no-receipt', reason, detail: detailOrNull(result.detail) };
    }
    case 'refused': {
      const reason = codeOrNull(result.reason, REVIEW_REQUEST_REFUSALS);
      return reason === null
        ? { kind: 'error', reason: 'threw', detail: null }
        : { kind: 'refused', reason, detail: detailOrNull(result.detail) };
    }
    case 'unknown':
      return { kind: 'error', reason: codeOrNull(result.reason, ['delegate-failed', 'receipt-mismatch']) ?? 'threw', detail: null };
    default:
      return { kind: 'error', reason: 'threw', detail: null };
  }
}

/** Writes `exit` by rename: a new 0600 file, never over an existing one. False when it could not be recorded. */
function writeExit(job: string, exit: ReviewJobExit): boolean {
  const tmp = join(job, 'exit.tmp');
  try {
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      if (!fstatSync(fd).isFile()) return false;
      writeSync(fd, formatReviewJobExit(exit));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(job, 'exit'));
    return true;
  } catch {
    return false;
  }
}

async function requestedOutcome(runtime: FleetCliRuntime, request: ReviewRequest | null): Promise<ReviewJobExit> {
  if (request === null) return { kind: 'error', reason: 'invalid-job', detail: null };
  try {
    return exitOfResult(await runtime.conductor.reviewRequest.requestReview(request));
  } catch {
    return { kind: 'error', reason: 'threw', detail: null };
  }
}

export async function reviewJobRunCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  _options: ConductorCliOptions,
  seams: ReviewJobRunSeams = {},
): Promise<number> {
  const args = parseArgs(argv);
  if (args === null) {
    io.stderr(`${USAGE}\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (!jobDirectoryMatches(args)) {
    io.stderr('conductor review-job run: the job directory is not this job\'s, or it already ended\n');
    return 1;
  }
  const raw = await (seams.readStdin ?? readProcessStdin)(REVIEW_JOB_MAX_REQUEST_BYTES);
  const request = requestOf(raw, args);
  const exit = await requestedOutcome(runtime, request);
  if (!writeExit(args.job, exit)) {
    io.stderr('conductor review-job run: the outcome could not be recorded\n');
    return 1;
  }
  io.stdout(`${JSON.stringify(exit)}\n`);
  return request === null ? 1 : 0;
}
