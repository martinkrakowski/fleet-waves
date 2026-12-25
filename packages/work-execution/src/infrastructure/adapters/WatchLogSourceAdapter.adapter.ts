/**
 * WatchLogSourceAdapter implements WatchLogSourcePort through the executor of
 * the lane host. Every command is one argv array; no value is ever part of a
 * shell string. The read is sent as base64, so offsets are counted on the
 * file's own bytes. Before
 * a read, the worktree, its `.lane` folder and the log are checked to be of the
 * expected type, not links, and owned by the user the executor runs as; the
 * read itself follows no link. No result carries a path or a command's error.
 */

import * as types from 'node:util/types';

import { snapshotPlainData } from '@fleet/shared';

import type {
  CommandExecutorPort,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  WatchLogReadRequest,
  WatchLogReadResult,
  WatchLogSourcePort,
  WatchLogSourceRef,
  WatchLogSourceSizeResult,
  WatchLogSourceUnavailable,
  WatchLogSourceUnavailableReason,
} from '../../application/ports/out/WatchLogSourcePort.out-port.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';

const TIMEOUT_MS = 2000;
const SMALL_BUFFER_BYTES = 4096;
const MIN_WINDOW_BYTES = 8;
const MAX_WINDOW_BYTES = 262_144;
/** A cut character is at most this many bytes. */
const CUT_BYTES = 4;
const MAX_PATH_CHARS = 4096;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]+$/;
const MAX_SESSION_ID_CHARS = 128;
const LINE_FEED = 0x0a;
/** A fixed script: the path and the numbers arrive only as `$1` to `$3`. */
const READ_SCRIPT =
  'dd if="$1" iflag=nofollow,nonblock,skip_bytes,count_bytes skip="$2" count="$3" status=none | base64 -w 0';
const DIRECTORY_TYPE = 0o040000;
const REGULAR_TYPE = 0o100000;
const TYPE_MASK = 0o170000;
const REF_KEYS = ['host', 'worktreePath', 'sessionId'];
const READ_KEYS = [...REF_KEYS, 'runId', 'offset', 'maxBytes'];

const REQUEST_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: READ_KEYS.length,
  maxArrayLength: 0,
  maxNodes: READ_KEYS.length + 2,
  maxStringLength: MAX_PATH_CHARS,
});

export interface WatchLogSourceAdapterOptions {
  readonly executorForHost: (host: string) => CommandExecutorPort | null;
  /** The worktree root recorded for the host; worktrees outside it are refused. */
  readonly worktreeRootForHost: (host: string) => string | null;
}

interface Source {
  readonly executor: CommandExecutorPort;
  readonly worktreePath: string;
  readonly logPath: string;
}

type Resolved = { readonly outcome: 'ok'; readonly source: Source } | WatchLogSourceUnavailable;

function unavailable(reason: WatchLogSourceUnavailableReason): WatchLogSourceUnavailable {
  return { outcome: 'unavailable', reason };
}

function record(raw: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | null {
  const snap = snapshotPlainData(raw, types.isProxy, REQUEST_LIMITS);
  if (!snap.ok) return null;
  const value = snap.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return Object.keys(value).every((key) => keys.includes(key))
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

/** Absolute, at least one segment, no empty, `.` or `..` segment and no control character. */
function isCleanPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_PATH_CHARS || !value.startsWith('/')) {
    return false;
  }
  if (/\p{Cc}/u.test(value)) return false;
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= MAX_SESSION_ID_CHARS && SESSION_ID_PATTERN.test(value)
  );
}

function parseRef(fields: Readonly<Record<string, unknown>>): WatchLogSourceRef | null {
  const { host, worktreePath, sessionId } = fields;
  if (typeof host !== 'string' || host === '') return null;
  if (!isCleanPath(worktreePath) || !isSessionId(sessionId)) return null;
  return { host, worktreePath, sessionId };
}

