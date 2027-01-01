// Adapter scaffold — implemented for lane KF-15b.
/**
 * OpencodeApiUsageAdapter implements UsagePort by running the reviewed
 * `ocm-run --usage <session-id> --all-messages` subprocess, which reaches the opencode
 * server's HTTP API the way a dispatch reaches it (the dial port, the ssh
 * forward and the auth file `bin/ocm-run` already handles) and prints the
 * session body and then every page of assistant messages, newest first, as one
 * JSON line each, ending with an empty page when all were read. The adapter maps
 * a clean exit with a parseable first line to `read`; anything else — a
 * non-zero exit, an unparseable line, a subprocess error or a timeout — is
 * `unavailable` with the reason built from the exit code and the first
 * stderr line. It never throws.
 */

import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import {
  classifyFinishReason,
  classifyTerminalError,
  runnerMinutesOf,
  type AttemptRecord,
  type AttemptUsageRecord,
} from '../../domain/execution-records.js';
import type {
  ReadUsageRequest,
  ReadUsageResult,
  UsagePort,
} from '../../application/ports/out/UsagePort.out-port.js';
import {
  RunnerSubprocessError,
  buildRunnerEnv,
  defaultOcmRunPath,
  runViaExecFile,
  type RunnerEnvOptions,
  type SubprocessResult,
} from './ExecutionRunnerAdapter.adapter.js';

const MAX_REASON_LINE_LENGTH = 200;

function hasSecretShape(text: string): boolean {
  return containsSecretShape(text) || LANE_DIFF_SECRET_PATTERNS.some((entry) => text.search(entry.regex) !== -1);
}

/** The ocm-run route for one attempt's recorded session, resolved before anything runs. */
export interface UsageRoute {
  readonly ok: true;
  /** The recorded runner's dial port, passed as `OCM_REMOTE_PORT`. */
  readonly remotePort: number;
  /** The ssh alias to dial; `null` for a local route (no `OCM_HOST`). */
  readonly sshHost: string | null;
  /** The auth file `ocm-run` sources as shell; `null` when there is none. */
  readonly authFile: string | null;
  readonly transport: 'local' | 'ssh';
}

/** A refused route: nothing runs and the read is `unavailable` with the route's reason. */
export interface UsageRouteRefusal {
  readonly ok: false;
  readonly reason: string;
}

export interface OpencodeApiUsageAdapterOptions {
  /**
   * Resolves the ocm-run route for the attempt's recorded session. The route
   * is the collected truth: a route that cannot be built refuses, which the
   * adapter reports as `unavailable` without running anything.
   */
  readonly routeForAttempt: (attempt: AttemptRecord) => UsageRoute | UsageRouteRefusal;
  /** Path of the ocm-run binary; the bundled `bin/ocm-run` when omitted. */
  readonly ocmRunBin?: string;
  /** Deterministic subprocess execution for unit tests. */
  readonly run?: typeof runViaExecFile;
  /** Wall-clock budget for the read; defaults to 20 000 ms. */
  readonly timeoutMs?: number;
  /** Clock for the read timestamp; defaults to the system clock. */
  readonly now?: () => Date;
}

/** Default wall-clock budget for one usage read. */
const DEFAULT_TIMEOUT_MS = 20_000;

/** Session ids are `ses_` followed by id characters only (a malformed id is refused before anything runs). */
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_]+$/;

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** An object that is neither an array nor shaped like one (a numeric `length`): no record the server sends has that. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).length !== 'number'
  );
}

/**
 * The model id of a parsed session body: `data.model.id` when it is a string,
 * else `data.model` when it is a string, else null.
 */
function modelOf(data: Record<string, unknown>): string | null {
  const model = data.model;
  if (isPlainRecord(model) && typeof model.id === 'string') {
    return model.id;
  }
  return stringOrNull(model);
}

/**
 * The first non-empty stdout line's `data` object: either a plain `data`
 * object or a bare object carrying an `id` string; null when the line is
 * missing, not JSON, or neither shape.
 */
function parseSessionLine(stdout: string): Record<string, unknown> | null {
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isPlainRecord(parsed) && isPlainRecord(parsed.data)) {
        return parsed.data;
      }
      if (isPlainRecord(parsed) && typeof parsed.id === 'string') {
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

/** One message page line's entries; null when the line is not a page. */
function parsePage(line: string): readonly unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isPlainRecord(parsed) && Array.isArray(parsed.data) ? parsed.data : null;
  } catch {
    return null;
  }
}

