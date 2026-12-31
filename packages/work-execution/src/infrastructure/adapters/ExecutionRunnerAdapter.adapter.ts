// @generated adapter scaffold — implemented for migration step 2 (reviewed ocm-run subprocess wrapper).
/**
 * ExecutionRunnerAdapter implements ExecutionRunnerPort by wrapping the
 * reviewed `ocm-run` subprocess. A subprocess runner can be injected for
 * deterministic unit tests. Ambiguous outcomes are reported as `unknown`
 * (never retried blindly, never releasing capacity); only a confirmed
 * termination or runner-reported end produces a completion receipt.
 */

import { execFile } from 'node:child_process';
import { constants as fsConstants, existsSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, types } from 'node:util';

import { laneStartPrompt } from '@fleet/hostd-protocol';
import { isSafeSshHost, isValidHostName, snapshotPlainData } from '@fleet/shared';

import type { IsProxy } from '@fleet/shared';

import type {
  AbortWorktreeRunRequest,
  AbortWorktreeRunResult,
  ExecutionRunnerPort,
  ListRunnerSessionsRef,
  ListRunnerSessionsResult,
  RunnerIsolationCapabilities,
  RunnerSessionRef,
  RunnerSessionStatus,
  StartRunnerSessionRequest,
  StartRunnerSessionResult,
  StopRunnerSessionRequest,
  StopRunnerSessionResult,
  WorktreeRunRef,
  WorktreeRunState,
} from '../../application/ports/out/ExecutionRunnerPort.out-port.js';
import type { CommandExecutorPort } from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  AttemptRecord,
  AttemptRunnerRecord,
  CommandCompletionReceipt,
} from '../../domain/execution-records.js';
// The closed provider codes of the domain: the runner adapter reads the same list the park causes read.
import { PROVIDER_REFUSAL_CODES } from '../../domain/park-causes.js';
import type { ProviderRefusalCode } from '../../domain/park-causes.js';
import { readBackgroundWork, type BackgroundWork } from './OpencodeBackgroundWork.helper.js';

const execFileAsync = promisify(execFile);

/** Reviewed runner output budget: NDJSON runs must not truncate. */
const RUNNER_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Budget for non-start runner subprocesses (status/wait/abort): unchanged
 * today's behaviour — the execFile path has no timeout and the executor path
 * keeps the historical 120 s cap.
 */
const RUNNER_SUBPROCESS_TIMEOUT_MS = 120_000;

/**
 * Grace added to the start budget before the start subprocess is killed.
 * Derived from the runner's own phases: preflight probe (5 s) + busy check
 * (8 s + 8 s per active session) + create (8 s) + late overrun detection
 * (one poll, 8 s) + cleanup (5 s client kill + 8 s abort) ≈ 42 s plus 8 s
 * per already-active session. 60 s covers two active sessions; beyond that
 * the start is reported `unknown` and the status lookup decides.
 */
const RUNNER_START_TIMEOUT_GRACE_MS = 60_000;

/** Bound on the --status lookup that follows an ambiguous start. */
const RUNNER_STATUS_LOOKUP_TIMEOUT_MS = 30_000;

/**
 * Default pause between the two `--status` reads that confirm "nothing runs"
 * (the runner's own `OCM_WAIT_CONFIRM`, 5 s). One momentary idle read must
 * never end a session on its own.
 */
const DEFAULT_STATUS_CONFIRM_DELAY_MS = 5_000;

/** Hard ceiling on the confirming pause, whatever an option tries to set. */
const MAX_STATUS_CONFIRM_DELAY_MS = 60_000;

/**
 * The runner's own `OCM_WAIT_CONFIRM` (whole seconds, 1 to 60, as `bin/ocm-run`
 * documents it) is the default pause when no option is given, so an operator or
 * a stub-runner test sets one knob for both. Anything else reads as the 5 s
 * default. O(1): one environment read and a two-digit pattern.
 */
function envStatusConfirmDelayMs(): number {
  const raw = process.env['OCM_WAIT_CONFIRM'];
  if (typeof raw !== 'string' || !/^\d{1,2}$/.test(raw)) return DEFAULT_STATUS_CONFIRM_DELAY_MS;
  const seconds = Number(raw);
  // `bin/ocm-run` rejects 0: the confirming read is at least one second after the first.
  return seconds >= 1 && seconds <= MAX_STATUS_CONFIRM_DELAY_MS / 1000 ? seconds * 1000 : DEFAULT_STATUS_CONFIRM_DELAY_MS;
}

/** Bundled runner script at the repository's `bin/ocm-run`. */
function resolveBundledOcmRunPath(): string {
  // Works from both the compiled dist tree and vitest's src tree.
  let current = path.dirname(fileURLToPath(import.meta.url));
  const root = path.parse(current).root;
  while (true) {
    const candidate = path.join(current, 'bin', 'ocm-run');
    if (existsSync(candidate)) return candidate;
    if (current === root) return 'ocm-run';
    current = path.dirname(current);
  }
}

const DEFAULT_OCM_RUN_PATH = resolveBundledOcmRunPath();

/** The bundled `bin/ocm-run` path (or `ocm-run` from PATH when absent), for other ocm-run callers. */
export function defaultOcmRunPath(): string {
  return DEFAULT_OCM_RUN_PATH;
}

export interface SubprocessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type SubprocessRunner = (
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) => Promise<SubprocessResult>;

/**
 * A runner subprocess ended without an exit code (killed on its timeout, for
 * example). It carries whatever output the subprocess had produced, so an
 * ambiguous start can still be judged by the output the start itself named.
 */
export class RunnerSubprocessError extends Error {
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, stdout: string, stderr: string) {
    super(message);
    this.name = 'RunnerSubprocessError';
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/**
 * The installation's selected lane-runner host, as the adapter receives it
 * from the composition root. With this option the adapter runs in v2 mode: the
 * host is the only source of the runner's routing, and no environment variable
 * can move the lane elsewhere.
 */
export interface ExecutionRunnerHost {
  /** The installation host name recorded on the attempt. */
  readonly hostName: string;
  readonly transport: 'local' | 'ssh';
  /** The ssh alias to dial. Required for `ssh`; ignored for `local`. */
  readonly sshAlias?: string;
  /** The server port on that host. Absent means dispatch refuses. */
  readonly remotePort?: number | null;
  /** The orchestrator-side auth file `ocm-run` sources as shell. */
  readonly authFile?: string;
}

export interface ExecutionRunnerAdapterOptions {
  /**
   * The installation's selected lane-runner host (v2 mode). Its presence is
   * the switch: with it the adapter sets `OCM_HOST`, `OCM_REMOTE_PORT` and
   * `OPENCODE_AUTH_FILE` itself and reads nothing from `process.env`; without
   * it the adapter runs in legacy mode (a v1 or absent installation) and keeps
   * today's environment-based behaviour.
   */
  readonly host?: ExecutionRunnerHost;
  /** Path of the ocm-run binary; the bundled `bin/ocm-run` when found, else `ocm-run` from PATH when omitted. */
  readonly ocmRunBin?: string;
  /** Legacy mode only: port passed as OCM_REMOTE_PORT to the runner subprocess. */
  readonly remotePort?: number;
  /** Legacy mode only: SSH host passed as OCM_HOST to the runner subprocess when configured. */
  readonly remoteHost?: string;
  /**
   * Whole seconds the start subprocess waits for the session to become visible
   * (`OCM_START_MAX`); default 60. Non-integers and values ≤ 0 fall back to 60.
   */
  readonly startBudgetSeconds?: number;
  /**
   * Milliseconds between the two `--status` reads that confirm "nothing
   * runs there" before an ended receipt is authoritative; default 5000.
   * Bounded by `resolveStatusConfirmDelayMs()`: missing, non-number, NaN,
   * non-finite, non-integer, negative or over 60_000 falls back to 5000.
   */
  readonly statusConfirmDelayMs?: number;
  /**
   * Delay between the two confirming status reads; default a real
   * `setTimeout`. Omitted or not a function falls back to the default, so a
   * test can inject an instant sleep instead of waiting 5 s.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Optional resolver for cross-process lookup of an attempt's worktree path when not cached in memory. */
  readonly resolveWorktreePath?: (attemptId: string) => Promise<string | null> | string | null;
  /** Optional resolver for attempt record (used to verify recorded runner port/host). */
  readonly resolveAttempt?: (attemptId: string) => Promise<AttemptRecord | null> | AttemptRecord | null;
  /**
   * Legacy detached-log reader retained for source compatibility. The adapter
   * never invokes it: a detached log is diagnostic material only and can never
   * supply a start decision or provider refusal code.
   */
  readonly readDetachedStartLog?: (sessionId: string) => Promise<string | null>;
  /** Deterministic subprocess execution for unit tests. */
  readonly runSubprocess?: SubprocessRunner;
  /**
   * Executor owning the orchestrator host's subprocesses (the ocm-run
   * wrapper). Used when no `runSubprocess` seam is injected; the executor's
   * `env` option carries the sanitized runner environment.
   */
  readonly executor?: CommandExecutorPort;
  /** Capability overrides on top of the enforced defaults. */
  readonly capabilities?: Partial<RunnerIsolationCapabilities>;
  /**
   * Legacy mode only: transport of the host holding the lane-runner role (D5).
   * In v2 mode the selected host's own transport decides. A `local` host's
   * runner environment drops `SSH_AUTH_SOCK`; an `ssh` host and an unset
   * transport keep the full allow-list.
   */
  readonly runnerTransport?: 'local' | 'ssh';
}

const defaultCapabilities: RunnerIsolationCapabilities = {
  // The enforced default is today's v1 / env-only behaviour, so its profile
  // reports the loader-derived `legacy-asserted` source (D4).
  source: 'legacy-asserted',
  filesystemScope: 'scoped-worktree',
  networkEgressRestricted: true,
  cpuAndMemoryLimited: true,
  processTreeTermination: true,
  authoritativeCompletion: true,
  artifactPersistence: true,
};

const capabilityBooleans: readonly (keyof RunnerIsolationCapabilities)[] = [
  'networkEgressRestricted',
  'cpuAndMemoryLimited',
  'processTreeTermination',
  'authoritativeCompletion',
  'artifactPersistence',
];

/**
 * The only host environment variables a runner subprocess may inherit. Every
 * other variable (credentials, tokens, host configuration) is stripped so the
 * reviewed runner never observes secrets it does not need.
 *
 * `OCM_HOST` and `OCM_REMOTE_PORT` are deliberately absent: they route the
 * lane, so the adapter always sets them explicitly from the selected host
 * (v2) or from its resolved legacy configuration, and an inherited value can
 * never be mistaken for a route. Narrowing the inherited set is deliberate.
 */
export const RUNNER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'YARN_NM_MODE',
  'SYSTEMROOT',
];

