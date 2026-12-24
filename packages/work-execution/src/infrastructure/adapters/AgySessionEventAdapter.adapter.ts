/**
 * AgySessionEventAdapter implements LaneSessionEventPort for agy attempts: it
 * reads the four texts of the lane's run directory on the recorded host through
 * `CommandExecutorPort` (explicit argv, never a shell) and maps them with
 * `mapAgyRunFiles`. The directory is the one `bin/agy-run` writes:
 * `<state home>/agy-run/runs/<sha256 of the physical worktree path>`. Symlinks
 * are refused, every read is capped on the host, and every failure path is a
 * typed `unavailable` result; the adapter never throws.
 *
 * Attempts may share a worktree, and the directory holds its latest run only,
 * so a run is returned only to the attempt it can be tied to. While a lane
 * runs only its lock is read: the other files are still being written, and
 * event numbers must not move under a reader's cursor.
 *
 * Cost per read: a fixed number of host commands (at most 20) and at most
 * 256 KiB of output from each.
 */

import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { snapshotPlainData, type PlainDataLimits } from '@fleet/shared';

import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  LaneSessionEventPort,
  ReadLaneSessionEventsRequest,
  ReadLaneSessionEventsResult,
} from '../../application/ports/out/LaneSessionEventPort.out-port.js';
import { laneWorktreeOf, type AttemptRecord } from '../../domain/execution-records.js';
import {
  createLaneSessionGapEvent,
  formatLaneSessionCursor,
  parseLaneSessionCursor,
  type LaneSessionEvent,
  type LaneSessionEventSource,
} from '../../domain/value-objects/LaneSessionEvent.vo.js';
import { mapAgyRunFiles, type AgyRunEventFiles } from './AgyRunEventMapper.helper.js';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_EVENTS = 500;
const MAX_MAX_EVENTS = 2000;
const MAX_PATH_LENGTH = 4096;
/** The mapper's own byte limits; a longer text is refused by the mapper. */
const FILE_LIMITS = Object.freeze({ lock: 64 * 1024, out: 256 * 1024, last: 64 * 1024 });
/** `err` is read as its tail, long enough for the mapper to report the dropped head. */
const ERR_TAIL_BYTES = 256 * 1024;
/** Recorded run times have whole seconds, on a clock that may not be the attempt's. */
const START_SLACK_MS = 2000;
const END_SLACK_MS = 1000;
/** The states in which an attempt with no receipt can have a run of its own. */
const RUNNING_STATES: readonly unknown[] = ['dispatching', 'running', 'reconciling'];
/** `ps -o lstart=` under `TZ=UTC`, as line 2 of the lock. */
const LOCK_START_PATTERN = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const LAST_RUN_PATTERN = /^end=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) exit=\d{1,3} secs=(\d{1,9}) /;

const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 8,
  maxKeys: 64,
  maxArrayLength: 4096,
  maxNodes: 262_144,
  maxStringLength: 65_536,
});

export interface AgySessionEventAdapterOptions {
  /** The executor for the host that recorded the attempt, or null when none is configured. */
  readonly executorForAttempt: (attempt: AttemptRecord) => CommandExecutorPort | null;
  /** The installation's live-tail content policy; the default is `summaries`. */
  readonly liveTailContent?: 'summaries' | 'full';
  /** Absolute state directory on the lane host; asked from the host when omitted. */
  readonly stateHome?: string;
  /** Wall-clock budget of each host command; defaults to 20 000 ms. */
  readonly timeoutMs?: number;
  /**
   * Lowers the read bounds of `lock`, `out` and `last` (64 KiB, 256 KiB and 64 KiB). A longer `lock` or `out`
   * is refused; of a longer `last` the whole lines at its end are used, and it is refused when none is left.
   * The `err` tail is not affected.
   */
  readonly maxReadBytes?: number;
  /** The bounded page size; defaults to 500 and is clamped into 1..2000. */
  readonly maxEvents?: number;
  /** Clock for event timestamps; defaults to the system clock. */
  readonly now?: () => Date;
}