/** An assistant entry's header (flat, or under `info`); null for any other entry. */
function assistantOf(entry: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(entry)) return null;
  const info = isPlainRecord(entry.info) ? entry.info : entry;
  return info.role === 'assistant' || info.type === 'assistant' || entry.type === 'assistant' ? info : null;
}

/**
 * What the message pages (every stdout line after the first) say. `steps` is the count of assistant
 * messages, and only when the last page is empty: without that marker the walk stopped early, and a
 * partial count would read as a true one. `last` is the newest assistant message, the first one of
 * the first page, which no later page can change.
 */
function readMessages(stdout: string): { steps: number | null; last: Record<string, unknown> | null } {
  const lines = stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '').slice(1);
  let steps = 0;
  let last: Record<string, unknown> | null = null;
  let complete = false;
  for (const [index, line] of lines.entries()) {
    const page = parsePage(line);
    if (page === null) return { steps: null, last };
    const found = page.map(assistantOf).filter((info) => info !== null);
    if (index === 0) last = found[0] ?? null;
    steps += found.length;
    complete = page.length === 0;
  }
  return { steps: complete ? steps : null, last };
}

/** The numeric status of an opencode error object (`data.statusCode`, `statusCode` or `status`), 100 to 599, else null. */
function statusOf(error: Record<string, unknown>): number | null {
  const data = isPlainRecord(error.data) ? error.data : {};
  for (const candidate of [data.statusCode, error.statusCode, data.status, error.status]) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
  }
  return null;
}

const BILLING_PHRASES = ['credit balance', 'insufficient credit', 'insufficient_quota'] as const;

/** Whether a 400 names a billing refusal in any of its message fields. Only the message is matched; nothing is stored. */
function isPaymentRefusal(status: number | null, error: Record<string, unknown>): boolean {
  if (status !== 400) return false;
  const data = isPlainRecord(error.data) ? error.data : null;
  return [error.message, data?.message].some(
    (message) =>
      typeof message === 'string' &&
      BILLING_PHRASES.some((phrase) => message.toLowerCase().includes(phrase)),
  );
}

/**
 * CB34: why the session ended, as closed vocabularies only. The newest answer's error wins over the session body's
 * error; the body's error is used only when the newest answer has none. The identifier (`name`, or `type` as opencode
 * 2.x sends it) and numeric status give an error class, except a 400 whose message names a billing refusal: that is
 * `payment` whatever the type gives. The last assistant message's `finish` gives a finish reason. No message text,
 * message part or prompt text is read into the result, so none can be stored.
 */
function terminalFieldsFrom(
  data: Record<string, unknown>,
  last: Record<string, unknown> | null,
): Partial<Pick<AttemptUsageRecord, 'terminalErrorClass' | 'finishReason' | 'terminalStatusCode'>> {
  const lastError = isPlainRecord(last?.error) ? last.error : null;
  const error = lastError ?? (isPlainRecord(data.error) ? data.error : null);
  const out: { -readonly [K in keyof AttemptUsageRecord]?: AttemptUsageRecord[K] } = {};
  if (error !== null) {
    const status = statusOf(error);
    out.terminalErrorClass = isPaymentRefusal(status, error)
      ? 'payment'
      : classifyTerminalError(error.name ?? error.type, status);
    if (status !== null) out.terminalStatusCode = status;
  }
  const reason = classifyFinishReason(last?.finish);
  if (reason !== null) out.finishReason = reason;
  return out;
}

export class OpencodeApiUsageAdapter implements UsagePort {
  constructor(private readonly options: OpencodeApiUsageAdapterOptions) {}