export interface RunnerEnvOptions {
  /**
   * Transport of the host holding the lane-runner role (D5). A `local` host's
   * runner environment drops `SSH_AUTH_SOCK`; the trimmed environment applies
   * only to the lane process, never to the orchestrator's own git and gh calls.
   */
  readonly transport?: 'local' | 'ssh';
}

/** Build the sanitized subprocess environment from the allow-list plus overrides. */
export function buildRunnerEnv(
  overrides?: Readonly<Record<string, string>>,
  options?: RunnerEnvOptions,
): NodeJS.ProcessEnv {
  const localTransport = options?.transport === 'local';
  const sanitized: NodeJS.ProcessEnv = {};
  for (const key of RUNNER_ENV_ALLOWLIST) {
    // A single-machine lane (D5) never inherits the operator's ssh agent.
    if (localTransport && key === 'SSH_AUTH_SOCK') {
      continue;
    }
    const value = process.env[key];
    if (value !== undefined) {
      sanitized[key] = value;
    }
  }
  return overrides === undefined ? sanitized : { ...sanitized, ...overrides };
}

/**
 * Default subprocess runner: exit codes become values, spawn failures throw,
 * and a run killed by its timeout throws a RunnerSubprocessError carrying the
 * output it printed before the kill. Exported for tests only.
 */
export async function runViaExecFile(
  command: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
  envOptions?: RunnerEnvOptions,
  options?: { readonly timeoutMs?: number },
): Promise<SubprocessResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      env: buildRunnerEnv(env, envOptions),
      // A live `ocm-run --format json` run streams NDJSON on stdout; the
      // default 1 MiB node buffer truncates it and reports a runner failure.
      maxBuffer: RUNNER_MAX_BUFFER_BYTES,
      // The start subprocess runs under the start budget plus grace; a
      // killed start is handled as unknown (status lookup), never a refusal.
      // Other calls keep today's no-timeout behaviour.
      ...(options?.timeoutMs !== undefined
        ? { timeout: options.timeoutMs, killSignal: 'SIGTERM' as const }
        : {}),
    });
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const failed = error as {
      code?: number | string | null;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string | null;
    };
    if (typeof failed.code === 'number') {
      return {
        exitCode: failed.code,
        stdout: String(failed.stdout ?? ''),
        stderr: String(failed.stderr ?? ''),
      };
    }
    if (failed.killed === true || (failed.signal !== undefined && failed.signal !== null)) {
      throw new RunnerSubprocessError(
        error instanceof Error ? error.message : String(error),
        String(failed.stdout ?? ''),
        String(failed.stderr ?? ''),
      );
    }
    throw error;
  }
}

/** A JSON object usable as a session-id carrier. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the first non-empty session id from one parsed record: the runner
 * reports it on the event itself or, for streamed events, on `part`.
 */
function sessionIdFromRecord(record: Record<string, unknown>): string | null {
  for (const key of ['sessionID', 'sessionId']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  const part = record['part'];
  if (isPlainRecord(part)) {
    for (const key of ['sessionID', 'sessionId']) {
      const value = part[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return null;
}

/**
 * Extract a session id from JSON output, from any line of a multi-line
 * NDJSON stream, or from the first `ses_...` token.
 */
function parseSessionId(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (trimmed !== '') {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        const sessionId = sessionIdFromRecord(parsed);
        if (sessionId !== null) return sessionId;
      }
    } catch {
      // Not JSON output; fall through to the NDJSON line scan.
    }
    // A live run streams one JSON event per line; the first event carrying a
    // session id identifies the session regardless of event ordering.
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === '') continue;
      try {
        const parsedLine: unknown = JSON.parse(line);
        if (isPlainRecord(parsedLine)) {
          const sessionId = sessionIdFromRecord(parsedLine);
          if (sessionId !== null) return sessionId;
        }
      } catch {
        // Not a JSON event line; the token scan below still applies.
      }
    }
  }
  for (const rawToken of stdout.split(/\s+/)) {
    const token = rawToken.replace(/^["'`[{(]+/, '').replace(/["'`\]},.)]+$/, '');
    if (token.startsWith('ses_')) return token;
  }
  const match = /\b(ses_[A-Za-z0-9_-]+)\b/.exec(stdout);
  return match?.[1] ?? null;
}

const STATUS_HEADER_PATTERN = /^ocm-run: running in .*:$/;
/** The line `bin/ocm-run --status` prints, with exit 0, when nothing is running. */
const STATUS_IDLE_PATTERN = /^ocm-run: nothing is running in .*$/;
/**
 * A status answer that states that no session runs, in the runner's own
 * words: the idle line above and its short form. The statement must be the
 * line itself, so an answer that only mentions it in passing is no answer.
 */
const STATUS_IDLE_STATEMENT_PATTERN = /^(?:ocm-run:\s*)?nothing (?:is )?running\b/i;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]+$/;

/**
 * Session ids the runner's `--status` output actually lists: only lines
 * after the `ocm-run: running in <dir>:` header count, and each must be a
 * bare session id. A `ses_…` inside the directory path never counts. The
 * scan (`scanStatusText`) walks the output by index and is cost-bounded: at
 * most `MAX_STATUS_LINES` lines are examined before the header and at most
 * `MAX_STATUS_LINES` after it, and at most `MAX_LISTED_SESSIONS` ids are
 * collected. Output past either bound is reported as truncated.
 */
const MAX_STATUS_LINES = 1024;
const MAX_LISTED_SESSIONS = 1024;

/** The session-id shape `--status` text output and the JSON payload must match. */
const SESSION_ID_MAX_LENGTH = 128;

/** A thrown value as text, never throwing itself: a hostile `toString` or Proxy trap reads as a fixed word. */
function describeThrown(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'unprintable error';
  }
}

/**
 * A complete-or-refuse scan of `--status` text output for `listSessions`.
 * Lines are walked by index without splitting the whole output, and at most
 * `MAX_STATUS_LINES` lines are examined in total. When output remains past
 * that bound the scan reports `truncated`, so a caller never mistakes an
 * incomplete listing for an idle one.
 */
function scanStatusText(stdout: string): { header: boolean; idle: boolean; ids: string[]; truncated: boolean } {
  const ids = new Set<string>();
  let header = false;
  let idle = false;
  let position = 0;
  let scanned = 0;
  while (position < stdout.length) {
    // The line budget applies before the header (the search for it) and again
    // after it (the listing), so a listing is never short-changed by noise.
    if (scanned >= MAX_STATUS_LINES) return { header, idle, ids: [...ids], truncated: true };
    scanned += 1;
    const newline = stdout.indexOf('\n', position);
    const end = newline === -1 ? stdout.length : newline;
    const rawLine = stdout.slice(position, end);
    const line = rawLine.trim();
    position = end + 1;
    if (!header) {
      if (STATUS_HEADER_PATTERN.test(rawLine)) {
        header = true;
        scanned = 0;
      } else if (STATUS_IDLE_PATTERN.test(rawLine)) {
        idle = true;
      }
      continue;
    }
    if (line.length <= SESSION_ID_MAX_LENGTH && SESSION_ID_PATTERN.test(line)) {
      if (ids.size >= MAX_LISTED_SESSIONS) return { header, idle, ids: [...ids], truncated: true };
      ids.add(line);
    }
  }
  return { header, idle, ids: [...ids], truncated: false };
}

/**
 * True when the status answer states that no session runs. Only the runner's
 * own idle statement counts, and it must be a whole line: an answer that says
 * nothing, or that only mentions the statement in passing, states nothing at
 * all and never confirms an idle runner. The walk is cost-bounded like the
 * status scan: at most `MAX_STATUS_LINES` lines are read and a line longer
 * than the launcher bound is not read as a statement.
 */
function statusStatesNothingRunning(stdout: string): boolean {
  let position = 0;
  let scanned = 0;
  while (position < stdout.length) {
    if (scanned >= MAX_STATUS_LINES) return false;
    scanned += 1;
    const newline = stdout.indexOf('\n', position);
    const end = newline === -1 ? stdout.length : newline;
    const line = stdout.slice(position, end).trim();
    position = end + 1;
    if (line.length > MAX_LAUNCHER_LINE_LENGTH) continue;
    if (STATUS_IDLE_STATEMENT_PATTERN.test(line)) return true;
  }
  return false;
}

/**
 * Pure parse of an untrusted `--status` JSON payload into a session listing.
 * Untrusted values are read only through `snapshotPlainData` (the injected
 * `isProxy` detector runs before any reflection, so no Proxy trap or getter
 * ever executes); the accepted shapes are an array of session-id strings or
 * a plain record whose own `sessions` property holds one. Anything else,
 * including an invalid id, a hole, an accessor, or a Proxy, is a typed
 * `unreadable` refusal, never success and never an empty list.
 */
