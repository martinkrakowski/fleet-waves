/**
 * `fleet-v2 report change-cost`: what each merged change cost, for lanes, helpers and hand work alike.
 * Read-only: one JSON document on stdout, with the same report as Markdown in its `markdown` field. The
 * merged changes and the usage outside the platform come from `--input`; the run journal is not read.
 */

import { closeSync, openSync, readSync } from 'node:fs';
import { types } from 'node:util';

import { buildChangeCostReport, isZonedIsoDateTime, parseChangeCostInput } from '@fleet/work-execution';
import type {
  ChangeCostPeriod,
  ChangeCostReport,
  ChangeCostRow,
  ChangeCostRun,
  KnownAverage,
  MeteredTotal,
  SpendLedgerRow,
  TokenCount,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** How long before the first period an attempt of a merged unit is still looked for. */
const SPEND_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;

const usd = (value: number): string => `$${value.toFixed(2)}`;
const millions = (tokens: number): string => `${(tokens / 1e6).toFixed(tokens < 1e7 ? 2 : 0)} M`;
const hours = (value: number | null): string => (value === null ? 'none' : `${value.toFixed(1)} h`);
const change = (now: number, before: number): string => `${now} (before: ${before})`;
const percent = (part: number, whole: number): string => `${Math.round((100 * part) / whole)}%`;
const tokenText = (tokens: TokenCount): string => `${millions(tokens.fresh)} new and ${millions(tokens.cached)} cached tokens`;

/** An average, always with how many changes it is known for. */
function averageText<T>(figure: KnownAverage<T>, text: (value: T) => string): string {
  const known = `known for ${figure.known} of ${figure.of}`;
  return figure.average === null ? `unknown (${known})` : `${text(figure.average)} (${known})`;
}

/** A total: a lower bound that names its gaps when there are any. */
function totalText({ usd: sum, attemptsWithoutFigure: gaps }: MeteredTotal): string {
  if (gaps === 0) {
    return sum === null ? 'nothing' : usd(sum);
  }
  return sum === null
    ? `unknown (${gaps} attempts without a cost)`
    : `at least ${usd(sum)} (${gaps} attempts without a cost)`;
}

function helperSpendText(period: ChangeCostPeriod): string {
  const { helperTokens: all, helperTokensWithoutMerge: lost } = period;
  if (all === null) {
    return 'helper tokens unknown (no helper on record)';
  }
  const { known, of } = period.byMaker.helper.helperTokensPerChange;
  // A helper that could not be joined looks as if it merged nothing, so with gaps the share is an upper bound.
  const bound = known < of ? 'at most ' : '';
  const why = known < of ? `; ${of - known} helper changes have no helper on record` : '';
  return `${bound}${percent(lost?.fresh ?? 0, Math.max(all.fresh, 1))} of the ${millions(all.fresh)} new helper tokens on record `
    + `(${period.helpersWithoutMerge} of ${period.helpers} helpers have no known merged change, reviews and studies among them${why})`;
}

/** The five lines for the owner. */
export function changeCostLines(report: ChangeCostReport): readonly string[] {
  const { period, before } = report;
  const { lane, helper, hand } = period.byMaker;
  const total = (one: ChangeCostPeriod): number =>
    one.byMaker.lane.changes + one.byMaker.helper.changes + one.byMaker.hand.changes;
  const lanePrice = (one: ChangeCostPeriod): string => averageText(one.byMaker.lane.laneUsdPerChange, usd);
  return [
    `Merged: ${total(period)} changes. Lanes ${lane.changes}, helpers ${helper.changes}, by hand ${hand.changes}. `
      + `The ${period.trainBatches} train batches only carry these and are not counted.`,
    `Average cost of one merged change: lane ${lanePrice(period)} metered, ${averageText(lane.laneTokensPerChange, tokenText)}; `
      + `helper ${averageText(helper.helperTokensPerChange, tokenText)}`
      + `${helper.laneUsdPerChange.of === 0 ? '' : `, and before that ${averageText(helper.laneUsdPerChange, usd)} for lanes that failed on the same unit`}; `
      + `by hand ${hand.changesWithoutFigure} of ${hand.changes} have no figure.`,
    `Spent without a merge: ${totalText(period.meteredUsdWithoutMerge)} of ${totalText(period.meteredUsd)} metered; ${helperSpendText(period)}.`,
    `Median time from first start to merge: lanes ${hours(lane.medianHours)}, helpers ${hours(helper.medianHours)}, by hand ${hours(hand.medianHours)}.`,
    `Against the period before: merged ${change(total(period), total(before))}; lanes ${change(lane.changes, before.byMaker.lane.changes)}; `
      + `average for a lane change ${lanePrice(period)}, before ${lanePrice(before)}; `
      + `median lane time ${hours(lane.medianHours)} (before: ${hours(before.byMaker.lane.medianHours)}).`,
  ];
}

const tokenCell = (tokens: TokenCount | null, absent: string): string =>
  tokens === null ? absent : `${millions(tokens.fresh)} + ${millions(tokens.cached)}`;

function laneUsdCell(row: ChangeCostRow): string {
  if (row.lane === null) {
    return '–';
  }
  const missing = row.lane.attemptsWithoutFigure;
  if (row.lane.meteredUsd === null && row.lane.planTokens !== null) {
    return missing === 0 ? '–' : `${missing} unknown`;
  }
  if (row.lane.meteredUsd === null) {
    return missing === 0 ? 'nothing ran' : 'unknown';
  }
  return missing === 0 ? usd(row.lane.meteredUsd) : `at least ${usd(row.lane.meteredUsd)}, ${missing} unknown`;
}

function laneTokensCell(row: ChangeCostRow): string {
  if (row.lane === null) {
    return '–';
  }
  const { tokens, planTokens, attemptsWithoutTokens: missing } = row.lane;
  if (tokens === null) {
    return missing === 0 ? '–' : planTokens === null ? 'unknown' : `${missing} unknown`;
  }
  return missing === 0 ? tokenCell(tokens, '–') : `at least ${tokenCell(tokens, '–')}, ${missing} unknown`;
}

function tableLine(row: ChangeCostRow): string {
  const ownWork = row.maker === 'helper' || row.maker === 'hand';
  const cells = [
    `${row.repository.slice(row.repository.indexOf('/') + 1)} #${row.number}`,
    row.tier === null ? 'unknown' : String(row.tier),
    row.models.length === 0 ? row.maker : `${row.maker}: ${row.models.join(', ')}`,
    row.mergedAtIso,
    row.hours.toFixed(1),
    row.attempts === null ? 'unknown' : String(row.attempts),
    row.reviewRounds === null ? 'unknown' : String(row.reviewRounds),
    `+${row.additions} -${row.deletions}`,
    laneUsdCell(row),
    laneTokensCell(row),
    row.lane === null ? '–' : tokenCell(row.lane.planTokens, '–'),
    tokenCell(row.helperTokens, ownWork ? 'unknown' : '–'),
    row.helperJoin === 'none' ? '–' : row.helperJoin,
  ];
  return `| ${cells.join(' | ')} |`;
}

/** What each model cost per merged change; nothing at all when no model is on record. */
function modelTable({ byModel }: ChangeCostPeriod): readonly string[] {
  if (byModel.length === 0) {
    return [];
  }
  const columns = ['Model', 'Changes', 'Metered cost per change', 'Tokens per change'];
  return [
    'Lanes by model:',
    '',
    `| ${columns.join(' | ')} |`,
    `|${' --- |'.repeat(columns.length)}`,
    ...byModel.map((one) => {
      const tokens = averageText(one.tokensPerChange, (value) => tokenCell(value, 'unknown'));
      return `| ${one.model} | ${one.changes} | ${averageText(one.usdPerChange, usd)} | ${tokens} |`;
    }),
    '',
  ];
}

export function renderChangeCostMarkdown(report: ChangeCostReport): string {
  const { period } = report;
  const columns = [
    'Change', 'Tier', 'Made by', 'Merged', 'Hours', 'Attempts', 'Review rounds', 'Lines',
    'Lanes, metered', 'Lane tokens', 'Lane tokens, plan or free', 'Helper tokens', 'Helper join',
  ];
  return [
    `# What each merged change cost, ${period.startIso.slice(0, 16)} to ${period.endIso.slice(0, 16)} UTC`,
    '',
    ...changeCostLines(report).map((line) => `- ${line}`),
    '',
    'Tokens are shown as new + cached. New is input, output and cache writes; cached is cache reads, which cost far less.',
    'An average leaves out every change with a gap in its figure. A total with gaps says "at least".',
    'Costs of different kinds are never added together. Failed and stopped runs count towards the change that merged the same unit.',
    `Helper join: exact means that the helper opened or pushed the change, weak that it only edited it. A helper with several changes counts in equal parts.`,
    '',
    'Outside the table:',
    '',
    `- Lane spend on units that had not merged by the end: ${totalText(period.meteredUsdWithoutMerge)}.`,
    `- Lane attempts: ${period.laneAttempts}. ${period.laneAttemptsNotStarted} ended before a model session was opened; ${period.laneAttemptsWithoutFigure} ran without a cost on record.`,
    `- Helpers without a known merged change, tokens: ${tokenCell(period.helperTokensWithoutMerge, period.helpers === 0 ? 'unknown' : 'none')}.`,
    `- Orchestrating sessions, tokens: ${tokenCell(period.sessionTokens, 'unknown')}.`,
    ...report.notMeasured.map((note) => `- Not measured: ${note}`),
    '',
    `| ${columns.join(' | ')} |`,
    `|${' --- |'.repeat(columns.length)}`,
    ...report.rows.map(tableLine),
    '',
    ...modelTable(period),
  ].join('\n');
}

interface Flags {
  readonly input: string;
  readonly startIso: string;
  readonly endIso: string;
}

function parseFlags(argv: readonly string[], now: Date): Flags | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!;
    const value = argv[index + 1];
    if (!['--input', '--since', '--until'].includes(flag)) {
      return `Unknown change-cost option: ${flag}`;
    }
    if (value === undefined || value.startsWith('--') || values.has(flag)) {
      return `Missing or repeated value for ${flag}`;
    }
    values.set(flag, value);
  }
  const input = values.get('--input');
  if (input === undefined) {
    return 'report change-cost needs --input <file>';
  }
  const endIso = values.get('--until') ?? now.toISOString();
  if (!isZonedIsoDateTime(endIso)) {
    return 'Invalid change-cost period (expected zoned ISO instants)';
  }
  const startIso = values.get('--since') ?? new Date(Date.parse(endIso) - WEEK_MS).toISOString();
  if (!isZonedIsoDateTime(startIso) || Date.parse(startIso) >= Date.parse(endIso)) {
    return 'Invalid change-cost period (expected zoned ISO instants, --since before --until)';
  }
  return { input, startIso, endIso };
}

