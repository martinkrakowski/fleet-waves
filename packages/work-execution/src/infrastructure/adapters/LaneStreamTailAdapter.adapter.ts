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
  | {
      readonly kind: 'ok';
      readonly bytes: Buffer;
      readonly fileSize: number;
      readonly offset: number;
      /** Up to `lookbackBytes` + 1 bytes immediately before `offset`; state only, never returned. */
      readonly before?: Buffer;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'transport-error' }
  | { readonly kind: 'timeout' };

export type TailByteReader = (
  filePath: string,
  options: { readonly rootDir: string; readonly maxBytes: number; readonly lookbackBytes?: number },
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
/**
 * How far before a window start the adapter looks for the last key-block
 * marker. Block state at the window start is decided from this many bytes
 * before it; a marker further back is not considered, so such a block is
 * treated as closed. The bound is far larger than any key block.
 */
export const LOOKBACK_BYTES = 256 * 1024;
const KEY_ANCHOR = 'PRIVATE KEY';
const MARKER_REACH = 64;

type BlockMarker = 'begin' | 'end' | null;

function isMarkerChar(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) || code === 0x20;
}

/** The marker word ending an occurrence of the anchor at `anchor`, or null. Cost: O(MARKER_REACH). */
function markerBefore(line: string, anchor: number): BlockMarker {
  let from = anchor;
  while (from > 0 && anchor - from < MARKER_REACH && isMarkerChar(line.charCodeAt(from - 1))) {
    from -= 1;
  }
  const run = line.slice(from, anchor);
  const begin = run.lastIndexOf('BEGIN ');
  const end = run.lastIndexOf('END ');
  if (begin < 0 && end < 0) {
    return null;
  }
  return begin > end ? 'begin' : 'end';
}

interface LineMarkers {
  readonly first: BlockMarker;
  readonly last: BlockMarker;
}

const NO_MARKERS: LineMarkers = { first: null, last: null };
const CANONICAL_BEGIN = '-----BEGIN PRIVATE KEY-----';
const CANONICAL_END = '-----END PRIVATE KEY-----';

/**
 * The first and last key-block marker on a line. Linear in the line length:
 * each literal anchor occurrence costs a bounded look-back.
 */
function lineMarkers(line: string): LineMarkers {
  let first: BlockMarker = null;
  let last: BlockMarker = null;
  let anchor = line.indexOf(KEY_ANCHOR);
  while (anchor >= 0) {
    const marker = markerBefore(line, anchor);
    first = first ?? marker;
    last = marker ?? last;
    anchor = line.indexOf(KEY_ANCHOR, anchor + 1);
  }
  return first === null ? NO_MARKERS : { first, last };
}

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

/** True when the last block marker in `text` is a BEGIN marker (the block is still open). */
function endsInsideKeyBlock(text: string): boolean {
  let inside = false;
  let position = 0;
  while (position <= text.length) {
    const newline = text.indexOf('\n', position);
    const lineEnd = newline < 0 ? text.length : newline;
    const { last } = lineMarkers(text.slice(position, lineEnd));
    inside = last === null ? inside : last === 'begin';
    position = lineEnd + 1;
  }
  return inside;
}

/**
 * Decides from a bounded lookback whether the window starts inside a key
 * block. The lookback text is only inspected, never returned. The first line
 * of the lookback is dropped unless it is known to start at a line boundary.
 * Only the LOOKBACK_BYTES before the window start are considered: a marker
 * further back is not seen, so a block that began there counts as closed.
 */
function windowStartsInsideKeyBlock(
  before: Buffer,
  bytes: Buffer,
  offset: number,
  windowStart: number,
): boolean {
  if (offset + windowStart === 0) {
    return false;
  }
  const combined = Buffer.concat([before, bytes.subarray(0, windowStart)]);
  const from = Math.max(0, combined.length - LOOKBACK_BYTES);
  const absoluteFrom = offset - before.length + from;
  let text = combined.subarray(from).toString('utf8');
  const wholeFirstLine = absoluteFrom === 0 || (from > 0 && combined[from - 1] === LINE_FEED);
  if (!wholeFirstLine) {
    const cut = text.indexOf('\n');
    text = cut < 0 ? '' : text.slice(cut + 1);
  }
  return endsInsideKeyBlock(text);
}

/**
 * One pass with explicit block state. A line that carries a block marker is
 * replaced by a canonical marker line (BEGIN or END by its last marker) with
 * no other content, and the state follows that last marker. Inside a block
 * every other line is replaced by the body placeholder. An END as the first
 * marker met outside a block means its BEGIN lies before the window and the
 * lookback, so every earlier line of the window is replaced. A block still
 * open at the end runs to the window end.
 */
