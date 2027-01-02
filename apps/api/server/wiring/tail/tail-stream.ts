// One open tail connection: a bounded queue with gap markers, keep-alive,
// backpressure, process-wide and per-token open-stream caps and cursor parsing.
// Hostile input is decoded once at this boundary; items are read only through
// `parseLaneSessionEvent` (which snapshots plain data), and the cursor only as
// a string. Every refusal is a fixed control line, never an echoed value.
import { types } from 'node:util';
import {
  LANE_SESSION_SOURCE_KINDS,
  formatLaneSessionCursor,
  parseLaneSessionCursor,
  parseLaneSessionEvent,
  type LaneSessionSourceKind,
} from '@fleet/work-execution';

export interface TailStreamSink {
  /** false means backpressure: stop writing until drain(). */
  write(chunk: string): boolean;
  end(): void;
}

export type TailStreamReadResult =
  | { readonly outcome: 'events'; readonly events: unknown }
  | { readonly outcome: 'ended' }
  | { readonly outcome: 'unavailable' };

export interface TailStreamOptions {
  readonly read: (after: string | null) => Promise<TailStreamReadResult> | TailStreamReadResult;
  readonly after: string | null;
  readonly allowedSources: readonly LaneSessionSourceKind[];
  readonly sink: TailStreamSink;
  /** Counted against the per-token cap; without a valid id only the process count moves. */
  readonly ownerTokenId?: string;
  readonly isLive?: () => boolean;
  readonly pollMs?: number;
  readonly keepAliveMs?: number;
  /** May lower TAIL_STREAM_MAX_QUEUE, never raise it. */
  readonly maxQueue?: number;
  /** May lower TAIL_STREAM_MAX_QUEUE_BYTES, never raise it. */
  readonly maxQueueBytes?: number;
}

export const TAIL_STREAM_POLL_MS = 250;
export const TAIL_STREAM_KEEP_ALIVE_MS = 15_000;
export const TAIL_STREAM_MAX_EVENTS_PER_READ = 256;
export const TAIL_STREAM_MAX_QUEUE = 256;
export const TAIL_STREAM_MAX_QUEUE_BYTES = 256 * 1024;
export const TAIL_STREAM_MAX_OPEN = 64;
export const TAIL_STREAM_MAX_OPEN_PER_TOKEN = 8;
const MAX_OWNER_TOKEN_ID_LENGTH = 256;
export const KEEP_ALIVE_LINE = '\n';

export const TAIL_STREAM_REASONS = Object.freeze({
  invalidAfter: 'invalid-after',
  invalidEvents: 'invalid-events',
  invalidItem: 'invalid-item',
  sourceNotAllowed: 'source-not-allowed',
  queueOverflow: 'queue-overflow',
  readerFailed: 'reader-failed',
  unavailable: 'unavailable',
  ended: 'ended',
} as const);
export type TailStreamReason = (typeof TAIL_STREAM_REASONS)[keyof typeof TAIL_STREAM_REASONS];
export type TailStreamControl = 'gap' | 'ended' | 'unavailable';

export type ParseTailAfterResult =
  | { readonly ok: true; readonly cursor: string | null }
  | { readonly ok: false; readonly reason: 'invalid-after' };

let openStreams = 0;
let maxOpen = TAIL_STREAM_MAX_OPEN;
let maxOpenPerToken = TAIL_STREAM_MAX_OPEN_PER_TOKEN;
/** Holds only tokens with at least one open stream. */
const openStreamsByToken = new Map<string, number>();

/** Open streams in this process; tests use it to prove a closed connection stops. */
export function openTailStreamCount(): number {
  return openStreams;
}

/** The route refuses a new stream once openTailStreamCount() reaches this. */
export function tailStreamMaxOpen(): number {
  return maxOpen;
}

/** Test-only cap override; tests restore TAIL_STREAM_MAX_OPEN in finally. */
export function setTailStreamMaxOpenForTests(max: number): void {
  if (Number.isSafeInteger(max) && max >= 0) {
    maxOpen = max;
  }
}

/** A primitive string of 1 to 256 characters. Cost: O(1), runs no caller code. */
function isValidOwnerTokenId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_OWNER_TOKEN_ID_LENGTH;
}

export function openTailStreamCountForToken(tokenId: unknown): number {
  return isValidOwnerTokenId(tokenId) ? openStreamsByToken.get(tokenId) ?? 0 : 0;
}

export function tailStreamMaxOpenPerToken(): number {
  return maxOpenPerToken;
}

/** Test-only cap override; tests restore TAIL_STREAM_MAX_OPEN_PER_TOKEN in finally. */
export function setTailStreamMaxOpenPerTokenForTests(max: number): void {
  if (Number.isSafeInteger(max) && max >= 0) {
    maxOpenPerToken = max;
  }
}

