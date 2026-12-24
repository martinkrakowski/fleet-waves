/**
 * `fleet-v2 conductor watch <runId>`: follows one lane run's redacted output
 * stream by byte cursor through the in-process watch port. It writes to no
 * store, takes no lock and reads no keyboard input. Every line is stripped of
 * control characters before it reaches the terminal, and a failed read is its
 * own status line and exit 1, never an empty success.
 */
import {
  DEFAULT_WATCH_MAX_CALLS_PER_WINDOW,
  DEFAULT_WATCH_WINDOW_MS,
  LANE_RUN_ID_PATTERN,
  type WatchLaneRunPort,
  type WatchLaneRunResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';
import { printable } from './tui/input.js';

const USAGE = 'Usage: fleet-v2 conductor watch <runId> [--once] [--json] [--cursor <n>] [--poll-ms <n>]\n';

const DEFAULT_POLL_MS = 1000;
const MIN_POLL_MS = 50;
const MAX_POLL_MS = 60_000;
/** The shortest wait between reads that stays inside the port's call budget however long the watch runs. */
const POLL_FLOOR_MS = Math.floor(DEFAULT_WATCH_WINDOW_MS / DEFAULT_WATCH_MAX_CALLS_PER_WINDOW) + 1;
const INTEGER_PATTERN = /^(?:0|[1-9][0-9]{0,15})$/;

interface WatchFlags {
  readonly runId: string;
  readonly once: boolean;
  readonly json: boolean;
  readonly cursor?: number;
  readonly pollMs: number;
}

type OkResult = Extract<WatchLaneRunResult, { outcome: 'ok' }>;

const UNREADABLE: WatchLaneRunResult = { outcome: 'unavailable', exitCode: 1, reason: 'unreadable' };

/** The flags and positionals as given; null on a repeated or unknown flag, or a missing value. */
function collectArguments(argv: readonly string[]): { flags: Map<string, string>; positionals: string[] } | null {
  const flags = new Map<string, string>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    const takesValue = name === '--cursor' || name === '--poll-ms';
    const known = takesValue || token === '--once' || token === '--json';
    if (!known || flags.has(name)) return null;
    let value: string | undefined = '';
    if (takesValue) {
      value = equals === -1 ? argv[++index] : token.slice(equals + 1);
    }
    if (value === undefined) return null;
    flags.set(name, value);
  }
  return { flags, positionals };
}

/** A non-negative safe integer flag value, or null when malformed. */
function integer(value: string): number | null {
  const parsed = Number(value);
  return INTEGER_PATTERN.test(value) && Number.isSafeInteger(parsed) ? parsed : null;
}