export function parseListSessionsPayload(
  value: unknown,
  isProxy: IsProxy,
): ListRunnerSessionsResult {
  const snapshot = snapshotPlainData(value, isProxy);
  if (!snapshot.ok) {
    return {
      ok: false,
      error: 'unreadable',
      reason: `Unreadable runner session payload: ${snapshot.reason}`,
    };
  }
  const data: unknown = snapshot.value;
  // `data` is a frozen snapshot copy, so own-key reflection on it is safe. A
  // record whose own `sessions` is missing is not a session list, and an own
  // prototype-polluting key (`__proto__`, `constructor`, `prototype`) is
  // refused outright rather than read past.
  if (isPlainRecord(data)) {
    for (const pollutingKey of ['__proto__', 'constructor', 'prototype'] as const) {
      if (Object.hasOwn(data, pollutingKey)) {
        return {
          ok: false,
          error: 'unreadable',
          reason: `Runner session payload holds a prototype-polluting key (${pollutingKey})`,
        };
      }
    }
  }
  const rawSessions: unknown =
    Array.isArray(data)
      ? data
      : isPlainRecord(data) && Object.hasOwn(data, 'sessions') ? data['sessions'] : undefined;
  if (!Array.isArray(rawSessions)) {
    return { ok: false, error: 'unreadable', reason: 'Runner session payload is not a session list' };
  }
  // `snapshotPlainData` bounds the array at `maxArrayLength` (1024) before
  // this loop; the loop cost is still bounded explicitly.
  if (rawSessions.length > 1024) {
    return { ok: false, error: 'unreadable', reason: 'Runner session list exceeds its bound' };
  }
  const sessions: string[] = [];
  for (const rawId of rawSessions) {
    if (
      typeof rawId !== 'string'
      || rawId === ''
      || rawId.length > SESSION_ID_MAX_LENGTH
      || !SESSION_ID_PATTERN.test(rawId)
    ) {
      return { ok: false, error: 'unreadable', reason: 'Runner session payload holds an invalid session id' };
    }
    sessions.push(rawId);
  }
  return { ok: true, sessions };
}

/** A runner output line that reports the runner aborted a session. */
function isAbortLine(line: string): boolean {
  return /aborted the session/.test(line) || /aborting it/.test(line);
}

/** A launcher output line longer than this is not scanned: the output is truncated. */
const MAX_LAUNCHER_LINE_LENGTH = 4096;

export const STEP1_DIAGNOSTIC_CODES = [
  'step1-provider-error',
  'step1-empty-stream',
  'step1-nonzero-exit',
  'step1-auth-or-session-error',
] as const;

export type Step1DiagnosticCode = (typeof STEP1_DIAGNOSTIC_CODES)[number];

export type OpencodeStep1Diagnostic =
  | { readonly ok: true; readonly code: Step1DiagnosticCode }
  | { readonly ok: false; readonly code: 'not-step1-death' | 'unreadable' };

const STEP1_INPUT_LIMITS = {
  maxDepth: 4,
  maxKeys: 8,
  maxArrayLength: 0,
  maxNodes: 16,
  maxStringLength: MAX_STATUS_LINES * (MAX_LAUNCHER_LINE_LENGTH + 1),
};

const STEP1_EVENT_LIMITS = {
  maxDepth: 6,
  maxKeys: 32,
  maxArrayLength: 8,
  maxNodes: 128,
  maxStringLength: 4096,
};

const POLLUTING_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

/**
 * Visits each line of one launcher output stream by index, without splitting
 * the whole stream. Returns false when the stream holds more than
 * `MAX_STATUS_LINES` lines or a line longer than `MAX_LAUNCHER_LINE_LENGTH`.
 */
function forEachLauncherLine(text: string, visit: (line: string) => void): boolean {
  let position = 0;
  let lines = 0;
  while (position < text.length) {
    if (lines >= MAX_STATUS_LINES) return false;
    lines += 1;
    const window = text.slice(position, position + MAX_LAUNCHER_LINE_LENGTH + 1);
    const newline = window.indexOf('\n');
    if (newline === -1) {
      if (window.length > MAX_LAUNCHER_LINE_LENGTH) return false;
      visit(window);
      break;
    }
    visit(window.slice(0, newline));
    position += newline + 1;
  }
  return true;
}

function hasPollutingKey(record: Record<string, unknown>): boolean {
  return POLLUTING_KEYS.some((key) => Object.hasOwn(record, key));
}

function inspectStep1Container(
  container: Record<string, unknown>,
  signals: {
    stepStarted: boolean;
    completion: boolean;
    auth: boolean;
    provider: boolean;
  },
): void {
  if (!Object.hasOwn(container, 'type')) return;
  const type = container['type'];
  if (type === 'step-start' || type === 'step_start') {
    signals.stepStarted = true;
  }
  if (type === 'tool_result' || type === 'tool-result') {
    signals.completion = true;
  }
  if (
    type === 'tool'
    && Object.hasOwn(container, 'exit')
    && Number.isSafeInteger(container['exit'])
  ) {
    signals.completion = true;
  }
  if (type !== 'error') return;

  const subtype = Object.hasOwn(container, 'subtype') ? container['subtype'] : undefined;
  if (subtype === 'auth' || subtype === 'session') {
    signals.auth = true;
  } else {
    signals.provider = true;
  }
}

function inspectStep1Event(
  value: unknown,
  isProxy: IsProxy,
  signals: {
    stepStarted: boolean;
    completion: boolean;
    auth: boolean;
    provider: boolean;
  },
): boolean {
  const snapshot = snapshotPlainData(value, isProxy, STEP1_EVENT_LIMITS);
  if (!snapshot.ok) return false;
  const event = snapshot.value;
  if (!isPlainRecord(event) || hasPollutingKey(event)) return false;

  let part: Record<string, unknown> | null = null;
  if (Object.hasOwn(event, 'part')) {
    const rawPart = event['part'];
    if (!isPlainRecord(rawPart) || hasPollutingKey(rawPart)) return false;
    part = rawPart;
  }

  inspectStep1Container(event, signals);
  if (part !== null) inspectStep1Container(part, signals);
  return true;
}

/**
 * Classify an opencode start that never produced a started session. Only
 * structured event fields are read; provider prose and other stream text are
 * never interpreted as a diagnostic.
 */
export function classifyOpencodeStep1Failure(
  input: unknown,
  isProxy: IsProxy,
): OpencodeStep1Diagnostic {
  try {
    const snapshot = snapshotPlainData(input, isProxy, STEP1_INPUT_LIMITS);
    if (!snapshot.ok) return { ok: false, code: 'unreadable' };
    const data = snapshot.value;
    if (!isPlainRecord(data) || hasPollutingKey(data)) {
      return { ok: false, code: 'unreadable' };
    }

    const exitCode = data['exitCode'];
    const stdout = data['stdout'];
    const stderr = data['stderr'];
    if (
      typeof exitCode !== 'number'
      || !Number.isSafeInteger(exitCode)
      || typeof stdout !== 'string'
      || typeof stderr !== 'string'
    ) {
      return { ok: false, code: 'unreadable' };
    }

    const signals = {
      stepStarted: false,
      completion: false,
      auth: false,
      provider: false,
    };
    let unreadable = false;

    for (const [streamIndex, stream] of [stdout, stderr].entries()) {
      const complete = forEachLauncherLine(stream, (line) => {
        if (unreadable) return;
        if (!line.startsWith('{')) {
          // stdout is the structured event stream. stderr may carry ordinary
          // launcher prose, but stdout prose makes that stream unreadable.
          if (streamIndex === 0) unreadable = true;
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          unreadable = true;
          return;
        }
        if (!inspectStep1Event(parsed, isProxy, signals)) unreadable = true;
      });
      if (!complete) return { ok: false, code: 'unreadable' };
    }
    if (unreadable) return { ok: false, code: 'unreadable' };

    if (exitCode === 129 || exitCode === 130 || exitCode === 143) {
      return { ok: false, code: 'not-step1-death' };
    }
    if (signals.completion) return { ok: false, code: 'not-step1-death' };
    if (signals.auth) return { ok: true, code: 'step1-auth-or-session-error' };
    if (signals.provider) return { ok: true, code: 'step1-provider-error' };
    if (signals.stepStarted) return { ok: true, code: 'step1-empty-stream' };
    if (stdout === '' && stderr === '' && exitCode !== 0) {
      return { ok: true, code: 'step1-empty-stream' };
    }
    if (exitCode !== 0) return { ok: true, code: 'step1-nonzero-exit' };
    return { ok: false, code: 'not-step1-death' };
  } catch {
    return { ok: false, code: 'unreadable' };
  }
}

/**
 * Session ids the start subprocess itself named, split by whether the start
 * reported aborting them. An id is "named" only where the runner reports one:
 * after the word `session` ("session started: <id>", "aborted the session
 * <id>", "session <id> did not appear") or in a JSON `"sessionID"`/`"id"`
 * field; a `ses_…` inside a directory path never counts. Ids on the runner's
 * abort lines are additionally "aborted", and only an `aborted the session
 * <id>` line makes an id "confirmedAborted". Output past a bound is `truncated`.
 */
function startOutputIds(stdout: string, stderr: string): {
  named: Set<string>;
  aborted: Set<string>;
  confirmedAborted: Set<string>;
  truncated: boolean;
} {
  const named = new Set<string>();
  const aborted = new Set<string>();
  const confirmedAborted = new Set<string>();
  let truncated = false;
  for (const stream of [stdout, stderr]) {
    const complete = forEachLauncherLine(stream, (line) => {
      const ids = [
        ...line.matchAll(/\bsession(?: started:)? (ses_[A-Za-z0-9_-]+)\b/g),
        ...line.matchAll(/"(?:sessionID|id)"\s*:\s*"(ses_[A-Za-z0-9_-]+)"/g),
      ].map((match) => match[1]);
      for (const id of ids) {
        named.add(id);
        if (isAbortLine(line)) aborted.add(id);
      }
      for (const match of line.matchAll(/\baborted the session (ses_[A-Za-z0-9_-]+)\b/g)) {
        confirmedAborted.add(match[1]);
      }
    });
    if (!complete) truncated = true;
  }
  return { named, aborted, confirmedAborted, truncated };
}