/** True when both the process cap and this token's cap leave room for one more stream. */
export function hasTailStreamRoom(tokenId: unknown): boolean {
  return openStreams < maxOpen && isValidOwnerTokenId(tokenId)
    && openTailStreamCountForToken(tokenId) < maxOpenPerToken;
}

function countTokenStream(tokenId: string | null, change: 1 | -1): void {
  if (tokenId === null) {
    return;
  }
  const count = openTailStreamCountForToken(tokenId) + change;
  if (count > 0) {
    openStreamsByToken.set(tokenId, count);
  } else {
    openStreamsByToken.delete(tokenId);
  }
}

function controlLine(control: TailStreamControl, reason: TailStreamReason): string {
  return `${JSON.stringify({ control, reason })}\n`;
}

const OVERFLOW_GAP_LINE = controlLine('gap', TAIL_STREAM_REASONS.queueOverflow);
const OVERFLOW_GAP_BYTES = Buffer.byteLength(OVERFLOW_GAP_LINE, 'utf8');

/** Reads one own data property without invoking getters or Proxy traps. Cost: O(1). */
function readDataProperty(
  object: unknown,
  key: string | number,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (object === null || typeof object !== 'object' || types.isProxy(object) || Array.isArray(object)) {
    return { ok: false };
  }
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor === undefined || !('value' in descriptor)
    || descriptor.get !== undefined || descriptor.set !== undefined) {
    return { ok: false };
  }
  return { ok: true, value: descriptor.value };
}

/** Copies the allowed source kinds without running caller code. Cost: O(1), at most 2 entries. */
function snapshotAllowedSources(raw: unknown): readonly LaneSessionSourceKind[] {
  if (raw === null || typeof raw !== 'object' || types.isProxy(raw) || !Array.isArray(raw)
    || raw.length > LANE_SESSION_SOURCE_KINDS.length) {
    return Object.freeze([]);
  }
  const allowed: LaneSessionSourceKind[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, i);
    if (descriptor === undefined || !('value' in descriptor)
      || descriptor.get !== undefined || descriptor.set !== undefined
      || !(LANE_SESSION_SOURCE_KINDS as readonly unknown[]).includes(descriptor.value)) {
      return Object.freeze([]);
    }
    allowed.push(descriptor.value as LaneSessionSourceKind);
  }
  return Object.freeze(allowed);
}

/**
 * Parses the `after` cursor for tail sources; `null` means start of tail.
 * Cost: O(1) bounded by `MAX_LANE_SESSION_CURSOR_LENGTH` (64 characters) and
 * the 2-element allowed source tuple; any other non-string is refused before
 * any other work.
 */
export function parseTailAfter(
  raw: unknown,
  allowedSources: readonly LaneSessionSourceKind[],
): ParseTailAfterResult {
  if (raw === null) {
    return { ok: true, cursor: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'invalid-after' };
  }
  const parsed = parseLaneSessionCursor(raw);
  if (!parsed.ok) {
    return { ok: false, reason: 'invalid-after' };
  }
  if (!snapshotAllowedSources(allowedSources).includes(parsed.kind)) {
    return { ok: false, reason: 'invalid-after' };
  }
  return { ok: true, cursor: `${parsed.kind}:${parsed.seq}` };
}

/**
 * Validates one read's event list as a whole before any item is read. Cost:
 * O(1) gates (Proxy, array-ness, length <= 256), then O(n) own-descriptor reads
 * for `n <= 256`; holes, accessors, Proxies, array-likes and oversized lists
 * are refused without running caller code.
 */
function readEventList(
  raw: unknown,
): { readonly ok: true; readonly values: readonly unknown[] } | { readonly ok: false; readonly reason: 'invalid-events' } {
  if (raw === null || typeof raw !== 'object' || types.isProxy(raw) || !Array.isArray(raw)
    || raw.length > TAIL_STREAM_MAX_EVENTS_PER_READ) {
    return { ok: false, reason: 'invalid-events' };
  }
  const values: unknown[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, i);
    if (descriptor === undefined || !('value' in descriptor)
      || descriptor.get !== undefined || descriptor.set !== undefined) {
      return { ok: false, reason: 'invalid-events' };
    }
    values.push(descriptor.value);
  }
  return { ok: true, values };
}

interface QueuedLine {
  readonly line: string;
  readonly bytes: number;
  readonly isGap?: boolean;
}