  async readUsage(request: ReadUsageRequest): Promise<ReadUsageResult> {
    const attempt = request.attempt;
    // No session id means nothing can be measured; nothing is run.
    if (attempt.sessionId === null) {
      return this.unavailable('no session id', attempt);
    }

    const route = this.options.routeForAttempt(attempt);
    if (!route.ok) {
      return this.unavailable(route.reason, attempt);
    }

    if (!SESSION_ID_PATTERN.test(attempt.sessionId)) {
      return this.unavailable('invalid session id', attempt);
    }

    const overrides: Record<string, string> = {
      OCM_REMOTE_PORT: String(route.remotePort),
    };
    if (route.sshHost !== null) {
      overrides.OCM_HOST = route.sshHost;
    }
    if (route.authFile !== null) {
      overrides.OPENCODE_AUTH_FILE = route.authFile;
    }
    const envOptions: RunnerEnvOptions = { transport: route.transport };
    // buildRunnerEnv returns a ProcessEnv whose values are typed `string | undefined`;
    // the sanitized environment only ever holds strings, narrowed here for the runner call.
    const env = buildRunnerEnv(overrides, envOptions) as Readonly<Record<string, string>>;

    let result: SubprocessResult;
    try {
      result = await (this.options.run ?? runViaExecFile)(
        this.options.ocmRunBin ?? defaultOcmRunPath(),
        ['--usage', attempt.sessionId, '--all-messages'],
        env,
        envOptions,
        { timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
      );
    } catch (error) {
      // A subprocess killed by its timeout is reported as timeout; any other
      // throw (a spawn failure, for example) is an executor error.
      if (error instanceof RunnerSubprocessError) {
        return this.unavailable('timeout', attempt);
      }
      return this.unavailable('executor error', attempt);
    }

    // ocm-run reserves exit 1 of --usage for an unknown session, but its shared
    // preamble (the tunnel, the /api/info probe) exits 1 too, so the session's
    // absence is read from ocm-run's own message, never from the code alone.
    if (result.exitCode === 1 && /\bno session \S+ on the server\b/.test(result.stderr)) {
      return this.unavailable('no-session', attempt);
    }
    if (result.exitCode !== 0) {
      return this.unavailable(this.reasonFor(result), attempt);
    }

    const data = parseSessionLine(result.stdout);
    if (data === null) {
      return this.unavailable('unparseable', attempt);
    }
    if (data.id !== attempt.sessionId) {
      return this.unavailable('another session', attempt);
    }

    return {
      outcome: 'read',
      usage: this.fromParsed(data, attempt, result.stdout),
    };
  }

  private fromParsed(
    data: Record<string, unknown>,
    attempt: AttemptRecord,
    stdout: string,
  ): AttemptUsageRecord {
    const messages = readMessages(stdout);
    const time = isPlainRecord(data.time) ? data.time : {};
    const created = numberOrNull(time.created);
    const updated = numberOrNull(time.updated);
    let wallSeconds: number | null = null;
    if (created !== null && updated !== null) {
      const seconds = Math.round(((updated - created) / 1000) * 10) / 10;
      // Two finite instants can still subtract to an overflow (Luna pass).
      wallSeconds = Number.isFinite(seconds) ? seconds : null;
    }
    const tokens = isPlainRecord(data.tokens) ? data.tokens : {};
    const cache = isPlainRecord(tokens.cache) ? tokens.cache : {};
    return {
      source: 'opencode-api',
      readAtIso: this.now().toISOString(),
      sessionId: attempt.sessionId,
      steps: messages.steps,
      wallSeconds,
      runnerMinutes: runnerMinutesOf(wallSeconds),
      tokensInput: numberOrNull(tokens.input),
      tokensOutput: numberOrNull(tokens.output),
      tokensReasoning: numberOrNull(tokens.reasoning),
      tokensCacheRead: numberOrNull(cache.read),
      tokensCacheWrite: numberOrNull(cache.write),
      costUsd: numberOrNull(data.cost),
      model: modelOf(data),
      agent: stringOrNull(data.agent),
      reason: null,
      ...terminalFieldsFrom(data, messages.last),
    };
  }

  private unavailable(reason: string, attempt: AttemptRecord): ReadUsageResult {
    return {
      outcome: 'unavailable',
      usage: {
        source: 'unavailable',
        readAtIso: this.now().toISOString(),
        sessionId: attempt.sessionId,
        steps: null,
        wallSeconds: null,
        runnerMinutes: null,
        tokensInput: null,
        tokensOutput: null,
        tokensReasoning: null,
        tokensCacheRead: null,
        tokensCacheWrite: null,
        costUsd: null,
        model: null,
        agent: null,
        reason,
      },
    };
  }

  private reasonFor(result: SubprocessResult): string {
    const firstLine = result.stderr.split('\n').map((line) => line.trim()).find((line) => line !== '');
    const exit = `exit ${result.exitCode}`;
    if (firstLine === undefined) return exit;
    const line = firstLine.replace(/\p{Cc}/gu, ' ');
    // The whole line is checked, before it is cut.
    if ([firstLine, line].some(hasSecretShape)) return exit;
    return `${exit}: ${line.slice(0, MAX_REASON_LINE_LENGTH)}`;
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }
}
