// @generated adapter scaffold — implemented for lane O14c2.
/**
 * AgyRunnerAdapter implements ExecutionRunnerPort for the agy runner kind
 * (D7) by driving the reviewed `bin/agy-run` script on the lane-runner host's
 * executor — the same reviewed-script-behind-a-port shape as
 * ExecutionRunnerAdapter, with the agy rules:
 *
 *  - **The prompt never reaches the command line.** `agy-run`'s fixed prompt
 *    names the brief file inside the worktree, so the argv is the same for
 *    every lane and no free text from a brief, a seat or an operator can alter
 *    what the model is asked to do.
 *  - **The argv is pinned per mode** (D7): `edit-only` runs agy in
 *    `--mode accept-edits`, and `full` runs it in `--mode full`, which the
 *    script hands to agy as `--mode auto --dangerously-skip-permissions` and
 *    only when `--isolation-declared` accompanies it. The isolation floor and
 *    the acknowledgement behind that declaration are enforced by the
 *    installation loader before this adapter is ever constructed; agy-run
 *    cannot verify them and does not pretend to.
 *  - **The lane runs to completion inside `startSession`.** `agy-run --detach`
 *    keeps the agy child alive when the dispatching ssh client dies, which is
 *    what makes the wall-clock budget below safe: an exceeded budget kills the
 *    dispatcher, not the lane, and the lane is still reachable through
 *    `agy-run --status` / `--abort`. A guarded host runs with
 *    `--ephemeral-home` and without `--detach` (agy-run refuses the two
 *    together), with agy-run's own `--timeout` set to the time limit and the
 *    executor's budget 120 s longer. An exceeded budget there still returns
 *    `blocked`, and `--status` / `--abort` still apply.
 *  - **The model is a value, never a flag.** The seat's model must match
 *    `^[A-Za-z0-9][A-Za-z0-9._/:#@-]{0,127}$` or the run is refused before
 *    anything is spawned: a model such as `--dangerously-skip-permissions`
 *    or `-x` would otherwise arrive on agy's command line as a flag of its
 *    own, and whitespace would split it into several.
 *  - **The environment allow-list governs the local process, never a remote
 *    command.** `buildAgyRunnerEnv` builds the environment handed to the
 *    executor that owns the lane-runner host's subprocesses — for an `ssh`
 *    executor that is the local ssh client's environment, and the remote
 *    command itself runs in the lane host's login environment, which ssh
 *    never populates from it. `SSH_AUTH_SOCK` is kept only for an `ssh`
 *    transport (the local client's agent) and is never passed into the
 *    remote command.
 *  - **There is no ambiguous middle.** A run that ended with a non-empty
 *    response is `started`; exit 1 or 4 (agy failed, or reported a model or
 *    agent error) or an empty response is a failed run reported `refused`
 *    with the exit named. A refused busy worktree (75) and a timeout or
 *    signal kill (no exit code at all) are `blocked`: the reservation is
 *    kept until `attempt reconcile` or `attempt stop` resolves the
 *    worktree. `unknown` is never returned: it would retain capacity and
 *    send the attempt into reconciliation as if a killed lane might still
 *    succeed.
 *
 * Nothing here is reachable from dispatch until a composition root injects
 * this adapter (lane O14e1); the selector still refuses an agy seat until it
 * is told an agy adapter exists.
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

import type {
  CommandExecutorPort,
  CommandRunErrorCode,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type {
  AbortWorktreeRunRequest,
  AbortWorktreeRunResult,
  ExecutionRunnerPort,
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
import type { AgyGuardCheckResult, AgyGuardPort } from '../../application/ports/out/AgyGuardPort.out-port.js';
import {
  agyGuardCheckRecord,
  agyGuardCheckText,
  type AgyGuardCallPoint,
  type AgyGuardCheckRecord,
} from '../../domain/agy-guard-check.js';
import type {
  AgyRunUsageRecord,
  AttemptRecord,
  AttemptRunnerRecord,
} from '../../domain/execution-records.js';
import { classifyRunnerRefusal } from '../../domain/seat-selection.js';
import type { StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';

/** The runner mode a lane-runner host declares for agy (D7). */
export type AgyRunnerMode = 'edit-only' | 'full';

/** agy's own `--mode` value for each declared runner mode, as pinned by the descriptor. */
const AGY_MODE_FLAG: Readonly<Record<AgyRunnerMode, string>> = {
  'edit-only': 'accept-edits',
  full: 'full',
};

/** agy-run's busy-worktree exit: another lane already runs in `--dir`. */
const AGY_RUN_EXIT_BUSY = 75;

/** Reviewed runner output budget: a lane's JSON result must not truncate. */
const AGY_RUN_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Fallback wall-clock budget when a request carries no time limit. */
const AGY_RUN_DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;

/** How much longer than agy-run's own `--timeout` the executor waits for a guarded run. */
export const AGY_RUN_TIMEOUT_MARGIN_SECONDS = 120;

/**
 * The only host environment variables the lane's executor process may inherit
 * (D5, D7). This environment governs the LOCAL process the executor spawns —
 * for an ssh executor, the local ssh client; the remote command on the lane
 * host runs in that host's login environment, which ssh never populates from
 * this. Every other variable is dropped, in both modes: `GH_TOKEN`,
 * `GITHUB_TOKEN`, every `GIT_*`, every `OPENROUTER*` and every `*_API_KEY`.
 * `HOME` stays because agy's sign-in lives under it; `full` can read anything
 * that user can read, which is what the security text says out loud.
 * `SSH_AUTH_SOCK` is the one ssh-transport-only allowance: the local ssh
 * client's agent, kept only when the executor transport is `ssh` and never
 * passed into the remote command.
 */
export const AGY_RUNNER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSH_AUTH_SOCK',
  'AGY_BIN',
];

/** The executor transport the lane's environment is built for (D5). */
export interface AgyRunnerEnvOptions {
  /**
   * Transport of the executor owning the lane-runner host's subprocesses. The
   * allow-list applies to that local process — for `ssh`, the local ssh
   * client — and `SSH_AUTH_SOCK` is kept only then; an undeclared transport
   * keeps the trimmed environment.
   */
  readonly transport?: 'local' | 'ssh';
}

/** Build the sanitized agy lane environment from the allow-list plus overrides. */
export function buildAgyRunnerEnv(
  overrides?: Readonly<Record<string, string>>,
  options?: AgyRunnerEnvOptions,
): Record<string, string> {
  // SSH_AUTH_SOCK belongs to the local ssh client only; a local lane child
  // and a remote command never receive it.
  const sshTransport = options?.transport === 'ssh';
  const sanitized: Record<string, string> = {};
  for (const key of AGY_RUNNER_ENV_ALLOWLIST) {
    if (key === 'SSH_AUTH_SOCK' && !sshTransport) {
      continue;
    }
    const value = process.env[key];
    if (value !== undefined) {
      sanitized[key] = value;
    }
  }
  return overrides === undefined ? sanitized : { ...sanitized, ...overrides };
}