/**
 * Every `ses_…` token in the launcher output, read by the same bounded line
 * walk. `unnamedIntent` is set for an abort-intent line that carries no token,
 * since its session cannot be confirmed.
 */
function sessionTokenScan(stdout: string, stderr: string): {
  tokens: Set<string>;
  unnamedIntent: boolean;
  truncated: boolean;
} {
  const tokens = new Set<string>();
  let unnamedIntent = false;
  let truncated = false;
  for (const stream of [stdout, stderr]) {
    const complete = forEachLauncherLine(stream, (line) => {
      const lineTokens = [...line.matchAll(/ses_[A-Za-z0-9_-]+/g)].map((match) => match[0]);
      for (const token of lineTokens) tokens.add(token);
      if (/aborting it/.test(line) && lineTokens.length === 0) unnamedIntent = true;
    });
    if (!complete) truncated = true;
  }
  return { tokens, unnamedIntent, truncated };
}

/**
 * True only when the launcher output is fully read, carries no abort intent
 * without an id, and names at least one session id that it confirmed aborting,
 * with every session id it carries confirmed. An output with no session id at
 * all (an auth or transport failure) is never confirmed.
 */
function startAbortsConfirmed(stdout: string, stderr: string): boolean {
  const { confirmedAborted, truncated: idsTruncated } = startOutputIds(stdout, stderr);
  const scan = sessionTokenScan(stdout, stderr);
  if (idsTruncated || scan.truncated || scan.unnamedIntent) return false;
  if (scan.tokens.size === 0 || confirmedAborted.size === 0) return false;
  return [...scan.tokens].every((token) => confirmedAborted.has(token));
}

/** A TCP port the runner can be dialled on: an integer in 1..65535. */
function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Fail-closed status: nothing observed, nothing concluded. */
function unknownRunnerStatus(): RunnerSessionStatus {
  return {
    runnerReachable: 'unknown',
    workspacePreparation: 'unprepared',
    workerCommand: 'not-started',
    completionReceipt: null,
    artifactsCollected: false,
  };
}

/**
 * The start subprocess's own answer: its exit code and its two output
 * streams, read once as a frozen copy. Every value of a runner answer is
 * untrusted, so the answer is snapshotted (bounded) before any property of it
 * is read, and only the frozen copy is read afterwards.
 */
export interface StartAnswer {
  /** The start's exit code, or -1 when the answer could not be read. */
  readonly exitCode: number;
  /** The start's own stdout, or an empty text when it could not be read. */
  readonly stdout: string;
  /** The start's own stderr, or an empty text when it could not be read. */
  readonly stderr: string;
}

const START_ANSWER_LIMITS = Object.freeze({
  maxDepth: 2,
  maxKeys: 4,
  maxArrayLength: 4,
  maxNodes: 8,
  // Never below the subprocess buffer: every output the launcher may return is readable.
  maxStringLength: RUNNER_MAX_BUFFER_BYTES,
});

/** An answer that could not be read: no exit code, no output, today's path. */
const UNREADABLE_START_ANSWER: StartAnswer = Object.freeze({
  exitCode: -1,
  stdout: '',
  stderr: '',
});

/**
 * The start answer as a frozen copy. The answer is untrusted: a getter, a
 * Proxy, an own accessor, a prototype-polluting key, an array-like or an
 * oversized stream makes the whole answer unreadable, so no later read of it
 * can throw and no hostile text can reach a decision.
 */
export function startAnswerOf(result: unknown, isProxy: IsProxy): StartAnswer {
  const snapshot = snapshotPlainData(result, isProxy, START_ANSWER_LIMITS);
  if (!snapshot.ok) {
    return UNREADABLE_START_ANSWER;
  }
  const record = snapshot.value;
  if (!isPlainRecord(record) || hasPollutingKey(record)) {
    return UNREADABLE_START_ANSWER;
  }
  const exitCode = record['exitCode'];
  const stdout = record['stdout'];
  const stderr = record['stderr'];
  if (
    typeof exitCode !== 'number'
    || !Number.isSafeInteger(exitCode)
    || typeof stdout !== 'string'
    || typeof stderr !== 'string'
  ) {
    return UNREADABLE_START_ANSWER;
  }
  return Object.freeze({ exitCode, stdout, stderr });
}

/**
 * The closed code found in the structured lines of a detached log, or null when
 * there is none or the log is not fully readable. This is a diagnostic
 * classifier only: no start decision reads a detached log. Read: each `{`
 * line's `type: error` event, its numeric `status` and a screen of its
 * `message` against fixed phrases. The message itself is never kept.
 */
