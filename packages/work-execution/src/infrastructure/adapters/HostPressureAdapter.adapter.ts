// @generated adapter scaffold — implemented for AA2 (host-pressure sampling, shadow mode).
/**
 * HostPressureAdapter implements HostPressurePort by running ONE bounded argv
 * command through the injected CommandExecutorPort (an SshExecutor for an ssh
 * lane host, a LocalExecutor for a local one): a fixed, read-only `sh -c`
 * probe script, with the lock directory, slot count and paths passed as
 * positional parameters after it. No caller value is ever interpolated into
 * the script text. The probe reads `/proc/pressure/*`, `/proc/meminfo`,
 * `df -B1 -P`, the btrfs `commit_stats` files and the gate-slot state, and it
 * NEVER takes a gate slot: no `flock`, no open for writing of a lock file. A
 * probe that held a slot would steal capacity from a real gate.
 *
 * Every failure is a named unavailable result, a field that could not be read
 * is `'unknown'` (never `0`), and raw command output never crosses the
 * return value. This is shadow-mode infrastructure: nothing reads it to
 * admit or refuse a run.
 */

import { isProxy } from 'node:util/types';

import type {
  CommandExecutorPort,
  CommandRunOptions,
  CommandRunResult,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  HostPressurePort,
  HostPressureRequest,
  HostPressureResult,
  HostPressureUnavailableReason,
} from '../../application/ports/out/HostPressurePort.out-port.js';
import { parseHostPressureOutput } from './HostPressureParser.helper.js';

/** Default wall-clock budget of one probe. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Default cap on captured output in bytes. */
const DEFAULT_MAX_BUFFER_BYTES = 65_536;

/** Most paths one request may name. */
const MAX_PATHS = 32;

const DEFAULT_LOCK_DIR = '/tmp';
const DEFAULT_SLOT_COUNT = 8;
const MAX_SLOT_COUNT = 64;

/** A safe absolute path: no NUL, CR or LF, at most 512 characters. */
const SAFE_ABSOLUTE_PATH = /^\/[^\0\r\n]{0,511}$/;

/**
 * The fixed probe. `$1` is the gate-slot lock directory, `$2` the slot count
 * and `$3...` the paths whose free bytes are read; they are only ever
 * expanded as quoted positional parameters. Gate-slot facts are printed only
 * when both the lock directory and `/proc/locks` are readable, so a host
 * where they are not reports `unknown` rather than an idle gate.
 *
 * Why process age is the wait: `bin/gate-slot` is a poll loop that ends in
 * `exec "$@"` the moment it holds a slot, after which the process is no longer
 * named `gate-slot`. A process still named `gate-slot` is therefore, by
 * construction, still waiting, and it has been waiting since it started, so
 * its `etimes` is its wait so far. The count and the maximum are taken over
 * exactly those processes (matched on `comm`, never on a command line a
 * caller could shape).
 */
const FIXED_PROBE_SCRIPT = [
  'dir=$1; n=$2; shift 2',
  "echo '===PSI_CPU==='; cat /proc/pressure/cpu 2>/dev/null",
  "echo '===PSI_MEMORY==='; cat /proc/pressure/memory 2>/dev/null",
  "echo '===PSI_IO==='; cat /proc/pressure/io 2>/dev/null",
  "echo '===MEMINFO==='; grep '^MemAvailable:' /proc/meminfo 2>/dev/null",
  "echo '===DF==='",
  `for p in "$@"; do printf 'DFPATH %s\\n' "$p"; df -B1 --output=avail -- "$p" 2>/dev/null | tail -n +2; done`,
  "echo '===BTRFS==='",
  'for f in /sys/fs/btrfs/*/commit_stats; do [ -r "$f" ] && cat "$f"; done 2>/dev/null',
  "echo '===GATE_SLOT==='",
  'if [ -d "$dir" ] && [ -r /proc/locks ]; then',
  '  held=0; ok=1; i=1',
  '  while [ "$i" -le "$n" ]; do',
  '    f="$dir/fleet-v2-gate-slot.$i"',
  '    if [ -e "$f" ]; then',
  '      ino=$(stat -c %i -- "$f" 2>/dev/null)',
  '      case $ino in *[!0-9]*) ino= ;; esac',
  '      [ -n "$ino" ] || ok=0',
  '      if [ -n "$ino" ] && grep -Eq "^[0-9]+: (FLOCK|POSIX) .*:$ino " /proc/locks; then held=$((held + 1)); fi',
  '    fi',
  '    i=$((i + 1))',
  '  done',
  '  [ "$ok" = 1 ] && echo "held=$held"',
  '  if procs=$(ps -eo etimes=,comm= 2>/dev/null); then',
  `    printf '%s\\n' "$procs" | awk '$2 == "gate-slot" { c++; if ($1 + 0 > m) m = $1 + 0 } END { print "waiting=" c + 0; print "oldest_wait_s=" m + 0 }'`,
  '  fi',
  'fi',
  'exit 0',
].join('\n');

/** Injection shape of the adapter: the transport executor plus the budget caps. */
export interface HostPressureAdapterOptions {
  readonly executor: CommandExecutorPort;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
}

