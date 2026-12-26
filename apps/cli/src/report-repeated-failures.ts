/**
 * `fleet-v2 report repeated-failures`: the repeated failure signatures of the
 * selected period, ranked by the metered cost of the runs that did not merge.
 * Read-only: it reads lane runs, their journal entries and the spend ledger,
 * then prints one JSON document with the same report as Markdown.
 */

import { buildRepeatedFailureReport, isZonedIsoDateTime } from '@fleet/work-execution';
import type {
  RepeatedFailureRow,
  RepeatedFailureTotals,
  SpendLedgerRow,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';

const PERIOD_MS = 14 * 24 * 60 * 60 * 1000;
/** How long before the previous period an attempt of a current run is looked for. */
const SPEND_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_TIME_VALUE_BYTES = 64;
const FLAG_NAMES: ReadonlySet<string> = new Set(['--since', '--until']);
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  '__proto__', 'constructor', 'prototype',
  '--__proto__', '--constructor', '--prototype',
]);

interface ReportRepeatedFailuresPeriod {
  readonly startIso: string;
  readonly endIso: string;
}

interface ReportRepeatedFailuresFlags extends ReportRepeatedFailuresPeriod {
  readonly startMs: number;
  readonly endMs: number;
}

type ParseFlagsResult =
  | { readonly ok: true; readonly flags: ReportRepeatedFailuresFlags }
  | { readonly ok: false };

/**
 * Decode the two times once at the command boundary. Only the two exact flag
 * names are accepted, each once; their values are bounded and zoned ISO
 * instants, and the start must be before the end.
 */
function parseFlags(argv: readonly string[], now: Date): ParseFlagsResult {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!FLAG_NAMES.has(flag) || RESERVED_NAMES.has(flag)) {
      return { ok: false };
    }
    if (values.has(flag)) {
      return { ok: false };
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false };
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_TIME_VALUE_BYTES) {
      return { ok: false };
    }
    values.set(flag, value);
    index += 1;
  }

  const rawEndIso = values.get('--until') ?? now.toISOString();
  if (!isZonedIsoDateTime(rawEndIso)) {
    return { ok: false };
  }
  const endMs = Date.parse(rawEndIso);
  const rawStartIso = values.get('--since') ?? new Date(endMs - PERIOD_MS).toISOString();
  if (!isZonedIsoDateTime(rawStartIso)) {
    return { ok: false };
  }
  const startMs = Date.parse(rawStartIso);
  if (startMs >= endMs) {
    return { ok: false };
  }
  return {
    ok: true,
    flags: {
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      startMs,
      endMs,
    },
  };
}