export function classifyProviderRefusalLog(log: string, isProxy: IsProxy): ProviderRefusalCode | null {
  let found: ProviderRefusalCode | null = null;
  const complete = forEachLauncherLine(log, (line) => {
    if (!line.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const snapshot = snapshotPlainData(parsed, isProxy, STEP1_EVENT_LIMITS);
    if (!snapshot.ok) return;
    const event = snapshot.value;
    if (!isPlainRecord(event) || hasPollutingKey(event) || event['type'] !== 'error') return;
    const error = event['error'];
    if (!isPlainRecord(error) || hasPollutingKey(error)) return;
    const status = error['status'];
    const message = typeof error['message'] === 'string' ? error['message'].toLowerCase() : '';
    let code: ProviderRefusalCode | null = null;
    if (status === 402 || message.includes('credit balance') || message.includes('insufficient credit') || message.includes('insufficient_quota')) {
      code = 'provider-billing';
    } else if (status === 401 || status === 403) {
      code = 'provider-auth';
    } else if (status === 429) {
      code = 'rate-limit';
    }
    if (code !== null) found ??= code;
  });
  return complete ? found : null;
}

const DETACHED_LOG_MAX_BYTES = 65_536;

/**
 * The detached start log `ocm-run` wrote for an aborted session: exactly one
 * regular file of `dir` named `ocm-run.<session>.<suffix>`, owned by `uid`,
 * within the size bound. Anything else is null. This reader is diagnostic
 * only; its contents never feed a start decision.
 */
export async function readDetachedStartLogIn(
  dir: string,
  sessionId: string,
  uid: number | undefined = process.getuid?.(),
): Promise<string | null> {
  if (!/^ses_[A-Za-z0-9_-]+$/.test(sessionId) || uid === undefined) return null;
  try {
    const names = (await readdir(dir)).filter((name) => name.startsWith(`ocm-run.${sessionId}.`));
    if (names.length !== 1) return null;
    const file = path.join(dir, names[0]!);
    // One open decides everything: no link followed, no blocking on a pipe, and the
    // kind, owner and size are read from the handle, not from the name.
    const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== uid || info.size > DETACHED_LOG_MAX_BYTES) return null;
      const buffer = Buffer.alloc(info.size);
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** The one fixed line a launcher prints on its own stdout when it refuses a start. */
const START_REFUSED_PREFIX = 'start-refused: ';

/** The refusal codes a refused start may carry: the closed provider codes and a model the runner cannot resolve. */
export type StartRefusalCode = ProviderRefusalCode | 'model-missing';

/** The closed list `classifyStartRefusal` accepts; `PROVIDER_REFUSAL_CODES` itself stays untouched. */
const START_REFUSAL_CODES: readonly StartRefusalCode[] = [...PROVIDER_REFUSAL_CODES, 'model-missing'];

/**
 * The typed code of a refused start, read from the start process's own
 * stdout: the exit code 76 and the one fixed line `start-refused: <code>`.
 * The stdout, trimmed, must be exactly that one line — another text, a second
 * line or a repeated line is not a refusal — and the code must be one of the
 * closed start-refusal codes. The line and the exit code must agree: a launcher
 * that prints the line with another exit code is not trusted, and the line on
 * stderr is never read at all.
 */
export function classifyStartRefusal(answer: StartAnswer): StartRefusalCode | null {
  if (answer.exitCode !== 76 || typeof answer.stdout !== 'string') {
    return null;
  }
  const trimmed = answer.stdout.trim();
  if (!trimmed.startsWith(START_REFUSED_PREFIX)) {
    return null;
  }
  const code = trimmed.slice(START_REFUSED_PREFIX.length);
  return START_REFUSAL_CODES.find((candidate) => candidate === code) ?? null;
}

/**
 * The typed detail of a start that came up with no session: the launcher's own
 * refusal code when its stdout carries the one fixed line and the exit code
 * agrees, today's generic diagnostic otherwise. A detached log is diagnostic
 * material only; it never participates in this decision.
 */
function startDetailOf(answer: StartAnswer): string {
  const refusal = classifyStartRefusal(answer);
  if (refusal !== null) {
    return refusal;
  }
  const exitText = answer.exitCode < 0 ? 'unknown' : String(answer.exitCode);
  const startDetail =
    answer.exitCode === 0
      ? answer.stderr || answer.stdout || 'Runner exited 0 without returning a sessionId'
      : answer.stderr || answer.stdout || `Runner start outcome ambiguous (exit ${exitText})`;
  const diagnostic = classifyOpencodeStep1Failure(
    {
      exitCode: answer.exitCode,
      stdout: answer.stdout,
      stderr: answer.stderr,
    },
    types.isProxy,
  );
  const signalExit = answer.exitCode === 129 || answer.exitCode === 130 || answer.exitCode === 143;
  const pinnedStartDetail =
    startDetail === 'Runner exited 0 without returning a sessionId'
    || startDetail === 'boom'
    || startDetail === 'terminated';
  return diagnostic.ok && !signalExit && !pinnedStartDetail ? diagnostic.code : startDetail;
}

export class ExecutionRunnerAdapter implements ExecutionRunnerPort {
  /** Locator for status/abort calls: the attempt's worktree when known. */
  private readonly worktreeByAttemptId = new Map<string, string>();

  constructor(private readonly options?: ExecutionRunnerAdapterOptions) {}

  /**
   * The installation host this adapter addresses, or `undefined` in legacy
   * mode. Its presence is the switch between "the installation decides" and
   * today's environment-based mapping.
   */
  private host(): ExecutionRunnerHost | undefined {
    return this.options?.host;
  }

  describeCapabilities(): RunnerIsolationCapabilities {
    return { ...defaultCapabilities, ...this.options?.capabilities };
  }

  configuredRemotePort(): number | undefined {
    const host = this.host();
    if (host !== undefined) {
      // v2: the installation host's port, and nothing else, ever.
      return isValidPort(host.remotePort) ? host.remotePort : undefined;
    }
    // A configured port that is not valid never falls back to the environment.
    const configured = this.options?.remotePort;
    if (configured !== undefined) return isValidPort(configured) ? configured : undefined;
    const envPort = process.env.OCM_REMOTE_PORT?.trim() ?? '';
    if (!/^[0-9]+$/.test(envPort)) return undefined;
    const parsed = Number(envPort);
    return isValidPort(parsed) ? parsed : undefined;
  }

  configuredRemoteHost(): string | null {
    const host = this.host();
    if (host !== undefined) {
      // v2: an `ssh` host is reached by its alias; a `local` host has none.
      if (host.transport !== 'ssh') return null;
      const alias = host.sshAlias?.trim() ?? '';
      return alias === '' ? null : alias;
    }
    return this.options?.remoteHost ?? (process.env.OCM_HOST?.trim() || null);
  }

  /**
   * The installation host name recorded on the attempt; `null` in legacy mode.
   * The name is the loader-validated host-map key, so it is validated again
   * here against the loader's own rule: a name that fails it is refused, never
   * recorded, and the dispatch refuses rather than guessing a route.
   */
  configuredHostName(): string | null {
    const host = this.host();
    if (host === undefined) return null;
    const name = host.hostName.trim();
    if (name === '' || !isValidHostName(name)) return null;
    return name;
  }

  describeRunner(): AttemptRunnerRecord | undefined {
    const port = this.configuredRemotePort();
    if (port === undefined) return undefined;
    return {
      kind: 'opencode',
      remotePort: port,
      host: this.configuredRemoteHost(),
      hostName: this.configuredHostName(),
      agent: null,
      model: null,
      variant: null,
    };
  }

  async startSession(request: StartRunnerSessionRequest): Promise<StartRunnerSessionResult> {
    const capabilities = this.describeCapabilities();
    const required = request.requiredCapabilities;
    const unsatisfied =
      required.filesystemScope !== capabilities.filesystemScope ||
      capabilityBooleans.some(
        (capability) => required[capability] === true && capabilities[capability] === false,
      );
    if (unsatisfied) {
      return { outcome: 'refused', reason: 'Runner does not satisfy required isolation capabilities' };
    }

    const host = this.host();
    if (host !== undefined) {
      // A v2 installation addresses exactly one host, so an incomplete host is
      // refused rather than guessed at: without a port `ocm-run` cannot dial,
      // without an alias an `ssh` host would be dialled on the
      // orchestrator's own loopback, and a host name that fails the loader's
      // own host-name rule never reaches a subprocess. All three are silent
      // redirects, not defaults.
      const hostName = this.configuredHostName();
      if (hostName === null) {
        return {
          outcome: 'refused',
          reason: `Runner host name '${host.hostName}' is missing or not a valid installation host name; a dispatch cannot be addressed`,
        };
      }
      const port = this.configuredRemotePort();
      if (port === undefined) {
        return {
          outcome: 'refused',
          reason: `Runner host '${hostName}' declares no port; a dispatch cannot be addressed`,
        };
      }
      if (host.transport === 'ssh' && this.configuredRemoteHost() === null) {
        return {
          outcome: 'refused',
          reason: `Runner host '${hostName}' is ssh but declares no ssh alias; a dispatch cannot be addressed`,
        };
      }
    }

    const remoteHost = this.configuredRemoteHost();
    if (remoteHost !== null && !isSafeSshHost(remoteHost)) {
      return { outcome: 'refused', reason: `Unsafe OCM_HOST configured: ${remoteHost}` };
    }

    // Determine seat: takes model, agent, variant ONLY from the request built by the use case.
    const seatOverride = request.seatOverride;
    const model = seatOverride?.model ?? request.model ?? request.modelAssignment?.model;
    const agent = seatOverride?.agent ?? request.agent ?? request.modelAssignment?.agent;
    const variant = seatOverride?.variant ?? request.variant ?? request.modelAssignment?.variant;

    // Refuse to start (outcome refused, no spawn) when no model is known
    if (!model || model.trim() === '') {
      return { outcome: 'refused', reason: 'No model specified for runner session' };
    }

    // Each of these is passed as the value of an `ocm-run` option, never as an option.
    for (const [name, value] of Object.entries({ agent, model, variant })) {
      if (value?.startsWith('-')) {
        return { outcome: 'refused', reason: `Runner ${name} must not start with '-'` };
      }
    }

    this.worktreeByAttemptId.set(request.attemptId, request.worktreePath);

    const args: string[] = ['--detach', '--dir', request.worktreePath];
    if (agent !== undefined && agent.trim() !== '') args.push('--agent', agent);
    // -m is ALWAYS passed
    args.push('-m', model);
    if (variant !== undefined && variant.trim() !== '') args.push('--variant', variant);
    args.push('--format', 'json', laneStartPrompt(request.briefPackagePath));

    const env = this.remotePortEnv();
    const startBudgetSeconds = this.resolveStartBudgetSeconds();
    const startEnv = { ...(env ?? {}), OCM_START_MAX: String(startBudgetSeconds) };

    let result: SubprocessResult;
    try {
      result = await this.run(this.binPath(), args, startEnv, {
        timeoutMs: startBudgetSeconds * 1000 + RUNNER_START_TIMEOUT_GRACE_MS,
        startCall: true,
      });
    } catch (error) {
      // A killed start still owns its output: whatever the subprocess had
      // printed (an abort notice, a named session) travels into the lookup.
      const carried =
        error instanceof RunnerSubprocessError
          ? { stdout: error.stdout, stderr: error.stderr, message: error.message }
          : { stdout: '', stderr: '', message: describeThrown(error) };
      // The carried output is untrusted like any other runner answer: it is
      // read as a frozen copy before the lookup reads it.
      const carriedAnswer = startAnswerOf(
        { exitCode: -1, stdout: carried.stdout, stderr: carried.stderr },
        types.isProxy,
      );
      return this.startUnknownAfterLookup(
        request.worktreePath,
        env,
        `Runner start failed: ${carried.message}`,
        agent,
        model,
        variant,
        carriedAnswer.stdout,
        carriedAnswer.stderr,
      );
    }

    // The runner's own answer is untrusted: it is read once as a frozen copy
    // (bounded), and only that copy is read below.
    const answer = startAnswerOf(result, types.isProxy);

    if (answer.exitCode === 75) {
      return { outcome: 'blocked', reason: 'Worktree already has an active session (exit 75)' };
    }

    if (answer.exitCode === 2) {
      // A usage error created nothing, so refusing is safe.
      return {
        outcome: 'refused',
        reason: `Runner refused the start (exit 2, usage error): ${answer.stderr || answer.stdout || 'no output'}`,
      };
    }

    if (answer.exitCode === 0) {
      const sessionId = parseSessionId(answer.stdout);
      if (sessionId !== null) {
        return this.startedSessionResult(sessionId, agent, model, variant);
      }
    }

    const diagnosticDetail = startDetailOf(answer);
    return this.startUnknownAfterLookup(
      request.worktreePath,
      env,
      diagnosticDetail,
      agent,
      model,
      variant,
      answer.stdout,
      answer.stderr,
      // A signal exit names no id while the launched session may still run on.
      answer.exitCode !== 129 && answer.exitCode !== 130 && answer.exitCode !== 143,
    );
  }

  private startedSessionResult(
    sessionId: string,
    agent: string | null | undefined,
    model: string,
    variant: string | null | undefined,
  ): StartRunnerSessionResult {
    const port = this.configuredRemotePort();
    return {
      outcome: 'started',
      sessionId,
      runner:
        port !== undefined
          ? {
              kind: 'opencode',
              remotePort: port,
              host: this.configuredRemoteHost(),
              hostName: this.configuredHostName(),
              agent: agent ?? null,
              model,
              variant: variant ?? null,
            }
          : undefined,
    };
  }

  private resolveStartBudgetSeconds(): number {
    const configured = this.options?.startBudgetSeconds;
    if (typeof configured !== 'number' || !Number.isInteger(configured) || configured <= 0) {
      return 60;
    }
    // `ocm-run` parses OCM_START_MAX as a bounded integer; values beyond its
    // own ceiling are clamped, not passed through.
    return Math.min(configured, 99_999);
  }

  /**
   * An ambiguous start is never refused: before answering, ask `ocm-run
   * --status` whether a session came up anyway. A status exit 3 listing
   * exactly one session id means the lane is running; anything else stays
   * `unknown` and carries both the start detail and the status result.
   */
  private async startUnknownAfterLookup(
    worktreePath: string,
    env: Readonly<Record<string, string>> | undefined,
    startDetail: string,
    agent: string | null | undefined,
    model: string,
    variant: string | null | undefined,
    startStdout = '',
    startStderr = '',
    allowRunnerUnavailable = false,
  ): Promise<StartRunnerSessionResult> {
    const status = await this.lookUpRunningSession(worktreePath, env);
    if (status.ids.length === 1) {
      const id = status.ids[0];
      // Only adopt a status id the start itself named, and never one the
      // start reported aborting: the start subprocess owns this outcome.
      // Output past a bound may hide either fact, so it never adopts.
      const { named, aborted, truncated } = startOutputIds(startStdout, startStderr);
      if (!truncated && named.has(id) && !aborted.has(id)) {
        return this.startedSessionResult(id, agent, model, variant);
      }
      if (truncated) {
        return {
          outcome: 'unknown',
          reason: `${startDetail}; start output exceeds the scan bound; status lists ${id}`,
        };
      }
      return {
        outcome: 'unknown',
        reason: aborted.has(id)
          ? `${startDetail}; status lists ${id}, which this start reported aborting`
          : `${startDetail}; status lists ${id}, which this start did not create`,
      };
    }
    if (allowRunnerUnavailable && status.confirmedEmpty && startAbortsConfirmed(startStdout, startStderr)) {
      return { outcome: 'runner-unavailable', reason: startDetail };
    }
    return { outcome: 'unknown', reason: `${startDetail}; status: ${status.reason}` };
  }

  private async lookUpRunningSession(
    worktreePath: string,
    env: Readonly<Record<string, string>> | undefined,
  ): Promise<{ ids: string[]; reason: string; confirmedEmpty: boolean }> {
    let result: SubprocessResult;
    try {
      // Bounded like the start itself: a stuck status call must not hang startSession.
      result = await this.run(this.binPath(), ['--status', '--dir', worktreePath], env, {
        timeoutMs: RUNNER_STATUS_LOOKUP_TIMEOUT_MS,
      });
    } catch (error) {
      return { ids: [], reason: `status command failed: ${String(error)}`, confirmedEmpty: false };
    }
    if (result.exitCode === 3) {
      const scan = scanStatusText(result.stdout);
      if (scan.truncated) {
        return { ids: [], reason: 'status exit 3 output exceeds the scan bound', confirmedEmpty: false };
      }
      const ids = scan.ids;
      if (ids.length === 1) {
        return { ids, reason: 'status listed one session', confirmedEmpty: false };
      }
      return {
        ids,
        reason: `status exit 3 listed ${ids.length} sessions (${ids.join(', ') || 'none'})`,
        confirmedEmpty: false,
      };
    }
    if (result.exitCode === 0) {
      const scan = scanStatusText(result.stdout);
      if (scan.truncated) {
        return { ids: [], reason: 'status exit 0 output exceeds the scan bound', confirmedEmpty: false };
      }
      if (scan.ids.length > 0) {
        return {
          ids: scan.ids,
          reason: `status exit 0 listed ${scan.ids.length} sessions (${scan.ids.join(', ')})`,
          confirmedEmpty: false,
        };
      }
      // The exit code alone confirms nothing: only a status answer that
      // states that no session runs does. An answer that says nothing, an
      // answer that is not about running sessions and a listing that claims a
      // running session all leave the runner unconfirmed, so a start that
      // reported aborting is never reported as one that did not happen while
      // a session may still run.
      if (scan.header) {
        return {
          ids: [],
          reason: 'status exit 0 output claims a running session and lists none',
          confirmedEmpty: false,
        };
      }
      if (!statusStatesNothingRunning(result.stdout)) {
        return {
          ids: [],
          reason: 'status exit 0 output does not state that no session runs',
          confirmedEmpty: false,
        };
      }
      return { ids: [], reason: 'status reports nothing running', confirmedEmpty: true };
    }
    return {
      ids: [],
      reason: `status command exited ${result.exitCode}: ${result.stderr || result.stdout || 'no output'}`,
      confirmedEmpty: false,
    };
  }

  async inspectSession(session: RunnerSessionRef): Promise<RunnerSessionStatus> {
    // The session id is read once, inside a guard, and that one value serves every
    // later use: a getter that throws or answers differently the second time is a
    // refusal, never an exception or a different id in the receipt.
    let readSessionId: unknown;
    try {
      readSessionId = session.sessionId;
    } catch {
      return unknownRunnerStatus();
    }
    const sessionId = typeof readSessionId === 'string' ? readSessionId : '';
    const guarded = await this.resolveRecordedRunner(session);
    if (!guarded.ok) {
      return unknownRunnerStatus();
    }
    const dir = guarded.dir;
    let result: SubprocessResult;
    try {
      result = await this.run(
        this.binPath(),
        ['--status', '--dir', dir],
        this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
      );
    } catch {
      return unknownRunnerStatus();
    }

    // M1: classify ocm-run --status by exit code only:
    // 0 = nothing running, 3 = running (parse session ids only on 3), anything else unknown.
    // No keyword scanning of the text.
    if (result.exitCode === 3) {
      const parsedId = parseSessionId(result.stdout);
      if (parsedId !== null && sessionId !== '' && parsedId !== sessionId) {
        return {
          runnerReachable: 'unknown',
          workspacePreparation: 'unprepared',
          workerCommand: 'not-started',
          completionReceipt: null,
          artifactsCollected: false,
        };
      }
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      };
    }

    if (result.exitCode === 0) {
      // "Nothing running" is authoritative ONLY when attempt has recorded sessionId,
      // port and host match, and status was asked for recorded worktree directory.
      // And even then never on a single read: the runner's own contract (bin/ocm-run
      // --wait) confirms "nothing runs" only after two status reads
      // OCM_WAIT_CONFIRM seconds apart. One momentary idle read between two
      // steps would otherwise end the session and park the lane.
      if (sessionId.trim() === '') {
        return unknownRunnerStatus();
      }

      // A throwing or rejecting injected sleep is a refusal like any other:
      // it must never escape inspectSession as an exception.
      try {
        await this.sleepBetweenStatusReads(this.resolveStatusConfirmDelayMs());
      } catch {
        return unknownRunnerStatus();
      }

      let confirmResult: SubprocessResult;
      try {
        confirmResult = await this.run(
          this.binPath(),
          ['--status', '--dir', dir],
          this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
        );
      } catch {
        return unknownRunnerStatus();
      }

      // The confirming read says a session is running again (any session id:
      // a replacement session is still live work), so the first idle read
      // was a momentary gap, not an end.
      if (confirmResult.exitCode === 3) {
        return {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        };
      }
      // A confirming read that is neither 0 nor 3 proves nothing: never an
      // ended receipt on it.
      if (confirmResult.exitCode !== 0) {
        return unknownRunnerStatus();
      }

      // Idle is not ended: a session whose own background command still runs
      // is woken by the server when that command ends, and works on.
      const work = await this.readBackgroundWork(sessionId, guarded);
      if (work.kind === 'unreadable') {
        return unknownRunnerStatus();
      }
      if (work.kind === 'pending') {
        return {
          runnerReachable: 'reachable',
          workspacePreparation: 'prepared',
          workerCommand: 'active',
          completionReceipt: null,
          artifactsCollected: false,
        };
      }

      // Two exit-0 reads, OCM_WAIT_CONFIRM apart: and no work of its own left: ended, authoritatively.
      let parsedExitStatus: number | null = null;
      let parsedEndedAtIso: string = new Date().toISOString();
      let parsedArtifactsCollected = false;

      const trimmed = confirmResult.stdout.trim();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        for (const line of trimmed.split(/\r?\n/)) {
          const l = line.trim();
          if (l.startsWith('{') && l.endsWith('}')) {
            try {
              parsed = JSON.parse(l);
              break;
            } catch {
              // continue
            }
          }
        }
      }
      if (isPlainRecord(parsed)) {
        if (typeof parsed.exitStatus === 'number') {
          parsedExitStatus = parsed.exitStatus;
        }
        if (typeof parsed.endedAtIso === 'string' && !Number.isNaN(Date.parse(parsed.endedAtIso))) {
          parsedEndedAtIso = parsed.endedAtIso;
        }
        if (typeof parsed.artifactsCollected === 'boolean') {
          parsedArtifactsCollected = parsed.artifactsCollected;
        }
      }

      const receipt: CommandCompletionReceipt = {
        attemptId: session.attemptId,
        sessionId,
        endedAtIso: parsedEndedAtIso,
        authoritative: true,
        exitStatus: parsedExitStatus,
        stoppedByRequest: false,
      };
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'ended',
        completionReceipt: receipt,
        artifactsCollected: parsedArtifactsCollected,
      };
    }

    // Anything else is unknown
    return {
      runnerReachable: 'unknown',
      workspacePreparation: 'unprepared',
      workerCommand: 'not-started',
      completionReceipt: null,
      artifactsCollected: false,
    };
  }

  async stopSession(request: StopRunnerSessionRequest): Promise<StopRunnerSessionResult> {
    const guarded = await this.resolveRecordedRunner(request);
    if (!guarded.ok) {
      return { outcome: 'refused', reason: guarded.reason };
    }
    const dir = guarded.dir;
    let result: SubprocessResult;
    try {
      result = await this.run(
        this.binPath(),
        ['--abort', '--dir', dir],
        this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
      );
    } catch (error) {
      return { outcome: 'unknown', reason: `Abort command failed: ${String(error)}` };
    }
    if (result.exitCode === 0) {
      // The abort ends a turn, never a command the session left in the background:
      // that command's end would wake the session again, so the stop is not confirmed.
      const work = await this.readBackgroundWork(request.sessionId, guarded);
      if (work.kind === 'unreadable') {
        return { outcome: 'still-running', reason: `Abort not confirmed: ${work.reason}` };
      }
      if (work.kind === 'pending') {
        return {
          outcome: 'still-running',
          reason: `Session is idle but not ended: background work running ${work.ids.length}, or a completion notice not answered yet`,
        };
      }
      // L2: a successful abort records exitStatus: null and stoppedByRequest: true instead of 130
      const receipt: CommandCompletionReceipt = {
        attemptId: request.attemptId,
        sessionId: request.sessionId,
        endedAtIso: new Date().toISOString(),
        authoritative: true,
        exitStatus: null,
        stoppedByRequest: true,
      };
      return { outcome: 'terminated', receipt };
    }
    return {
      outcome: 'still-running',
      reason: result.stderr || result.stdout || 'Abort did not confirm termination',
    };
  }

  /** Whether an idle session still waits for background work of its own; never throws. */
  private async readBackgroundWork(
    sessionId: string,
    guarded: { readonly recordedRunner: AttemptRunnerRecord; readonly remotePort: number },
  ): Promise<BackgroundWork> {
    try {
      const result = await this.run(
        this.binPath(),
        ['--usage', sessionId],
        this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
        { timeoutMs: RUNNER_STATUS_LOOKUP_TIMEOUT_MS },
      );
      return readBackgroundWork(result, sessionId);
    } catch (error) {
      return { kind: 'unreadable', reason: `the session's messages could not be read: ${describeThrown(error)}` };
    }
  }

  /**
   * The recorded-runner guards shared by inspectSession, stopSession,
   * inspectWorktreeRun and abortWorktreeRun: resolve the recorded runner,
   * refuse a missing recorded port, reject unsafe hosts, require the
   * configured port and host to equal the recorded ones, and resolve the
   * worktree directory. Returns the verified runner and directory, or a
   * reason for the refusal.
   */
  private async resolveRecordedRunner(
    ref: {
      readonly attemptId: string;
      readonly worktreePath?: string;
      readonly runner?: AttemptRunnerRecord | null;
    },
  ): Promise<
    | {
        readonly ok: true;
        readonly recordedRunner: AttemptRunnerRecord;
        readonly remotePort: number;
        readonly dir: string;
      }
    | { readonly ok: false; readonly reason: string }
  > {
    let recordedRunner = ref.runner;
    let attemptRecord: AttemptRecord | null = null;
    if (!recordedRunner && this.options?.resolveAttempt) {
      attemptRecord = await this.options.resolveAttempt(ref.attemptId);
      recordedRunner = attemptRecord?.runner ?? null;
    }

    if (!recordedRunner || recordedRunner.remotePort === null) {
      return { ok: false, reason: 'Attempt has no recorded runner port' };
    }
    const remotePort = recordedRunner.remotePort;

    const configuredPort = this.configuredRemotePort();
    const configuredHost = this.configuredRemoteHost();

    if (configuredHost !== null && !isSafeSshHost(configuredHost)) {
      return { ok: false, reason: `Unsafe OCM_HOST configured: ${configuredHost}` };
    }

    if (
      recordedRunner.host !== null &&
      recordedRunner.host !== undefined &&
      !isSafeSshHost(recordedRunner.host)
    ) {
      return { ok: false, reason: `Unsafe recorded runner host: ${recordedRunner.host}` };
    }

    if (
      configuredPort !== recordedRunner.remotePort ||
      (configuredHost ?? null) !== (recordedRunner.host ?? null)
    ) {
      return { ok: false, reason: 'Configured runner port or host differs from recorded runner' };
    }

    const resolved =
      ref.worktreePath ??
      this.worktreeByAttemptId.get(ref.attemptId) ??
      (await this.options?.resolveWorktreePath?.(ref.attemptId)) ??
      attemptRecord?.worktreePath ??
      (this.options?.resolveAttempt ? (await this.options.resolveAttempt(ref.attemptId))?.worktreePath : null) ??
      null;

    if (!resolved || resolved.trim() === '') {
      return { ok: false, reason: 'Worktree directory not resolved for runner command' };
    }

    return { ok: true, recordedRunner, remotePort, dir: resolved };
  }

  /**
   * What runs in a worktree directory, without a session id: the same
   * recorded-runner guards as inspectSession, then `ocm-run --status`.
   * Exit 0 means idle; exit 3 listing exactly one session id means running.
   * Anything else, including a failed guard or a thrown subprocess, is
   * unknown.
   */
  async inspectWorktreeRun(ref: WorktreeRunRef): Promise<WorktreeRunState> {
    const guarded = await this.resolveRecordedRunner(ref);
    if (!guarded.ok) {
      return { state: 'unknown', reason: guarded.reason };
    }
    let result: SubprocessResult;
    try {
      result = await this.run(
        this.binPath(),
        ['--status', '--dir', guarded.dir],
        this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
      );
    } catch (error) {
      return { state: 'unknown', reason: `Status command failed: ${String(error)}` };
    }
    if (result.exitCode === 0) {
      return { state: 'idle' };
    }
    if (result.exitCode === 3) {
      const scan = scanStatusText(result.stdout);
      if (scan.truncated) {
        return { state: 'unknown', reason: 'status exit 3 output exceeds the scan bound' };
      }
      const ids = scan.ids;
      if (ids.length === 1) {
        return { state: 'running', sessionId: ids[0] };
      }
      return {
        state: 'unknown',
        reason: `status exit 3 listed ${ids.length} sessions (${ids.join(', ') || 'none'})`,
      };
    }
    return {
      state: 'unknown',
      reason: `status command exited ${result.exitCode}: ${result.stderr || result.stdout || 'no output'}`,
    };
  }

  /**
   * Abort whatever runs in a worktree directory, by directory: the same
   * recorded-runner guards and `--abort --dir` call as stopSession. Exit 0
   * confirms the abort; non-zero exits stay `still-running`, a failed guard
   * is `refused`, and a thrown subprocess is `unknown`.
   */
  async abortWorktreeRun(request: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult> {
    const guarded = await this.resolveRecordedRunner(request);
    if (!guarded.ok) {
      return { outcome: 'refused', reason: guarded.reason };
    }
    let result: SubprocessResult;
    try {
      result = await this.run(
        this.binPath(),
        ['--abort', '--dir', guarded.dir],
        this.remotePortEnv(guarded.remotePort, guarded.recordedRunner.host ?? undefined),
      );
    } catch (error) {
      return { outcome: 'unknown', reason: `Abort command failed: ${String(error)}` };
    }
    if (result.exitCode === 0) {
      return { outcome: 'aborted', endedAtIso: new Date().toISOString() };
    }
    return {
      outcome: 'still-running',
      reason: result.stderr || result.stdout || 'Abort did not confirm termination',
    };
  }

  /**
   * A read-only listing of the session ids a runner reports for a worktree
   * directory: the same recorded-runner guards as the other worktree
   * commands, then `ocm-run --status --dir`. Exit 0 means idle (an empty
   * list, or a JSON payload the pure parser accepts); exit 3 means running,
   * reported as JSON or as `--status` text. Every other outcome — a failed
   * guard, a thrown or timed-out subprocess, exit 1, exit 2, an unexpected
   * exit code, or a malformed payload — fails closed as `unreachable` or
   * `unreadable`, never as success and never as an empty list.
   */
  async listSessions(ref?: ListRunnerSessionsRef): Promise<ListRunnerSessionsResult> {
    // Untrusted ref values are read only through the snapshot: a Proxy trap
    // or a getter on it never executes.
    let refData: unknown;
    if (ref !== undefined) {
      const snapRef = snapshotPlainData(ref, types.isProxy);
      if (!snapRef.ok) {
        return { ok: false, error: 'unreadable', reason: `Unreadable runner session ref: ${snapRef.reason}` };
      }
      refData = snapRef.value;
    }
    const refRecord = isPlainRecord(refData) ? refData : {};
    const worktreePathRaw: unknown = refRecord['worktreePath'];
    if (typeof worktreePathRaw !== 'string' || worktreePathRaw.trim() === '') {
      return { ok: false, error: 'unreadable', reason: 'Missing or invalid worktreePath' };
    }
    const worktreePath: string = worktreePathRaw;
    const runnerRaw: unknown = refRecord['runner'];

    // The same host/port guards as resolveRecordedRunner: refuse an unsafe
    // configured host, refuse an unsafe recorded host, and require the
    // configured port and host to equal the recorded ones when a runner is
    // given. In v2 mode a missing configured port is a refusal.
    const configuredPort = this.configuredRemotePort();
    const configuredHost = this.configuredRemoteHost();
    if (configuredHost !== null && !isSafeSshHost(configuredHost)) {
      return { ok: false, error: 'unreadable', reason: `Unsafe OCM_HOST configured: ${configuredHost}` };
    }
    let remotePort: number | undefined = configuredPort;
    if (runnerRaw !== null && runnerRaw !== undefined) {
      // A malformed non-null runner must fail closed: it is never treated as
      // absent, so the command cannot run without matching the supplied
      // runner.
      if (!isPlainRecord(runnerRaw)) {
        return { ok: false, error: 'unreadable', reason: 'Malformed recorded runner' };
      }
      const recordedPort: unknown = runnerRaw['remotePort'];
      const recordedHost: unknown = runnerRaw['host'];
      if (typeof recordedPort !== 'number' || !Number.isInteger(recordedPort)) {
        return { ok: false, error: 'unreadable', reason: 'Attempt has no recorded runner port' };
      }
      // A non-string recorded host is malformed, not absent: it never falls
      // back to a null-host comparison.
      if (recordedHost !== null && typeof recordedHost !== 'string') {
        return { ok: false, error: 'unreadable', reason: 'Malformed recorded runner host' };
      }
      if (typeof recordedHost === 'string' && !isSafeSshHost(recordedHost)) {
        return { ok: false, error: 'unreadable', reason: `Unsafe recorded runner host: ${recordedHost}` };
      }
      if (
        configuredPort !== recordedPort ||
        (configuredHost ?? null) !== (typeof recordedHost === 'string' ? recordedHost : null)
      ) {
        return {
          ok: false,
          error: 'unreadable',
          reason: 'Configured runner port or host differs from recorded runner',
        };
      }
      remotePort = recordedPort;
    } else if (this.host() !== undefined && configuredPort === undefined) {
      return { ok: false, error: 'unreadable', reason: 'Attempt has no recorded runner port' };
    }

    let result: SubprocessResult;
    try {
      result = await this.run(
        this.binPath(),
        ['--status', '--dir', worktreePath],
        this.remotePortEnv(remotePort, undefined),
        { timeoutMs: RUNNER_STATUS_LOOKUP_TIMEOUT_MS },
      );
    } catch (error) {
      return { ok: false, error: 'unreachable', reason: `Status command failed: ${describeThrown(error)}` };
    }

    // The subprocess result itself is untrusted: snapshot it before reading
    // any property, so a getter or Proxy trap on it never executes.
    const snapResult = snapshotPlainData(result, types.isProxy);
    if (!snapResult.ok) {
      return { ok: false, error: 'unreadable', reason: `Unreadable runner status output: ${snapResult.reason}` };
    }
    const snapData: unknown = snapResult.value;
    if (!isPlainRecord(snapData)) {
      return { ok: false, error: 'unreadable', reason: 'Unreadable runner status output shape' };
    }
    const exitCodeRaw: unknown = snapData['exitCode'];
    const stdoutRaw: unknown = snapData['stdout'];
    if (typeof exitCodeRaw !== 'number' || !Number.isInteger(exitCodeRaw) || typeof stdoutRaw !== 'string') {
      return { ok: false, error: 'unreadable', reason: 'Unreadable runner status output shape' };
    }
    const stdout: string = stdoutRaw;
    const trimmed = stdout.trim();

    if (exitCodeRaw === 1) {
      return { ok: false, error: 'unreachable', reason: 'Runner status failed: server unreachable' };
    }
    if (exitCodeRaw === 2) {
      return { ok: false, error: 'unreadable', reason: 'Runner status usage error (exit 2)' };
    }
    if (exitCodeRaw === 0 || exitCodeRaw === 3) {
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return { ok: false, error: 'unreadable', reason: 'Runner status stdout is not valid JSON' };
        }
        const parsedResult = parseListSessionsPayload(parsed, types.isProxy);
        if (!parsedResult.ok) return parsedResult;
        // The parsed payload must agree with the exit code, or the runner's
        // state is contradictory and the read fails closed: exit 0 means no
        // running session, exit 3 means at least one.
        if (exitCodeRaw === 0 && parsedResult.sessions.length > 0) {
          return {
            ok: false,
            error: 'unreadable',
            reason: 'Runner status exited 0 but its JSON payload lists sessions',
          };
        }
        if (exitCodeRaw === 3 && parsedResult.sessions.length === 0) {
          return {
            ok: false,
            error: 'unreadable',
            reason: 'Runner status exited 3 but its JSON payload lists no sessions',
          };
        }
        return parsedResult;
      }
      // Text output must be a complete `--status` listing: a truncated scan
      // is never read as idle or as a partial list.
      const scan = scanStatusText(stdout);
      if (scan.truncated) {
        return {
          ok: false,
          error: 'unreadable',
          reason: 'Runner status text output exceeds the scan bound',
        };
      }
      if (exitCodeRaw === 0) {
        // Exit 0 means idle: real `--status` text output is either the
        // `running in <dir>:` header listing no sessions or the runner's own
        // `nothing is running in <dir>` line. Listing ids under exit 0 is contradictory,
        // and output without the header (garbage, an empty string) is
        // unexpected status output. Both fail closed rather than hiding a
        // running session behind a success with no sessions.
        if (scan.ids.length > 0) {
          return {
            ok: false,
            error: 'unreadable',
            reason: 'Runner status exited 0 but its text output lists sessions',
          };
        }
        if (!scan.header && !scan.idle) {
          return {
            ok: false,
            error: 'unreadable',
            reason: 'Runner status exited 0 with unrecognised text output',
          };
        }
        return { ok: true, sessions: [] };
      }
      if (scan.ids.length === 0) {
        return { ok: false, error: 'unreadable', reason: 'Runner status exit 3 listed no valid session ids' };
      }
      return { ok: true, sessions: scan.ids };
    }
    return { ok: false, error: 'unreadable', reason: `Runner status exited ${exitCodeRaw}` };
  }

  private binPath(): string {
    return (
      this.options?.ocmRunBin ??
      (process.env.FLEET_OCM_RUN_BIN?.trim() || undefined) ??
      DEFAULT_OCM_RUN_PATH
    );
  }

  /**
   * The pause between the two confirming `--status` reads. The option value
   * is read exactly once and never through an accessor: a getter on the
   * options object is refused (its body is never run), a Proxy trap that
   * throws is refused the same way, and every hostile shape — missing,
   * non-number, NaN, non-finite, non-integer, negative, over 60 000 — falls
   * back to the runner's own default 5 s. O(1), no allocation.
   */
  private resolveStatusConfirmDelayMs(): number {
    try {
      const options: unknown = this.options;
      if (options === null || typeof options !== 'object') {
        return DEFAULT_STATUS_CONFIRM_DELAY_MS;
      }
      // `getOwnPropertyDescriptor` inspects the property without invoking it,
      // so a getter's body never executes here.
      const descriptor = Object.getOwnPropertyDescriptor(options, 'statusConfirmDelayMs');
      if (descriptor === undefined) return envStatusConfirmDelayMs();
      if (descriptor.get !== undefined) return DEFAULT_STATUS_CONFIRM_DELAY_MS;
      const raw: unknown = descriptor.value;
      if (typeof raw !== 'number') return DEFAULT_STATUS_CONFIRM_DELAY_MS;
      if (!Number.isInteger(raw) || raw < 0 || raw > MAX_STATUS_CONFIRM_DELAY_MS) {
        return DEFAULT_STATUS_CONFIRM_DELAY_MS;
      }
      return raw;
    } catch {
      return DEFAULT_STATUS_CONFIRM_DELAY_MS;
    }
  }

  /**
   * The confirming pause itself: the injected sleep when one is a data
   * property holding a function, otherwise a real `setTimeout`. Never runs a
   * getter as the sleep (an accessor is refused, not executed) and never
   * lets a Proxy trap throw escape; a non-function value falls back to the
   * default.
   */
  private sleepBetweenStatusReads(ms: number): Promise<void> {
    let injected: unknown;
    try {
      const options: unknown = this.options;
      injected =
        options === null || typeof options !== 'object'
          ? undefined
          : Object.getOwnPropertyDescriptor(options, 'sleep')?.value;
    } catch {
      injected = undefined;
    }
    if (typeof injected === 'function') {
      return injected(ms);
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * The routing variables of one runner subprocess, always set explicitly.
   *
   * With a v2 installation host they come from that host alone:
   * `OCM_REMOTE_PORT` is its port, `OCM_HOST` is its ssh alias or the empty
   * string when it is `local` (never the inherited value), and
   * `OPENCODE_AUTH_FILE` is its auth file. In legacy mode the resolved
   * options-or-environment port and host are used, exactly as before.
   */
  private remotePortEnv(
    overridePort?: number,
    overrideHost?: string,
  ): Readonly<Record<string, string>> | undefined {
    const overrides: Record<string, string> = {};
    const port = overridePort ?? this.configuredRemotePort();
    if (port !== undefined) {
      overrides.OCM_REMOTE_PORT = String(port);
    }

    const host = this.host();
    if (host !== undefined) {
      // A `local` host is dialled directly, so OCM_HOST must be present and
      // empty rather than absent: an inherited alias would tunnel the lane to
      // another machine.
      overrides.OCM_HOST = overrideHost ?? (host.transport === 'ssh' ? this.configuredRemoteHost() ?? '' : '');
      const authFile = host.authFile?.trim();
      if (authFile !== undefined && authFile !== '') {
        overrides.OPENCODE_AUTH_FILE = authFile;
      }
      return Object.keys(overrides).length === 0 ? undefined : overrides;
    }

    const legacyHost = overrideHost ?? this.configuredRemoteHost();
    if (legacyHost !== null && legacyHost !== undefined) {
      overrides.OCM_HOST = legacyHost;
    }
    return Object.keys(overrides).length === 0 ? undefined : overrides;
  }

  private run(
    command: string,
    args: readonly string[],
    env?: Readonly<Record<string, string>>,
    options?: { readonly timeoutMs?: number; readonly startCall?: boolean },
  ): Promise<SubprocessResult> {
    // D5: the lane-runner host's transport decides whether the runner
    // environment keeps `SSH_AUTH_SOCK`; every non-runner subprocess keeps
    // the full allow-list regardless. A v2 installation's own transport wins.
    const envOptions: RunnerEnvOptions = { transport: this.host()?.transport ?? this.options?.runnerTransport };
    const injected = this.options?.runSubprocess;
    if (injected !== undefined) return injected(command, args, env);
    const executor = this.options?.executor;
    if (executor !== undefined) {
      // Exactly what the legacy path applied: the allow-listed host
      // environment (from process.env) plus the explicitly resolved routing
      // variables — never the full process env, never only the OCM pair —
      // and the same 64 MiB output budget the legacy execFile path enforced.
      const runEnv = buildRunnerEnv(env as Record<string, string> | undefined, envOptions);
      return executor
        .run([command, ...args], {
          env: { ...runEnv } as Record<string, string>,
          maxBufferBytes: RUNNER_MAX_BUFFER_BYTES,
          timeoutMs: options?.timeoutMs ?? RUNNER_SUBPROCESS_TIMEOUT_MS,
          // The start's own timeout must never group-kill ocm-run's detached
          // session: a killed start stays `unknown`, but a murdered grandchild
          // would destroy a session the status lookup could have adopted.
          ...(options?.startCall === true ? { killProcessTree: false } : {}),
        })
        .then((result) => {
          if (result.exitCode === null) {
            throw new RunnerSubprocessError(
              result.error ?? 'Runner subprocess ended without an exit code',
              result.stdout,
              result.stderr,
            );
          }
          return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        });
    }
    return runViaExecFile(command, args, env, envOptions, options);
  }
}