function parseWatchFlags(argv: readonly string[]): WatchFlags | null {
  const collected = collectArguments(argv);
  if (collected === null || collected.positionals.length !== 1) return null;
  const { flags } = collected;
  const rawCursor = flags.get('--cursor');
  const rawPoll = flags.get('--poll-ms');
  const cursor = rawCursor === undefined ? undefined : integer(rawCursor);
  const pollMs = rawPoll === undefined ? DEFAULT_POLL_MS : integer(rawPoll);
  if (cursor === null || pollMs === null || pollMs < MIN_POLL_MS || pollMs > MAX_POLL_MS) return null;
  return {
    runId: collected.positionals[0]!,
    once: flags.has('--once'),
    json: flags.has('--json'),
    pollMs,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** One JSON document per line; DEL and C1, which `JSON.stringify` leaves raw, are escaped too. */
function jsonLine(result: WatchLaneRunResult): string {
  const text = JSON.stringify(result).replace(
    /[\u007f-\u009f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${text}\n`;
}

/** The port for a runtime that composes none: it refuses a malformed id and otherwise reads nothing. */
const UNWIRED_PORT: WatchLaneRunPort = {
  watchLaneRun: async ({ runId }) =>
    LANE_RUN_ID_PATTERN.test(runId) ? UNREADABLE : { outcome: 'refused', exitCode: 1, reasonCode: 'invalid-run-id' },
};

/** The fixed status text of a failed read: closed codes only. */
function failureText(result: WatchLaneRunResult): string {
  switch (result.outcome) {
    case 'refused':
      return `refused ${result.reasonCode}`;
    case 'cursor-expired':
      return `cursor-expired earliestCursor=${result.earliestCursor}`;
    case 'unavailable':
      return `unavailable ${result.reason}`;
    case 'not-found':
    case 'budget-exhausted':
      return result.outcome;
    default:
      return 'unavailable unreadable';
  }
}

async function readOnce(port: WatchLaneRunPort, runId: string, cursor: number | undefined): Promise<WatchLaneRunResult> {
  try {
    return await port.watchLaneRun({ runId, ...(cursor === undefined ? {} : { cursor }) });
  } catch {
    return UNREADABLE;
  }
}

function printBatch(result: OkResult, json: boolean, io: CliIo): void {
  if (json) {
    io.stdout(jsonLine(result));
    return;
  }
  for (const line of result.lines) {
    io.stdout(`${printable(line)}\n`);
  }
}

function printFailure(result: WatchLaneRunResult, json: boolean, io: CliIo): void {
  if (json) {
    io.stdout(jsonLine(result));
    return;
  }
  io.stderr(`conductor watch: ${failureText(result)}\n`);
}

/** Whether the run is in a terminal state; an unknown answer keeps the watch going. */
function runEndedCheck(runtime: FleetCliRuntime, options: ConductorCliOptions): (runId: string) => Promise<boolean> {
  if (options.isRunEnded !== undefined) return options.isRunEnded;
  return async (runId) => {
    try {
      const nowIso = options.now === undefined ? new Date().toISOString() : options.now();
      const result = await runtime?.conductor?.inspectLaneRuns?.inspectLaneRuns({ runId, nowIso });
      const state = result?.outcome === 'listed' ? result.runs[0]?.state : undefined;
      return state === 'stopped' || state === 'merged';
    } catch {
      return false;
    }
  };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

interface FollowDependencies {
  readonly port: WatchLaneRunPort;
  readonly isRunEnded: (runId: string) => Promise<boolean>;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

/**
 * Reads until the run has ended and a read made after that was seen finds no further complete line. An
 * unterminated last fragment never crosses the port, so it is reported and not waited for.
 */
async function follow(flags: WatchFlags, io: CliIo, deps: FollowDependencies): Promise<number> {
  let cursor = flags.cursor;
  let ended = false;
  const waitMs = Math.max(flags.pollMs, POLL_FLOOR_MS);
  while (!deps.signal.aborted) {
    const result = await readOnce(deps.port, flags.runId, cursor);
    if (deps.signal.aborted) return 0;
    if (result.outcome !== 'ok') {
      printFailure(result, flags.json, io);
      return 1;
    }
    printBatch(result, flags.json, io);
    cursor = result.nextCursor;
    if (flags.once) return 0;
    const drained = result.eof || result.lines.length === 0;
    if (ended && drained) {
      if (!result.eof) io.stderr('conductor watch: unfinished last line not shown\n');
      return 0;
    }
    ended ||= drained && (await deps.isRunEnded(flags.runId));
    await deps.sleep(waitMs, deps.signal);
  }
  return 0;
}

export async function watchCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.stdout(USAGE);
    return 0;
  }
  const flags = parseWatchFlags(argv);
  if (flags === null) {
    io.stderr(USAGE);
    return 2;
  }
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  const ownSignals = options.stopSignal === undefined;
  if (ownSignals) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }
  try {
    return await follow(flags, io, {
      port: options.watch ?? runtime?.conductor?.watchLaneRun ?? UNWIRED_PORT,
      isRunEnded: runEndedCheck(runtime, options),
      sleep: options.sleep ?? defaultSleep,
      signal: options.stopSignal ?? controller.signal,
    });
  } finally {
    if (ownSignals) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
}
