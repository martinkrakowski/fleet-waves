/**
 * Process and file lifecycle helpers of `fleet-v2 setup --ui`: child processes,
 * the private token directory, the bounded pipe line reader, the stop signal and
 * the two-step stop of the children.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { MAX_BOUNDARY_BYTES, MAX_SOCKET_PATH_BYTES, SETUP_MESSAGES } from './setup-input.js';

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

export type SetupChildName = 'api' | 'web';

export interface SetupChildSpec {
  readonly name: SetupChildName;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdio: readonly ('ignore' | 'inherit' | 'pipe')[];
}

export interface SetupChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: string;
}

/** The part of a spawned child the runner uses; tests inject a fake child here. */
export interface SetupChild {
  readonly pid?: number | undefined;
  readonly exited: Promise<SetupChildExit>;
  readonly report?: NodeJS.ReadableStream | undefined;
  kill(signal: 'SIGTERM' | 'SIGKILL'): void;
  /** Drop the pipe and the process handle, so neither keeps this process alive. */
  release?(): void;
}

export type SetupSpawn = (spec: SetupChildSpec) => SetupChild;

export function defaultSpawn(spec: SetupChildSpec): SetupChild {
  const child = nodeSpawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: { ...spec.env },
    stdio: [...spec.stdio],
  });
  const exited = new Promise<SetupChildExit>((resolve) => {
    let settled = false;
    const finish = (value: SetupChildExit): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.once('error', (error) => finish({ code: null, signal: null, error: error.message }));
    child.once('exit', (code, signal) => finish({ code, signal }));
  });
  const rawReport = child.stdio[3];
  const report =
    rawReport !== null && rawReport !== undefined && typeof rawReport !== 'number'
      ? (rawReport as NodeJS.ReadableStream)
      : undefined;
  return {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    exited,
    ...(report === undefined ? {} : { report }),
    kill(signal) {
      try {
        child.kill(signal);
      } catch {
        // The child is already gone.
      }
    },
    release() {
      // A process started by the child can still hold the other end of the pipe.
      (report as { destroy?: () => void } | undefined)?.destroy?.();
      child.unref();
    },
  };
}

function safeKill(child: SetupChild, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    child.kill(signal);
  } catch {
    // The child is already gone.
  }
}

// ---------------------------------------------------------------------------
// Token directory
// ---------------------------------------------------------------------------

function defaultMakeTempDirectory(): string {
  return mkdtempSync(join('/tmp', 'fleet-setup-'));
}

export function removeDirectory(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Clean-up is best effort and idempotent.
  }
}

export interface PreparedDirectory {
  readonly dir: string;
  readonly tokenPath: string;
  readonly socketPath: string;
  readonly token: string;
}

type PreparedResult =
  | { readonly ok: true; readonly prepared: PreparedDirectory }
  | { readonly ok: false; readonly message: string };

/**
 * Make the private directory and write the one-run token into it. Every refusal
 * after the directory exists removes it again.
 */
