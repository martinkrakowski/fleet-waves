/**
 * `fleet-v2 conductor watch <runId>`: a read-only, in-process view of one
 * lane run's sanitized output stream. The command owns no store and accepts no
 * input: it reads bounded batches through `WatchLaneRunPort`, advances by the
 * returned byte cursor and stops cleanly on an interrupt or a terminal run.
 */

import {
  LANE_RUN_ID_PATTERN,
  type WatchLaneRunResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { stripTerminalControl, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

const WATCH_USAGE =
  'Usage: fleet-v2 conductor watch <runId> [--once] [--json] [--cursor <n>] [--poll-ms <n>]';
const DEFAULT_POLL_MS = 1_000;
const MIN_POLL_MS = 50;
const MAX_POLL_MS = 60_000;
const CURSOR_PATTERN = /^(?:0|[1-9][0-9]{0,15})$/;

type ParsedWatchArguments =
  | { readonly kind: 'help' }
  | { readonly kind: 'usage' }
  | {
      readonly kind: 'command';
      readonly runId: string;
      readonly once: boolean;
      readonly json: boolean;
      readonly cursor?: number;
      readonly pollMs: number;
    };

type WatchOkResult = Extract<WatchLaneRunResult, { readonly outcome: 'ok' }>;

type WatchFailure =
  | {
      readonly outcome: 'refused';
      readonly exitCode: 1;
      readonly reasonCode:
        | 'invalid-request'
        | 'invalid-run-id'
        | 'invalid-cursor'
        | 'invalid-detector';
    }
  | { readonly outcome: 'not-found'; readonly exitCode: 1 }
  | {
      readonly outcome: 'cursor-expired';
      readonly exitCode: 1;
      readonly earliestCursor: number;
    }
  | {
      readonly outcome: 'unavailable';
      readonly exitCode: 1;
      readonly reason: 'unreadable' | 'transport-error' | 'timeout';
    }
  | { readonly outcome: 'budget-exhausted'; readonly exitCode: 1 };

const UNAVAILABLE_UNREADABLE: WatchFailure = Object.freeze({
  outcome: 'unavailable',
  exitCode: 1,
  reason: 'unreadable',
});

/** Parses a non-negative safe-integer byte cursor with a canonical spelling. */
function parseCursor(raw: string): number | null {
  if (!CURSOR_PATTERN.test(raw)) {
    return null;
  }
  const cursor = Number(raw);
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
}

/** Parses the bounded polling interval. */
function parsePollMs(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) {
    return null;
  }
  const pollMs = Number(raw);
  return Number.isSafeInteger(pollMs) &&
    pollMs >= MIN_POLL_MS &&
    pollMs <= MAX_POLL_MS
    ? pollMs
    : null;
}

/** Parses the one positional and the closed flag set; an unknown token is never echoed. */
function parseWatchArguments(argv: readonly string[]): ParsedWatchArguments {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { kind: 'help' };
  }

  let runId: string | undefined;
  let once = false;
  let json = false;
  let cursor: number | undefined;
  let pollMs: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--once') {
      if (once) {
        return { kind: 'usage' };
      }
      once = true;
      continue;
    }
    if (token === '--json') {
      if (json) {
        return { kind: 'usage' };
      }
      json = true;
      continue;
    }
    if (token === '--cursor' || token.startsWith('--cursor=')) {
      if (cursor !== undefined) {
        return { kind: 'usage' };
      }
      const raw =
        token === '--cursor'
          ? argv[index + 1]
          : token.slice('--cursor='.length);
      if (raw === undefined) {
        return { kind: 'usage' };
      }
      const parsed = parseCursor(raw);
      if (parsed === null) {
        return { kind: 'usage' };
      }
      cursor = parsed;
      if (token === '--cursor') {
        index += 1;
      }
      continue;
    }
    if (token === '--poll-ms' || token.startsWith('--poll-ms=')) {
      if (pollMs !== undefined) {
        return { kind: 'usage' };
      }
      const raw =
        token === '--poll-ms'
          ? argv[index + 1]
          : token.slice('--poll-ms='.length);
      if (raw === undefined) {
        return { kind: 'usage' };
      }
      const parsed = parsePollMs(raw);
      if (parsed === null) {
        return { kind: 'usage' };
      }
      pollMs = parsed;
      if (token === '--poll-ms') {
        index += 1;
      }
      continue;
    }
    if (token.startsWith('-')) {
      return { kind: 'usage' };
    }
    if (runId !== undefined) {
      return { kind: 'usage' };
    }
    runId = token;
  }

  if (runId === undefined) {
    return { kind: 'usage' };
  }
  return {
    kind: 'command',
    runId,
    once,
    json,
    ...(cursor === undefined ? {} : { cursor }),
    pollMs: pollMs ?? DEFAULT_POLL_MS,
  };
}

