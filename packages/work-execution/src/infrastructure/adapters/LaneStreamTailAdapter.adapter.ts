// Infrastructure adapter for the lane watch stream tail.
/**
 * LaneStreamTailAdapter implements LaneStreamTailPort over a lane run's
 * NDJSON or plain-text output log under `rootDir`. Each read is bounded in
 * bytes, in lines and in time, and the log is opened without following a
 * symlink. Lines leave the adapter only after `sanitizeWatchLines`, and a
 * refusal never carries a path or a file content.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, sep } from 'node:path';
import * as types from 'node:util/types';

import {
  parseLaneStreamTailRequest,
  sanitizeWatchLines,
  type LaneStreamTailPort,
  type LaneStreamTailRequest,
  type LaneStreamTailResult,
} from '../../application/ports/out/LaneStreamTailPort.out-port.js';
import { WATCH_BUFFER_LIMITS } from '../../domain/watch-stream.js';

export type TailReadBytesResult =
  | { readonly kind: 'ok'; readonly bytes: Buffer; readonly fileSize: number; readonly offset: number }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'transport-error' }
  | { readonly kind: 'timeout' };

export type TailByteReader = (
  filePath: string,
  options: { readonly rootDir: string; readonly maxBytes: number },
) => Promise<TailReadBytesResult>;

export type TailReadWaiter = (ms: number, signal: AbortSignal) => Promise<'timeout'>;

export interface LaneStreamTailAdapterOptions {
  readonly rootDir: string;
  readonly maxBytes?: number;
  readonly maxLines?: number;
  readonly readTimeoutMs?: number;
  readonly fileForRunId?: (runId: string) => string;
  readonly reader?: TailByteReader;
  readonly waiter?: TailReadWaiter;
}

type LineRange = readonly [number, number];

interface LineWindow {
  readonly ranges: readonly LineRange[];
  /** The buffer index just after the last returned line, or the start when none. */
  readonly consumed: number;
}

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const DEFAULT_READ_TIMEOUT_MS = 2000;
const PRIVATE_KEY_BODY_PLACEHOLDER = '[REDACTED:private-key-body]';
const BASE64_BODY_RUN_LINE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * A base64-shaped line is drawn from the base64 alphabet and could decode:
 * a valid base64 string has length 0, 2 or 3 modulo 4 (padding included),
 * never 1 modulo 4, so a five-character word such as 'after' is prose and a
 * three-character fragment such as 'abc' can still be body data.
 */
function isBase64BodyRunLine(line: string): boolean {
  const body = line.trimEnd();
  return BASE64_BODY_RUN_LINE.test(body) && body.length % 4 !== 1;
}
const PRIVATE_KEY_BEGIN_LINE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;
const PEM_HEADER_LINE = /^[A-Za-z][A-Za-z-]*: /;

function isBoundedPositiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function isSafeFileName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

/** True for a path that is absolute, has no `..` segment and no null byte. */
function isConfinablePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    isAbsolute(value) &&
    !value.split(/[\\/]+/).includes('..')
  );
}

function isFilesystemRoot(value: string): boolean {
  return value === parse(value).root;
}

function isMissingError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function defaultWaiter(ms: number, signal: AbortSignal): Promise<'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  });
}

function trimLineRange(bytes: Buffer, start: number, end: number): LineRange {
  return end > start && bytes[end - 1] === CARRIAGE_RETURN ? [start, end - 1] : [start, end];
}

/**
 * Replaces the leading run of base64-shaped lines, which is the tail of a
 * private-key body whose BEGIN line lies before the retained window, with a
 * fixed marker. The run takes every base64-shaped line regardless of width
 * and ends at the first line that is neither base64-shaped nor a PEM header
 * or blank line, so a window such as 'abc' / 'def' / 'after' redacts the
 * first two lines and keeps 'after'. PEM headers such as 'Proc-Type: ...' and
 * the blank line after them are kept and do not end the run.
 */
function redactLeadingPrivateKeyBody(lines: readonly string[]): string[] {
  const out = [...lines];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (isBase64BodyRunLine(line)) {
      out[index] = PRIVATE_KEY_BODY_PLACEHOLDER;
    } else if (line !== '' && !PEM_HEADER_LINE.test(line)) {
      break;
    }
  }
  return out;
}

/**
 * Replaces every line between a private-key BEGIN line and its END line with
 * the placeholder. An unclosed block redacts to the end of the window, which
 * errs toward hiding a key body over showing one.
 */
function redactPrivateKeyBlocks(lines: readonly string[]): string[] {
  let inBlock = false;
  return lines.map((line) => {
    if (inBlock) {
      if (line.includes('-----END')) {
        inBlock = false;
        return line;
      }
      return PRIVATE_KEY_BODY_PLACEHOLDER;
    }
    if (PRIVATE_KEY_BEGIN_LINE.test(line)) {
      inBlock = true;
    }
    return line;
  });
}