/** A named refusal; its message is always one of this module's fixed codes. */
class Refusal extends Error {}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

/** One own data property of a caller-supplied object; a Proxy or accessor refuses. */
function ownData(source: object, key: string): unknown {
  if (types.isProxy(source)) refuse('malformed');
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) refuse('malformed');
  return descriptor.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function snapshotRecord(value: unknown): Record<string, unknown> {
  const snapshot = snapshotPlainData(value, types.isProxy, REQUEST_LIMITS);
  if (!snapshot.ok || !isRecord(snapshot.value)) refuse('malformed');
  return snapshot.value;
}

function isAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    value.length <= MAX_PATH_LENGTH &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function positiveInteger(value: unknown, fallback: number): number {
  const effective = value ?? fallback;
  if (typeof effective !== 'number' || !Number.isSafeInteger(effective) || effective < 1) refuse('malformed');
  return effective;
}

function policyOf(value: unknown): 'summaries' | 'full' {
  const effective = value ?? 'summaries';
  if (effective !== 'summaries' && effective !== 'full') refuse('malformed');
  return effective;
}

function pageSizeOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) refuse('malformed');
  return Math.min(Math.max(value, 1), MAX_MAX_EVENTS);
}

interface ResolvedOptions {
  readonly executorForAttempt: AgySessionEventAdapterOptions['executorForAttempt'];
  readonly liveTailContent: 'summaries' | 'full';
  readonly stateHome: string | null;
  readonly timeoutMs: number;
  readonly maxReadBytes: number;
  readonly maxEvents: number;
  readonly now: () => Date;
}

/** Copies the options once through own data properties; null when any is malformed. */
function resolveOptions(options: AgySessionEventAdapterOptions): ResolvedOptions | null {
  try {
    const executorForAttempt = ownData(options, 'executorForAttempt');
    const stateHome = ownData(options, 'stateHome') ?? null;
    const now = ownData(options, 'now') ?? (() => new Date());
    if (typeof executorForAttempt !== 'function' || typeof now !== 'function') return null;
    if (stateHome !== null && !isAbsolutePath(stateHome)) return null;
    return Object.freeze({
      executorForAttempt: executorForAttempt as ResolvedOptions['executorForAttempt'],
      liveTailContent: policyOf(ownData(options, 'liveTailContent')),
      stateHome,
      timeoutMs: positiveInteger(ownData(options, 'timeoutMs'), DEFAULT_TIMEOUT_MS),
      maxReadBytes: positiveInteger(ownData(options, 'maxReadBytes'), ERR_TAIL_BYTES),
      maxEvents: pageSizeOf(ownData(options, 'maxEvents') ?? DEFAULT_MAX_EVENTS),
      now: now as () => Date,
    });
  } catch {
    return null;
  }
}

interface ParsedRequest {
  readonly attempt: AttemptRecord;
  readonly attemptId: string;
  readonly afterSeq: number;
  readonly contentPolicy: 'summaries' | 'full';
  readonly maxEvents: number;
}

function afterSeqOf(after: unknown): number {
  if (after === null || after === undefined) return 0;
  const parsed = parseLaneSessionCursor(after);
  if (!parsed.ok || parsed.kind !== 'runner') refuse('invalid cursor');
  return parsed.seq;
}

function parseRequest(request: unknown, options: ResolvedOptions): ParsedRequest {
  const record = snapshotRecord(request);
  const attempt = snapshotRecord(record.attempt);
  if (typeof attempt.id !== 'string') refuse('malformed');
  // The request may only narrow the configured content policy.
  const asked = record.contentPolicy === undefined ? options.liveTailContent : policyOf(record.contentPolicy);
  return {
    attempt: attempt as unknown as AttemptRecord,
    attemptId: attempt.id,
    afterSeq: afterSeqOf(record.after),
    contentPolicy: options.liveTailContent === 'full' ? asked : 'summaries',
    maxEvents: record.maxEvents === undefined ? options.maxEvents : pageSizeOf(record.maxEvents),
  };
}

