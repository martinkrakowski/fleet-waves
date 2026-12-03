/**
 * The non-interactive gate toolchain probe of one ssh `lane-runner` host
 * (AB-CB17A): one batch-mode remote command, carried by `sshRemoteArgv`, that
 * runs inside the host's declared `worktreeRoot` and checks that both `node`
 * and `yarn` answer `--version` without a login shell. A missing tool is a
 * `FAIL` naming the tool, every ssh, transport, timeout or malformed-result
 * failure is `UNKNOWN`, and only two readable single-line versions are a
 * `PASS`. The probe is read-only, never prints an environment value and
 * never interpolates the worktree root into the remote script: the root
 * travels as the script's first positional argument.
 */

import { types } from 'node:util';

import type { DoctorCommandExecutor, DoctorCommandRunResult } from './probes-node.js';
import { sshRemoteArgv } from './ssh-remote.js';
import type { DoctorStatus } from './types.js';
import { isSafeSshHost } from '@fleet/installation';

/** Outcome of the one-command gate toolchain probe, with its reason. */
export interface GateToolchainProbeResult {
  readonly outcome: 'pass' | 'fail' | 'unknown';
  readonly reason: string;
  /** The observed `node --version` line; present only on a pass. */
  readonly nodeVersion?: string;
  /** The observed `yarn --version` line; present only on a pass. */
  readonly yarnVersion?: string;
}

/** Options of the gate toolchain probe; only the wall-clock budget. */
export interface GateToolchainProbeOptions {
  /** Wall-clock budget for the whole remote command. Default `10_000`. */
  readonly timeoutMs?: number;
}

/** Default wall-clock budget for the gate toolchain remote command. */
const DEFAULT_GATE_TOOLCHAIN_TIMEOUT_MS = 10_000;

/** Connect budget passed to `sshRemoteArgv` (seconds). */
const SSH_CONNECT_TIMEOUT_S = 10;

/**
 * The remote script. It is always passed through `sh -c SCRIPT sh <root>`,
 * so `$1` is the worktree root and the script never embeds it. Every
 * version read is bounded and single-line by construction; a failed tool
 * stops the script with the tool's own exit code after printing a marker.
 */
const GATE_TOOLCHAIN_SCRIPT = [
  'cd -- "$1" || exit 126',
  'gate_node_version=$(node --version 2>/dev/null)',
  'gate_node_rc=$?',
  'if [ "$gate_node_rc" -ne 0 ]; then',
  '  echo "MISSING:node:$gate_node_rc"',
  '  exit "$gate_node_rc"',
  'fi',
  'gate_yarn_version=$(yarn --version 2>/dev/null)',
  'gate_yarn_rc=$?',
  'if [ "$gate_yarn_rc" -ne 0 ]; then',
  '  echo "MISSING:yarn:$gate_yarn_rc"',
  '  exit "$gate_yarn_rc"',
  'fi',
  'echo "node=$gate_node_version"',
  'echo "yarn=$gate_yarn_version"',
].join('\n');

/**
 * Control, separator, bidi and invisible characters that must never appear
 * in a worktree root or a version this probe reports.
 */
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Longest worktree root accepted; longer values are refused unread. */
const MAX_WORKTREE_ROOT_LENGTH = 4096;

/** Longest probe-result reason accepted for display; longer or unprintable reasons are unreadable. */
const MAX_REASON_LENGTH = 300;

/** Longest version string accepted; longer answers are treated as unusable. */
const MAX_VERSION_LENGTH = 100;

/**
 * True for a worktree root the remote command may receive: a non-empty
 * absolute POSIX path, free of NUL, control, separator and bidi characters.
 * The value is only validated here, never printed.
 */
function isSafeWorktreeRoot(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  return (
    value.startsWith('/') &&
    value.length > 0 &&
    value.length <= MAX_WORKTREE_ROOT_LENGTH &&
    !value.includes('\0') &&
    !UNPRINTABLE.test(value)
  );
}

/** Own keys an untrusted answer may never carry: they would pollute or masquerade. */
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype', 'length'];