export function createTokenDirectory(makeTemp: () => string = defaultMakeTempDirectory): PreparedResult {
  let dir: string;
  try {
    dir = makeTemp();
  } catch {
    return { ok: false, message: SETUP_MESSAGES.tempDirectoryFailed };
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    removeDirectory(dir);
    return { ok: false, message: SETUP_MESSAGES.tempDirectoryFailed };
  }
  const socketPath = join(dir, 'api.sock');
  if (Buffer.byteLength(socketPath, 'utf8') >= MAX_SOCKET_PATH_BYTES) {
    removeDirectory(dir);
    return { ok: false, message: SETUP_MESSAGES.socketPathTooLong };
  }
  const tokenPath = join(dir, 'token');
  const token = randomBytes(32).toString('base64url');
  try {
    writeFileSync(tokenPath, token, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    chmodSync(tokenPath, 0o600);
  } catch {
    removeDirectory(dir);
    return { ok: false, message: SETUP_MESSAGES.tokenWriteFailed };
  }
  return { ok: true, prepared: { dir, tokenPath, socketPath, token } };
}

// ---------------------------------------------------------------------------
// Pipe reader, stop signal and child stop
// ---------------------------------------------------------------------------

export type LineEvent =
  | { readonly kind: 'line'; readonly text: string }
  | { readonly kind: 'too-long' }
  | { readonly kind: 'closed' };

export interface LineReader {
  next(): Promise<LineEvent>;
  dispose(): void;
}

class BoundedLineBuffer {
  private pending = Buffer.alloc(0);
  private failed = false;

  append(chunk: Buffer | Uint8Array | string): readonly LineEvent[] {
    if (this.failed) {
      return [];
    }
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    this.pending = Buffer.concat([this.pending, bytes]);
    const events: LineEvent[] = [];
    for (;;) {
      const newline = this.pending.indexOf(0x0a);
      if (newline === -1) {
        break;
      }
      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      if (line.length > MAX_BOUNDARY_BYTES) {
        this.failed = true;
        events.push({ kind: 'too-long' });
        return events;
      }
      const end = line.length > 0 && line[line.length - 1] === 0x0d ? line.length - 1 : line.length;
      events.push({ kind: 'line', text: line.toString('utf8', 0, end) });
    }
    if (this.pending.length > MAX_BOUNDARY_BYTES) {
      this.failed = true;
      events.push({ kind: 'too-long' });
    }
    return events;
  }
}

class LineEventQueue {
  private readonly events: LineEvent[] = [];
  private readonly waiters: ((event: LineEvent) => void)[] = [];
  private ended: boolean;

  constructor(ended: boolean) {
    this.ended = ended;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  push(event: LineEvent): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    this.events.push(event);
  }

  close(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.push({ kind: 'closed' });
  }

  next(): Promise<LineEvent> {
    const queued = this.events.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    if (this.ended) {
      return Promise.resolve({ kind: 'closed' });
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  dispose(): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter({ kind: 'closed' });
    }
  }
}

class SetupLineReader implements LineReader {
  private readonly stream: NodeJS.ReadableStream | undefined;
  private readonly buffer = new BoundedLineBuffer();
  private readonly queue: LineEventQueue;

  constructor(stream: NodeJS.ReadableStream | undefined) {
    this.stream = stream;
    const ended = stream === undefined || (stream as { readonly readableEnded?: boolean }).readableEnded === true;
    this.queue = new LineEventQueue(ended);
    if (stream !== undefined && !ended) {
      stream.on('data', this.onData);
      stream.on('end', this.onEnd);
      stream.on('close', this.onEnd);
      stream.on('error', this.onError);
    }
  }

  private readonly onData = (chunk: Buffer | Uint8Array | string): void => {
    if (this.queue.isEnded) {
      return;
    }
    for (const event of this.buffer.append(chunk)) {
      this.queue.push(event);
    }
  };

  private readonly onEnd = (): void => {
    this.queue.close();
  };

  private readonly onError = (): void => {
    this.queue.close();
  };

  next(): Promise<LineEvent> {
    return this.queue.next();
  }

  dispose(): void {
    if (this.stream !== undefined) {
      this.stream.off('data', this.onData);
      this.stream.off('end', this.onEnd);
      this.stream.off('close', this.onEnd);
      this.stream.off('error', this.onError);
    }
    this.queue.dispose();
  }
}

export function createLineReader(stream: NodeJS.ReadableStream | undefined): LineReader {
  return new SetupLineReader(stream);
}

export type StopReason =
  | { readonly kind: 'signal' }
  | { readonly kind: 'idle-timeout' }
  | { readonly kind: 'ready-timeout' }
  | { readonly kind: 'child-exit' }
  | { readonly kind: 'bad-line'; readonly message: string };

export interface StopSignal {
  readonly promise: Promise<StopReason>;
  readonly reason: StopReason | null;
  trigger(reason: StopReason): void;
}

export function createStopSignal(): StopSignal {
  let reason: StopReason | null = null;
  let resolveStop: (value: StopReason) => void = () => {};
  const promise = new Promise<StopReason>((resolve) => {
    resolveStop = resolve;
  });
  return {
    promise,
    get reason() {
      return reason;
    },
    trigger(next: StopReason): void {
      if (reason !== null) {
        return;
      }
      reason = next;
      resolveStop(next);
    },
  };
}

type Raced<T> = { readonly kind: 'value'; readonly value: T } | { readonly kind: 'stop'; readonly reason: StopReason };

export function raceStop<T>(value: Promise<T>, stop: StopSignal): Promise<Raced<T>> {
  const stopped = stop.reason;
  if (stopped !== null) {
    return Promise.resolve({ kind: 'stop', reason: stopped });
  }
  return Promise.race([
    value.then((result) => ({ kind: 'value' as const, value: result })),
    stop.promise.then((reason) => ({ kind: 'stop' as const, reason })),
  ]);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface ChildRecord {
  readonly child: SetupChild;
  ended: boolean;
}

export function watchChild(child: SetupChild, stop: StopSignal): ChildRecord {
  const record: ChildRecord = { child, ended: false };
  const settle = (): void => {
    record.ended = true;
    stop.trigger({ kind: 'child-exit' });
  };
  child.exited.then(settle, settle);
  return record;
}

async function waitUntilEnded(records: readonly ChildRecord[], ms: number): Promise<void> {
  const pending = records.filter((record) => !record.ended);
  if (pending.length === 0 || ms <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  const allExited = Promise.all(pending.map((record) => record.child.exited.then(
    () => undefined,
    () => undefined,
  )));
  await Promise.race([allExited, limit]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
}

export async function stopChildren(records: readonly ChildRecord[], graceMs: number): Promise<void> {
  const alive = records.filter((record) => !record.ended);
  for (const record of alive) {
    safeKill(record.child, 'SIGTERM');
  }
  await waitUntilEnded(alive, graceMs);
  const stubborn = records.filter((record) => !record.ended);
  for (const record of stubborn) {
    safeKill(record.child, 'SIGKILL');
  }
  await waitUntilEnded(stubborn, graceMs);
}