/** The physical lane worktree of an agy attempt, the handoff's coordinates first. */
function agyWorktreeOf(attempt: AttemptRecord): string {
  const handoff: unknown = attempt.handoff;
  if (handoff !== null && handoff !== undefined && !(isRecord(handoff) && isRecord(handoff.laneHost))) {
    refuse('malformed');
  }
  const lane = laneWorktreeOf(attempt);
  if (!isRecord(lane.runner) || lane.runner.kind !== 'agy') refuse('unsupported runner kind');
  if (!isAbsolutePath(lane.worktreePath)) refuse('no worktree path');
  return lane.worktreePath;
}

interface HostAnswer {
  readonly exitCode: number;
  readonly stdout: string;
}

type Host = (argv: readonly string[], maxBytes?: number) => Promise<HostAnswer>;

/** One host command; anything but exit 0 or 1 with text output refuses. */
function hostOf(executor: CommandExecutorPort, timeoutMs: number): Host {
  return async (argv, maxBytes = MAX_PATH_LENGTH) => {
    const result = await executor.run(argv, { timeoutMs, maxBufferBytes: maxBytes + MAX_PATH_LENGTH });
    if (result.errorCode === 'timeout') refuse('timeout');
    const { exitCode, stdout } = result;
    if ((exitCode !== 0 && exitCode !== 1) || typeof stdout !== 'string') refuse('executor error');
    return { exitCode, stdout };
  };
}

async function holds(host: Host, flag: '-L' | '-d' | '-f' | '-e', path: string): Promise<boolean> {
  return (await host(['test', flag, path])).exitCode === 0;
}

/** The single path a command printed, or a refusal. */
function printedPath(answer: HostAnswer): string {
  const path = answer.stdout.replace(/\n$/, '');
  if (answer.exitCode !== 0 || !isAbsolutePath(path)) refuse('executor error');
  return path;
}

/** `${XDG_STATE_HOME:-$HOME/.local/state}` as the lane host reports it. */
async function hostStateHome(host: Host): Promise<string> {
  const configured = await host(['printenv', 'XDG_STATE_HOME']);
  if (configured.exitCode === 0 && configured.stdout.replace(/\n$/, '') !== '') return printedPath(configured);
  return `${printedPath(await host(['printenv', 'HOME']))}/.local/state`;
}

async function runDirectoryOf(host: Host, stateHome: string | null, worktree: string): Promise<string> {
  const physical = printedPath(await host(['realpath', '--', worktree]));
  let directory = (stateHome ?? (await hostStateHome(host))).replace(/\/+$/, '');
  if (await holds(host, '-L', directory)) refuse('symlinked run directory');
  for (const part of ['agy-run', 'runs', createHash('sha256').update(physical).digest('hex')]) {
    directory = `${directory}/${part}`;
    if (await holds(host, '-L', directory)) refuse('symlinked run directory');
  }
  if (!(await holds(host, '-d', directory))) refuse('missing run directory');
  return directory;
}

/** The capped text of one regular file, or null when nothing exists at the path. */
async function readRunFile(host: Host, path: string, tool: 'head' | 'tail', bytes: number): Promise<string | null> {
  if (await holds(host, '-L', path)) refuse('symlinked run file');
  if (!(await holds(host, '-f', path))) {
    if (await holds(host, '-e', path)) refuse('irregular run file');
    return null;
  }
  const answer = await host([tool, '-c', String(bytes), '--', path], bytes * 3);
  if (answer.exitCode !== 0) refuse('executor error');
  return answer.stdout;
}