export class TailStream {
  private readonly read: (after: string | null) => Promise<TailStreamReadResult> | TailStreamReadResult;
  private readonly after: unknown;
  private readonly allowedSources: readonly LaneSessionSourceKind[];
  private readonly sink: TailStreamSink;
  private readonly isLive: () => boolean;
  private readonly ownerTokenId: string | null;
  private readonly pollMs: number;
  private readonly keepAliveMs: number;
  private readonly maxQueue: number;
  private readonly maxQueueBytes: number;
  private readonly queue: QueuedLine[] = [];
  private queueBytes = 0;
  private gapQueued = false;
  private cursor: string | null = null;
  private blocked = false;
  private reading = false;
  private terminating = false;
  private pendingTerminal: string | null = null;
  private state: 'new' | 'open' | 'closed' = 'new';
  private pollTimer: NodeJS.Timeout | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;

  constructor(options: TailStreamOptions) {
    this.read = options.read;
    this.after = options.after;
    this.allowedSources = snapshotAllowedSources(options.allowedSources);
    this.sink = options.sink;
    this.isLive = options.isLive ?? (() => true);
    this.ownerTokenId = isValidOwnerTokenId(options.ownerTokenId) ? options.ownerTokenId : null;
    this.pollMs = options.pollMs ?? TAIL_STREAM_POLL_MS;
    this.keepAliveMs = options.keepAliveMs ?? TAIL_STREAM_KEEP_ALIVE_MS;
    this.maxQueue = Math.min(options.maxQueue ?? TAIL_STREAM_MAX_QUEUE, TAIL_STREAM_MAX_QUEUE);
    this.maxQueueBytes = Math.min(options.maxQueueBytes ?? TAIL_STREAM_MAX_QUEUE_BYTES, TAIL_STREAM_MAX_QUEUE_BYTES);
  }

  get queuedLines(): number {
    return this.queue.length;
  }

  get queuedBytes(): number {
    return this.queueBytes;
  }

  get isOpen(): boolean {
    return this.state === 'open';
  }

  /** Opens the stream and starts the first read synchronously. */
  start(): void {
    if (this.state !== 'new') {
      return;
    }
    const after = parseTailAfter(this.after, this.allowedSources);
    this.cursor = after.ok ? after.cursor : null;
    this.state = 'open';
    openStreams += 1;
    countTokenStream(this.ownerTokenId, 1);
    this.pollTimer = setInterval(() => { void this.step(); }, this.pollMs);
    this.keepAliveTimer = setInterval(() => this.keepAlive(), this.keepAliveMs);
    if (!after.ok) {
      this.enqueue(controlLine('gap', TAIL_STREAM_REASONS.invalidAfter));
    }
    void this.step();
  }

  /** The sink can take writes again. */
  drain(): void {
    if (this.state !== 'open') {
      return;
    }
    this.blocked = false;
    this.flush();
  }

  /** Stops both timers and drops the queue. Idempotent; does not end the sink. */
  close(): void {
    if (this.state === 'open') {
      openStreams -= 1;
      countTokenStream(this.ownerTokenId, -1);
    }
    this.state = 'closed';
    this.stopTimers();
    this.queue.length = 0;
    this.queueBytes = 0;
    this.gapQueued = false;
    this.pendingTerminal = null;
    this.terminating = false;
  }

  private closeAndEndSink(): void {
    this.close();
    try {
      this.sink.end();
    } catch {
      // The stream is closed even when the sink cannot be ended.
    }
  }

