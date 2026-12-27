/**
 * `fleet-v2 conductor review-job run --job <dir> --request-id <id> --attempt <id> --head <sha> --kind <kind> --digest <sha256>`:
 * the body of one detached review job. The redacted request arrives on stdin; the verb refuses unless its
 * SHA-256 equals the digest and its id, attempt, head and kind equal the argv and the job's meta, makes the
 * same composed `requestReview` call, and writes `exit` by rename with the outcome kind and fixed codes only
 * (never reply text). Shortly before the job's deadline it ends the reviewer it still waits for, which would
 * outlive the job otherwise, and records that as a timed-out review. Each child it starts is written to
 * `reviewers` (pid and start time), so that one left by a job that died is found and ended. It takes no lock
 * beyond `requestReview`'s and never edits the run record or journal.
 * Exit codes: 0 an exit was recorded, 1 refused or not recorded, 2 usage error.
 */

import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';

import { expireOpenSpawnRuns, observeSpawnRunStarts } from '@fleet/evidence-and-acceptance';
import {
  formatReviewJobExit,
  REVIEW_JOB_DEADLINE_MAX_SECONDS,
  REVIEW_JOB_DEADLINE_MIN_SECONDS,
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
  'conductor review-job run takes --job --request-id --attempt --head --kind --digest and the request on stdin';
const FLAGS = ['--job', '--request-id', '--attempt', '--head', '--kind', '--digest'] as const;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
/** How long before the job's deadline its reviewer is ended: time for the reviewer's own stop and the exit record. */
const REVIEWER_END_MARGIN_MS = 60_000;
const REVIEWER_END_CHECK_MS = 1_000;
const META_MAX_BYTES = 4096;
const SECONDS_PATTERN = /^\d{1,12}$/;
const KINDS: readonly string[] = ['brief-check', 'brief-verify', 'code-review', 'pre-merge'];
/** Every key a request may carry; the type makes a new field of the port fail the build here. */
const REQUEST_KEYS: Readonly<Record<keyof ReviewRequest, true>> = {
  requestId: true, kind: true, attemptId: true, projectId: true, candidateHeadSha: true, subject: true,
  policyRevision: true, implementerModel: true, reviewerModel: true, briefText: true, briefManifestRaw: true,
  briefPackageDigest: true, diffSummary: true, reReview: true, reservedScope: true, nowIso: true, tier: true,
};

export interface ReviewJobRunSeams {
  readonly readStdin?: (maxBytes: number) => Promise<string | null>;
}

interface JobArgs {
  readonly job: string;
  readonly requestId: string;
  readonly attemptId: string;
  readonly head: string;
  readonly kind: string;
  readonly digest: string;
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
  const digest = values.get('--digest') ?? '';
  const valid =
    job.startsWith('/') && !job.endsWith('/') && basename(job) === requestId && REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId) &&
    ATTEMPT_ID_PATTERN.test(attemptId) && HEAD_PATTERN.test(head) && KINDS.includes(kind) && /^[0-9a-f]{64}$/.test(digest);
  return valid ? { job, requestId, attemptId, head, kind, digest } : null;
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

/** The text of the job's meta record; null when it is not a regular file of at most 4096 bytes. */
function readMeta(job: string): string | null {
  const fd = openSync(join(job, 'meta'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(META_MAX_BYTES + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    return size > META_MAX_BYTES ? null : buffer.toString('utf8', 0, size);
  } finally {
    closeSync(fd);
  }
}

/** The deadline of a job that has started and lasts as long as a job may; null for any other pair of times. */
function deadlineOfTimes(start: string | undefined, deadline: string | undefined): number | null {
  if (!SECONDS_PATTERN.test(start ?? '') || !SECONDS_PATTERN.test(deadline ?? '')) return null;
  const span = Number(deadline) - Number(start);
  const valid =
    span >= REVIEW_JOB_DEADLINE_MIN_SECONDS && span <= REVIEW_JOB_DEADLINE_MAX_SECONDS && Number(start) * 1000 <= Date.now();
  return valid ? Number(deadline) : null;
}

/** A real directory of this user, closed to group and other. */
function isPrivateDirectory(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.();
}

/** The deadline in the job's meta record, in seconds; null when the directory is not the one argv names. */
function deadlineOfJobDirectory(args: JobArgs): number | null {
  try {
    if (!isPrivateDirectory(args.job) || existsSync(join(args.job, 'exit'))) return null;
    const meta = (readMeta(args.job) ?? '').split('\n');
    const fields = (meta[0] ?? '').split(' ');
    const matches =
      meta.length === 2 && meta[1] === '' && fields.length === 6 &&
      fields[2] === args.requestId && fields[3] === args.attemptId && fields[4] === args.head && fields[5] === args.kind;
    return matches ? deadlineOfTimes(fields[0], fields[1]) : null;
  } catch {
    return null;
  }
}

function requestOf(raw: string | null, args: JobArgs): ReviewRequest | null {
  if (raw === null || createHash('sha256').update(raw).digest('hex') !== args.digest) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const record = snapshotPlainDataRecord(parsed);
  if (record === null || !Object.keys(parsed as object).every((key) => Object.hasOwn(REQUEST_KEYS, key))) return null;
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

/** Appends `<pid> <start time>`, the start time as `/proc/<pid>/stat` has it, to the job's `reviewers`. */
function recordReviewer(job: string, pid: number): void {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  const born = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  const flag = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const fd = openSync(join(job, 'reviewers'), flag, 0o600);
  try {
    writeSync(fd, `${String(pid)} ${born}\n`);
  } finally {
    closeSync(fd);
  }
}

async function requestedOutcome(runtime: FleetCliRuntime, request: ReviewRequest | null, job: string, deadlineSec: number): Promise<ReviewJobExit> {
  if (request === null) return { kind: 'error', reason: 'invalid-job', detail: null };
  // Repeated, so that a reviewer started after the first check (a fallback) is ended too.
  const reviewerEnd = setInterval(() => {
    if (Date.now() >= deadlineSec * 1000 - REVIEWER_END_MARGIN_MS) expireOpenSpawnRuns();
  }, REVIEWER_END_CHECK_MS);
  const stopRecording = observeSpawnRunStarts((pid) => recordReviewer(job, pid));
  try {
    return exitOfResult(await runtime.conductor.reviewRequest.requestReview(request));
  } catch {
    return { kind: 'error', reason: 'threw', detail: null };
  } finally {
    clearInterval(reviewerEnd);
    stopRecording();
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
  const deadlineSec = deadlineOfJobDirectory(args);
  if (deadlineSec === null) {
    io.stderr('conductor review-job run: job directory refused\n');
    return 1;
  }
  const raw = await (seams.readStdin ?? readProcessStdin)(REVIEW_JOB_MAX_REQUEST_BYTES);
  const request = requestOf(raw, args);
  const exit = await requestedOutcome(runtime, request, args.job, deadlineSec);
  if (!writeExit(args.job, exit)) {
    io.stderr('conductor review-job run: the outcome could not be recorded\n');
    return 1;
  }
  io.stdout(`${JSON.stringify(exit)}\n`);
  return request === null ? 1 : 0;
}