/** A file read with `head`, one byte past its bound so that a longer text is seen. */
async function readBounded(
  host: Host,
  directory: string,
  name: 'lock' | 'out',
  maxReadBytes: number,
): Promise<string | null> {
  const bound = Math.min(FILE_LIMITS[name], maxReadBytes);
  const text = await readRunFile(host, `${directory}/${name}`, 'head', bound + 1);
  if (text !== null && Buffer.byteLength(text, 'utf8') > bound) refuse(`oversized-${name}`);
  return text;
}

/**
 * The end of `last`, which gains one line for each ended run and of which only
 * the newest line is used. A text longer than the bound loses its first line,
 * which may be cut; when no whole line is left it is refused.
 */
async function readLast(host: Host, directory: string, maxReadBytes: number): Promise<string | null> {
  const bound = Math.min(FILE_LIMITS.last, maxReadBytes);
  const text = await readRunFile(host, `${directory}/last`, 'tail', bound + 1);
  if (text === null || Buffer.byteLength(text, 'utf8') <= bound) return text;
  const lineBreak = text.indexOf('\n');
  const whole = lineBreak < 0 ? '' : text.slice(lineBreak + 1);
  if (whole === '') refuse('oversized-last');
  return whole;
}

/**
 * The texts of one run. `lock` exists only while a lane runs, and then nothing
 * else is read. `out` and `err` are created at dispatch, so their absence
 * refuses. A run that starts during the read is refused.
 */
async function readRunFiles(host: Host, directory: string, maxReadBytes: number): Promise<AgyRunEventFiles> {
  const lock = await readBounded(host, directory, 'lock', maxReadBytes);
  if (lock !== null) return { lock, out: null, err: null, last: null };
  const last = await readLast(host, directory, maxReadBytes);
  const out = await readBounded(host, directory, 'out', maxReadBytes);
  const err = await readRunFile(host, `${directory}/err`, 'tail', ERR_TAIL_BYTES);
  const restarted = await holds(host, '-e', `${directory}/lock`);
  if (restarted || (await readLast(host, directory, maxReadBytes)) !== last) {
    refuse('run changed during read');
  }
  if (out === null || err === null) refuse('missing run file');
  return { lock, out, err, last };
}

/** When the run whose files these are started, or NaN when they do not say. */
function runStartOf(files: AgyRunEventFiles): number {
  if (files.lock !== null) {
    const line = files.lock.split('\n')[1] ?? '';
    return LOCK_START_PATTERN.test(line) ? Date.parse(`${line} UTC`) : Number.NaN;
  }
  const lines = (files.last ?? '').split('\n').filter((line) => line !== '');
  const run = LAST_RUN_PATTERN.exec(lines.at(-1) ?? '');
  return run === null ? Number.NaN : Date.parse(run[1]) - Number(run[2]) * 1000;
}

/** agy's conversation id in a finished run's `out`, or null. */
function conversationOf(out: string | null): string | null {
  try {
    const parsed: unknown = JSON.parse(out ?? '');
    const id = isRecord(parsed) && Object.hasOwn(parsed, 'conversation_id') ? parsed.conversation_id : null;
    return typeof id === 'string' ? id.trim() : null;
  } catch {
    return null;
  }
}

/**
 * True when the run is the attempt's own. A recorded conversation id settles a
 * finished run. Otherwise the run must have started after the attempt was
 * created (after its dispatch was saved, while it is dispatching), and before
 * its receipt, or while its state can have a run; a running lane belongs only
 * to such an attempt with no session and no receipt.
 */
function ownsRun(attempt: AttemptRecord, files: AgyRunEventFiles): boolean {
  const session: unknown = attempt.sessionId ?? null;
  const conversation = files.lock === null ? conversationOf(files.out) : null;
  if (session !== null && session !== `agy-${attempt.id}`) {
    return conversation !== null && session === conversation;
  }
  const started = runStartOf(files);
  const since: unknown = attempt.state === 'dispatching' ? attempt.updatedAtIso : attempt.createdAtIso;
  if (!(started >= Date.parse(String(since)) - START_SLACK_MS)) return false;
  const receipt: unknown = attempt.completionReceipt ?? null;
  const active = RUNNING_STATES.includes(attempt.state);
  if (files.lock !== null) return session === null && receipt === null && active;
  if (receipt === null) return active;
  return isRecord(receipt) && started <= Date.parse(String(receipt.endedAtIso)) + END_SLACK_MS;
}

