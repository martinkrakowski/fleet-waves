/**
 * The `scorecard` command group of the CLI driver: `append` writes one terminal
 * run's row to the lane scorecard and `compare` reads the scorecard before and
 * after a split date. Unknown options and malformed values are usage errors
 * (exit 2) raised before any use case runs; the use cases' refusals and unknown
 * rows are returned unchanged and exit through `exitCodeForResult`.
 */

import { CliUsageError, type CommandHandler, type Payload } from './payload.js';

const APPEND_ALLOWED_KEYS: ReadonlySet<string> = new Set(['runId', 'nowIso']);
const COMPARE_ALLOWED_KEYS: ReadonlySet<string> = new Set(['split', 'from', 'to', 'budgetMs']);
const SEATS_ALLOWED_KEYS: ReadonlySet<string> = new Set(['minSample']);
const INTEGER_TEXT = /^-?\d+$/;

function rejectUnknownKeys(payload: Payload, subcommand: string, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw new CliUsageError(`Unknown option for scorecard ${subcommand}: ${key}.`);
    }
  }
}

function readString(payload: Payload, key: string, flag: string): string {
  const value = payload[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliUsageError(`--${flag} requires a non-empty value`);
  }
  return value;
}

function readOptionalString(payload: Payload, key: string, flag: string): string | undefined {
  if (!Object.hasOwn(payload, key) || payload[key] === undefined) return undefined;
  return readString(payload, key, flag);
}

function readBudgetMs(payload: Payload): number | undefined {
  const value = payload['budgetMs'];
  if (value === undefined) return undefined;
  let budgetMs: number;
  if (typeof value === 'number') {
    budgetMs = value;
  } else if (typeof value === 'string' && INTEGER_TEXT.test(value.trim())) {
    budgetMs = Number(value.trim());
  } else {
    throw new CliUsageError('--budget-ms requires an integer number of milliseconds');
  }
  if (!Number.isSafeInteger(budgetMs)) {
    throw new CliUsageError('--budget-ms requires an integer number of milliseconds');
  }
  return budgetMs;
}

const append: CommandHandler = async (payload, runtime) => {
  rejectUnknownKeys(payload, 'append', APPEND_ALLOWED_KEYS);
  const runId = readString(payload, 'runId', 'run-id');
  const nowIso = readOptionalString(payload, 'nowIso', 'now-iso') ?? runtime.daemon.now();
  return await runtime.execution.appendScorecard.appendScorecard({ runId, nowIso });
};

const compare: CommandHandler = async (payload, runtime) => {
  rejectUnknownKeys(payload, 'compare', COMPARE_ALLOWED_KEYS);
  const split = readString(payload, 'split', 'split');
  const from = readOptionalString(payload, 'from', 'from');
  const to = readOptionalString(payload, 'to', 'to');
  const budgetMs = readBudgetMs(payload);
  return await runtime.execution.compareScorecard.compareScorecard({
    split,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(budgetMs !== undefined ? { budgetMs } : {}),
  });
};

/** Pass rates by seat and tier: a report for an operator's decision; nothing changes configuration. */
const seats: CommandHandler = async (payload, runtime) => {
  rejectUnknownKeys(payload, 'seats', SEATS_ALLOWED_KEYS);
  const value = payload['minSample'];
  if (value === undefined) {
    return await runtime.execution.reportSeatPassRates.reportSeatPassRates({});
  }
  const isValidText = typeof value === 'string' && INTEGER_TEXT.test(value);
  const isValidNumber = typeof value === 'number' && Number.isSafeInteger(value);
  if ((!isValidText && !isValidNumber) || Number(value) < 1) {
    throw new CliUsageError('--min-sample requires a positive integer');
  }
  return await runtime.execution.reportSeatPassRates.reportSeatPassRates({ minSample: Number(value) });
};

export const scorecardCommands: Readonly<Record<string, CommandHandler>> = { append, compare, seats };