/** The bundled runner script at the repository's `bin/agy-run`. */
export function resolveBundledAgyRunPath(): string {
  // Works from both the compiled dist tree and vitest's src tree.
  let current = path.dirname(fileURLToPath(import.meta.url));
  const root = path.parse(current).root;
  while (true) {
    const candidate = path.join(current, 'bin', 'agy-run');
    if (existsSync(candidate)) return candidate;
    if (current === root) return 'agy-run';
    current = path.dirname(current);
  }
}

const DEFAULT_AGY_RUN_PATH = resolveBundledAgyRunPath();

/**
 * The script every agy run starts on its lane-runner host: the configured path, then `FLEET_AGY_RUN_BIN`,
 * then the bundled one. The runner preflight asks the same function, so a pair passes only when its host
 * has the script a dispatch will start.
 */
export function agyRunBinOf(configured: string | undefined): string {
  return configured ?? (process.env.FLEET_AGY_RUN_BIN?.trim() || DEFAULT_AGY_RUN_PATH);
}

/**
 * The only shape a model may take on agy-run's argv: at most 128 characters,
 * starting with a letter or digit, and never a `-`, whitespace or any other
 * character that could make it read as a flag or split into several words.
 */
export const AGY_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:#@-]{0,127}$/;

/** True when `model` is safe to hand to agy-run's `--model` as one value. */
export function isValidAgyModel(model: string): boolean {
  return AGY_MODEL_PATTERN.test(model);
}

const HOSTILE: unique symbol = Symbol('hostile');
const SNAPSHOT_MAX_KEYS = 20;
const SNAPSHOT_MAX_DEPTH = 4;

/** Guard that reads a request once as plain data and returns a frozen copy of it,
 *  or `HOSTILE` for a Proxy, accessor, non-plain prototype, array, symbol key,
 *  function or oversized or too deep value. Only the copy is read afterwards.
 *  Models the `readPlain` pattern from `SandboxRunnerAdapter.adapter.ts`.
 */
function snapshotPlain(value: unknown, depth = 0, softKey?: string): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint'
      ? HOSTILE
      : value;
  }
  if (depth >= SNAPSHOT_MAX_DEPTH || Array.isArray(value) || types.isProxy(value)) return HOSTILE;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return HOSTILE;
  const keys = Reflect.ownKeys(value);
  if (keys.length > SNAPSHOT_MAX_KEYS) return HOSTILE;
  const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key === 'symbol') return HOSTILE;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) return HOSTILE;
    const inner = snapshotPlain(descriptor.value, depth + 1);
    // A hostile value under the soft key reads as absent, so its own typed refusal answers.
    if (inner === HOSTILE && !(depth === 0 && key === softKey)) return HOSTILE;
    copy[key] = inner === HOSTILE ? null : inner;
  }
  return Object.freeze(copy);
}

/** A frozen plain-data copy of a request or ref, or null when it is hostile. */
export function readPlainRequest<T>(value: unknown, softKey?: string): T | null {
  try {
    if (value === null || typeof value !== 'object') return null;
    const copy = snapshotPlain(value, 0, softKey);
    return copy === HOSTILE ? null : (copy as T);
  } catch {
    return null;
  }
}

const AGY_PATH_MAX_LENGTH = 4096;

/** True for an absolute, normalised path: bounded, no empty, dot, dot-dot or dash-leading segment, no control character. */
export function isSafeAgyWorktreePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > AGY_PATH_MAX_LENGTH || !value.startsWith('/')) {
    return false;
  }
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) return false;
  return value
    .split('/')
    .slice(1)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.startsWith('-'));
}

function agyModelRefusal(model: string): string {
  return `Refusing model '${model}': it must match ${AGY_MODEL_PATTERN.source} so it can never become a flag on agy's command line`;
}

/** The argv of one agy lane, exactly as pinned per mode (D7). */
export function agyRunArgv(options: {
  readonly bin: string;
  readonly worktreePath: string;
  readonly model: string;
  readonly mode: AgyRunnerMode;
  /** agy-run's own time limit; anything but a positive integer passes no flag. */
  readonly timeoutSeconds?: number;
  /** A throwaway HOME for the run. agy-run refuses it together with `--detach`. */
  readonly ephemeralHome?: boolean;
}): string[] {
  // The model is one value beside --model, never a flag of its own: refuse
  // anything that could be read as one before any argv is built.
  if (!isValidAgyModel(options.model)) {
    throw new Error(agyModelRefusal(options.model));
  }
  return [
    options.bin,
    '--dir',
    options.worktreePath,
    '--model',
    options.model,
    '--mode',
    AGY_MODE_FLAG[options.mode],
    // `full` is the only mode that widens a lane's permissions, and agy-run
    // widens none at all without this declaration travelling with it.
    ...(options.mode === 'full' ? ['--isolation-declared'] : []),
    // agy-run refuses `full` without agy's sandbox: the agent runs as the same user as agy-run,
    // and only the sandbox keeps it out of agy-run's run directory (Fable review of #151).
    ...(options.mode === 'full' ? ['--sandbox'] : []),
    ...(options.timeoutSeconds !== undefined &&
    Number.isSafeInteger(options.timeoutSeconds) &&
    options.timeoutSeconds > 0
      ? ['--timeout', `${String(options.timeoutSeconds)}s`]
      : []),
    options.ephemeralHome === true ? '--ephemeral-home' : '--detach',
  ];
}

/** What one agy-run stdout carries: agy's JSON result, if it printed one. */
interface AgyRunResult {
  readonly conversationId: string | null;
  readonly response: string | null;
  readonly usage: AgyRunUsageRecord;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNonNegativeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The token total and wall time under `usage` in agy's parsed result. Only
 * these two own keys are read, so whatever else agy prints beside them neither
 * reaches the record nor costs a number. Each value is judged on its own: one
 * that is missing or is not a finite, non-negative number reads as `null`
 * without affecting the other; nothing is coerced.
 */
function readAgyRunUsageFields(usage: unknown): AgyRunUsageRecord {
  if (!isPlainRecord(usage) || Object.hasOwn(usage, 'length')) {
    return { tokensTotal: null, wallSeconds: null };
  }
  const wallKey = Object.hasOwn(usage, 'wall_seconds') ? 'wall_seconds' : 'wallSeconds';
  const own = (key: string): unknown => (Object.hasOwn(usage, key) ? usage[key] : undefined);
  return {
    tokensTotal: finiteNonNegativeOrNull(own('total_tokens')),
    wallSeconds: finiteNonNegativeOrNull(own(wallKey)),
  };
}

/**
 * Read agy's JSON result from agy-run's stdout: the whole stream when it is
 * one object, otherwise the first line that parses as an object. An empty
 * response is kept as an empty response — never treated as a clean result.
 */
export function parseAgyRunResult(stdout: string): AgyRunResult | null {
  const read = (record: Record<string, unknown>): AgyRunResult => {
    const conversationId = record['conversation_id'];
    const response = record['response'];
    return {
      conversationId:
        typeof conversationId === 'string' && conversationId.trim() !== ''
          ? conversationId.trim()
          : null,
      response: typeof response === 'string' ? response : null,
      usage: readAgyRunUsageFields(record['usage']),
    };
  };
  const trimmed = stdout.trim();
  if (trimmed === '') return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) return read(parsed);
  } catch {
    // Not a single JSON object; fall through to the line scan.
  }
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsedLine: unknown = JSON.parse(line);
      if (isPlainRecord(parsedLine)) return read(parsedLine);
    } catch {
      // Not an agy result line; the scan continues.
    }
  }
  return null;
}