/**
 * Reads at most `maxBytes` from the end of a regular file. The descriptor is
 * opened with `O_NOFOLLOW` and `O_NONBLOCK` (so a FIFO cannot block), then
 * checked for type and for confinement: the realpath of its parent must be
 * `rootDir` or inside it, and a post-open `lstat` must name the same
 * (dev, ino). Node has no `openat` with a directory descriptor, so a symlink
 * swapped into an intermediate path segment between the realpath check and
 * the open is a residual race this check does not close.
 */
export async function readBoundedTailBytes(
  filePath: string,
  options: { readonly rootDir: string; readonly maxBytes: number },
): Promise<TailReadBytesResult> {
  if (
    !isConfinablePath(filePath) ||
    !isConfinablePath(options.rootDir) ||
    isFilesystemRoot(options.rootDir)
  ) {
    return { kind: 'unreadable' };
  }
  let handle: FileHandle;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    return { kind: isMissingError(error) ? 'not-found' : 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { kind: 'unreadable' };
    }
    const resolvedRoot = await fs.realpath(options.rootDir);
    const resolvedParent = await fs.realpath(dirname(filePath));
    if (isFilesystemRoot(resolvedRoot)) {
      return { kind: 'unreadable' };
    }
    const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
    if (resolvedParent !== resolvedRoot && !resolvedParent.startsWith(rootPrefix)) {
      return { kind: 'unreadable' };
    }
    const lstat = await fs.lstat(filePath);
    if (
      lstat.isSymbolicLink() ||
      !lstat.isFile() ||
      lstat.dev !== stat.dev ||
      lstat.ino !== stat.ino
    ) {
      return { kind: 'unreadable' };
    }
    const fileSize = stat.size;
    if (fileSize === 0) {
      return { kind: 'ok', bytes: Buffer.alloc(0), fileSize: 0, offset: 0 };
    }
    const offset = Math.max(0, fileSize - options.maxBytes);
    const length = fileSize - offset;
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return { kind: 'ok', bytes: bytes.subarray(0, filled), fileSize, offset };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    await handle.close();
  }
}

export class LaneStreamTailAdapter implements LaneStreamTailPort {
  private readonly rootDir: string;
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly readTimeoutMs: number;
  private readonly fileForRunId: (runId: string) => string;
  private readonly reader: TailByteReader;
  private readonly waiter: TailReadWaiter;

  constructor(options: LaneStreamTailAdapterOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new Error('LaneStreamTailAdapter requires options');
    }
    if (typeof options.rootDir !== 'string' || options.rootDir.trim().length === 0) {
      throw new Error('LaneStreamTailAdapter refuses an empty rootDir');
    }
    if (!isConfinablePath(options.rootDir)) {
      throw new Error('LaneStreamTailAdapter refuses a relative rootDir or one with a parent segment');
    }
    if (isFilesystemRoot(options.rootDir.replace(/[\\/]+$/, '') || sep)) {
      throw new Error('LaneStreamTailAdapter refuses the filesystem root as rootDir');
    }
    const maxBytes = options.maxBytes === undefined ? WATCH_BUFFER_LIMITS.maxBytes : options.maxBytes;
    if (!isBoundedPositiveInteger(maxBytes, WATCH_BUFFER_LIMITS.maxBytes)) {
      throw new Error('LaneStreamTailAdapter refuses maxBytes outside the watch buffer limits');
    }
    const maxLines = options.maxLines === undefined ? WATCH_BUFFER_LIMITS.maxLines : options.maxLines;
    if (!isBoundedPositiveInteger(maxLines, WATCH_BUFFER_LIMITS.maxLines)) {
      throw new Error('LaneStreamTailAdapter refuses maxLines outside the watch buffer limits');
    }
    const readTimeoutMs =
      options.readTimeoutMs === undefined ? DEFAULT_READ_TIMEOUT_MS : options.readTimeoutMs;
    if (!isBoundedPositiveInteger(readTimeoutMs, Number.MAX_SAFE_INTEGER)) {
      throw new Error('LaneStreamTailAdapter refuses a non-positive readTimeoutMs');
    }
    if (options.fileForRunId !== undefined && typeof options.fileForRunId !== 'function') {
      throw new Error('LaneStreamTailAdapter requires fileForRunId to be a function');
    }
    if (options.reader !== undefined && typeof options.reader !== 'function') {
      throw new Error('LaneStreamTailAdapter requires reader to be a function');
    }
    if (options.waiter !== undefined && typeof options.waiter !== 'function') {
      throw new Error('LaneStreamTailAdapter requires waiter to be a function');
    }
    this.rootDir = options.rootDir;
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
    this.readTimeoutMs = readTimeoutMs;
    this.fileForRunId = options.fileForRunId ?? ((runId) => `${runId}.log`);
    this.reader = options.reader ?? readBoundedTailBytes;
    this.waiter = options.waiter ?? defaultWaiter;
  }

  async tailLaneStream(request: LaneStreamTailRequest): Promise<LaneStreamTailResult> {
    const parsed = parseLaneStreamTailRequest(request, types.isProxy);
    if (!parsed.ok) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const targetPath = this.resolveTargetPath(parsed.request.runId);
    if (targetPath === null) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const read = await this.readWithinTimeout(targetPath);
    if (read.kind === 'not-found') {
      return { outcome: 'not-found' };
    }
    if (read.kind === 'timeout') {
      return { outcome: 'unavailable', reason: 'timeout' };
    }
    if (read.kind === 'transport-error') {
      return { outcome: 'unavailable', reason: 'transport-error' };
    }
    if (read.kind !== 'ok') {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }

    const { bytes, fileSize, offset } = read;
    const firstNewline = bytes.indexOf(LINE_FEED);
    const earliestCursor =
      offset === 0 ? 0 : firstNewline >= 0 ? offset + firstNewline + 1 : fileSize;
    const { cursor } = parsed.request;
    if (
      cursor !== undefined &&
      (cursor < earliestCursor ||
        cursor > fileSize ||
        (cursor > earliestCursor && cursor < fileSize && bytes[cursor - offset - 1] !== LINE_FEED))
    ) {
      return { outcome: 'cursor-expired', earliestCursor };
    }
    const window =
      cursor === undefined
        ? this.lastLineRanges(bytes, earliestCursor - offset)
        : this.nextLineRanges(bytes, cursor - offset);
    const rawLines = window.ranges.map(([start, end]) => bytes.subarray(start, end).toString('utf8'));
    const first = window.ranges[0];
    const truncated = first !== undefined && offset + first[0] > 0;
    const keyBodyRedacted = redactPrivateKeyBlocks(
      truncated ? redactLeadingPrivateKeyBody(rawLines) : rawLines,
    );
    const sanitized = sanitizeWatchLines(keyBodyRedacted, types.isProxy);
    if (!sanitized.ok) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const nextCursor = cursor === undefined ? fileSize : offset + window.consumed;
    return { outcome: 'ok', lines: sanitized.lines, nextCursor, eof: nextCursor === fileSize };
  }

  private resolveTargetPath(runId: string): string | null {
    let fileName: unknown;
    try {
      fileName = this.fileForRunId(runId);
    } catch {
      return null;
    }
    return isSafeFileName(fileName) ? join(this.rootDir, fileName) : null;
  }

  private async readWithinTimeout(targetPath: string): Promise<TailReadBytesResult> {
    const controller = new AbortController();
    try {
      return await Promise.race([
        this.readSettled(targetPath),
        this.waiter(this.readTimeoutMs, controller.signal).then(
          (): TailReadBytesResult => ({ kind: 'timeout' }),
        ),
      ]);
    } catch {
      return { kind: 'transport-error' };
    } finally {
      controller.abort();
    }
  }

  private readSettled(targetPath: string): Promise<TailReadBytesResult> {
    return Promise.resolve()
      .then(() => this.reader(targetPath, { rootDir: this.rootDir, maxBytes: this.maxBytes }))
      .catch((): TailReadBytesResult => ({ kind: 'transport-error' }));
  }

  /**
   * The first `maxLines` lines at or after `start`, scanning forward. A
   * trailing fragment without a line feed is a line, and `consumed` is the
   * end of the last returned line.
   */
  private nextLineRanges(bytes: Buffer, start: number): LineWindow {
    const ranges: LineRange[] = [];
    let consumed = start;
    let position = start;
    while (position < bytes.length && ranges.length < this.maxLines) {
      const newline = bytes.indexOf(LINE_FEED, position);
      const lineEnd = newline < 0 ? bytes.length : newline;
      ranges.push(trimLineRange(bytes, position, lineEnd));
      consumed = newline < 0 ? bytes.length : newline + 1;
      position = consumed;
    }
    return { ranges, consumed };
  }

  /**
   * The last `maxLines` lines at or after `start`, scanning backward from the
   * end so lines before the retained window are never decoded. A single
   * trailing line feed terminates the final line rather than starting one.
   */
  private lastLineRanges(bytes: Buffer, start: number): LineWindow {
    if (start >= bytes.length) {
      return { ranges: [], consumed: start };
    }
    let end = bytes[bytes.length - 1] === LINE_FEED ? bytes.length - 1 : bytes.length;
    const ranges: LineRange[] = [];
    for (;;) {
      const newline = end > start ? bytes.lastIndexOf(LINE_FEED, end - 1) : -1;
      const lineStart = newline >= start ? newline + 1 : start;
      ranges.push(trimLineRange(bytes, lineStart, end));
      if (newline < start || ranges.length >= this.maxLines) {
        break;
      }
      end = newline;
    }
    return { ranges: ranges.reverse(), consumed: bytes.length };
  }
}
