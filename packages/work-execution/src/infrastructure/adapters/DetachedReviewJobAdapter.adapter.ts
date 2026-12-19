// Adapter scaffold — implemented for PASSTIME-A.
/**
 * DetachedReviewJobAdapter implements ReviewJobPort over an injected CommandExecutorPort, in the pattern of
 * the detached gate job (atomic `mkdir`, `setsid sh -c ... &`, pid plus `/proc/<pid>/cmdline` liveness,
 * `timeout -s KILL` from `/usr/bin` or `/bin`). A job's state is NEVER a review result: only the receipt for
 * the same request id, attempt id and head decides.
 *
 * Job directories live under the injected absolute `root` (0700). `meta` and `pid` are written by the start
 * script; `exit` (kind, reason, detail) only by the job's own process, never with reply text. The request
 * reaches the job on stdin, staged in a 0600 file that is unlinked when the job opens it; argv carries its
 * SHA-256 so the job detects tampering.
 */

import { createHash } from 'node:crypto';

import { REVIEW_KINDS } from '@fleet/evidence-and-acceptance';

import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import {
  REVIEW_JOB_DEADLINE_MAX_SECONDS,
  REVIEW_JOB_DEADLINE_MIN_SECONDS,
  REVIEW_JOB_EXIT_DETAIL_PATTERN,
  REVIEW_JOB_EXIT_KINDS,
  REVIEW_JOB_EXIT_ERROR_REASONS,
  REVIEW_JOB_REQUEST_ID_PATTERN,
  type ReviewJob,
  type ReviewJobExit,
  type ReviewJobExitKind,
  type ReviewJobExitReason,
  type ReviewJobPort,
  type ReviewJobRefusal,
  type ReviewJobStartResult,
  type ReviewJobStatusRequest,
  type ReviewJobStatusResult,
} from '../../application/ports/out/ReviewJobPort.out-port.js';
import { REVIEW_NO_RECEIPT_REASONS, REVIEW_REQUEST_REFUSALS } from '../../application/ports/out/ReviewRequestPort.out-port.js';

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const START_GRACE_SECONDS = 30;
const SECONDS_PATTERN = /^\d{1,12}$/;
export const REVIEW_JOB_MAX_REQUEST_BYTES = 512 * 1024;
const KINDS: readonly string[] = REVIEW_KINDS;
const EXIT_KINDS: readonly string[] = REVIEW_JOB_EXIT_KINDS;

/**
 * Start script. Arguments: root, request id, deadline seconds, attempt, head, kind, then the job's argv. The
 * request on stdin is read to its end BEFORE the job is backgrounded (this shell exits once it has answered
 * and an unread request would be cut). Prints `RUNNING|EXISTS <start> <deadline>`, `OTHER`, `NOTOOLS` or
 * `ERROR`. No dollar-brace sequence: it is a template literal.
 */
const START_SCRIPT = String.raw`umask 077
root=$1; id=$2; secs=$3; attempt=$4; head=$5; kind=$6; shift 6
dir=$root/$id
now=$(date +%s)
fail() { cat >/dev/null 2>&1; echo "$1"; exit 0; }
rd() { data=$(head -c 4097 -- "$1" 2>/dev/null) || return 1; [ "$(printf %s "$data" | wc -c)" -le 4096 ] || return 1; case $data in *"
"*) return 1;; esac; }
wrapper='d=$1; secs=$2; tmo=$3; shift 3
trap '"'"'rm -f -- "$d/request" "$d/request.tmp"'"'"' EXIT
{ echo $$ >"$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"; } || exit 1
exec <"$d/request" || exit 1
rm -f -- "$d/request"
exec "$tmo" -s KILL "$secs" "$@"'
tmo=
for t in /usr/bin/timeout /bin/timeout; do [ -x "$t" ] && { tmo=$t; break; }; done
[ -n "$tmo" ] || fail NOTOOLS
mkdir -p -- "$root" 2>/dev/null || fail ERROR
if [ -L "$root" ] || [ ! -d "$root" ] || [ ! -O "$root" ] || [ ! -w "$root" ]; then fail ERROR; fi
m=$(stat -c %a -- "$root" 2>/dev/null)
case $m in ''|*[!0-7]*) fail ERROR;; *00) ;; *) fail ERROR;; esac
if mkdir -m 700 -- "$dir" 2>/dev/null; then
  trap 'rm -rf -- "$dir"' EXIT INT TERM HUP
  deadline=$((now + secs))
  if ! { printf "%s %s %s %s %s %s\n" "$now" "$deadline" "$id" "$attempt" "$head" "$kind" > "$dir/meta.tmp" && mv "$dir/meta.tmp" "$dir/meta"; }; then
    rm -rf -- "$dir"; fail ERROR
  fi
  if ! { cat > "$dir/request.tmp" && mv "$dir/request.tmp" "$dir/request"; }; then
    rm -rf -- "$dir"; echo ERROR; exit 0
  fi
  trap - EXIT INT TERM HUP
  setsid sh -c "$wrapper" fleet-review-job "$dir" "$secs" "$tmo" "$@" >/dev/null 2>&1 </dev/null &
  echo "RUNNING $now $deadline"
  exit 0
fi
n=0; while [ ! -f "$dir/meta" ] && [ "$n" -lt 10 ]; do sleep 0.2; n=$((n + 1)); done
[ -d "$dir" ] && [ ! -L "$dir" ] && [ -f "$dir/meta" ] && [ ! -L "$dir/meta" ] || fail OTHER
rd "$dir/meta" || fail OTHER
read mstart mdead mid matt mhead mkind mextra <<EOF
$data
EOF
if [ -z "$mextra" ] && [ "$mid" = "$id" ] && [ "$matt" = "$attempt" ] && [ "$mhead" = "$head" ] && [ "$mkind" = "$kind" ]; then
  fail "EXISTS $mstart $mdead"
fi
fail OTHER`;

