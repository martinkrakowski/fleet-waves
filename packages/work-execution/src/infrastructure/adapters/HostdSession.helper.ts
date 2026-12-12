/**
 * HostdSession is one long-lived `ssh <host> fleet-hostd --stdio` channel. It
 * starts on its first verb, reads the agent's greeting, then correlates one
 * response per request by id. Every byte from the agent is decoded before use.
 * The first transport failure ends the session for good: the child is killed
 * and all in-flight requests resolve as transport failures. A typed refusal
 * leaves the session usable.
 *
 * The child and its pipes are unref'd so an idle session never keeps the
 * process alive; the hello and request timers stay referenced while something
 * is waiting, and are cleared as soon as it settles.
 */

import { spawn } from 'node:child_process';
import { types } from 'node:util';
import type { ChildProcess } from 'node:child_process';

import { decodeHello, decodeResponse, encodeFrame, FrameDecoder, lookupVerb } from '@fleet/hostd-protocol';
import type { HostdResponse, JsonObject, VerbDefinition, VerbName } from '@fleet/hostd-protocol';

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import type { HostVerbResult, HostVerbTransportFailure } from './HostVerbs.helper.js';
import { allowListedChildEnv } from './spawn-run.js';
import { isSafeSshHost } from './WorkspaceAdapter.adapter.js';

const DEFAULT_HELLO_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const STDERR_TAIL_BYTES = 4096;

export type HostdSpawner = (
  file: 'ssh',
  args: readonly string[],
  options: { env: Record<string, string>; stdio: ['pipe', 'pipe', 'pipe'] },
) => ChildProcess;

export interface HostdSessionOptions {
  /** Safe ssh destination (`host` or `user@host`) running the host agent. */
  readonly host: string;
  readonly spawner?: HostdSpawner;
  readonly helloTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Session epoch carried on every request; omitted means 0. */
  readonly epoch?: number;
  /** Proxy detector for request args; defaults to node's `types.isProxy`. */
  readonly isProxy?: IsProxy;
}