/** The unsuccessful result of an unwired command. */
function failureText(failure: WatchFailure): string {
  switch (failure.outcome) {
    case 'refused':
      return `conductor watch: refused ${failure.reasonCode}\n`;
    case 'not-found':
      return 'conductor watch: not-found\n';
    case 'cursor-expired':
      return `conductor watch: cursor-expired earliestCursor=${failure.earliestCursor}\n`;
    case 'unavailable':
      return `conductor watch: unavailable ${failure.reason}\n`;
    case 'budget-exhausted':
      return 'conductor watch: budget-exhausted\n';
  }
}

/** Writes one closed failure to stderr and returns the command's exit code. */
function reportFailure(
  io: CliIo,
  json: boolean,
  failure: WatchFailure,
): number {
  if (json) {
    io.stderr(`${JSON.stringify(failure)}\n`);
  } else {
    io.stderr(failureText(failure));
  }
  return 1;
}

/** A non-negative safe integer, excluding negative zero. */
function isCursorValue(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  );
}

/** Maps a typed result to one closed failure, never exposing an unknown outcome or value. */
function failureFromResult(result: WatchLaneRunResult): WatchFailure {
  switch (result.outcome) {
    case 'refused':
      return { outcome: 'refused', exitCode: 1, reasonCode: result.reasonCode };
    case 'not-found':
      return { outcome: 'not-found', exitCode: 1 };
    case 'cursor-expired':
      return isCursorValue(result.earliestCursor)
        ? {
            outcome: 'cursor-expired',
            exitCode: 1,
            earliestCursor: result.earliestCursor,
          }
        : UNAVAILABLE_UNREADABLE;
    case 'unavailable':
      return { outcome: 'unavailable', exitCode: 1, reason: result.reason };
    case 'budget-exhausted':
      return { outcome: 'budget-exhausted', exitCode: 1 };
    default:
      return UNAVAILABLE_UNREADABLE;
  }
}

/** The successful, terminal-control-free result, or null for an unknown shape. */
function safeOkResult(result: WatchLaneRunResult): WatchOkResult | null {
  if (result.outcome !== 'ok') {
    return null;
  }
  if (
    !Array.isArray(result.lines) ||
    !isCursorValue(result.nextCursor) ||
    typeof result.eof !== 'boolean' ||
    !isCursorValue(result.redactedCount)
  ) {
    return null;
  }
  const lines: string[] = [];
  for (const line of result.lines) {
    if (typeof line !== 'string') {
      return null;
    }
    lines.push(stripTerminalControl(line));
  }
  return {
    outcome: 'ok',
    exitCode: 0,
    lines,
    nextCursor: result.nextCursor,
    eof: result.eof,
    redactedCount: result.redactedCount,
  };
}

/** An abort-aware sleep used between polls. */
function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) {
      finish();
    }
  });
}

const ABORTED = Symbol('aborted');

/** Resolves with the value, or the abort marker when the signal fires first. */
function abortable<T>(
  value: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    return Promise.resolve(ABORTED);
  }
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const finish = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      finish();
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    value.then(
      (resolved) => {
        finish();
        resolve(resolved);
      },
      (error: unknown) => {
        finish();
        reject(error);
      },
    );
  });
}