  private stopTimers(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private async step(): Promise<void> {
    if (this.state !== 'open' || this.terminating) {
      return;
    }
    let live: boolean;
    try {
      live = this.isLive();
    } catch {
      this.closeAndEndSink();
      return;
    }
    if (!live) {
      this.closeAndEndSink();
      return;
    }
    if (this.reading) {
      return;
    }
    this.reading = true;
    let result: unknown;
    try {
      result = await this.read(this.cursor);
    } catch {
      if (this.state === 'open') {
        this.terminate('unavailable', TAIL_STREAM_REASONS.readerFailed);
      }
      return;
    } finally {
      this.reading = false;
    }
    if (this.state !== 'open') {
      return;
    }
    this.applyResult(result);
  }

  private applyResult(result: unknown): void {
    if (this.state !== 'open') {
      return;
    }
    try {
      const outcome = readDataProperty(result, 'outcome');
      if (!outcome.ok || typeof outcome.value !== 'string') {
        this.terminate('unavailable', TAIL_STREAM_REASONS.readerFailed);
        return;
      }
      if (outcome.value === 'ended') {
        this.terminate('ended', TAIL_STREAM_REASONS.ended);
        return;
      }
      if (outcome.value === 'unavailable') {
        this.terminate('unavailable', TAIL_STREAM_REASONS.unavailable);
        return;
      }
      if (outcome.value !== 'events') {
        this.terminate('unavailable', TAIL_STREAM_REASONS.readerFailed);
        return;
      }
      const list = readDataProperty(result, 'events');
      const events = list.ok ? readEventList(list.value) : { ok: false as const, reason: 'invalid-events' as const };
      if (!events.ok) {
        this.enqueue(controlLine('gap', TAIL_STREAM_REASONS.invalidEvents));
        return;
      }
      let lastCursor: string | null = null;
      for (const item of events.values) {
        const parsed = parseLaneSessionEvent(item, types.isProxy);
        if (!parsed.ok) {
          this.enqueue(controlLine('gap', TAIL_STREAM_REASONS.invalidItem));
          continue;
        }
        const event = parsed.event;
        if (!this.allowedSources.includes(event.source.kind)) {
          this.enqueue(controlLine('gap', TAIL_STREAM_REASONS.sourceNotAllowed));
          continue;
        }
        const cursor = formatLaneSessionCursor(event.source, event.seq, types.isProxy);
        if (cursor.ok) {
          lastCursor = cursor.cursor;
        }
        this.enqueue(`${JSON.stringify(event)}\n`);
      }
      if (this.state === 'open' && lastCursor !== null) {
        this.cursor = lastCursor;
      }
    } catch {
      if (this.state === 'open') {
        this.terminate('unavailable', TAIL_STREAM_REASONS.readerFailed);
      }
    }
  }

  /**
   * Queues one line in the single bounded queue, dropping oldest on overflow.
   * Cost: O(maxQueue) shift steps with stored byte lengths (no re-serialisation),
   * bounded by 256 lines and 256 KiB; `flush` is bounded by the same queue.
   */
  private enqueue(line: string): void {
    if (this.state !== 'open') {
      return;
    }
    const bytes = Buffer.byteLength(line, 'utf8');
    const fits = (extraLines: number, extraBytes: number): boolean =>
      this.queue.length + extraLines <= this.maxQueue && this.queueBytes + extraBytes <= this.maxQueueBytes;
    if (fits(1, bytes)) {
      this.appendQueue(line, bytes);
      this.flush();
      return;
    }
    // At most one gap marker is queued at a time, at the front of the queue.
    let needsGap = !this.gapQueued;
    const fitsNeeded = (): boolean =>
      fits(needsGap ? 2 : 1, bytes + (needsGap ? OVERFLOW_GAP_BYTES : 0));
    while (this.queue.length > 0 && !fitsNeeded()) {
      this.shiftQueue();
      if (!this.gapQueued) {
        needsGap = true;
      }
    }
    if (!fitsNeeded()) {
      // Even an empty queue cannot hold this line; signal its loss.
      if (needsGap) {
        this.prependQueue(OVERFLOW_GAP_LINE, OVERFLOW_GAP_BYTES);
      }
      this.flush();
      return;
    }
    if (needsGap) {
      this.prependQueue(OVERFLOW_GAP_LINE, OVERFLOW_GAP_BYTES);
    }
    this.appendQueue(line, bytes);
    this.flush();
  }

  private appendQueue(line: string, bytes: number): void {
    this.queue.push({ line, bytes });
    this.queueBytes += bytes;
  }

  private prependQueue(line: string, bytes: number): void {
    this.queue.unshift({ line, bytes, isGap: true });
    this.queueBytes += bytes;
    this.gapQueued = true;
  }

  private shiftQueue(): void {
    const oldest = this.queue.shift();
    if (oldest !== undefined) {
      this.queueBytes -= oldest.bytes;
      if (oldest.isGap === true) {
        this.gapQueued = false;
      }
    }
  }

  private flush(): void {
    while (this.state === 'open' && !this.blocked) {
      const next = this.queue.shift();
      if (next !== undefined) {
        this.queueBytes -= next.bytes;
        if (next.isGap === true) {
          this.gapQueued = false;
        }
        const written = this.writeToSink(next.line);
        if (written.failed) {
          return;
        }
        if (!written.accepted) {
          this.blocked = true;
        }
        continue;
      }
      if (this.pendingTerminal === null) {
        return;
      }
      const terminal = this.pendingTerminal;
      this.pendingTerminal = null;
      const written = this.writeToSink(terminal);
      if (written.failed) {
        return;
      }
      this.closeAndEndSink();
      return;
    }
  }

  private writeToSink(
    line: string,
  ): { readonly accepted: boolean; readonly failed: boolean } {
    try {
      return { accepted: this.sink.write(line), failed: false };
    } catch {
      this.closeAndEndSink();
      return { accepted: false, failed: true };
    }
  }

  private terminate(control: 'ended' | 'unavailable', reason: TailStreamReason): void {
    if (this.state !== 'open' || this.terminating) {
      return;
    }
    this.terminating = true;
    this.stopTimers();
    this.pendingTerminal = controlLine(control, reason);
    this.flush();
  }

  private keepAlive(): void {
    if (this.state !== 'open' || this.blocked || this.terminating) {
      return;
    }
    const written = this.writeToSink(KEEP_ALIVE_LINE);
    if (written.failed) {
      return;
    }
    if (!written.accepted) {
      this.blocked = true;
    }
  }
}