/** The spend rows of every month from `fromMs` to `toMs`; throws when one of them cannot be read. */
async function readSpend(runtime: FleetCliRuntime, fromMs: number, toMs: number): Promise<SpendLedgerRow[]> {
  const rows: SpendLedgerRow[] = [];
  const cursor = new Date(fromMs);
  cursor.setUTCDate(1);
  cursor.setUTCHours(0, 0, 0, 0);
  while (cursor.getTime() < toMs) {
    const read = await runtime.execution.spendLedger.readMonth(cursor.toISOString().slice(0, 7));
    if (read.outcome !== 'read') {
      throw new Error('spend ledger unreadable');
    }
    rows.push(...read.rows);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return rows;
}

async function readRuns(runtime: FleetCliRuntime): Promise<ChangeCostRun[]> {
  const workOrders = new Map(
    (await runtime.execution.workOrderRepository.listWorkOrdersByProject()).map((order) => [order.id, order]),
  );
  return (await runtime.conductor.laneRunRepository.list()).flatMap((run) => {
    const order = workOrders.get(run.workOrderId);
    return order === undefined ? [] : [{ run, unit: order.laneId.replace(/^lane-/, ''), repository: order.repository }];
  });
}

/** Attempts cancelled without a model session. A seat outside the metered ones may keep no session id, so it is left out. */
async function readNotStarted(runtime: FleetCliRuntime, planSeats: readonly string[]): Promise<Set<string>> {
  const attempts = await runtime.execution.attemptRepository.listAllAttempts();
  return new Set(attempts
    .filter((attempt) => attempt.state === 'cancelled' && !attempt.sessionId
      && !planSeats.includes(attempt.seatSelection?.seatId ?? ''))
    .map((attempt) => attempt.id));
}

/** The largest input file that is read. */
const INPUT_MAX_BYTES = 16 * 1024 * 1024;

/** The file's text, or null past the limit. Read in pieces, so a pipe is bounded as well as a file. */
function readInput(path: string): string | null {
  const handle = openSync(path, 'r');
  try {
    const pieces: Buffer[] = [];
    const piece = Buffer.alloc(64 * 1024);
    let length = 0;
    for (;;) {
      const bytesRead = readSync(handle, piece, 0, piece.length, null);
      if (bytesRead === 0) {
        return Buffer.concat(pieces).toString('utf8');
      }
      length += bytesRead;
      if (length > INPUT_MAX_BYTES) {
        return null;
      }
      pieces.push(Buffer.from(piece.subarray(0, bytesRead)));
    }
  } finally {
    closeSync(handle);
  }
}

export async function changeCostCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  now: Date,
): Promise<number> {
  const flags = parseFlags(argv, now);
  if (typeof flags === 'string') {
    io.stderr(`${flags}\n`);
    return 2;
  }
  const refuse = (reason: string): number => {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason })}\n`);
    return 1;
  };

  let parsed: unknown;
  try {
    const text = readInput(flags.input);
    if (text === null) {
      return refuse('input-too-large');
    }
    parsed = JSON.parse(text);
  } catch {
    return refuse('input-unreadable');
  }
  const input = parseChangeCostInput(parsed, types.isProxy);
  if (input === null) {
    return refuse('input-invalid');
  }

  const { startIso, endIso } = flags;
  const periodMs = Date.parse(endIso) - Date.parse(startIso);
  let runs: ChangeCostRun[];
  let spend: SpendLedgerRow[];
  let notStarted: Set<string>;
  try {
    runs = await readRuns(runtime);
    spend = await readSpend(runtime, Date.parse(startIso) - periodMs - SPEND_LOOKBACK_MS, Date.parse(endIso));
    notStarted = await readNotStarted(runtime, input.planSeats);
  } catch {
    return refuse('stores-unreadable');
  }
  const report = buildChangeCostReport({
    input, runs, spend, notStarted, startIso, endIso, generatedAtIso: now.toISOString(),
  });
  io.stdout(`${JSON.stringify({ outcome: 'completed', ...report, markdown: renderChangeCostMarkdown(report) })}\n`);
  return 0;
}