function redactPrivateKeyBlocks(lines: readonly string[], startsInside: boolean): string[] {
  const out = [...lines];
  let inside = startsInside;
  for (let index = 0; index < lines.length; index += 1) {
    const { first, last } = lineMarkers(lines[index] ?? '');
    if (last === null) {
      out[index] = inside ? PRIVATE_KEY_BODY_PLACEHOLDER : (lines[index] ?? '');
      continue;
    }
    if (first === 'end' && !inside) {
      out.fill(PRIVATE_KEY_BODY_PLACEHOLDER, 0, index);
    }
    out[index] = last === 'begin' ? CANONICAL_BEGIN : CANONICAL_END;
    inside = last === 'begin';
  }
  return out;
}

async function isConfinedPath(filePath: string, rootDir: string): Promise<boolean | 'missing'> {
  try {
    const resolvedRoot = await fs.realpath(rootDir);
    const resolvedParent = await fs.realpath(dirname(filePath));
    if (isFilesystemRoot(resolvedRoot)) {
      return false;
    }
    const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
    return resolvedParent === resolvedRoot || resolvedParent.startsWith(rootPrefix);
  } catch (error) {
    return isMissingError(error) ? 'missing' : false;
  }
}

async function readFully(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, position + filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
}

/**
 * Reads at most `maxBytes` from the end of a regular file, plus a bounded
 * lookback before that window. Confinement is checked first: the realpath of
 * the parent must be `rootDir` or inside it. The descriptor is then opened
 * with `O_NOFOLLOW` and `O_NONBLOCK` (so a FIFO cannot block), checked for
 * type, and its (dev, ino) must equal that of a fresh `lstat` of the path.
 * Confinement is resolved first; then the final path component is opened
 * without following a link and the opened file's identity is compared.
 */
export async function readBoundedTailBytes(
  filePath: string,
  options: { readonly rootDir: string; readonly maxBytes: number; readonly lookbackBytes?: number },
): Promise<TailReadBytesResult> {
  if (
    !isConfinablePath(filePath) ||
    !isConfinablePath(options.rootDir) ||
    isFilesystemRoot(options.rootDir)
  ) {
    return { kind: 'unreadable' };
  }
  const confined = await isConfinedPath(filePath, options.rootDir);
  if (confined !== true) {
    return { kind: confined === 'missing' ? 'not-found' : 'unreadable' };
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
    const lstat = await fs.lstat(filePath);
    if (
      !stat.isFile() ||
      lstat.isSymbolicLink() ||
      !lstat.isFile() ||
      lstat.dev !== stat.dev ||
      lstat.ino !== stat.ino
    ) {
      return { kind: 'unreadable' };
    }
    const fileSize = stat.size;
    const offset = Math.max(0, fileSize - options.maxBytes);
    const bytes = await readFully(handle, offset, fileSize - offset);
    const lookback = Math.min(offset, (options.lookbackBytes ?? 0) + 1);
    const before = lookback > 0 ? await readFully(handle, offset - lookback, lookback) : Buffer.alloc(0);
    return { kind: 'ok', bytes, fileSize, offset, before };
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

  /**
   * The cursor is a byte offset into an append-only stream file. A cursor
   * beyond the file's size, before the retained window, or not on a line
   * boundary is `cursor-expired`; replacing the file's content is outside
   * the contract.
   */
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
    const before = read.before ?? Buffer.alloc(0);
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
    const startsInside =
      first !== undefined && windowStartsInsideKeyBlock(before, bytes, offset, first[0]);
    const keyBodyRedacted = redactPrivateKeyBlocks(rawLines, startsInside);
    const sanitized = sanitizeWatchLines(keyBodyRedacted, types.isProxy);
    if (!sanitized.ok) {
      return { outcome: 'unavailable', reason: 'unreadable' };
    }
    const nextCursor = offset + window.consumed;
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
      .then(() => this.reader(targetPath, {
          rootDir: this.rootDir,
          maxBytes: this.maxBytes,
          lookbackBytes: LOOKBACK_BYTES,
        }))
      .catch((): TailReadBytesResult => ({ kind: 'transport-error' }));
  }

  /**
   * The first `maxLines` complete lines at or after `start`, scanning
   * forward. A trailing fragment without a line feed is never returned, and
   * `consumed` is the end of the last returned line including its line feed.
   */
  private nextLineRanges(bytes: Buffer, start: number): LineWindow {
    const ranges: LineRange[] = [];
    let consumed = start;
    while (ranges.length < this.maxLines) {
      const newline = bytes.indexOf(LINE_FEED, consumed);
      if (newline < 0) {
        break;
      }
      ranges.push(trimLineRange(bytes, consumed, newline));
      consumed = newline + 1;
    }
    return { ranges, consumed };
  }

  /**
   * The last `maxLines` complete lines at or after `start`, scanning backward
   * so lines before the retained window are never decoded. A fragment after
   * the last line feed is not a line and is left for a later read.
   */
  private lastLineRanges(bytes: Buffer, start: number): LineWindow {
    const lastFeed = bytes.lastIndexOf(LINE_FEED);
    if (lastFeed < start) {
      return { ranges: [], consumed: start };
    }
    let end = lastFeed;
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
    return { ranges: ranges.reverse(), consumed: lastFeed + 1 };
  }
}