function unavailable(reason: HostPressureUnavailableReason): HostPressureResult {
  return { outcome: 'unavailable', reason };
}

/** A plain, non-array object that is not a Proxy; observed without touching a getter. */
function isPlainRecord(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || isProxy(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Outcome of an own-data-property read: absent, a getter (refused), or a value. */
type OwnRead = { readonly kind: 'absent' } | { readonly kind: 'refused' } | { readonly kind: 'value'; readonly value: unknown };

function readOwn(source: object, key: string | number): OwnRead {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) {
    return { kind: 'absent' };
  }
  if (!('value' in descriptor) || 'get' in descriptor || 'set' in descriptor) {
    return { kind: 'refused' };
  }
  return { kind: 'value', value: descriptor.value };
}

function isSafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_ABSOLUTE_PATH.test(value) &&
    !value.split('/').includes('..')
  );
}

interface ValidRequest {
  readonly paths: readonly string[];
  readonly lockDir: string;
  readonly slotCount: number;
}

/**
 * Validate a request through own data descriptors only (a getter or Proxy is
 * refused and never run). Cost bound: at most `MAX_PATHS` element reads.
 */
function validateRequest(request: unknown): ValidRequest | null {
  if (!isPlainRecord(request)) {
    return null;
  }
  const pathsRead = readOwn(request, 'paths');
  if (pathsRead.kind !== 'value') {
    return null;
  }
  const rawPaths = pathsRead.value;
  if (!Array.isArray(rawPaths) || isProxy(rawPaths)) {
    return null;
  }
  const length = rawPaths.length;
  if (length < 1 || length > MAX_PATHS) {
    return null;
  }
  const paths: string[] = [];
  for (let i = 0; i < length; i += 1) {
    const element = readOwn(rawPaths, i);
    if (element.kind !== 'value' || !isSafePath(element.value)) {
      return null;
    }
    paths.push(element.value);
  }
  let lockDir = DEFAULT_LOCK_DIR;
  const lockRead = readOwn(request, 'gateSlotLockDir');
  if (lockRead.kind === 'refused') {
    return null;
  }
  if (lockRead.kind === 'value' && lockRead.value !== undefined) {
    if (!isSafePath(lockRead.value)) {
      return null;
    }
    lockDir = lockRead.value;
  }
  let slotCount = DEFAULT_SLOT_COUNT;
  const countRead = readOwn(request, 'gateSlotCount');
  if (countRead.kind === 'refused') {
    return null;
  }
  if (countRead.kind === 'value' && countRead.value !== undefined) {
    const count = countRead.value;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > MAX_SLOT_COUNT) {
      return null;
    }
    slotCount = count;
  }
  return { paths, lockDir, slotCount };
}

/** The run never completed on its own terms; there is no verdict to trust. */
function runFailed(result: CommandRunResult): boolean {
  return (
    result.exitCode !== 0 ||
    result.signal !== null ||
    result.error !== undefined ||
    result.errorCode === 'spawn-error' ||
    result.errorCode === 'max-buffer'
  );
}

export class HostPressureAdapter implements HostPressurePort {
  private readonly executor: CommandExecutorPort | undefined;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;

  constructor(options: HostPressureAdapterOptions) {
    this.executor = options?.executor;
    this.timeoutMs = typeof options?.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.maxBufferBytes =
      typeof options?.maxBufferBytes === 'number' ? options.maxBufferBytes : DEFAULT_MAX_BUFFER_BYTES;
  }

  async readHostPressure(request: HostPressureRequest): Promise<HostPressureResult> {
    try {
      const executor = this.executor;
      if (executor === undefined || executor === null || typeof executor.run !== 'function') {
        return unavailable('missing-port-method');
      }
      // Budgets are refused before anything is spawned: a non-finite or
      // non-positive budget can never bound a run, so it never starts one.
      if (
        !Number.isFinite(this.timeoutMs) ||
        this.timeoutMs <= 0 ||
        !Number.isFinite(this.maxBufferBytes) ||
        this.maxBufferBytes <= 0
      ) {
        return unavailable('budget-exhausted');
      }
      const valid = validateRequest(request);
      if (valid === null) {
        return unavailable('invalid-request');
      }
      const options: CommandRunOptions = { timeoutMs: this.timeoutMs, maxBufferBytes: this.maxBufferBytes };
      const argv = [
        'sh',
        '-c',
        FIXED_PROBE_SCRIPT,
        'host-pressure',
        valid.lockDir,
        String(valid.slotCount),
        ...valid.paths,
      ];
      let result: CommandRunResult;
      try {
        result = await executor.run(argv, options);
      } catch {
        return unavailable('executor-error');
      }
      if (result.errorCode === 'timeout') {
        return unavailable('timeout');
      }
      if (runFailed(result)) {
        return unavailable('command-failed');
      }
      const stdout = result.stdout;
      if (typeof stdout !== 'string' || stdout.trim() === '' || stdout.length > this.maxBufferBytes) {
        return unavailable('empty-output');
      }
      return { outcome: 'ok', reading: parseHostPressureOutput(stdout, valid.paths) };
    } catch {
      // A revoked Proxy or a throwing getter is a refusal, never a crash.
      return unavailable('invalid-request');
    }
  }
}