/** Bounded provider detail: a refusal never carries more than this many characters. */
const AGY_REFUSAL_DETAIL_LIMIT = 300;
const AGY_LINE_WITHHELD = '<line-withheld>';
const AGY_ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
const AGY_ENDED_LINE = /agy-run: ended after \d+ s with exit \d+/;
const AGY_PROVIDER_LINE =
  /quota|\b429\b|\b402\b|\b404\b|rate[- ]?limit|resource[-_ ]exhausted|model[- ]not[- ]found|model not found|unknown model|model[- ]missing|providermodelnotfound|\bbilling\b|payment required|insufficient credits|too many requests|usage exceeded|no endpoints? (?:found|available)|no route(?! to host)|no allowed providers|no providers? (?:are )?available|deadline exceeded|etimedout|\btimed? ?out\b/i;
const AGY_WRAPPER_PREFIX = 'agy-run:';
/** The registry compiled without its stateful flags, once, so `.test` never carries `lastIndex`. */
const AGY_SECRET_SCREENS: readonly RegExp[] = LANE_DIFF_SECRET_PATTERNS.map(
  (pattern) => new RegExp(pattern.regex.source, pattern.regex.flags.replace(/[gy]/g, '')),
);

function cleanAgyLine(raw: string): string {
  let visible = '';
  for (const char of raw.replace(AGY_ANSI_CSI, '')) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) visible += char;
  }
  return visible.trim();
}

function screenAgyLine(line: string): string {
  return AGY_SECRET_SCREENS.some((screen) => screen.test(line)) ? AGY_LINE_WITHHELD : line;
}

/** Screened provider lines of stderr then stdout, then the redacted ended line; not yet bounded. */
function screenedAgyRefusalText(stderr: unknown, stdout: unknown): string {
  const sides = [typeof stderr === 'string' ? stderr : '', typeof stdout === 'string' ? stdout : ''];
  const kept: string[] = [];
  let endedLine: string | null = null;
  for (const side of sides) {
    for (const raw of side.split(/\r?\n/)) {
      const line = cleanAgyLine(raw);
      if (line === '') continue;
      if (AGY_ENDED_LINE.test(line)) {
        endedLine = screenAgyLine(
          line.replace(/, HEAD before: [^,)]*/, '').replace(/, out: [^)]*/, ''),
        );
      } else if (line.includes('AGY_ERROR') || AGY_PROVIDER_LINE.test(line)) {
        kept.push(screenAgyLine(line));
      }
    }
  }
  const lines = [...new Set(kept)];
  if (endedLine !== null && !lines.includes(endedLine)) lines.push(endedLine);
  return lines.join(' ');
}

/**
 * The bounded, screened provider detail of a refused agy run: never a whole
 * log, never a `HEAD before:` or `out:` segment, and no line of the text
 * itself when it matches a lane-diff secret shape.
 */
export function agyRefusalDetail(stderr: string, stdout: string): string {
  const text = screenedAgyRefusalText(stderr, stdout);
  return text.length > AGY_REFUSAL_DETAIL_LIMIT ? text.slice(0, AGY_REFUSAL_DETAIL_LIMIT) : text;
}

/**
 * The model-refusal class of an agy refusal, read from the lane's stderr
 * provider lines only: agy-run's own wrapper lines and the model's stdout
 * never classify a refusal.
 */
function agyRefusalClass(stderr: unknown): StopReasonValue {
  const providerStderr = (typeof stderr === 'string' ? stderr : '')
    .split(/\r?\n/)
    .filter((raw) => !cleanAgyLine(raw).startsWith(AGY_WRAPPER_PREFIX))
    .join('\n');
  // Classify the same at-most-300-character detail the refusal carries, never
  // the unbounded screened text: a class marker beyond the detail limit must
  // not cool a seat on text the detail itself does not hold.
  const detail = agyRefusalDetail(providerStderr, '');
  const classified = classifyRunnerRefusal(detail);
  if (classified !== 'runner-refused') return classified;
  return /resource[-_ ]exhausted/i.test(detail) ? 'rate-limited' : 'runner-refused';
}

