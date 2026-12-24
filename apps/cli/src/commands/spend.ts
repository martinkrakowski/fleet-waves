/**
 * The `spend` command group: `markers` lists the month's spend ledger appends
 * still marked as pending and `clear-marker` removes one of them. A provider
 * with a monthly budget is refused while a marker without a stored row remains.
 * Clearing is the operator's decision that the month may be counted without it,
 * and a marker with no stored row needs `--allow-unrecorded`.
 */

import { CliUsageError, type CommandHandler, type Payload } from './payload.js';

const MARKERS_ALLOWED_KEYS: ReadonlySet<string> = new Set(['month']);
const CLEAR_ALLOWED_KEYS: ReadonlySet<string> = new Set(['month', 'marker', 'allowUnrecorded']);

function rejectUnknownKeys(payload: Payload, subcommand: string, allowed: ReadonlySet<string>): void {
  if (Object.keys(payload).some((key) => !allowed.has(key))) {
    throw new CliUsageError(`spend ${subcommand} was given an option it does not accept`);
  }
}

function readString(payload: Payload, key: string): string {
  const value = payload[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliUsageError(`--${key} requires a non-empty value`);
  }
  return value;
}

const markers: CommandHandler = async (payload, runtime) => {
  rejectUnknownKeys(payload, 'markers', MARKERS_ALLOWED_KEYS);
  const month = readString(payload, 'month');
  return (await runtime.execution.spendLedger.listPending?.(month)) ?? { outcome: 'unavailable' };
};

const clearMarker: CommandHandler = async (payload, runtime) => {
  rejectUnknownKeys(payload, 'clear-marker', CLEAR_ALLOWED_KEYS);
  const month = readString(payload, 'month');
  const marker = readString(payload, 'marker');
  const allow = payload['allowUnrecorded'];
  if (allow !== undefined && allow !== true) {
    throw new CliUsageError('--allow-unrecorded takes no value');
  }
  const options = { allowUnrecorded: allow === true };
  return (
    (await runtime.execution.spendLedger.clearPending?.(month, marker, options)) ?? { outcome: 'unavailable' }
  );
};

export const spendCommands: Readonly<Record<string, CommandHandler>> = {
  markers,
  'clear-marker': clearMarker,
};