/** The configured clock for the read-only terminal-state check. */
function nowIso(options: ConductorCliOptions): string {
  try {
    return options.now?.() ?? new Date().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

/** Whether the runtime's local lane-run record is already terminal. */
async function runtimeRunEnded(
  runtime: FleetCliRuntime,
  runId: string,
  options: ConductorCliOptions,
): Promise<boolean> {
  try {
    const inspected = await runtime.conductor.inspectLaneRuns.inspectLaneRuns({
      nowIso: nowIso(options),
      runId,
    });
    if (inspected.outcome !== 'listed' || !Array.isArray(inspected.runs)) {
      return false;
    }
    return inspected.runs.some(
      (run) =>
        run.runId === runId &&
        (run.state === 'stopped' || run.state === 'merged'),
    );
  } catch {
    return false;
  }
}

/** Whether one run has ended; an injected checker's error is an unknown, not an end. */
async function isRunEnded(
  runtime: FleetCliRuntime,
  runId: string,
  options: ConductorCliOptions,
): Promise<boolean> {
  try {
    if (options.isRunEnded !== undefined) {
      return (await options.isRunEnded(runId)) === true;
    }
    return await runtimeRunEnded(runtime, runId, options);
  } catch {
    return false;
  }
}

/**
 * Reads one lane run's sanitized output stream.
 *
 * The command resolves the in-process port, validates its arguments before any
 * read, advances only by the cursor returned by the port and writes nothing.
 */
export async function watchCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const parsed = parseWatchArguments(argv);
  if (parsed.kind === 'help') {
    io.stdout(`${WATCH_USAGE}\n`);
    return 0;
  }
  if (parsed.kind === 'usage') {
    io.stderr(`conductor watch: usage\n${WATCH_USAGE}\n`);
    return 2;
  }

  const watchPort = options.watch ?? runtime?.conductor?.watchLaneRun;
  if (watchPort === undefined) {
    if (!LANE_RUN_ID_PATTERN.test(parsed.runId)) {
      return reportFailure(io, parsed.json, {
        outcome: 'refused',
        exitCode: 1,
        reasonCode: 'invalid-run-id',
      });
    }
    return reportFailure(io, parsed.json, UNAVAILABLE_UNREADABLE);
  }

  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  if (options.stopSignal !== undefined) {
    const external = options.stopSignal;
    const forwardAbort = (): void => controller.abort();
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener('abort', forwardAbort, { once: true });
      cleanups.push(() => external.removeEventListener('abort', forwardAbort));
    }
  } else {
    const stop = (): void => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    cleanups.push(() => process.removeListener('SIGINT', stop));
    cleanups.push(() => process.removeListener('SIGTERM', stop));
  }

  try {
    let cursor = parsed.cursor;
    while (true) {
      if (controller.signal.aborted) {
        return 0;
      }

      let rawResult: WatchLaneRunResult;
      try {
        const request = {
          runId: parsed.runId,
          ...(cursor === undefined ? {} : { cursor }),
        };
        const pending = Promise.resolve().then(() =>
          watchPort.watchLaneRun(request),
        );
        const raced = await abortable(pending, controller.signal);
        if (raced === ABORTED) {
          return 0;
        }
        rawResult = raced;
      } catch {
        return reportFailure(io, parsed.json, UNAVAILABLE_UNREADABLE);
      }

      if (rawResult.outcome === 'ok') {
        const safeResult = safeOkResult(rawResult);
        if (safeResult === null) {
          return reportFailure(io, parsed.json, UNAVAILABLE_UNREADABLE);
        }
        if (parsed.json) {
          io.stdout(`${JSON.stringify(safeResult)}\n`);
        } else {
          for (const line of safeResult.lines) {
            io.stdout(`${line}\n`);
          }
        }
        cursor = safeResult.nextCursor;
        if (parsed.once) {
          return 0;
        }
        if (safeResult.eof) {
          const ended = await abortable(
            Promise.resolve().then(() =>
              isRunEnded(runtime, parsed.runId, options),
            ),
            controller.signal,
          );
          if (ended === ABORTED) {
            return 0;
          }
          if (ended) {
            return 0;
          }
        }
      } else {
        return reportFailure(io, parsed.json, failureFromResult(rawResult));
      }

      try {
        const pending = (options.sleep ?? defaultSleep)(
          parsed.pollMs,
          controller.signal,
        );
        const raced = await abortable(
          Promise.resolve(pending),
          controller.signal,
        );
        if (raced === ABORTED) {
          return 0;
        }
      } catch {
        return reportFailure(io, parsed.json, UNAVAILABLE_UNREADABLE);
      }
    }
  } finally {
    for (const cleanup of cleanups.reverse()) {
      cleanup();
    }
  }
}