/** An untrusted answer with more own keys than this is refused unread. */
const MAX_OWN_KEYS = 64;

/**
 * True for a plain data object: not a Proxy, prototype exactly
 * `Object.prototype` or `null`, no polluting own key, at most `MAX_OWN_KEYS`
 * own keys. Cost: O(1) type, proxy and prototype checks and one own-key
 * count bounded by `MAX_OWN_KEYS` + 1. Never runs a getter; a throwing trap
 * is caught. (A local copy of the same guard `probes-node.ts` applies; the
 * copy keeps this file's imports fixed.)
 */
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

/** The data values of the named own properties, or `undefined` when any is an accessor. */
function readOwnDataProperties(object: object, keys: readonly string[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor !== undefined && !('value' in descriptor)) {
      // An accessor is refused unread: its getter is never invoked.
      return undefined;
    }
    out[key] = descriptor === undefined ? undefined : descriptor.value;
  }
  return out;
}

/**
 * A fresh, plain `DoctorCommandRunResult` copied from an executor answer, or
 * `undefined` when the answer is not a plain object with only data
 * properties of the right types. Cost: O(1), five fixed fields; a getter is
 * never invoked. (A local copy of the reader `probes-node.ts` applies.)
 */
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

/**
 * True for an executor this probe may call: a plain object carrying `run` as
 * an own data function. An accessor `run` is refused without ever invoking
 * the getter; an inherited `run` is refused too.
 */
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

/** The tool a `MISSING:<tool>:<rc>` marker names, or `undefined` when none. */
function readMissingTool(stdout: string): 'node' | 'yarn' | undefined {
  for (const line of stdout.split('\n')) {
    if (line.startsWith('MISSING:node:')) {
      return 'node';
    }
    if (line.startsWith('MISSING:yarn:')) {
      return 'yarn';
    }
  }
  return undefined;
}

/**
 * A version value accepted verbatim or refused, never cleaned: non-empty,
 * within `MAX_VERSION_LENGTH` with no whitespace to trim at either edge, and
 * free of control, separator and bidi characters anywhere. Trimming here
 * would turn a padded or control-bearing answer into a version it never
 * printed, so anything unpresentable is unusable instead. The tool's own
 * output is trusted to name a version, nothing else.
 */
function cleanVersion(value: string): string | undefined {
  if (
    value === '' ||
    value.trim() !== value ||
    value.length > MAX_VERSION_LENGTH ||
    UNPRINTABLE.test(value)
  ) {
    return undefined;
  }
  return value;
}

/**
 * The shape of the two answer lines, without a `$` end anchor: how much
 * stdout the match covers is checked separately in `readVersionPair`, so a
 * trailing blank line (`...yarn=<v>\n\n`), or any other extra content, is
 * never a success regardless of the dialect's `$` semantics.
 */
const SUCCESS_OUTPUT = /^node=([^\r\n]*)\r?\nyarn=([^\r\n]*)(?:\r?\n)?/;

/**
 * The two versions a successful remote answer must carry. The whole stdout
 * must be exactly `node=<node version>` then `yarn=<yarn version>` (tolerating
 * `\r\n` line endings and one final newline): a missing, extra, duplicated or
 * misplaced line makes the answer unparsable, so a version carrying an
 * embedded newline is never accepted as its first line. Each captured value
 * is read verbatim through `cleanVersion`; `undefined` overall when the shape
 * does not match, otherwise one entry per tool, `undefined` when that tool's
 * value is unusable.
 */
function readVersionPair(
  stdout: string,
): readonly [string | undefined, string | undefined] | undefined {
  const match = SUCCESS_OUTPUT.exec(stdout);
  if (match === null || match[0] !== stdout) {
    return undefined;
  }
  return [cleanVersion(match[1]), cleanVersion(match[2])];
}

/**
 * The probe outcome of one completed remote command. Every branch fails
 * closed: an unreadable or unrecognised state is `UNKNOWN`, never a pass.
 */