function isCount(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseRead(raw: unknown): WatchLogReadRequest | null {
  const fields = record(raw, READ_KEYS);
  if (fields === null) return null;
  const ref = parseRef(fields);
  const { runId, offset, maxBytes } = fields;
  if (ref === null || typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId)) return null;
  if (!isCount(maxBytes, MIN_WINDOW_BYTES, MAX_WINDOW_BYTES)) return null;
  if (!isCount(offset, 0, Number.MAX_SAFE_INTEGER - maxBytes)) return null;
  return { ...ref, runId, offset, maxBytes };
}

/** One command; null when it did not report its own exit code. */
async function runCommand(
  executor: CommandExecutorPort,
  argv: readonly string[],
  maxBufferBytes: number = SMALL_BUFFER_BYTES,
): Promise<CommandRunResult | null> {
  try {
    const run = await executor.run(argv, { timeoutMs: TIMEOUT_MS, maxBufferBytes });
    return run.error === undefined && run.exitCode !== null ? run : null;
  } catch {
    return null;
  }
}

/**
 * After a failed `stat`: `none` only when the system says the log does not
 * exist. A folder that cannot be searched is a failure, never a missing log.
 */
async function missingOrFailed(
  source: Source,
  failed: CommandRunResult | null,
): Promise<{ readonly outcome: 'none' } | WatchLogSourceUnavailable> {
  if (failed?.exitCode !== 1) return unavailable('command-failed');
  // The C locale fixes the message; it is matched here and never returned.
  const probe = await runCommand(source.executor, [
    'env', 'LC_ALL=C', 'stat', '-c', '%s', '--', source.logPath,
  ]);
  const missing = probe?.exitCode === 1 && probe.stderr.trimEnd().endsWith(': No such file or directory');
  return missing ? { outcome: 'none' } : unavailable('command-failed');
}

/** A file size as `stat` prints it, or null. */
function parseSize(text: string): number | null {
  const size = /^\d{1,16}$/.test(text) ? Number(text) : Number.NaN;
  return Number.isSafeInteger(size) ? size : null;
}

/** One `stat -c '%u %f %s'` line: the owner and the raw mode in hexadecimal come first. */
function isOwnedOfType(line: string, uid: string, type: number): boolean {
  const [owner, mode] = line.split(' ');
  return owner === uid && (Number.parseInt(mode ?? '', 16) & TYPE_MASK) === type;
}

/** The log's size when the worktree, its `.lane` folder and the log are safe to read. */
async function checkSource(
  source: Source,
): Promise<
  | { readonly outcome: 'ok'; readonly size: number }
  | { readonly outcome: 'none' }
  | WatchLogSourceUnavailable
> {
  const id = await runCommand(source.executor, ['id', '-u']);
  if (id?.exitCode !== 0) return unavailable('command-failed');
  const uid = id.stdout.trim();
  if (!/^\d{1,10}$/.test(uid)) return unavailable('invalid-output');
  const laneDir = `${source.worktreePath}/.lane`;
  const stat = await runCommand(source.executor, [
    'stat', '-c', '%u %f %s', '--', source.worktreePath, laneDir, source.logPath,
  ]);
  if (stat?.exitCode !== 0) return missingOrFailed(source, stat);
  const lines = stat.stdout.trimEnd().split('\n');
  if (lines.length !== 3) return unavailable('invalid-output');
  const expected = [DIRECTORY_TYPE, DIRECTORY_TYPE, REGULAR_TYPE];
  const safe = expected.every((type, index) => isOwnedOfType(lines[index] ?? '', uid, type));
  if (!safe) return unavailable('unsafe-source');
  const size = parseSize(lines[2]?.split(' ')[2] ?? '');
  return size === null ? unavailable('invalid-output') : { outcome: 'ok', size };
}

type ReadOk = Extract<WatchLogReadResult, { readonly outcome: 'ok' }>;

function answer(fields: Partial<ReadOk> & { readonly nextOffset: number }): ReadOk {
  return {
    outcome: 'ok',
    text: '',
    skipped: '',
    reset: false,
    misaligned: false,
    overlong: false,
    ...fields,
  };
}

/**
 * Turns the window's bytes into whole lines. Above offset zero the read starts
 * one byte early, and that byte must be a line feed; it is never part of the
 * window. Offsets come from the bytes, never from the decoded text.
 */