/**
 * Status script (one snapshot; its only write removes a leftover request file of an ended job). Arguments: root, request id. Prints `NOW <sec>`, then `LOST`,
 * `UNKNOWN`, or `META ...` followed by `EXIT ...` or `PID alive|dead|none`. A pid is alive only when its
 * `/proc/<pid>/cmdline` holds the job directory as an argument, so a dead or reused pid never is.
 */
const STATUS_SCRIPT = String.raw`root=$1; id=$2
dir=$root/$id
now=$(date +%s)
rd() { data=$(head -c 4097 -- "$1" 2>/dev/null) || return 1; [ "$(printf %s "$data" | wc -c)" -le 4096 ] || return 1; case $data in *"
"*) return 1;; esac; }
tidy() { rm -f -- "$dir/request" "$dir/request.tmp"; }
echo "NOW $now"
if [ -L "$root" ]; then echo UNKNOWN; exit 0; fi
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then echo LOST; exit 0; fi
if [ -L "$dir" ] || [ ! -d "$dir" ] || [ -L "$dir/meta" ] || [ ! -f "$dir/meta" ]; then echo UNKNOWN; exit 0; fi
rd "$dir/meta" || { echo UNKNOWN; exit 0; }
read start deadline mid matt mhead mkind mextra <<EOF
$data
EOF
echo "META $start $deadline $mid $matt $mhead $mkind $mextra"
if [ -e "$dir/exit" ] || [ -L "$dir/exit" ]; then
  if [ -f "$dir/exit" ] && [ ! -L "$dir/exit" ] && rd "$dir/exit"; then
    read ek er ed ex <<EOF
$data
EOF
    tidy
    echo "EXIT $ek $er $ed $ex"
  else
    echo UNKNOWN
  fi
  exit 0
fi
state=none
if [ -f "$dir/pid" ] && [ ! -L "$dir/pid" ]; then
  state=dead
  pid=$(head -c 12 -- "$dir/pid" 2>/dev/null)
  case $pid in
    ''|0*|*[!0-9]*|???????????*) ;;
    *)
      if kill -0 "$pid" 2>/dev/null && [ -r "/proc/$pid/cmdline" ] && tr "\000" "\n" < "/proc/$pid/cmdline" | grep -qxF -- "$dir"; then state=alive; fi
      ;;
  esac
fi
case $deadline in ''|*[!0-9]*) ;; *) if [ "$state" = dead ] || { [ "$state" = none ] && [ "$now" -ge "$deadline" ]; }; then tidy; fi;; esac
echo "PID $state"`;

export function formatReviewJobExit(exit: ReviewJobExit): string {
  return `${exit.kind} ${exit.reason ?? '-'} ${exit.detail ?? '-'}\n`;
}

const REASONS_OF_KIND: Readonly<Record<ReviewJobExitKind, readonly string[]>> = {
  receipt: [],
  'no-receipt': REVIEW_NO_RECEIPT_REASONS,
  refused: REVIEW_REQUEST_REFUSALS,
  error: REVIEW_JOB_EXIT_ERROR_REASONS,
};

