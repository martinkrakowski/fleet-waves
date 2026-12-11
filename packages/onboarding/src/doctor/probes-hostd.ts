/**
 * The host agent hello probe of `doctor --host`: one bounded ssh run of the
 * agent's stdio session, read as untrusted input. Every invalid input, every
 * transport failure and every malformed frame is `unknown`, never a crash and
 * never a pass; only a well-formed hello with a different protocol is `fail`.
 */

import { Buffer } from 'node:buffer';
import { types } from 'node:util';

import { isSafeSshHost } from '@fleet/installation';

import type { DoctorCommandExecutor, DoctorCommandRunResult } from './probes-node.js';
import { boundDoctorDetail } from './run-doctor.js';
import { sshRemoteArgv } from './ssh-remote.js';
import type { DoctorLine, DoctorStatus } from './types.js';

export const HOSTD_PROTOCOL_VERSION = 1;
export const HOSTD_HELLO_NAME = 'fleet-hostd';

const DEFAULT_HOSTD_TIMEOUT_MS = 10_000;
const SSH_CONNECT_TIMEOUT_S = 10;
const MAX_HELLO_LINE_CHARS = 4096;
const MAX_HELLO_STDOUT_BYTES = 65_536;
const MAX_AGENT_CHARS = 100;

/** The remote script is constant: stdin is closed so the agent sees end of input after its hello. */
const HOSTD_REMOTE_SCRIPT = 'exec fleet-hostd --stdio </dev/null';

export interface HostdProbeSpec {
  readonly host: string;
  readonly mode?: 'off' | 'shadow' | 'on';
  readonly sshAlias?: string;
}

export interface HostdProbeOptions {
  readonly timeoutMs?: number;
}

export type HostdProbeResult =
  | { readonly outcome: 'pass'; readonly reason: string; readonly protocol: number; readonly agent: string }
  | { readonly outcome: 'fail'; readonly reason: string }
  | { readonly outcome: 'unknown'; readonly reason: string };

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype', 'length'];
const MAX_OWN_KEYS = 64;

// Local copies of the guards gate-toolchain.ts keeps module-private.
function isPlainUntrustedObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) {
    return false;
  }
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) {
      return false;
    }
    for (const key of POLLUTING_KEYS) {
      if (Object.getOwnPropertyDescriptor(value, key) !== undefined) {
        return false;
      }
    }
    return Object.getOwnPropertyNames(value).length <= MAX_OWN_KEYS;
  } catch {
    return false;
  }
}

function readOwnDataProperties(object: object, keys: readonly string[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor !== undefined && !('value' in descriptor)) {
      return undefined;
    }
    out[key] = descriptor === undefined ? undefined : descriptor.value;
  }
  return out;
}

function readUntrustedRunResult(raw: unknown): DoctorCommandRunResult | undefined {
  try {
    if (!isPlainUntrustedObject(raw)) {
      return undefined;
    }
    const fields = readOwnDataProperties(raw, ['exitCode', 'signal', 'stdout', 'stderr', 'error']);
    if (fields === undefined) {
      return undefined;
    }
    const { exitCode, signal, stdout, stderr, error } = fields;
    if (exitCode !== null && !(typeof exitCode === 'number' && Number.isInteger(exitCode))) {
      return undefined;
    }
    if (typeof stdout !== 'string') {
      return undefined;
    }
    if (signal !== undefined && signal !== null && typeof signal !== 'string') {
      return undefined;
    }
    if (stderr !== undefined && typeof stderr !== 'string') {
      return undefined;
    }
    if (error !== undefined && typeof error !== 'string') {
      return undefined;
    }
    return {
      exitCode,
      signal: signal ?? null,
      stdout,
      stderr: stderr ?? '',
      ...(error === undefined ? {} : { error }),
    };
  } catch {
    return undefined;
  }
}

function isUsableExecutor(executor: unknown): executor is DoctorCommandExecutor {
  if (!isPlainUntrustedObject(executor)) {
    return false;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(executor, 'run');
    return descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'function';
  } catch {
    return false;
  }
}

