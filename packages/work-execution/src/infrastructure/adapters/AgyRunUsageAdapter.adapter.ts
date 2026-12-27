/**
 * UsagePort that answers for agy attempts from the measurement the attempt
 * record already holds, and hands every other attempt to the wrapped port.
 */

import type { ReadUsageRequest, ReadUsageResult, UsagePort } from '../../application/ports/out/UsagePort.out-port.js';
import { runnerMinutesOf, type AttemptRecord, type AttemptUsageRecord } from '../../domain/execution-records.js';

const NO_AGY_RUN_USAGE = 'no agy-run usage recorded';

const NO_MEASUREMENT = {
  steps: null,
  wallSeconds: null,
  runnerMinutes: null,
  tokensInput: null,
  tokensOutput: null,
  tokensTotal: null,
  tokensReasoning: null,
  tokensCacheRead: null,
  tokensCacheWrite: null,
  costUsd: null,
  model: null,
  agent: null,
} as const;

type OwnRead = { readonly readable: true; readonly value: unknown } | { readonly readable: false };

/** Read an own data property; an accessor or an inherited property is unreadable and is never run. */
function readOwn(target: object, key: string): OwnRead {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) {
    return key in target ? { readable: false } : { readable: true, value: undefined };
  }
  return 'value' in descriptor ? { readable: true, value: descriptor.value } : { readable: false };
}

function ownValue(target: object, key: string): unknown {
  const read = readOwn(target, key);
  return read.readable ? read.value : undefined;
}

/** `other` covers a missing runner; `unreadable` means the kind cannot be told without running code. */
function runnerKindOf(attempt: AttemptRecord): 'agy' | 'other' | 'unreadable' {
  const runner = readOwn(attempt, 'runner');
  if (!runner.readable) return 'unreadable';
  if (typeof runner.value !== 'object' || runner.value === null) return 'other';
  const kind = readOwn(runner.value, 'kind');
  if (!kind.readable) return 'unreadable';
  return kind.value === 'agy' ? 'agy' : 'other';
}

function measurementOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function sessionIdOf(attempt: AttemptRecord): string | null {
  const sessionId = ownValue(attempt, 'sessionId');
  return typeof sessionId === 'string' ? sessionId : null;
}

export class AgyRunUsageAdapter implements UsagePort {
  constructor(
    private readonly inner: UsagePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async readUsage(request: ReadUsageRequest): Promise<ReadUsageResult> {
    const { attempt } = request;
    const kind = runnerKindOf(attempt);
    if (kind === 'other') return this.inner.readUsage(request);

    const recorded = kind === 'agy' ? ownValue(attempt, 'agyRunUsage') : undefined;
    if (typeof recorded !== 'object' || recorded === null || Array.isArray(recorded)) {
      return { outcome: 'unavailable', usage: this.usage(attempt, { source: 'unavailable', reason: NO_AGY_RUN_USAGE }) };
    }

    const wallSeconds = measurementOrNull(ownValue(recorded, 'wallSeconds'));
    return {
      outcome: 'read',
      usage: this.usage(attempt, {
        source: 'agy-run',
        reason: null,
        wallSeconds,
        runnerMinutes: runnerMinutesOf(wallSeconds),
        tokensTotal: measurementOrNull(ownValue(recorded, 'tokensTotal')),
      }),
    };
  }

  private usage(
    attempt: AttemptRecord,
    measured: Pick<AttemptUsageRecord, 'source' | 'reason'> & Partial<AttemptUsageRecord>,
  ): AttemptUsageRecord {
    return { ...NO_MEASUREMENT, readAtIso: this.now().toISOString(), sessionId: sessionIdOf(attempt), ...measured };
  }
}