export function parseReviewJobExitFields(kind: string, reason: string, detail: string): ReviewJobExit | null {
  if (!EXIT_KINDS.includes(kind)) {
    return null;
  }
  const exitKind = kind as ReviewJobExitKind;
  const allowed = REASONS_OF_KIND[exitKind];
  if (allowed.length === 0 ? reason !== '-' : !allowed.includes(reason)) {
    return null;
  }
  if (detail !== '-' && (exitKind === 'receipt' || !REVIEW_JOB_EXIT_DETAIL_PATTERN.test(detail))) {
    return null;
  }
  return {
    kind: exitKind,
    reason: reason === '-' ? null : (reason as ReviewJobExitReason),
    detail: detail === '-' ? null : detail,
  };
}

export interface DetachedReviewJobAdapterOptions {
  readonly root: string;
  readonly cliArgv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && value.startsWith('/') && value.length > 1 && value.length <= 4096 &&
    !value.endsWith('/') && !hasControlCharacter(value) && !value.split('/').includes('..') && !value.includes('//')
  );
}

function validCliArgv(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.length >= 1 && value.length <= 16 &&
    safeAbsolutePath(value[0]) &&
    value.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 4096 && !hasControlCharacter(part))
  );
}

interface CheckedJob {
  readonly job: ReviewJob;
  readonly input: string;
}

function checkedJob(raw: unknown): CheckedJob | ReviewJobRefusal {
  const record = snapshotPlainDataRecord(raw);
  const request = snapshotPlainDataRecord(record?.request);
  if (record === null || request === null) {
    return 'invalid-job';
  }
  const { requestId, attemptId, candidateHeadSha, kind, deadlineSeconds } = record;
  if (
    typeof requestId !== 'string' || !REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId) ||
    typeof attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(attemptId) ||
    typeof candidateHeadSha !== 'string' || !HEAD_PATTERN.test(candidateHeadSha) ||
    typeof kind !== 'string' || !KINDS.includes(kind) ||
    typeof deadlineSeconds !== 'number' || !Number.isInteger(deadlineSeconds) ||
    request.requestId !== requestId || request.attemptId !== attemptId ||
    request.candidateHeadSha !== candidateHeadSha || request.kind !== kind
  ) {
    return 'invalid-job';
  }
  if (deadlineSeconds < REVIEW_JOB_DEADLINE_MIN_SECONDS || deadlineSeconds > REVIEW_JOB_DEADLINE_MAX_SECONDS) {
    return 'deadline-out-of-range';
  }
  const input = JSON.stringify(record.request);
  if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > REVIEW_JOB_MAX_REQUEST_BYTES) {
    return 'invalid-job';
  }
  return { job: record as unknown as ReviewJob, input };
}

function parseStartLine(stdout: string): ReviewJobStartResult {
  const refused = (reason: ReviewJobRefusal): ReviewJobStartResult => ({ outcome: 'refused', reason });
  const parts = stdout.trim().split(' ');
  const [word, start, deadline] = parts;
  if (word === 'OTHER' && parts.length === 1) return refused('job-dir-exists-other-head');
  if (word === 'NOTOOLS' && parts.length === 1) return refused('no-trusted-timeout');
  if ((word === 'RUNNING' || word === 'EXISTS') && parts.length === 3 && SECONDS_PATTERN.test(start ?? '') && SECONDS_PATTERN.test(deadline ?? '')) {
    const startedAtSec = Number(start);
    const deadlineSec = Number(deadline);
    return word === 'RUNNING' ? { outcome: 'started', startedAtSec, deadlineSec } : { outcome: 'already-running', startedAtSec, deadlineSec };
  }
  return refused('job-dir-unwritable');
}

interface ParsedMeta {
  readonly startedAtSec: number;
  readonly deadlineSec: number;
}

function parseMeta(line: string | undefined, requestId: string): ParsedMeta | null {
  const parts = (line ?? '').split(' ');
  if (parts.length !== 8 || parts[0] !== 'META' || parts[7] !== '') {
    return null;
  }
  const [, start, deadline, id, attempt, head, kind] = parts;
  if (
    !SECONDS_PATTERN.test(start ?? '') || !SECONDS_PATTERN.test(deadline ?? '') || id !== requestId ||
    !ATTEMPT_ID_PATTERN.test(attempt ?? '') || !HEAD_PATTERN.test(head ?? '') || !KINDS.includes(kind ?? '')
  ) {
    return null;
  }
  const startedAtSec = Number(start);
  const deadlineSec = Number(deadline);
  const span = deadlineSec - startedAtSec;
  return span >= REVIEW_JOB_DEADLINE_MIN_SECONDS && span <= REVIEW_JOB_DEADLINE_MAX_SECONDS ? { startedAtSec, deadlineSec } : null;
}