function readHelloFrame(stdout: string): HostdProbeResult {
  const unknown = (reason: string): HostdProbeResult => ({ outcome: 'unknown', reason });
  if (stdout.length > MAX_HELLO_STDOUT_BYTES || Buffer.byteLength(stdout, 'utf8') > MAX_HELLO_STDOUT_BYTES) {
    return unknown('the host agent output is too large');
  }
  const firstLine = stdout.split('\n').find((line) => line.trim() !== '');
  if (firstLine === undefined) {
    return unknown('the host agent printed no hello frame');
  }
  if (firstLine.length > MAX_HELLO_LINE_CHARS) {
    return unknown('the host agent hello frame is too long');
  }
  let frame: unknown;
  try {
    frame = JSON.parse(firstLine);
  } catch {
    return unknown('the host agent hello frame is not valid JSON');
  }
  if (!isPlainUntrustedObject(frame)) {
    return unknown('the host agent hello frame is not a plain object');
  }
  const fields = readOwnDataProperties(frame, ['hello', 'protocol', 'agent']);
  if (fields === undefined || fields['hello'] !== HOSTD_HELLO_NAME) {
    return unknown('the host agent hello frame is missing or unexpected');
  }
  const protocol = fields['protocol'];
  if (typeof protocol !== 'number' || !Number.isFinite(protocol)) {
    return unknown('the host agent hello frame carries no protocol number');
  }
  const agent = fields['agent'];
  if (
    typeof agent !== 'string' ||
    agent === '' ||
    agent.length > MAX_AGENT_CHARS ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(agent)
  ) {
    return unknown('the host agent hello frame carries no usable agent version');
  }
  if (protocol !== HOSTD_PROTOCOL_VERSION) {
    return {
      outcome: 'fail',
      reason: `hostd protocol mismatch: expected ${HOSTD_PROTOCOL_VERSION}, got ${protocol}`,
    };
  }
  return {
    outcome: 'pass',
    reason: `hostd protocol ${HOSTD_PROTOCOL_VERSION} (agent ${agent})`,
    protocol,
    agent,
  };
}

/** Probe one host's agent. Never throws; runs nothing for an invalid input or when the mode is off. */
export async function probeHostd(
  spec: HostdProbeSpec,
  executor: DoctorCommandExecutor,
  options?: HostdProbeOptions,
): Promise<HostdProbeResult> {
  const unknown = (reason: string): HostdProbeResult => ({ outcome: 'unknown', reason });
  try {
    if (!isPlainUntrustedObject(spec)) {
      return unknown('the host agent probe spec is unreadable; no command was run');
    }
    const fields = readOwnDataProperties(spec, ['host', 'mode', 'sshAlias']);
    if (fields === undefined) {
      return unknown('the host agent probe spec is unreadable; no command was run');
    }
    if (fields['mode'] === 'off') {
      return unknown('hostd is off');
    }
    const alias = fields['sshAlias'];
    const host = fields['host'];
    const target =
      typeof alias === 'string' && alias.trim() !== '' ? alias.trim() : typeof host === 'string' ? host : '';
    if (target === '' || target === 'local' || !isSafeSshHost(target)) {
      return unknown('the ssh host alias is empty, local or unsafe; no command was run');
    }
    const timeoutMs = options?.timeoutMs ?? DEFAULT_HOSTD_TIMEOUT_MS;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return unknown('the host agent probe budget is exhausted; no command was run');
    }
    if (!isUsableExecutor(executor)) {
      return unknown('the command executor is unreadable or carries no run function');
    }
    const remote = sshRemoteArgv(target, ['sh', '-c', HOSTD_REMOTE_SCRIPT], SSH_CONNECT_TIMEOUT_S);
    if (!remote.ok) {
      return unknown(`the host agent probe was refused before any command ran: ${remote.reason}`);
    }
    let raw: unknown;
    try {
      raw = await executor.run(remote.argv, { timeoutMs });
    } catch {
      return unknown('the host agent command run failed');
    }
    const result = readUntrustedRunResult(raw);
    if (result === undefined) {
      return unknown('the host agent command returned an unreadable result');
    }
    const frame = readHelloFrame(result.stdout);
    if (frame.outcome !== 'unknown') {
      return frame;
    }
    if (result.error !== undefined || result.signal !== null || result.exitCode !== 0) {
      return unknown('the host agent command failed or timed out without a hello frame');
    }
    return frame;
  } catch {
    return unknown('the host agent probe failed');
  }
}

/** Status maps pass to PASS, fail to FAIL, unknown to UNKNOWN. */
export function hostdVerdict(subject: string, result: HostdProbeResult): DoctorLine {
  const statuses: Record<HostdProbeResult['outcome'], DoctorStatus> = {
    pass: 'PASS',
    fail: 'FAIL',
    unknown: 'UNKNOWN',
  };
  return {
    scope: 'host',
    subject,
    check: 'hostd',
    status: statuses[result.outcome],
    detail: boundDoctorDetail(result.reason),
  };
}