/** How much of the end of stderr is read for the failure code. */
const AGY_FAILURE_TAIL_LIMIT = 65_536;
/** agy-run's `why` text for broken settings can be a multi-line traceback; how far back its first line is sought. */
const AGY_SETTINGS_WHY_LIMIT = 40;
/** The only action names a reason may carry, in the order it lists them; any other is `other`. */
const AGY_DENIABLE_ACTIONS: ReadonlySet<string> = new Set([
  'command', 'execute_url', 'mcp', 'other', 'read_file', 'read_url', 'unsandboxed', 'write_file',
]);
// The lines bin/agy-run itself writes, spelled as it writes them.
export const AGY_LINE_ENDED = /^agy-run: ended after \d{1,9} s with exit (\d{1,3}) \(model /;
export const AGY_LINE_EMPTY = 'agy-run: agy returned an EMPTY response; that is a failed run, never a clean result';
export const AGY_LINE_NO_JSON = 'agy-run: agy returned no JSON result';
export const AGY_LINE_AGENT_ERROR = 'agy-run: agy reported a model or agent error (its exit 3); see AGY_ERROR above';
export const AGY_LINE_DENIED = 'agy-run: agy DENIED itself these actions (headless mode cannot ask):';
export const AGY_LINE_ALLOW_RULE =
  "agy-run: an allow rule for them belongs in agy's settings on this host, scoped to the worktree root; that is an owner change";
export const AGY_LINE_TARGETS = "agy-run: denied targets, from agy's record of conversation ";
export const AGY_LINE_TARGET = 'agy-run:   ';
export const AGY_LINE_SETTINGS_WHY = "agy-run: the lane's own agy settings BREAK the rule after the run: ";
export const AGY_LINE_SETTINGS =
  'agy-run: a lane may not widen its own permissions (trustedWorkspaces empty, no read_url); this run is a failure and the owner looks';
export const AGY_LINE_CLEANUP = /^agy-run: (?:refusing to remove .*: it is not under |.* is a symlink; leaving it alone$)/;

/**
 * A closed code for why an agy run left no result, for the recorded reason
 * only. No text of stderr is returned.
 *
 * stderr is agy's own output followed by agy-run's lines, so a line counts only
 * as written by agy-run (no cleaning or indent) and only in agy-run's closing
 * block: read backwards from its `ended after` line, which must be last and
 * name the same exit status. With no `ended` line at all, exit 1 or 2 with an
 * agy-run line is a failure before agy started. Both writers share the stream,
 * so the code is a diagnostic label and nothing may decide on it.
 */
function agyFailureCode(stderr: unknown, exitCode: number): string {
  const lines = agyTailLines(stderr);
  const ended = AGY_LINE_ENDED.exec(lines.at(-1) ?? '');
  if (ended === null) return agyNoEndedCode(lines, exitCode);
  if (Number(ended[1]) !== exitCode) return 'unclassified';
  let at = lines.length - 2;
  while (AGY_LINE_CLEANUP.test(lines[at] ?? '')) at -= 1;
  if (lines[at] === AGY_LINE_SETTINGS) return agySettingsCode(lines, at);
  const denied = agyDeniedBlock(lines, at);
  return agyVerdictCode(lines[denied?.above ?? at], exitCode, denied?.actions ?? null);
}

/** The non-empty lines of the end of stderr, as written but for trailing space. */
function agyTailLines(stderr: unknown): readonly string[] {
  return (typeof stderr === 'string' ? stderr.slice(-AGY_FAILURE_TAIL_LIMIT) : '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');
}

/** The code of a stderr whose last line is not agy-run's `ended after` line. */
function agyNoEndedCode(lines: readonly string[], exitCode: number): string {
  const beforeStart =
    (exitCode === 1 || exitCode === 2) &&
    !lines.some((line) => line.includes('agy-run: ended after ')) &&
    lines.some((line) => line.startsWith('agy-run: '));
  return beforeStart ? 'setup-failed' : 'unclassified';
}

/** `at` holds the closing settings line; its opening line must sit within the limit above it. */
function agySettingsCode(lines: readonly string[], at: number): string {
  const opened = lines
    .slice(Math.max(0, at - AGY_SETTINGS_WHY_LIMIT), at)
    .some((line) => line.startsWith(AGY_LINE_SETTINGS_WHY));
  return opened ? 'settings-broken' : 'unclassified';
}

/** The denied-actions block ending at `at`: its actions and the index above it; null when there is none. */
function agyDeniedBlock(
  lines: readonly string[],
  at: number,
): { readonly actions: string; readonly above: number } | null {
  let top = at;
  while ((lines[top] ?? '').startsWith(AGY_LINE_TARGET)) top -= 1;
  if (top !== at && (lines[top] ?? '').startsWith(AGY_LINE_TARGETS)) top -= 1;
  const names = lines[top - 1] ?? '';
  if (lines[top] !== AGY_LINE_ALLOW_RULE || !names.startsWith(AGY_LINE_DENIED)) return null;
  return { actions: agyDeniedActions(names.slice(AGY_LINE_DENIED.length)), above: top - 2 };
}

/** The code from agy-run's verdict line and the denied actions; a verdict counts only with its exit status. */
function agyVerdictCode(verdict: string | undefined, exitCode: number, denied: string | null): string {
  if (exitCode === 4 && verdict === AGY_LINE_AGENT_ERROR) return 'agent-error';
  if (denied !== null) return `action-denied:${denied}`;
  if (exitCode === 1 && verdict === AGY_LINE_EMPTY) return 'empty-response';
  if (exitCode === 1 && verdict === AGY_LINE_NO_JSON) return 'no-json';
  return 'unclassified';
}

function agyDeniedActions(names: string): string {
  const found = new Set(
    names
      .split(' ')
      .filter((name) => name !== '')
      .map((name) => (AGY_DENIABLE_ACTIONS.has(name) ? name : 'other')),
  );
  if (found.size === 0) return 'other';
  return [...AGY_DENIABLE_ACTIONS].filter((action) => found.has(action)).join(',');
}

export interface AgyRunnerAdapterOptions {
  /** Executor owning the lane-runner host's subprocesses. Never defaulted: the transport is a root's decision. */
  readonly executor: CommandExecutorPort;
  /** The host's declared agy mode. Absent is `edit-only`, the conservative mode (D7). */
  readonly mode?: AgyRunnerMode;
  /** Path of the agy-run script on the lane-runner host; absent, `agyRunBinOf` decides. */
  readonly agyRunBin?: string;
  /**
   * Transport of the executor owning the lane-runner host's subprocesses (D5).
   * The environment allow-list governs that local process — for `ssh`, the
   * local ssh client, which is then the only place `SSH_AUTH_SOCK` is kept;
   * the remote command runs in the lane host's login environment and never
   * receives it. An undeclared transport keeps the trimmed environment.
   */
  readonly transport?: 'local' | 'ssh';
  /** Capability overrides on top of the enforced defaults. */
  readonly capabilities?: Partial<RunnerIsolationCapabilities>;
  /** The installation host the adapter runs on; recorded on every attempt it starts (H9a). */
  readonly hostName?: string;
  /** Recorded as `host` when `transport` is `ssh`, as an opencode v2 dispatch records it. */
  readonly sshAlias?: string;
  /** Optional resolver for cross-process lookup of an attempt's worktree path when not cached in memory. */
  readonly resolveWorktreePath?: (attemptId: string) => Promise<string | null> | string | null;
  /** Optional resolver for the attempt record, used to confirm the recorded runner kind. */
  readonly resolveAttempt?: (attemptId: string) => Promise<AttemptRecord | null> | AttemptRecord | null;
  /**
   * The pinned-hash guard of the agy lane host. When set, a start checks it
   * before `agy-run` and again after the run settles, and only one start runs
   * on this adapter at a time. Absent: today's behaviour, no check, no flag.
   */
  readonly guard?: AgyGuardPort;
  /** Seconds to wait after a run before the post-check; integer 0 to 3600, default 0. */
  readonly settleSeconds?: number;
  /** Injected wait, before a re-check and between the run and the post-check; `signal` ends it early. */
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  /** Clock in epoch milliseconds, bounding the re-checks before a run; default the system's. */
  readonly now?: () => number;
}

const GUARD_SETTLE_MAX_SECONDS = 3600;

/**
 * The re-checks before a run, for a guard whose only failed check is a left lane process. A login's user
 * manager stays 10 s after its last logout, so the limit is the settle setting held between 20 s (long
 * enough to outlast it, also with no settle set) and 60 s.
 */
const GUARD_RECHECK_INTERVAL_MS = 3_000;
const GUARD_RECHECK_MIN_SECONDS = 20;
const GUARD_RECHECK_MAX_SECONDS = 60;

/** True when a left lane process is the one and only thing the guard reported. */
function onlyProcessLeft(answer: AgyGuardCheckResult): boolean {
  const checks = answer.outcome === 'changed' ? answer.evidence?.checks : undefined;
  return checks?.length === 1 && checks[0] === 'process-left';
}

/** A start waiting to re-check the guard; a stop or an abort ends the wait and no run follows. */
interface GuardWait {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly stop: AbortController;
  /** True between two checks, with none in flight. */
  sleeping: boolean;
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0 || signal?.aborted === true) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const defaultCapabilities: RunnerIsolationCapabilities = {
  // The enforced default is today's env-only behaviour, so its profile reports
  // the loader-derived `legacy-asserted` source (D4) exactly as the opencode
  // adapter's does. A `full` host's `declared` profile is wired by the roots.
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

const CAPABILITY_KEYS = new Set<string>(['filesystemScope', 'source', ...capabilityBooleans]);

/** True when every capability key is a known name and every boolean one is absent or a real boolean. */
function capabilitiesWellFormed(value: object): boolean {
  const need = value as Readonly<Record<string, unknown>>;
  const known = Object.keys(need).every((key) => CAPABILITY_KEYS.has(key));
  return (
    known &&
    capabilityBooleans.every((key) => !(key in need) || typeof need[key] === 'boolean')
  );
}

/** The read of the recorded attempt failed, which says nothing about the lane. */
const LOOKUP_FAILED = Symbol('attempt lookup failed');

const LOOKUP_FAILED_REASON = 'The recorded attempt could not be read';

/** Nothing observed, nothing concluded: the fail-closed session status. */
export function unknownStatus(): RunnerSessionStatus {
  return {
    runnerReachable: 'unknown',
    workspacePreparation: 'unprepared',
    workerCommand: 'not-started',
    completionReceipt: null,
    artifactsCollected: false,
  };
}

/**
 * A confirmed stop. It records exitStatus null and stoppedByRequest, never the 143 of the signal
 * the script may have had to escalate to.
 */
export function stoppedByRequestResult(request: StopRunnerSessionRequest): StopRunnerSessionResult {
  return {
    outcome: 'terminated',
    receipt: {
      attemptId: request.attemptId,
      sessionId: request.sessionId,
      endedAtIso: new Date().toISOString(),
      authoritative: true,
      exitStatus: null,
      stoppedByRequest: true,
    },
  };
}

/**
 * The refusal reason of a guard answer that is not clean. `pins` is used only when the guard itself said a
 * pin differs; the exit code and the failed checks follow when the answer has them.
 */
function guardReason(answer: AgyGuardCheckResult, pins: string, other: string): string {
  const { evidence } = answer;
  const text = evidence?.checks.includes('pins-changed') === true ? pins : other;
  return `agy guard: ${text}${evidence === undefined ? '' : ` (${agyGuardCheckText(evidence)})`}`;
}

function postRunReason(answer: AgyGuardCheckResult): string {
  return guardReason(answer, 'pinned hashes differ after the run', 'check failed after the run');
}

export class AgyRunnerAdapter implements ExecutionRunnerPort {
  /** Locator for status/abort calls: the attempt's worktree when known. */
  private readonly worktreeByAttemptId = new Map<string, string>();
  /** The session id of each attempt's latest run that this instance returned as started. */
  private readonly finishedSessionByAttemptId = new Map<string, string>();
  /** The guard checks of each attempt's latest guarded start, until they are taken. */
  private readonly guardChecksByAttemptId = new Map<string, AgyGuardCheckRecord[]>();
  /** Settles when the running guarded start ends; null when none runs. One agy lane at a time. */
  private guardedStart: Promise<void> | null = null;
  /** The guarded start that is waiting to re-check, if any. */
  private guardWait: GuardWait | null = null;

  constructor(private readonly options: AgyRunnerAdapterOptions) {}

  describeCapabilities(): RunnerIsolationCapabilities {
    return { ...defaultCapabilities, ...this.options.capabilities };
  }

  /** agy runs no tunnel port; the record carries the kind and a null port (D7). */
  describeRunner(): AttemptRunnerRecord {
    return this.runnerRecord(null);
  }

  /**
   * The runner record this adapter reports: kind agy, a null port, the ssh
   * alias on `host` when the transport is ssh, and the installation host
   * name when known. With neither host option set this is exactly the
   * pre-AG-2 literal.
   */
  private runnerRecord(model: string | null): AttemptRunnerRecord {
    return {
      kind: 'agy',
      remotePort: null,
      host:
        this.options.transport === 'ssh' &&
        this.options.sshAlias !== undefined &&
        this.options.sshAlias.trim() !== ''
          ? this.options.sshAlias
          : null,
      ...(this.options.hostName !== undefined ? { hostName: this.options.hostName } : {}),
      agent: null,
      model,
      variant: null,
    };
  }

  async startSession(rawRequest: StartRunnerSessionRequest): Promise<StartRunnerSessionResult> {
    // One guard at the entry: the request is copied once as plain data and only
    // the frozen copy is read afterwards, so no trap or accessor can run.
    const request = readPlainRequest<StartRunnerSessionRequest>(rawRequest, 'requiredCapabilities');
    if (request === null) {
      return { outcome: 'refused', reason: 'Runner start request is malformed or hostile' };
    }

    const capabilities = this.describeCapabilities();
    const required = request.requiredCapabilities as unknown;
    if (required === undefined || required === null || typeof required !== 'object') {
      return { outcome: 'refused', reason: 'Runner does not satisfy required isolation capabilities' };
    }
    const need = required as RunnerIsolationCapabilities;
    const unsatisfied =
      !capabilitiesWellFormed(need) ||
      need.filesystemScope !== capabilities.filesystemScope ||
      capabilityBooleans.some(
        (capability) => need[capability] === true && capabilities[capability] === false,
      );
    if (unsatisfied) {
      return { outcome: 'refused', reason: 'Runner does not satisfy required isolation capabilities' };
    }

    // The seat comes from the frozen brief exactly as for the opencode seat.
    const seatOverride = request.seatOverride;
    const model = seatOverride?.model ?? request.model ?? request.modelAssignment?.model;
    if (!model || typeof model !== 'string' || model.trim() === '') {
      return { outcome: 'refused', reason: 'No model specified for runner session' };
    }
    // The model is a value beside --model, never a flag: refuse anything that
    // could be read as one before a single process is spawned.
    if (!isValidAgyModel(model)) {
      return { outcome: 'refused', reason: agyModelRefusal(model) };
    }
    // agy's argv is pinned: no --agent and no --variant exist. A seat that
    // names one is refused rather than quietly run as a different seat.
    const agent = seatOverride?.agent ?? request.agent ?? request.modelAssignment?.agent;
    const variant = seatOverride?.variant ?? request.variant ?? request.modelAssignment?.variant;
    if (agent !== undefined && typeof agent !== 'string') {
      return { outcome: 'refused', reason: 'Runner start request is malformed or hostile' };
    }
    if (variant !== undefined && typeof variant !== 'string') {
      return { outcome: 'refused', reason: 'Runner start request is malformed or hostile' };
    }
    if (agent !== undefined && agent.trim() !== '') {
      return { outcome: 'refused', reason: `agy has no agent flag; the seat's agent '${agent}' cannot be honoured` };
    }
    // `default` names no variant, so it asks for nothing agy cannot do.
    if (variant !== undefined && variant.trim() !== '' && variant.trim() !== 'default') {
      return { outcome: 'refused', reason: `agy has no variant flag; the seat's variant '${variant}' cannot be honoured` };
    }

    // One path check for the start and for recorded paths: refuse relative,
    // empty or dot segments, control characters and a leading dash before
    // any process is spawned.
    if (!isSafeAgyWorktreePath(request.worktreePath) || typeof request.attemptId !== 'string') {
      return { outcome: 'refused', reason: 'Worktree path is invalid' };
    }

    const guard = this.options.guard;
    if (guard === undefined) {
      return this.rememberFinished(request.attemptId, await this.runAgy(request, model));
    }
    if (this.guardedStart !== null) {
      return { outcome: 'runner-unavailable', reason: 'one agy lane at a time' };
    }
    let ended = (): void => undefined;
    this.guardedStart = new Promise<void>((resolve) => {
      ended = resolve;
    });
    try {
      return this.rememberFinished(request.attemptId, await this.runGuarded(request, model, guard));
    } finally {
      this.guardedStart = null;
      ended();
    }
  }

  private rememberFinished(
    attemptId: string,
    result: StartRunnerSessionResult,
  ): StartRunnerSessionResult {
    if (result.outcome === 'started') {
      this.finishedSessionByAttemptId.set(attemptId, result.sessionId);
    }
    return result;
  }

  /**
   * True when the session's run has ended. `startSession` waits for the whole run and agy prints
   * the conversation id in its last output, so any id other than the attempt-bound one belongs to
   * a finished run. The attempt-bound id also names a lane that may still be running, so it counts
   * only when this instance saw that run finish or the stored attempt shows that it did. An abort
   * goes by worktree, so for a finished session it could only reach a later lane there.
   */
  private async isFinishedSession(attemptId: string, sessionId: unknown): Promise<boolean> {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    if (sessionId !== `agy-${attemptId}`) return true;
    if (this.finishedSessionByAttemptId.get(attemptId) === sessionId) return true;
    return this.storedRunEnded(attemptId, sessionId);
  }

  /**
   * True when the stored attempt holds the numbers of the asked session's run. They are stored
   * only for a start that answered `started`, after the whole run, and every new dispatch removes
   * them. A read that fails shows nothing.
   */
  private async storedRunEnded(attemptId: string, sessionId: string): Promise<boolean> {
    try {
      const record = await this.options.resolveAttempt?.(attemptId);
      if (record === null || record === undefined) return false;
      return (
        record.id === attemptId &&
        record.sessionId === sessionId &&
        record.runner?.kind === 'agy' &&
        record.agyRunUsage !== null &&
        record.agyRunUsage !== undefined
      );
    } catch {
      return false;
    }
  }

  takeAgyGuardChecks(attemptId: string): readonly AgyGuardCheckRecord[] {
    const checks = this.guardChecksByAttemptId.get(attemptId) ?? [];
    this.guardChecksByAttemptId.delete(attemptId);
    return checks;
  }

  /** Checks the guard once and keeps the evidence of the answer for the attempt. */
  private async checkGuard(
    guard: AgyGuardPort,
    callPoint: AgyGuardCallPoint,
    attemptId: string,
  ): Promise<AgyGuardCheckResult> {
    const answer = await guard.check();
    const record = agyGuardCheckRecord(callPoint, answer);
    if (record !== null) {
      const earlier = this.guardChecksByAttemptId.get(attemptId) ?? [];
      this.guardChecksByAttemptId.set(attemptId, [...earlier, record]);
    }
    return answer;
  }

  /** The guarded start: pre-check, the run, then a post-check on every exit path. */
  private async runGuarded(
    request: StartRunnerSessionRequest,
    model: string,
    guard: AgyGuardPort,
  ): Promise<StartRunnerSessionResult> {
    this.guardChecksByAttemptId.delete(request.attemptId);
    const settleSeconds = this.options.settleSeconds ?? 0;
    if (
      !Number.isInteger(settleSeconds) ||
      settleSeconds < 0 ||
      settleSeconds > GUARD_SETTLE_MAX_SECONDS
    ) {
      return { outcome: 'runner-unavailable', reason: 'agy guard: unavailable' };
    }
    const first = await this.checkGuard(guard, 'before-run', request.attemptId);
    const { answer: pre, waitedSeconds, stopped } = await this.recheckLeftProcess(guard, first, settleSeconds, request);
    if (stopped) {
      return { outcome: 'refused', reason: 'agy start was stopped before the run' };
    }
    if (pre.outcome === 'busy') {
      return { outcome: 'runner-unavailable', reason: 'agy guard: busy, one agy lane at a time' };
    }
    if (pre.outcome === 'changed') {
      return {
        outcome: 'runner-unavailable',
        reason: guardReason(pre, 'pinned hashes changed; security stop, do not retry', 'check failed; security stop, do not retry'),
      };
    }
    if (pre.outcome !== 'clean') {
      return { outcome: 'runner-unavailable', reason: guardReason(pre, 'unavailable', 'unavailable') };
    }
    // The wait comes out of the run's own time limit, so the attempt never takes longer than it allows.
    const runRequest =
      waitedSeconds > 0 && request.timeLimitSeconds > 0
        ? { ...request, timeLimitSeconds: request.timeLimitSeconds - waitedSeconds }
        : request;
    let result: StartRunnerSessionResult;
    try {
      result = await this.runAgy(runRequest, model);
    } catch (error) {
      // The run may have touched the pinned files before it threw: verify (best effort), then let
      // the throw propagate so the caller reconciles the unknown start.
      await this.postRunCheck(guard, settleSeconds, request.attemptId).catch(() => undefined);
      throw error;
    }
    // The post-check runs on every exit path (started, blocked, refused, no exit status), not
    // only for a started run. A throw from the check or the settle wait propagates (reconciling).
    const post = await this.postRunCheck(guard, settleSeconds, request.attemptId);
    if (post.outcome === 'clean') {
      return result;
    }
    if (result.outcome === 'started') {
      this.worktreeByAttemptId.delete(request.attemptId);
      return { outcome: 'refused', reason: postRunReason(post) };
    }
    // Blocked: the lane may still be live, so the result and its reservation stay, whatever the check says.
    if (result.outcome === 'blocked') {
      return result;
    }
    // Any other non-started result: a guard that did not pass refuses; busy or unreadable keep the result.
    return post.outcome === 'changed' ? { outcome: 'refused', reason: postRunReason(post) } : result;
  }

  /**
   * Re-checks the guard at short intervals while a left lane process is its only failure, up to the limit.
   * The last answer stands, so a process that stays is refused under its own name and any other answer is
   * taken at once. Of the re-checks only the latest is kept as evidence, after the first check.
   */
  private async recheckLeftProcess(
    guard: AgyGuardPort,
    first: AgyGuardCheckResult,
    settleSeconds: number,
    request: StartRunnerSessionRequest,
  ): Promise<{ answer: AgyGuardCheckResult; waitedSeconds: number; stopped: boolean }> {
    if (!onlyProcessLeft(first)) {
      return { answer: first, waitedSeconds: 0, stopped: false };
    }
    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? defaultSleep;
    const { attemptId, worktreePath, timeLimitSeconds } = request;
    let limitMs =
      Math.min(Math.max(settleSeconds, GUARD_RECHECK_MIN_SECONDS), GUARD_RECHECK_MAX_SECONDS) * 1000;
    if (timeLimitSeconds > 0) {
      // At least one second is left for the run itself.
      limitMs = Math.min(limitMs, (timeLimitSeconds - 1) * 1000);
    }
    const wait: GuardWait = { attemptId, worktreePath, stop: new AbortController(), sleeping: false };
    const { signal } = wait.stop;
    // Raced against the sleep, so a stop ends the wait whatever the sleep does with the signal.
    const stopped = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    this.guardWait = wait;
    const startedAt = now();
    const firstRecords = this.guardChecksByAttemptId.get(attemptId) ?? [];
    let answer = first;
    try {
      let elapsedMs = 0;
      while (onlyProcessLeft(answer) && elapsedMs < limitMs && !signal.aborted) {
        wait.sleeping = true;
        await Promise.race([sleep(Math.min(GUARD_RECHECK_INTERVAL_MS, limitMs - elapsedMs), signal), stopped]);
        wait.sleeping = false;
        if (signal.aborted) break;
        this.guardChecksByAttemptId.set(attemptId, firstRecords);
        answer = await this.checkGuard(guard, 'before-run', attemptId);
        elapsedMs = now() - startedAt;
      }
    } finally {
      this.guardWait = null;
    }
    const waitedSeconds = Math.ceil((now() - startedAt) / 1000);
    // A check that answered clean only after the time limit leaves no time for a run.
    const outOfTime = answer.outcome === 'clean' && timeLimitSeconds > 0 && waitedSeconds >= timeLimitSeconds;
    return { answer: outOfTime ? first : answer, waitedSeconds, stopped: signal.aborted };
  }

  /**
   * Ends a start's wait to re-check. A sleeping start ends at once and is waited for, so the next start
   * does not find the lane busy; one with a check in flight ends when that check answers.
   */
  private async stopGuardWait(wait: GuardWait): Promise<void> {
    const ending = wait.sleeping ? this.guardedStart : null;
    wait.stop.abort();
    await ending;
  }

  /** Settles, then re-checks the guard. Throws from the wait or the check propagate. */
  private async postRunCheck(
    guard: AgyGuardPort,
    settleSeconds: number,
    attemptId: string,
  ): Promise<AgyGuardCheckResult> {
    await (this.options.sleep ?? defaultSleep)(settleSeconds * 1000);
    return this.checkGuard(guard, 'after-run', attemptId);
  }

  private async runAgy(
    request: StartRunnerSessionRequest,
    model: string,
  ): Promise<StartRunnerSessionResult> {
    if (!isSafeAgyWorktreePath(request.worktreePath)) {
      return { outcome: 'refused', reason: 'Worktree path is invalid' };
    }
    this.worktreeByAttemptId.set(request.attemptId, request.worktreePath);
    this.finishedSessionByAttemptId.delete(request.attemptId);
    const mode = this.options.mode ?? 'edit-only';
    const guarded = this.options.guard !== undefined;
    const argv = agyRunArgv({
      bin: this.binPath(),
      worktreePath: request.worktreePath,
      model,
      mode,
      ...(guarded ? { timeoutSeconds: request.timeLimitSeconds, ephemeralHome: true } : {}),
    });

    // A guarded run gets a margin so agy-run's own `--timeout` answers first.
    const timeoutMs =
      request.timeLimitSeconds > 0
        ? (request.timeLimitSeconds + (guarded ? AGY_RUN_TIMEOUT_MARGIN_SECONDS : 0)) * 1000
        : AGY_RUN_DEFAULT_TIMEOUT_MS;
    const result = await this.run(argv, { timeoutMs });

    // No exit code at all: the budget expired, the process tree was signalled,
    // or the script never started. The lane may still be running in the
    // worktree (with `--detach` it outlives the dispatcher), so the start is
    // blocked: the reservation is kept and reconcile or stop resolve the
    // worktree.
    if (result.exitCode === null) {
      const recovery =
        '; the lane may still be running in the worktree, so inspect it with agy-run --status before retrying';
      return {
        outcome: 'blocked',
        runner: this.runnerRecord(model),
        reason:
          result.errorCode === 'timeout'
            ? `agy run timed out without an exit status (timeout)${recovery}`
            : `agy run ended without an exit status (${
                result.error ?? result.signal ?? 'unknown cause'
              })${recovery}`,
      };
    }
    if (result.exitCode === AGY_RUN_EXIT_BUSY) {
      return {
        outcome: 'blocked',
        runner: this.runnerRecord(model),
        reason: 'Worktree already has an active session (agy-run exit 75)',
      };
    }
    if (result.exitCode !== 0) {
      return this.agyRefusal('agy run failed', result.exitCode, result.stderr);
    }

    const agyResult = parseAgyRunResult(result.stdout);
    if (agyResult === null || agyResult.response === null || agyResult.response.trim() === '') {
      // agy-run already reports an empty response as exit 1; re-checked here so
      // no version of the script can turn one into a clean result.
      return this.agyRefusal('agy run produced no response', result.exitCode, result.stderr);
    }

    return {
      outcome: 'started',
      sessionId: agyResult.conversationId ?? `agy-${request.attemptId}`,
      usage: agyResult.usage,
      runner: this.runnerRecord(model),
    };
  }

  async inspectSession(rawSession: RunnerSessionRef): Promise<RunnerSessionStatus> {
    const session = readPlainRequest<RunnerSessionRef>(rawSession);
    if (session === null) return unknownStatus();
    const worktreePath = await this.readAgyWorktreePath(session);
    if (typeof worktreePath !== 'string') return unknownStatus();

    let result: { readonly exitCode: number | null };
    try {
      result = await this.run([this.binPath(), '--status', '--dir', worktreePath]);
    } catch {
      return unknownStatus();
    }
    if (result.exitCode === 3) {
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'active',
        completionReceipt: null,
        artifactsCollected: false,
      };
    }
    if (result.exitCode === 0) {
      // agy-run's `--status` reports only whether a lane runs, never how it
      // ended: the exit status that decided the run was reported by the start
      // that ran it, so this receipt carries no exit code of its own.
      return {
        runnerReachable: 'reachable',
        workspacePreparation: 'prepared',
        workerCommand: 'ended',
        completionReceipt: {
          attemptId: session.attemptId,
          sessionId: session.sessionId,
          endedAtIso: new Date().toISOString(),
          authoritative: true,
          exitStatus: null,
          stoppedByRequest: false,
        },
        artifactsCollected: false,
      };
    }
    return unknownStatus();
  }

  async stopSession(rawRequest: StopRunnerSessionRequest): Promise<StopRunnerSessionResult> {
    const request = readPlainRequest<StopRunnerSessionRequest>(rawRequest);
    if (request === null) {
      return { outcome: 'refused', reason: 'Worktree directory not resolved for agy session abort' };
    }
    // Nothing runs while a start waits to re-check the guard, and after this none will.
    if (this.guardWait?.attemptId === request.attemptId) {
      await this.stopGuardWait(this.guardWait);
      return stoppedByRequestResult(request);
    }
    const worktreePath = await this.readAgyWorktreePath(request);
    if (worktreePath === LOOKUP_FAILED) {
      return { outcome: 'unknown', reason: LOOKUP_FAILED_REASON };
    }
    if (worktreePath === null) {
      return { outcome: 'refused', reason: 'Worktree directory not resolved for agy session abort' };
    }

    if (await this.isFinishedSession(request.attemptId, request.sessionId)) {
      return stoppedByRequestResult(request);
    }

    let result: Awaited<ReturnType<CommandExecutorPort['run']>>;
    try {
      result = await this.run([this.binPath(), '--abort', '--dir', worktreePath]);
    } catch {
      return { outcome: 'unknown', reason: 'agy-run --abort could not be run' };
    }
    if (result.exitCode === 0) {
      return stoppedByRequestResult(request);
    }
    if (result.exitCode === null) {
      return {
        outcome: 'unknown',
        reason: `agy-run --abort ended without an exit status: ${
          result.error ?? result.signal ?? 'unknown cause'
        }`,
      };
    }
    return {
      outcome: 'still-running',
      reason: result.stderr || result.stdout || 'agy-run --abort did not confirm termination',
    };
  }

  /**
   * What runs in a worktree directory, without a session id: `agy-run
   * --status` on the recorded agy lane's worktree. Exit 0 means idle; exit 3
   * means running with the session id convention `startSession` already uses.
   * Anything else, including a ref that is not an agy lane, is unknown.
   */
  async inspectWorktreeRun(rawRef: WorktreeRunRef): Promise<WorktreeRunState> {
    const ref = readPlainRequest<WorktreeRunRef>(rawRef);
    if (ref === null) return { state: 'unknown', reason: 'Not an agy lane worktree' };
    const worktreePath = await this.readAgyWorktreePath(ref);
    if (worktreePath === LOOKUP_FAILED) return { state: 'unknown', reason: LOOKUP_FAILED_REASON };
    if (worktreePath === null) {
      return { state: 'unknown', reason: 'Not an agy lane worktree' };
    }
    let result: {
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly error?: string;
    };
    try {
      result = await this.run([this.binPath(), '--status', '--dir', worktreePath]);
    } catch (error) {
      return { state: 'unknown', reason: `Status command failed: ${String(error)}` };
    }
    if (result.exitCode === 0) {
      return { state: 'idle' };
    }
    if (result.exitCode === 3) {
      return { state: 'running', sessionId: `agy-${ref.attemptId}` };
    }
    return {
      state: 'unknown',
      reason: `status command exited ${result.exitCode}: ${result.stderr || result.stdout || 'no output'}`,
    };
  }

  /**
   * Abort whatever runs in a worktree directory, by directory: `agy-run
   * --abort` on the recorded agy lane's worktree, mapped like stopSession.
   * Exit 0 confirms the abort; non-zero exits stay `still-running`, a ref
   * that is not an agy lane is `refused`, and a thrown subprocess is
   * `unknown`.
   */
  async abortWorktreeRun(rawRequest: AbortWorktreeRunRequest): Promise<AbortWorktreeRunResult> {
    const request = readPlainRequest<AbortWorktreeRunRequest>(rawRequest);
    if (request === null) {
      return { outcome: 'refused', reason: 'Worktree directory not resolved for agy worktree abort' };
    }
    const worktreePath = await this.readAgyWorktreePath(request);
    if (worktreePath === LOOKUP_FAILED) {
      return { outcome: 'unknown', reason: LOOKUP_FAILED_REASON };
    }
    if (worktreePath === null) {
      return { outcome: 'refused', reason: 'Worktree directory not resolved for agy worktree abort' };
    }
    if (this.guardWait?.worktreePath === worktreePath) {
      await this.stopGuardWait(this.guardWait);
      return { outcome: 'aborted', endedAtIso: new Date().toISOString() };
    }
    let result: {
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly error?: string;
    };
    try {
      result = await this.run([this.binPath(), '--abort', '--dir', worktreePath]);
    } catch (error) {
      return { outcome: 'unknown', reason: `Abort command failed: ${String(error)}` };
    }
    if (result.exitCode === 0) {
      return { outcome: 'aborted', endedAtIso: new Date().toISOString() };
    }
    if (result.exitCode === null) {
      return {
        outcome: 'unknown',
        reason: `agy-run --abort ended without an exit status: ${
          result.error ?? result.signal ?? 'unknown cause'
        }`,
      };
    }
    return {
      outcome: 'still-running',
      reason: result.stderr || result.stdout || 'agy-run --abort did not confirm termination',
    };
  }

  /**
   * The worktree of a recorded agy lane, or null when the lane cannot be
   * identified as one. Inspect and stop key on the recorded kind and the
   * worktree: an opencode record, or a missing one, never reaches agy-run.
   */
  private async agyWorktreePath(
    session: Pick<RunnerSessionRef, 'attemptId' | 'worktreePath' | 'runner'>,
  ): Promise<string | null> {
    if (typeof session.attemptId !== 'string') return null;
    const recordedRunner =
      session.runner ?? (await this.options.resolveAttempt?.(session.attemptId))?.runner ?? null;
    if (recordedRunner?.kind !== 'agy') return null;

    const resolved =
      session.worktreePath ??
      this.worktreeByAttemptId.get(session.attemptId) ??
      (await this.options.resolveWorktreePath?.(session.attemptId)) ??
      (await this.options.resolveAttempt?.(session.attemptId))?.worktreePath ??
      null;
    return isSafeAgyWorktreePath(resolved) ? resolved : null;
  }

  /** `agyWorktreePath`, with a failed or rejected lookup as its own answer. */
  private async readAgyWorktreePath(
    session: Pick<RunnerSessionRef, 'attemptId' | 'worktreePath' | 'runner'>,
  ): Promise<string | null | typeof LOOKUP_FAILED> {
    try {
      return await this.agyWorktreePath(session);
    } catch {
      return LOOKUP_FAILED;
    }
  }

  private binPath(): string {
    return agyRunBinOf(this.options.agyRunBin);
  }

  /**
   * A refused agy run: fixed words, then the provider's class word when the
   * stderr text names one, else the exit status and a closed failure code. No
   * provider text is ever stored.
   */
  private agyRefusal(what: string, exitCode: number, stderr: unknown): StartRunnerSessionResult {
    const reasonClass = agyRefusalClass(stderr);
    const exit = `exit ${String(exitCode)}`;
    if (reasonClass === 'runner-refused') {
      return { outcome: 'refused', reason: `${what} (${exit}; ${agyFailureCode(stderr, exitCode)})` };
    }
    // A failed exit keeps its status beside the class; a zero exit never named one.
    const prefix = exitCode === 0 ? what : `${what} (${exit})`;
    return { outcome: 'refused', reason: `${prefix}: ${reasonClass}`, reasonClass };
  }

  /**
   * Run one agy-run argv on the lane-runner host's executor with the agy
   * environment allow-list, which governs the local process the executor
   * spawns (the local ssh client when the transport is ssh) — never a remote
   * command, whose environment is the lane host's login environment. A
   * refused command is a result like any other; only an unreadable executor
   * throws, and the caller maps that to a failed run.
   */
  private async run(
    argv: readonly string[],
    options?: { readonly timeoutMs?: number },
  ): Promise<{ readonly exitCode: number | null; readonly signal: string | null; readonly stdout: string; readonly stderr: string; readonly error?: string; readonly errorCode?: CommandRunErrorCode }> {
    return this.options.executor.run(argv, {
      env: buildAgyRunnerEnv(undefined, { transport: this.options.transport }),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      maxBufferBytes: AGY_RUN_MAX_BUFFER_BYTES,
    });
  }
}