function gapAfter(source: LaneSessionEventSource, afterSeq: number, missing: number, at: string): LaneSessionEvent {
  const gap = createLaneSessionGapEvent({ source, afterSeq, missing, at }, types.isProxy);
  if (!gap.ok) refuse('malformed');
  return gap.event;
}

/** The clock's time; an invalid date is refused. */
function instantOf(now: () => Date): string {
  try {
    return now().toISOString();
  } catch {
    refuse('malformed');
  }
}

/** The events after the cursor, bounded; what cannot be delivered becomes one gap. */
function pageOf(
  events: readonly LaneSessionEvent[],
  source: LaneSessionEventSource,
  request: ParsedRequest,
  at: string,
): ReadLaneSessionEventsResult {
  const { afterSeq, maxEvents } = request;
  const tail = events.at(-1)?.seq ?? 0;
  let page: LaneSessionEvent[] = events.filter((event) => event.seq > afterSeq);
  if (afterSeq > tail) {
    page = [gapAfter(source, tail, afterSeq - tail, at)];
  } else if (page.length > maxEvents) {
    const kept = page.slice(0, maxEvents - 1);
    const seq = kept.at(-1)?.seq ?? afterSeq;
    page = [...kept, gapAfter(source, seq, tail - seq, at)];
  }
  const last = page.at(-1);
  if (last === undefined) return { outcome: 'read', events: Object.freeze([]), cursor: null };
  const cursor = formatLaneSessionCursor(source, last.seq, types.isProxy);
  if (!cursor.ok) refuse('malformed');
  return { outcome: 'read', events: Object.freeze(page), cursor: cursor.cursor };
}

export class AgySessionEventAdapter implements LaneSessionEventPort {
  private readonly options: ResolvedOptions | null;

  constructor(options: AgySessionEventAdapterOptions) {
    this.options = resolveOptions(options);
  }

  async readEvents(request: ReadLaneSessionEventsRequest): Promise<ReadLaneSessionEventsResult> {
    try {
      return await this.readGuarded(request);
    } catch (error) {
      const reason = error instanceof Refusal ? error.message : 'executor error';
      return { outcome: 'unavailable', reason, events: Object.freeze([]), cursor: null };
    }
  }

  private async readGuarded(request: ReadLaneSessionEventsRequest): Promise<ReadLaneSessionEventsResult> {
    const options = this.options;
    if (options === null) refuse('malformed');
    const parsed = parseRequest(request, options);
    const worktree = agyWorktreeOf(parsed.attempt);
    const executor = options.executorForAttempt(parsed.attempt);
    if (executor === null) refuse('no executor');
    const at = instantOf(options.now);
    const source: LaneSessionEventSource = { attemptId: parsed.attemptId, kind: 'runner' };
    // The event schema refuses an attempt id outside its limits, before any host command.
    gapAfter(source, 0, 1, at);
    const host = hostOf(executor, options.timeoutMs);
    const directory = await runDirectoryOf(host, options.stateHome, worktree);
    const files = await readRunFiles(host, directory, options.maxReadBytes);
    if (!ownsRun(parsed.attempt, files)) refuse('run of another attempt');
    const mapped = mapAgyRunFiles({
      attemptId: parsed.attemptId,
      files,
      contentPolicy: parsed.contentPolicy,
      observedAtIso: at,
    });
    if (mapped.outcome !== 'mapped') refuse(mapped.reason);
    return pageOf(mapped.events, source, parsed, at);
  }
}