function readWindow(bytes: Buffer, offset: number, maxBytes: number): ReadOk {
  const lead = offset > 0 ? 1 : 0;
  const misaligned = lead === 1 && bytes[0] !== LINE_FEED;
  const window = bytes.subarray(lead);
  const end = window.lastIndexOf(LINE_FEED) + 1;
  if (end === 0) {
    // A shorter window ends at the file's end: the rest of that line may still fit.
    if (window.length < maxBytes) return answer({ nextOffset: offset, misaligned });
    const advance = maxBytes - CUT_BYTES;
    const skipped = window.toString('utf8', 0, advance);
    return answer({ nextOffset: offset + advance, skipped, misaligned, overlong: true });
  }
  const from = misaligned ? window.indexOf(LINE_FEED) + 1 : 0;
  return answer({
    text: window.toString('utf8', from, end),
    skipped: window.toString('utf8', 0, from),
    nextOffset: offset + end,
    misaligned,
  });
}

/**
 * At most `count` bytes of the log from `skip`, or null. The pipe reports only
 * its last command, so a short or failed read shows as a wrong length.
 */
async function readBytes(source: Source, skip: number, count: number): Promise<Buffer | null> {
  const argv = [
    'sh', '-c', READ_SCRIPT, 'fleet-watch-read',
    source.logPath, String(skip), String(count),
  ];
  const run = await runCommand(source.executor, argv, Math.ceil(count / 3) * 4 + SMALL_BUFFER_BYTES);
  if (run?.exitCode !== 0) return null;
  const bytes = Buffer.from(run.stdout, 'base64');
  return bytes.length === count ? bytes : null;
}

export class WatchLogSourceAdapter implements WatchLogSourcePort {
  constructor(private readonly options: WatchLogSourceAdapterOptions) {}

  async readNew(request: WatchLogReadRequest): Promise<WatchLogReadResult> {
    const parsed = parseRead(request);
    if (parsed === null) return unavailable('invalid-request');
    const resolved = this.resolve(parsed);
    if (resolved.outcome !== 'ok') return resolved;
    const { source } = resolved;
    const checked = await checkSource(source);
    if (checked.outcome !== 'ok') return checked;
    const { offset, maxBytes } = parsed;
    const { size } = checked;
    if (offset > size) return answer({ nextOffset: 0, reset: true });
    const skip = Math.max(offset - 1, 0);
    // Never past the checked size: a file that grows now is read next time.
    const count = Math.min(offset > 0 ? maxBytes + 1 : maxBytes, size - skip);
    const bytes = await readBytes(source, skip, count);
    if (bytes === null) return unavailable('command-failed');
    return readWindow(bytes, offset, maxBytes);
  }

  async sizeOf(ref: WatchLogSourceRef): Promise<WatchLogSourceSizeResult> {
    // A read request is a ref too: only the three ref fields are used.
    const fields = record(ref, READ_KEYS);
    const parsed = fields === null ? null : parseRef(fields);
    if (parsed === null) return unavailable('invalid-request');
    const resolved = this.resolve(parsed);
    if (resolved.outcome !== 'ok') return resolved;
    const { source } = resolved;
    const run = await runCommand(source.executor, ['stat', '-c', '%s', '--', source.logPath]);
    if (run?.exitCode !== 0) return missingOrFailed(source, run);
    const size = parseSize(run.stdout.trim());
    return size === null ? unavailable('invalid-output') : { outcome: 'ok', size };
  }

  private resolve(ref: WatchLogSourceRef): Resolved {
    try {
      const root = this.options.worktreeRootForHost(ref.host);
      const executor = this.options.executorForHost(ref.host);
      if (executor === null || !isCleanPath(root)) return unavailable('host-unresolved');
      if (!ref.worktreePath.startsWith(`${root}/`)) return unavailable('invalid-request');
      const logPath = `${ref.worktreePath}/.lane/ocm-run.${ref.sessionId}.log`;
      return { outcome: 'ok', source: { executor, worktreePath: ref.worktreePath, logPath } };
    } catch {
      return unavailable('host-unresolved');
    }
  }
}
