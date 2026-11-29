// @generated adapter scaffold — implemented for AB-OP1B (lane container disk-quota headroom).
/**
 * ContainerDiskQuotaAdapter implements ContainerDiskQuotaPort by running one
 * bounded argv command on the LXD parent host — `lxc query
 * /1.0/instances/<name>/state` — through the injected CommandExecutorPort
 * (an SshExecutor for an ssh parent host, a LocalExecutor for a local one).
 * No shell ever carries the command; the instance name is validated against
 * a strict pattern before anything is spawned. The answer is only the two
 * byte counts of the container's root quota (`disk.root.usage` and
 * `disk.root.total`, own data descriptors only, never a getter), or a named
 * `quota-unknown` result on every failure path. Raw command output never
 * crosses this adapter's return value.
 */

import { isProxy } from 'node:util/types';

import type {
  ContainerDiskQuotaPort,
  ContainerDiskQuotaRequest,
  ContainerDiskQuotaResult,
} from '../../application/ports/out/ContainerDiskQuotaPort.out-port.js';
import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';

/** The instance-name rule: 1..128 characters of letters, digits, '.', '_' or '-', starting with a letter or digit. */
const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Default wall-clock budget of one `lxc query`. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Default cap on captured output in bytes. */
const DEFAULT_MAX_BUFFER_BYTES = 65_536;

/** Injection shape of the adapter: the transport executor plus the budget caps. */
export interface ContainerDiskQuotaAdapterOptions {
  readonly executor: CommandExecutorPort;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

/** An own data property only: an accessor reads as absent and never runs. */
function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor === undefined ? undefined : descriptor.value;
}

/** A plain, non-array object that is not a Proxy; observed without touching a getter. */
function isPlainRecord(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (isProxy(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * A non-negative safe integer read as an own data property (a getter is
 * refused, never invoked). `false` on anything else, without throwing.
 */
function ownNonNegativeSafeInteger(source: unknown, key: string): number | undefined {
  try {
    if (!isPlainRecord(source)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !('value' in descriptor) || 'get' in descriptor || 'set' in descriptor) {
      return undefined;
    }
    const value = descriptor.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

/** The run never completed on its own terms; there is no verdict to trust. */
function runFailed(result: CommandRunResult): boolean {
  return (
    result.exitCode !== 0 ||
    result.signal !== null ||
    result.error !== undefined
  );
}

/**
 * One LXD state answer's root-quota numbers, own-data only, arrays and
 * getters refused. `undefined` on anything unreadable, without throwing.
 */
function readRootQuotaNumbers(state: unknown): { readonly usedBytes: number; readonly totalBytes: number } | undefined {
  const disk = ownValue(state, 'disk');
  if (!isPlainRecord(disk)) {
    return undefined;
  }
  const root = ownValue(disk, 'root');
  if (!isPlainRecord(root)) {
    return undefined;
  }
  const usedBytes = ownNonNegativeSafeInteger(root, 'usage');
  const totalBytes = ownNonNegativeSafeInteger(root, 'total');
  if (
    usedBytes === undefined ||
    totalBytes === undefined ||
    totalBytes <= 0 ||
    usedBytes > totalBytes
  ) {
    return undefined;
  }
  return { usedBytes, totalBytes };
}

export class ContainerDiskQuotaAdapter implements ContainerDiskQuotaPort {
  private readonly executor: CommandExecutorPort;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;

  constructor(options: ContainerDiskQuotaAdapterOptions) {
    this.executor = options.executor;
    this.timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes =
      typeof options.maxBufferBytes === 'number' ? options.maxBufferBytes : DEFAULT_MAX_BUFFER_BYTES;
  }

  async readContainerDiskQuota(request: ContainerDiskQuotaRequest): Promise<ContainerDiskQuotaResult> {
    try {
      // Budgets are refused before anything is spawned: a non-finite or
      // non-positive budget can never bound a run, so it never starts one.
      if (
        !Number.isFinite(this.timeoutMs) ||
        this.timeoutMs <= 0 ||
        !Number.isFinite(this.maxBufferBytes) ||
        this.maxBufferBytes <= 0
      ) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      if (!isPlainRecord(request)) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      const descriptor = Object.getOwnPropertyDescriptor(request, 'instanceName');
      if (descriptor === undefined || !('value' in descriptor) || 'get' in descriptor || 'set' in descriptor) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      const instanceName = descriptor.value;
      if (typeof instanceName !== 'string' || !INSTANCE_NAME.test(instanceName) || instanceName.includes('..')) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      const options: CommandRunOptions = { timeoutMs: this.timeoutMs, maxBufferBytes: this.maxBufferBytes };
      const result = await this.executor.run(
        ['lxc', 'query', `/1.0/instances/${instanceName}/state`],
        options,
      );
      if (runFailed(result)) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      // The stdout is capped by the executor's own buffer cap; parse it as
      // JSON and inspect only the root-quota numbers. Any raw output stays
      // here: only the two numbers or a named refusal ever leave.
      if (typeof result.stdout !== 'string' || result.stdout.length > this.maxBufferBytes) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      let state: unknown;
      try {
        state = JSON.parse(result.stdout) as unknown;
      } catch {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      if (!isPlainRecord(state)) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      const usage = readRootQuotaNumbers(state);
      if (usage === undefined) {
        return { outcome: 'unavailable', reason: 'quota-unknown' };
      }
      return { outcome: 'ok', usedBytes: usage.usedBytes, totalBytes: usage.totalBytes };
    } catch {
      // A revoked Proxy, a throwing getter or a rejecting executor is a
      // refusal, never a crash and never a guess.
      return { outcome: 'unavailable', reason: 'quota-unknown' };
    }
  }
}