interface PendingRequest {
  readonly definition: VerbDefinition;
  readonly resolve: (result: HostVerbResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const spawnChild: HostdSpawner = (file, args, options) => spawn(file, [...args], options);

/** Keeps a late `error` event on a discarded child or pipe from being thrown. */
function ignoreLateError(): void {}

/** A session epoch is a non-negative safe integer. */
function isValidEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function unref(target: unknown): void {
  (target as { unref?: () => void } | null | undefined)?.unref?.();
}

export class HostdSession {
  private child: ChildProcess | undefined;
  private failure: HostVerbTransportFailure | undefined;
  private ready: Promise<void> | undefined;
  private settleReady: (() => void) | undefined;
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private greeted = false;
  private requestCount = 0;
  private stderrTail: Buffer = Buffer.alloc(0);
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<string, PendingRequest>();

  /** The highest epoch sent so far; starts at the configured session epoch, else 0. */
  private highestEpoch = 0;
  private readonly epochValid: boolean;
  private readonly isProxy: IsProxy;

  constructor(private readonly options: HostdSessionOptions) {
    // The configured epoch is read exactly once; a throwing getter or bad value refuses every verb.
    this.isProxy = typeof options.isProxy === 'function' ? options.isProxy : types.isProxy;
    let valid = true;
    try {
      const configured: unknown = options.epoch;
      if (configured !== undefined) {
        if (isValidEpoch(configured)) this.highestEpoch = configured;
        else valid = false;
      }
    } catch {
      valid = false;
    }
    this.epochValid = valid;
  }

  /** True once the session has failed or been closed; it cannot be reused. */
  /** The highest epoch this session has put on the wire (or was configured with). */
  get sentEpoch(): number {
    return this.highestEpoch;
  }

  get closed(): boolean {
    return this.failure !== undefined;
  }

  async verb(name: VerbName, args: JsonObject, epoch?: number): Promise<HostVerbResult> {
    if (this.failure !== undefined) return this.failure;
    const definition = lookupVerb(name);
    if (definition === undefined) return { ok: false, kind: 'transport', reason: 'unknown verb name' };
    if (!this.epochValid || (epoch !== undefined && !isValidEpoch(epoch))) {
      return { ok: false, kind: 'transport', reason: 'invalid session epoch' };
    }
    this.ready ??= this.start();
    await this.ready;
    // Starting may have failed, or the session may have ended since.
    const failed = this.failure as HostVerbTransportFailure | undefined;
    if (failed !== undefined) return failed;
    return this.send(definition, args, epoch);
  }

  async close(): Promise<void> {
    this.fail('the session was closed');
  }

  private start(): Promise<void> {
    return new Promise((resolve) => {
      this.settleReady = resolve;
      const { host } = this.options;
      if (!isSafeSshHost(host)) {
        this.fail(`Refusing to execute on unsafe SSH host: ${host}`);
        return;
      }
      try {
        this.attach(
          (this.options.spawner ?? spawnChild)(
            'ssh',
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'fleet-hostd', '--stdio'],
            { env: allowListedChildEnv('ssh'), stdio: ['pipe', 'pipe', 'pipe'] },
          ),
        );
      } catch {
        this.fail('the host agent could not be spawned');
      }
    });
  }

  private attach(child: ChildProcess): void {
    this.child = child;
    child.on('error', this.onChildError);
    child.on('close', this.onClose);
    child.stdin?.on('error', this.onPipeError);
    child.stdout?.on('error', this.onPipeError);
    child.stderr?.on('error', this.onPipeError);
    child.stdout?.on('data', this.onStdout);
    child.stderr?.on('data', this.onStderr);
    unref(child);
    unref(child.stdin);
    unref(child.stdout);
    unref(child.stderr);
    if (!child.stdin || !child.stdout || !child.stderr) {
      this.fail('the host agent was spawned without pipes');
      return;
    }
    this.helloTimer = setTimeout(() => {
      this.fail('timed out waiting for the host agent hello');
    }, this.options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS);
  }

  private send(definition: VerbDefinition, args: JsonObject, epoch?: number): Promise<HostVerbResult> {
    return new Promise((resolve) => {
      const frameEpoch = epoch ?? this.highestEpoch;
      if (!isValidEpoch(frameEpoch)) {
        resolve({ ok: false, kind: 'transport', reason: 'invalid session epoch' });
        return;
      }
      this.requestCount += 1;
      const id = String(this.requestCount);
      // Encode first: a request that cannot be encoded refuses only itself.
      let frame: Uint8Array;
      try {
        // One bounded snapshot refuses a Proxy or accessor without running a trap or getter.
        const snapshot = snapshotPlainData(args, this.isProxy);
        if (!snapshot.ok) throw new Error('args refused');
        frame = encodeFrame({ v: 1, id, epoch: frameEpoch, verb: definition.name, args: snapshot.value as JsonObject });
      } catch {
        resolve({ ok: false, kind: 'transport', reason: `the ${definition.name} request could not be encoded` });
        return;
      }
      const timer = setTimeout(() => {
        this.fail(`the ${definition.name} request timed out`);
      }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { definition, resolve, timer });
      try {
        this.child?.stdin?.write(frame);
        if (frameEpoch > this.highestEpoch) this.highestEpoch = frameEpoch;
      } catch {
        this.fail(`the ${definition.name} request could not be sent`);
      }
    });
  }

  private readonly onChildError = (): void => {
    this.fail('the host agent process failed');
  };

  private readonly onClose = (code: number | null, signal: string | null): void => {
    this.fail(`the host agent exited (${signal ?? String(code)})`);
  };

  private readonly onPipeError = (): void => {
    this.fail('a pipe to the host agent failed');
  };

  private readonly onStderr = (chunk: Buffer | string): void => {
    const joined = Buffer.concat([this.stderrTail, Buffer.from(chunk)]);
    this.stderrTail = Buffer.from(joined.subarray(-STDERR_TAIL_BYTES));
  };

  private readonly onStdout = (chunk: Uint8Array): void => {
    const { frames, error } = this.decoder.push(chunk);
    for (const frame of frames) {
      if (this.failure !== undefined) return;
      if (this.greeted) this.receive(frame);
      else this.greet(frame);
    }
    if (error !== undefined) this.fail(`the host agent sent an unreadable frame: ${error}`);
  };

  private greet(frame: Record<string, unknown>): void {
    const hello = decodeHello(frame);
    if (!hello.ok) {
      this.fail(`the host agent hello was refused: ${hello.code}`);
      return;
    }
    this.greeted = true;
    clearTimeout(this.helloTimer);
    this.settleReady?.();
  }

  private receive(frame: Record<string, unknown>): void {
    const decoded = decodeResponse(frame);
    if (!decoded.ok) {
      this.fail(`the host agent response was refused: ${decoded.code}`);
      return;
    }
    const request = this.pending.get(decoded.value.id);
    if (request === undefined) {
      this.fail('the host agent answered a request that is not in flight');
      return;
    }
    const result = this.resultOf(request.definition, decoded.value);
    if (result === undefined) {
      this.fail(`the ${request.definition.name} result was refused`);
      return;
    }
    this.pending.delete(decoded.value.id);
    clearTimeout(request.timer);
    request.resolve(result);
  }

  /** `undefined` when the verb's own decoder refuses the result. */
  private resultOf(definition: VerbDefinition, response: HostdResponse): HostVerbResult | undefined {
    if (!response.ok) return { ok: false, kind: 'refusal', code: response.error.code };
    const result = definition.decodeResult(response.result);
    return result.ok ? { ok: true, result: result.value as JsonObject } : undefined;
  }

  private fail(reason: string): void {
    if (this.failure !== undefined) return;
    // eslint-disable-next-line no-control-regex
    const stderr = this.stderrTail.toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
    const failure: HostVerbTransportFailure = {
      ok: false,
      kind: 'transport',
      reason: stderr === '' ? reason : `${reason}; stderr: ${stderr}`,
    };
    this.failure = failure;
    clearTimeout(this.helloTimer);
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.resolve(failure);
    }
    this.pending.clear();
    this.release();
    this.settleReady?.();
  }

  /** Detach every listener, close stdin and terminate the child. */
  private release(): void {
    const child = this.child;
    if (child === undefined) return;
    this.child = undefined;
    child.removeListener('error', this.onChildError);
    child.removeListener('close', this.onClose);
    child.stdout?.removeListener('data', this.onStdout);
    child.stderr?.removeListener('data', this.onStderr);
    child.on('error', ignoreLateError);
    for (const pipe of [child.stdin, child.stdout, child.stderr]) {
      pipe?.removeListener('error', this.onPipeError);
      pipe?.on('error', ignoreLateError);
    }
    try {
      child.stdin?.end();
    } catch {
      // The pipe is already gone.
    }
    try {
      child.kill();
    } catch {
      // The child already exited.
    }
  }
}