function outcomeFromRunResult(result: DoctorCommandRunResult): GateToolchainProbeResult {
  if (result.error !== undefined) {
    return { outcome: 'unknown', reason: 'the gate toolchain command could not be run' };
  }
  if (result.signal !== null) {
    return { outcome: 'unknown', reason: 'the gate toolchain command was terminated before it completed' };
  }
  if (result.exitCode === null) {
    return { outcome: 'unknown', reason: 'the gate toolchain command reported no exit code' };
  }
  if (result.exitCode === 255) {
    return { outcome: 'unknown', reason: 'the ssh transport failed for the gate toolchain command' };
  }
  if (result.exitCode === 126) {
    return { outcome: 'unknown', reason: 'the worktree root is inaccessible on the lane-runner host' };
  }
  const missing = readMissingTool(result.stdout);
  if (missing !== undefined || result.exitCode === 127) {
    const tool = missing ?? 'node';
    return {
      outcome: 'fail',
      reason: `${tool} is missing from the non-interactive ssh PATH of the lane-runner host (exit ${result.exitCode})`,
    };
  }
  if (result.exitCode !== 0) {
    return {
      outcome: 'unknown',
      reason: `the gate toolchain command exited ${result.exitCode} unexpectedly`,
    };
  }
  const pair = readVersionPair(result.stdout);
  if (pair === undefined || pair[0] === undefined) {
    // The node line leads the answer, so an answer whose leading node line is
    // itself absent or unusable names node; otherwise yarn's line is the
    // unusable one. A malformed answer is never a pass either way.
    const leadingNode = /^node=([^\r\n]*)/.exec(result.stdout);
    const nodeUsable = leadingNode !== null && cleanVersion(leadingNode[1]) !== undefined;
    return {
      outcome: 'fail',
      reason: nodeUsable
        ? 'yarn printed no usable version on the non-interactive ssh PATH'
        : 'node printed no usable version on the non-interactive ssh PATH',
    };
  }
  const yarnVersion = pair[1];
  if (yarnVersion === undefined) {
    return { outcome: 'fail', reason: 'yarn printed no usable version on the non-interactive ssh PATH' };
  }
  return {
    outcome: 'pass',
    reason: `gate toolchain ready: node ${pair[0]}, yarn ${yarnVersion}`,
    nodeVersion: pair[0],
    yarnVersion,
  };
}

/**
 * The one-command gate toolchain probe of an ssh `lane-runner` host. Every
 * invalid input returns `{ outcome: 'unknown', reason }` before anything is
 * spawned: a `local` or unsafe ssh alias, an empty, relative or unsafe
 * worktree root, an exhausted or non-finite budget, and an unreadable
 * executor. The remote command is built by `sshRemoteArgv`, so the worktree
 * root travels quoted as the script's argument and nothing is ever
 * interpolated into the script. A throw, a refused transport or a hostile
 * executor answer is `UNKNOWN`, never a crash and never a pass.
 */
export async function probeGateToolchain(
  host: string,
  worktreeRoot: string,
  executor: DoctorCommandExecutor,
  options?: GateToolchainProbeOptions,
): Promise<GateToolchainProbeResult> {
  const unknown = (reason: string): GateToolchainProbeResult => ({ outcome: 'unknown', reason });
  try {
    if (typeof host !== 'string' || host === '' || host === 'local' || !isSafeSshHost(host)) {
      return unknown('the ssh host alias is empty, local or unsafe; no command was run');
    }
    if (!isSafeWorktreeRoot(worktreeRoot)) {
      return unknown('the worktree root is empty, relative or unsafe; no command was run');
    }
    const timeoutMs = options === undefined ? DEFAULT_GATE_TOOLCHAIN_TIMEOUT_MS : options.timeoutMs;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      return unknown('the gate toolchain probe budget is exhausted; no command was run');
    }
    if (!isUsableExecutor(executor)) {
      return unknown('the command executor is unreadable or carries no run function');
    }
    const remote = sshRemoteArgv(
      host,
      ['sh', '-c', GATE_TOOLCHAIN_SCRIPT, 'sh', worktreeRoot],
      SSH_CONNECT_TIMEOUT_S,
    );
    if (!remote.ok) {
      return unknown(`the gate toolchain probe was refused before any command ran: ${remote.reason}`);
    }
    let raw: unknown;
    try {
      raw = await executor.run(remote.argv, { timeoutMs });
    } catch {
      return unknown('the gate toolchain command run failed');
    }
    const result = readUntrustedRunResult(raw);
    if (result === undefined) {
      return unknown('the gate toolchain command returned an unreadable result');
    }
    return outcomeFromRunResult(result);
  } catch {
    return unknown('the gate toolchain probe failed');
  }
}