/** The spend rows of every month from `fromMs` to `toMs`; null when one cannot be read. */
async function readSpend(
  runtime: FleetCliRuntime,
  fromMs: number,
  toMs: number,
): Promise<SpendLedgerRow[] | null> {
  const rows: SpendLedgerRow[] = [];
  const cursor = new Date(fromMs);
  cursor.setUTCDate(1);
  cursor.setUTCHours(0, 0, 0, 0);
  while (cursor.getTime() < toMs) {
    try {
      const read = await runtime.execution.spendLedger.readMonth(cursor.toISOString().slice(0, 7));
      if (read.outcome !== 'read') {
        return null;
      }
      rows.push(...read.rows);
    } catch {
      return null;
    }
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return rows;
}

const usd = (value: number): string => `$${value.toFixed(2)}`;

function missingCostText(count: number): string {
  return count === 1 ? '1 attempt without a cost' : `${count} attempts without a cost`;
}

/** A metered total: a lower bound whenever an attempt or the total has no figure. */
function totalCostText(totals: RepeatedFailureTotals): string {
  const cost = totals.unmergedMeteredUsd;
  if (cost === null) {
    return totals.attemptsWithoutCost === 0
      ? 'at least $0.00'
      : `at least $0.00 (${missingCostText(totals.attemptsWithoutCost)})`;
  }
  if (totals.attemptsWithoutCost > 0) {
    return `at least ${usd(cost)} (${missingCostText(totals.attemptsWithoutCost)})`;
  }
  return usd(cost);
}

/** One row's unmerged cost; merged-only rows were not costed. */
function rowCostText(row: RepeatedFailureRow): string {
  if (row.unmergedMeteredUsd === null) {
    return row.mergedRuns === row.runs ? 'not counted' : 'at least $0.00';
  }
  return row.attemptsWithoutCost > 0 ? `at least ${usd(row.unmergedMeteredUsd)}` : usd(row.unmergedMeteredUsd);
}

function markdownCell(value: string | number): string {
  return String(value).replace(/\|/g, '\\|');
}

const TABLE_COLUMNS = [
  'Signature', 'Area', 'Runs', 'Merged runs', 'Unmerged metered cost',
  'Attempts without cost', 'First seen', 'Last seen', 'Previous-period runs',
] as const;

function markdownRow(row: RepeatedFailureRow): string {
  const cells: readonly (string | number)[] = [
    row.signature,
    row.area,
    row.runs,
    row.mergedRuns,
    rowCostText(row),
    row.attemptsWithoutCost,
    row.firstAtIso,
    row.lastAtIso,
    row.previousRuns,
  ];
  return `| ${cells.map(markdownCell).join(' | ')} |`;
}

export function renderRepeatedFailuresMarkdown(
  flags: ReportRepeatedFailuresPeriod,
  totals: RepeatedFailureTotals,
  rows: readonly RepeatedFailureRow[],
): string {
  return [
    `# Repeated failures, ${flags.startIso} to ${flags.endIso}`,
    '',
    `Summary: ${totals.runsSeen} runs seen; ${totals.runsWithSignature} runs with a signature; `
      + `${totals.unmergedRunsWithoutSignature} unmerged runs without a signature; `
      + `metered cost of unmerged runs ${totalCostText(totals)}.`,
    '',
    'Rows overlap when a run has more than one failure signature, so their runs and costs must not be added up.',
    '',
    `| ${TABLE_COLUMNS.join(' | ')} |`,
    `|${' --- |'.repeat(TABLE_COLUMNS.length)}`,
    ...rows.map(markdownRow),
  ].join('\n');
}

function refuse(io: CliIo, reason: string): number {
  io.stdout(`${JSON.stringify({ outcome: 'refused', reason })}\n`);
  return 1;
}

/** `fleet-v2 report repeated-failures`: read the stores and print one JSON document. */
export async function repeatedFailuresCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  now: Date,
): Promise<number> {
  const parsed = parseFlags(argv, now);
  if (!parsed.ok) {
    io.stderr('report repeated-failures: expected bounded --since and --until zoned ISO instants\n');
    return 2;
  }
  const flags = parsed.flags;
  const periodMs = flags.endMs - flags.startMs;
  const previousStartMs = flags.startMs - periodMs;
  let runs;
  let entriesByRun;
  let spend: SpendLedgerRow[] | null;
  try {
    runs = await runtime.conductor.laneRunRepository.list();
    entriesByRun = await runtime.conductor.laneRunJournal.listForRuns(runs.map((run) => run.runId));
    spend = await readSpend(runtime, previousStartMs - SPEND_LOOKBACK_MS, flags.endMs);
  } catch {
    return refuse(io, 'stores-unreadable');
  }
  if (spend === null) {
    return refuse(io, 'stores-unreadable');
  }

  const result = buildRepeatedFailureReport({
    runs: runs.map((run) => ({ runId: run.runId, attemptIds: run.attemptIds })),
    entriesByRun,
    spend,
    startIso: flags.startIso,
    endIso: flags.endIso,
  });
  if (!result.ok) {
    return refuse(io, result.reason);
  }
  const report = { rows: result.rows, totals: result.totals };
  io.stdout(`${JSON.stringify({
    outcome: 'completed',
    ...report,
    markdown: renderRepeatedFailuresMarkdown(flags, report.totals, report.rows),
  })}\n`);
  return 0;
}