function stateWithoutExit(meta: ParsedMeta, pid: string, now: number): ReviewJobStatusResult {
  const base = { startedAtSec: meta.startedAtSec, deadlineSec: meta.deadlineSec };
  const starting = pid === 'none' && now < meta.startedAtSec + START_GRACE_SECONDS;
  if (now < meta.deadlineSec && (pid === 'alive' || starting)) {
    return { state: 'running', ...base };
  }
  return { state: now >= meta.deadlineSec ? 'timeout' : 'died', ...base };
}

function parseStatus(stdout: string, requestId: string): ReviewJobStatusResult {
  const unknown: ReviewJobStatusResult = { state: 'unknown' };
  const lines = stdout.split('\n');
  if (lines.pop() !== '') return unknown;
  const nowMatch = /^NOW (\d{1,12})$/.exec(lines[0] ?? '');
  if (nowMatch === null) return unknown;
  const now = Number(nowMatch[1]);
  if (lines.length === 2 && lines[1] === 'LOST') return { state: 'lost' };
  const meta = lines.length === 3 ? parseMeta(lines[1], requestId) : null;
  if (meta === null) return unknown;
  const last = (lines[2] ?? '').split(' ');
  if (last.length === 5 && last[0] === 'EXIT' && last[4] === '') {
    const exit = parseReviewJobExitFields(last[1] ?? '', last[2] ?? '', last[3] ?? '');
    return exit === null ? unknown : { state: 'finished', ...meta, exit };
  }
  if (last.length === 2 && last[0] === 'PID' && ['alive', 'dead', 'none'].includes(last[1] ?? '')) {
    return stateWithoutExit(meta, last[1] as string, now);
  }
  return unknown;
}

export class DetachedReviewJobAdapter implements ReviewJobPort {
  constructor(
    private readonly executor: CommandExecutorPort,
    private readonly options: DetachedReviewJobAdapterOptions,
  ) {}

  private dirOf(requestId: unknown): string | null {
    if (typeof requestId !== 'string' || !REVIEW_JOB_REQUEST_ID_PATTERN.test(requestId)) return null;
    return safeAbsolutePath(this.options.root) ? `${this.options.root}/${requestId}` : null;
  }

  async start(job: ReviewJob): Promise<ReviewJobStartResult> {
    try {
      const checked = checkedJob(job);
      if (typeof checked === 'string') return { outcome: 'refused', reason: checked };
      const dir = this.dirOf(checked.job.requestId);
      if (dir === null || !validCliArgv(this.options.cliArgv)) return { outcome: 'refused', reason: 'invalid-job' };
      const { requestId, attemptId, candidateHeadSha, kind, deadlineSeconds } = checked.job;
      const result = await this.executor.run(
        [
          'sh', '-c', START_SCRIPT, 'fleet-review-job-start', this.options.root, requestId, String(deadlineSeconds),
          attemptId, candidateHeadSha, kind, ...this.options.cliArgv,
          'conductor', 'review-job', 'run', '--job', dir, '--request-id', requestId, '--attempt', attemptId,
          '--head', candidateHeadSha, '--kind', kind,
          '--digest', createHash('sha256').update(checked.input).digest('hex'),
        ],
        {
          input: checked.input,
          timeoutMs: this.options.timeoutMs ?? 30_000,
          maxBufferBytes: 4096,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        },
      );
      if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined) {
        return { outcome: 'refused', reason: 'job-dir-unwritable' };
      }
      const answer = parseStartLine(result.stdout);
      if (answer.outcome === 'already-running') await this.status({ requestId });
      return answer;
    } catch {
      return { outcome: 'refused', reason: 'job-dir-unwritable' };
    }
  }

  async status(request: ReviewJobStatusRequest): Promise<ReviewJobStatusResult> {
    try {
      const requestId: unknown = Object.getOwnPropertyDescriptor(request, 'requestId')?.value;
      const dir = this.dirOf(requestId);
      if (dir === null || typeof requestId !== 'string') return { state: 'unknown' };
      const result = await this.executor.run(
        ['sh', '-c', STATUS_SCRIPT, 'fleet-review-job-status', this.options.root, requestId],
        {
          timeoutMs: this.options.timeoutMs ?? 30_000,
          maxBufferBytes: 4096,
          ...(this.options.env === undefined ? {} : { env: this.options.env }),
        },
      );
      if (result.exitCode !== 0 || result.signal !== null || result.error !== undefined) return { state: 'unknown' };
      return parseStatus(result.stdout, requestId);
    } catch {
      return { state: 'unknown' };
    }
  }
}
