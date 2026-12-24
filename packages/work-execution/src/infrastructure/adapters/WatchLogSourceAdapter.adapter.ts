/**
 * WatchLogSourceAdapter implements WatchLogSourcePort through the executor of
 * the lane host. Every command is one argv array, never a shell string. Before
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
const REPLACEMENT = '\uFFFD';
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

/** The UTF-8 length of one character; a `cut` character stands for one byte. */
function charBytes(char: string, cut: boolean): number {
  if (cut && char === REPLACEMENT) return 1;
  return Buffer.byteLength(char, 'utf8');
}

/** The byte length of `text`; with `drifted`, each leading replacement character is one byte. */
function byteLength(text: string, drifted: boolean): number {
  let leading = 0;
  while (drifted && text[leading] === REPLACEMENT) leading += 1;
  return leading + Buffer.byteLength(text.slice(leading), 'utf8');
}

/** The characters of `text` that start within its first `limit` bytes. */
function head(text: string, limit: number, drifted: boolean): string {
  let used = 0;
  let end = 0;
  let cut = drifted;
  for (const char of text) {
    if (used >= limit) break;
    cut = cut && char === REPLACEMENT;
    used += charBytes(char, cut);
    end += char.length;
  }
  return text.slice(0, end);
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
 * Turns the decoded window into whole lines. Above offset zero the read starts
 * one byte early, and that character must be a line feed; it is never part of
 * the window. `size` bounds the read, so no offset passes it: decoded text can
 * be longer than its bytes.
 */
function readWindow(stdout: string, offset: number, maxBytes: number, size: number): ReadOk {
  if (offset > 0 && stdout === '') return answer({ nextOffset: 0, reset: true });
  const first = offset > 0 ? String.fromCodePoint(stdout.codePointAt(0) ?? 0) : '';
  const misaligned = offset > 0 && first !== '\n';
  const window = stdout.slice(first.length);
  const start = offset > 0 ? offset - 1 + charBytes(first, true) : 0;
  const end = window.lastIndexOf('\n') + 1;
  if (end === 0) {
    const full = size - offset >= maxBytes - CUT_BYTES;
    if (!full) return answer({ nextOffset: offset, misaligned });
    const nextOffset = offset + maxBytes - CUT_BYTES;
    const skipped = head(window, nextOffset - start, misaligned);
    return answer({ nextOffset, skipped, misaligned, overlong: true });
  }
  const kept = window.slice(0, end);
  const from = misaligned ? kept.indexOf('\n') + 1 : 0;
  return answer({
    text: kept.slice(from),
    skipped: kept.slice(0, from),
    nextOffset: Math.min(start + byteLength(kept, misaligned), size),
    misaligned,
  });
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
    const argv = [
      'dd',
      `if=${source.logPath}`,
      // `nonblock` keeps a pipe swapped in after the check from holding the read.
      'iflag=nofollow,nonblock,skip_bytes,count_bytes',
      `skip=${String(skip)}`,
      `count=${String(count)}`,
      'status=none',
    ];
    // The executor counts the decoded text, where one bad byte takes three.
    const run = await runCommand(source.executor, argv, count * 3 + SMALL_BUFFER_BYTES);
    if (run?.exitCode !== 0) return unavailable('command-failed');
    return readWindow(run.stdout, offset, maxBytes, size);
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
