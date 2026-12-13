/**
 * Per-runner doctor checks for the pull runner registry: lease scope, heartbeat
 * age and credential file mode. Every probe is injected, bounded by a timeout and
 * read defensively; anything that cannot be told is `UNKNOWN`, never `PASS`.
 * The credential file is stat'ed through `fileMode` and never read.
 */

import { types } from 'node:util';

import { boundDoctorDetail } from './run-doctor.js';
import { MAX_RUNNERS, type RunnerRegistryEntry, type RunnerRegistryResult } from './runner-registry.js';
import type { DoctorLine, DoctorScope, DoctorStatus } from './types.js';

export interface RunnerDoctorProbes {
  readonly fileMode: (host: string, path: string) => Promise<number | undefined>;
  readonly runnerHeartbeatMs?: (runnerId: string) => Promise<number | undefined>;
}

export interface RunnerDoctorOptions {
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// eslint-disable-next-line no-control-regex -- the check exists to refuse control characters
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function line(scope: DoctorScope, subject: string, check: string, status: DoctorStatus, detail: string): DoctorLine {
  return { scope, subject: boundDoctorDetail(subject), check, status, detail: boundDoctorDetail(detail) };
}

/** Reads one own data property without invoking a getter or reaching the prototype. */
function ownData(holder: unknown, key: string): { readonly found: boolean; readonly value?: unknown } {
  try {
    if (typeof holder !== 'object' || holder === null) return { found: false };
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (descriptor === undefined || !('value' in descriptor)) return { found: false };
    return { found: true, value: descriptor.value };
  } catch {
    return { found: false };
  }
}

function readFunction(holder: unknown, key: string): ((...args: never[]) => unknown) | undefined {
  const read = ownData(holder, key);
  return read.found && typeof read.value === 'function' ? (read.value as (...args: never[]) => unknown) : undefined;
}

function budget(options: RunnerDoctorOptions | undefined): number | undefined {
  let value: unknown = DEFAULT_TIMEOUT_MS;
  if (options !== undefined) {
    const read = ownData(options, 'timeoutMs');
    if (read.found) value = read.value;
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

const TIMED_OUT = Symbol('timed-out');

async function bounded<T>(run: () => Promise<T>, timeoutMs: number): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    });
    const result = await Promise.race([run(), timeout]);
    return result === TIMED_OUT ? { ok: false } : { ok: true, value: result as T };
  } catch {
    return { ok: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readEntry(entry: unknown): RunnerRegistryEntry | undefined {
  const runnerId = ownData(entry, 'runnerId').value;
  const host = ownData(entry, 'host').value;
  const leaseScope = ownData(entry, 'leaseScope').value;
  const credentialFile = ownData(entry, 'credentialFile').value;
  const maxHeartbeatAgeMs = ownData(entry, 'maxHeartbeatAgeMs').value;
  if (typeof runnerId !== 'string' || typeof credentialFile !== 'string') return undefined;
  return {
    runnerId,
    host: typeof host === 'string' ? host : '',
    leaseScope: typeof leaseScope === 'string' ? leaseScope : '',
    credentialFile,
    maxHeartbeatAgeMs: typeof maxHeartbeatAgeMs === 'number' ? maxHeartbeatAgeMs : Number.NaN,
  };
}

function leaseScopeLine(entry: RunnerRegistryEntry): DoctorLine {
  const valid =
    entry.leaseScope.length > 0 && !CONTROL_PATTERN.test(entry.leaseScope) && ID_PATTERN.test(entry.host);
  return valid
    ? line('host', entry.runnerId, 'lease-scope', 'PASS', `lease scope ${entry.leaseScope} on ${entry.host}`)
    : line('host', entry.runnerId, 'lease-scope', 'FAIL', 'lease scope or host is missing or invalid');
}

async function heartbeatLine(
  entry: RunnerRegistryEntry,
  probes: RunnerDoctorProbes,
  options: RunnerDoctorOptions | undefined,
  timeoutMs: number | undefined,
): Promise<DoctorLine> {
  const unknown = (detail: string): DoctorLine => line('host', entry.runnerId, 'heartbeat-age', 'UNKNOWN', detail);
  const probe = readFunction(probes, 'runnerHeartbeatMs');
  if (probe === undefined) return unknown('heartbeat probe not available');
  if (timeoutMs === undefined) return unknown('probe budget exhausted');
  let now: unknown;
  try {
    const nowFn = options === undefined ? undefined : readFunction(options, 'nowMs');
    now = nowFn === undefined ? Date.now() : (nowFn as () => unknown)();
  } catch {
    return unknown('clock unavailable');
  }
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) return unknown('clock unavailable');
  const result = await bounded(
    async () => (probe as (id: string) => Promise<unknown>).call(probes, entry.runnerId),
    timeoutMs,
  );
  if (!result.ok) return unknown('heartbeat probe failed or timed out');
  const beat = result.value;
  if (typeof beat !== 'number' || !Number.isSafeInteger(beat) || beat < 0) return unknown('no valid heartbeat reading');
  if (beat > now) return unknown('heartbeat is in the future (clock skew)');
  const age = now - beat;
  if (!Number.isFinite(entry.maxHeartbeatAgeMs)) return unknown('heartbeat max age is invalid');
  return age <= entry.maxHeartbeatAgeMs
    ? line('host', entry.runnerId, 'heartbeat-age', 'PASS', `last heartbeat ${age} ms ago`)
    : line('host', entry.runnerId, 'heartbeat-age', 'FAIL', `last heartbeat ${age} ms ago, limit ${entry.maxHeartbeatAgeMs} ms`);
}

async function credentialLine(
  entry: RunnerRegistryEntry,
  probes: RunnerDoctorProbes,
  timeoutMs: number | undefined,
): Promise<DoctorLine> {
  const unknown = (detail: string): DoctorLine =>
    line('credential', entry.credentialFile, 'credential-mode', 'UNKNOWN', detail);
  const probe = readFunction(probes, 'fileMode');
  if (probe === undefined) return unknown('mode probe not available');
  if (!ID_PATTERN.test(entry.host)) return unknown('host is missing or invalid; mode not probed');
  if (timeoutMs === undefined) return unknown('probe budget exhausted');
  const result = await bounded(
    async () => (probe as (host: string, path: string) => Promise<unknown>).call(probes, entry.host, entry.credentialFile),
    timeoutMs,
  );
  if (!result.ok) return unknown('mode probe failed or timed out');
  const mode = result.value;
  if (mode === undefined) return line('credential', entry.credentialFile, 'credential-mode', 'FAIL', 'missing');
  if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    return unknown('mode probe returned an invalid mode');
  }
  const octal = `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
  return (mode & 0o777) === 0o600
    ? line('credential', entry.credentialFile, 'credential-mode', 'PASS', 'mode 0600')
    : line('credential', entry.credentialFile, 'credential-mode', 'FAIL', `mode ${octal}, expected 0600`);
}

/** The three checks of one registered runner, in fixed order. Never throws. */
export async function checkRunnerEntry(
  entry: RunnerRegistryEntry,
  probes: RunnerDoctorProbes,
  options?: RunnerDoctorOptions,
): Promise<DoctorLine[]> {
  const read = readEntry(entry);
  if (read === undefined) {
    return [line('installation', 'runner-registry', 'runner-entry', 'UNKNOWN', 'runner entry unreadable')];
  }
  const timeoutMs = budget(options);
  return [leaseScopeLine(read), await heartbeatLine(read, probes, options, timeoutMs), await credentialLine(read, probes, timeoutMs)];
}

/** All registered runners in declared order; a refused registry is one `UNKNOWN` line. Never throws. */
export async function checkRunnerRegistry(
  result: RunnerRegistryResult,
  probes: RunnerDoctorProbes,
  options?: RunnerDoctorOptions,
): Promise<DoctorLine[]> {
  const unreadable = (reason: string): DoctorLine[] => [
    line('installation', 'runner-registry', 'runner-registry', 'UNKNOWN', `runner registry unreadable: ${reason}`),
  ];
  try {
    const ok = ownData(result, 'ok');
    if (!ok.found || ok.value !== true) {
      const reason = ownData(result, 'reason').value;
      return unreadable(typeof reason === 'string' ? reason : 'invalid result');
    }
    const registry = ownData(result, 'registry').value;
    const runners = ownData(registry, 'runners').value;
    if (!Array.isArray(runners) || types.isProxy(runners)) return unreadable('invalid result');
    // A bounded, dense read: an oversized or sparse list is unknown, never walked.
    const length = ownData(runners, 'length').value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > MAX_RUNNERS) {
      return unreadable('invalid result');
    }
    const entries: RunnerRegistryEntry[] = [];
    for (let index = 0; index < length; index += 1) {
      const item = ownData(runners, String(index));
      if (!item.found) return unreadable('invalid result');
      entries.push(item.value as RunnerRegistryEntry);
    }
    const lines: DoctorLine[] = [];
    for (const entry of entries) lines.push(...(await checkRunnerEntry(entry, probes, options)));
    return lines;
  } catch {
    return unreadable('invalid result');
  }
}