/** Marker: the injected probes carry no `gateToolchain` method. */
export const NO_GATE_TOOLCHAIN_PROBE = Symbol('no-gate-toolchain-probe');

/**
 * A fresh, plain `GateToolchainProbeResult` copied from a probe answer, or
 * `undefined` when the answer is not a plain non-array record with only own
 * data properties of the right types. Every read is one
 * `Object.getOwnPropertyDescriptor` call, so a hostile object's getters are
 * refused without ever being invoked, and an own `length` key marks an
 * array-like and is refused all the same.
 */
export function readGateToolchainResult(raw: unknown): GateToolchainProbeResult | undefined {
  try {
    if (!isPlainUntrustedObject(raw)) {
      return undefined;
    }
    const fields = readOwnDataProperties(raw, ['outcome', 'reason', 'nodeVersion', 'yarnVersion']);
    if (fields === undefined) {
      return undefined;
    }
    const { outcome, reason, nodeVersion, yarnVersion } = fields;
    if (outcome !== 'pass' && outcome !== 'fail' && outcome !== 'unknown') {
      return undefined;
    }
    if (
      typeof reason !== 'string' ||
      reason === '' ||
      reason.length > MAX_REASON_LENGTH ||
      UNPRINTABLE.test(reason)
    ) {
      return undefined;
    }
    let node: string | undefined;
    if (nodeVersion !== undefined) {
      if (typeof nodeVersion !== 'string') {
        return undefined;
      }
      node = cleanVersion(nodeVersion);
      if (node === undefined) {
        return undefined;
      }
    }
    let yarn: string | undefined;
    if (yarnVersion !== undefined) {
      if (typeof yarnVersion !== 'string') {
        return undefined;
      }
      yarn = cleanVersion(yarnVersion);
      if (yarn === undefined) {
        return undefined;
      }
    }
    if (outcome === 'pass' && (node === undefined || yarn === undefined)) {
      return undefined;
    }
    return {
      outcome,
      reason,
      ...(node === undefined ? {} : { nodeVersion: node }),
      ...(yarn === undefined ? {} : { yarnVersion: yarn }),
    };
  } catch {
    return undefined;
  }
}

/** The probe host as a verdict detail may print it: never a refused alias. */
function shownHost(probeHost: string): string {
  return isSafeSshHost(probeHost) ? probeHost : '[unsafe ssh alias]';
}

/**
 * Status and detail of a host's `gate-toolchain` line. A hostile, malformed
 * or unreadable answer is `UNKNOWN`, never a pass; the detail carries the
 * reason and the shown host only — never an environment value.
 */
export function gateToolchainVerdict(raw: unknown, probeHost: string): readonly [DoctorStatus, string] {
  if (raw === NO_GATE_TOOLCHAIN_PROBE) {
    return ['UNKNOWN', 'gate toolchain probe not available'];
  }
  const shown = shownHost(probeHost);
  const read = readGateToolchainResult(raw);
  if (read === undefined) {
    return ['UNKNOWN', `gate toolchain probe result could not be read via ${shown}`];
  }
  if (read.outcome === 'pass') {
    return ['PASS', `${read.reason} via ${shown}`];
  }
  return [read.outcome === 'fail' ? 'FAIL' : 'UNKNOWN', `${read.reason} via ${shown}`];
}
