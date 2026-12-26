/**
 * `fleet-v2 report` (P1-12a): the read-only weekly run-journal service report.
 * One JSON document on stdout: the admission-wait and park-to-notify p95
 * latencies of the trailing 7 days, sampled from lane runs, the keyed run
 * journal and conductor park notices. The report stores nothing — it performs
 * no append, no save and adds no write of its own. A source that cannot be
 * read is reported `not-read`, never as zero samples, and the whole run exits
 * 1 with `outcome: "refused"`.
 */

import { types } from 'node:util';

import {
  buildLaneUsageCostReport,
  isZonedIsoDateTime,
  parseLaneRunKey,
} from '@fleet/work-execution';
import type {
  LaneRunJournalEntryRecord,
  LaneRunRecord,
  LaneUsageCostReportRunMeta,
  LaneUsageLogRow,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import type { CliIo } from './index.js';
import { changeCostCommand } from './report-change-cost.js';
import { findingVerdictsCommand } from './report-finding-verdicts.js';
import { repeatedFailuresCommand } from './report-repeated-failures.js';

export interface ReportCliOptions {
  /** Clock override for tests; production uses the system clock. */
  readonly now?: () => Date;
}

export const REPORT_HELP = `Usage: fleet-v2 report weekly
       fleet-v2 report lane-usage [--since <ISO>] [--until <ISO>] [--infra-usd-per-hour <n>] [--infra-rate-source <label>] [--infra-usd-measured <n>] [--infra-minutes <n>]
       fleet-v2 report change-cost --input <file> [--since <ISO>] [--until <ISO>]
       fleet-v2 report finding-verdicts [--since <ISO>] [--until <ISO>] [--git-dir <path>]
       fleet-v2 report repeated-failures [--since <ISO>] [--until <ISO>]

Weekly run-journal service report (read-only): reads the lane runs, the keyed
run journal and conductor park notices of the selected state directory and
prints one JSON document with the admission-wait and park-to-notify p95
latencies of the trailing 7 days. It writes nothing.

Lane usage cost report (read-only): reads the lane usage log, the lane runs
and the keyed run journal, filters usage rows to the window (default: the
trailing 7 days) and prints one JSON document with per-lane and report-level
infrastructure cost estimates, measured-infrastructure comparisons, merged-lane
percentiles and a seat breakdown. It writes nothing.

Change cost report (read-only): one row per merged change with its maker, time,
attempts and cost, five summary lines, and the same report as Markdown in the
\`markdown\` field. The input file names the merged changes and the usage outside
the platform; the stores add lane runs and metered spend. The period defaults to
the trailing 7 days and is compared with the one before. It writes nothing.

Finding verdicts (read-only): one row per reviewer, review kind and finding
class with the verdict columns of each, and the same table as Markdown in the
\`markdown\` field. Reviews are selected by completion time (default: the
trailing 7 days). Without --git-dir a finding that needs git is unreadable.

Repeated failures report (read-only): one row per failure signature with its
ranked runs and metered cost of unmerged runs, and the same report as Markdown
in the \`markdown\` field. The period defaults to the trailing 14 days and is
compared with the one before. It writes nothing.

Exit codes: 0 completed, 1 a source could not be read or the report was refused, 2 usage error.`;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type AdmissionWaitMetric =
  | { readonly status: 'measured'; readonly p95Ms: number | null; readonly samples: number }
  | { readonly status: 'not-read' };

type ParkToNotifyMetric =
  | { readonly status: 'measured'; readonly p95Ms: number | null; readonly samples: number }
  | { readonly status: 'not-read' };

interface Sample {
  readonly ms: number;
}

/** nearest-rank p95 over ascending-sorted whole-millisecond values (rank = ceil(0.95·n), 1-based); null when empty. */
function p95Ms(msValues: readonly number[]): number | null {
  if (msValues.length === 0) {
    return null;
  }
  const sorted = [...msValues].sort((left, right) => left - right);
  const rank = Math.ceil(0.95 * sorted.length);
  return sorted[rank - 1]!;
}

/** Non-negative interval in milliseconds between two ISO timestamps, or null if negative (clock skew). */
function nonNegativeIntervalMs(startIso: string, endIso: string): number | null {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (ms < 0) {
    return null;
  }
  return ms;
}

function stepForEntry(entry: LaneRunJournalEntryRecord, weekStartMs: number): string | null {
  if (entry.key === null) {
    return null;
  }
  if (Date.parse(entry.recordedAtIso) < weekStartMs) {
    return null;
  }
  const parsed = parseLaneRunKey(entry.key);
  if (parsed === null || parsed.kind !== 'step') {
    return null;
  }
  return parsed.step;
}

interface AdmissionTimestamps {
  readonly prepareAt: string | null;
  readonly dispatchAt: string | null;
}

function isEarlier(candidateIso: string, currentIso: string | null): boolean {
  if (currentIso === null) {
    return true;
  }
  const diff = Date.parse(candidateIso) - Date.parse(currentIso);
  if (diff < 0) {
    return true;
  }
  if (diff === 0) {
    return candidateIso < currentIso;
  }
  return false;
}

function scanAdmissionTimestamps(
  entries: readonly LaneRunJournalEntryRecord[],
  weekStartMs: number,
): AdmissionTimestamps {
  let prepareAt: string | null = null;
  let dispatchAt: string | null = null;
  for (const entry of entries) {
    const step = stepForEntry(entry, weekStartMs);
    if (step === null) {
      continue;
    }
    if (step === 'prepare' && entry.kind === 'result' && entry.outcome !== 'ambiguous' && isEarlier(entry.recordedAtIso, prepareAt)) {
      prepareAt = entry.recordedAtIso;
    }
    if (step === 'dispatch' && entry.kind === 'intent' && isEarlier(entry.recordedAtIso, dispatchAt)) {
      dispatchAt = entry.recordedAtIso;
    }
  }
  return { prepareAt, dispatchAt };
}

function admissionSampleForRun(
  entries: readonly LaneRunJournalEntryRecord[],
  weekStartMs: number,
): Sample | null {
  const { prepareAt, dispatchAt } = scanAdmissionTimestamps(entries, weekStartMs);
  if (prepareAt === null || dispatchAt === null) {
    return null;
  }
  const ms = nonNegativeIntervalMs(prepareAt, dispatchAt);
  if (ms === null) {
    return null;
  }
  return { ms };
}

/**
 * Admission-wait samples: one per run that, in the window, has a prepare
 * result (the earliest non-ambiguous `prepare` result) and a dispatch intent
 * (the earliest `dispatch` intent). A negative interval is dropped (clock
 * skew), never clamped and never counted.
 */
function admissionWaitSamples(
  entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
  weekStartMs: number,
): Sample[] {
  const samples: Sample[] = [];
  for (const entries of entriesByRun.values()) {
    const sample = admissionSampleForRun(entries, weekStartMs);
    if (sample !== null) {
      samples.push(sample);
    }
  }
  return samples;
}

type AttentionItemEntry = Awaited<
  ReturnType<FleetCliRuntime['coordination']['listAttentionItems']['listAttentionItems']>
>['items'][number];

function parkNoticeIndex(items: readonly AttentionItemEntry[]): Map<string, string> {
  const noticedAt = new Map<string, string>();
  for (const entry of items) {
    if (entry.item.kind === 'conductor-park' && entry.item.subject.kind === 'run') {
      noticedAt.set(entry.item.subject.ref, entry.item.firstRaisedAtIso);
    }
  }
  return noticedAt;
}

function firstInWindowParkAt(
  entries: readonly LaneRunJournalEntryRecord[],
  weekStartMs: number,
): string | null {
  let earliestParkAt: string | null = null;
  for (const entry of entries) {
    if (Date.parse(entry.recordedAtIso) < weekStartMs) {
      continue;
    }
    if (entry.kind === 'conduct' && entry.state === 'parked' && isEarlier(entry.recordedAtIso, earliestParkAt)) {
      earliestParkAt = entry.recordedAtIso;
    }
  }
  return earliestParkAt;
}

/**
 * Park-to-notify samples: one per run that, in the window, has a `parked`
 * conduct entry (its first in the window) and a matching conductor-park
 * notice; the notify time is the notice's first raise. A negative interval is
 * dropped the same way as an admission wait.
 */
function parkToNotifySamples(
  entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
  items: readonly AttentionItemEntry[],
  weekStartMs: number,
): Sample[] {
  const noticedAt = parkNoticeIndex(items);
  const samples: Sample[] = [];
  for (const [runId, entries] of entriesByRun) {
    const firstRaisedAtIso = noticedAt.get(runId);
    if (firstRaisedAtIso === undefined) {
      continue;
    }
    const parkAt = firstInWindowParkAt(entries, weekStartMs);
    if (parkAt === null) {
      continue;
    }
    const ms = nonNegativeIntervalMs(parkAt, firstRaisedAtIso);
    if (ms !== null) {
      samples.push({ ms });
    }
  }
  return samples;
}

/** The measured metric document for a source that was read; zero samples keep `p95Ms: null`. */
function measuredMetric(
  samples: readonly Sample[],
): { readonly status: 'measured'; readonly p95Ms: number | null; readonly samples: number } {
  return {
    status: 'measured',
    p95Ms: p95Ms(samples.map((sample) => sample.ms)),
    samples: samples.length,
  };
}

/** `fleet-v2 report weekly`: read both sources (fail closed) and print the one JSON document. */
async function weeklyCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ReportCliOptions,
): Promise<number> {
  if (argv.length > 0) {
    io.stderr(`Unknown report weekly option: ${argv[0]}\n`);
    return 2;
  }

  const now = options.now?.() ?? new Date();
  const weekEndIso = now.toISOString();
  const weekStartMs = now.getTime() - WEEK_MS;
  const weekStartIso = new Date(weekStartMs).toISOString();

  let journalRead = true;
  let attentionRead = true;
  let entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> = new Map();
  let items: readonly AttentionItemEntry[] = [];

  try {
    const runs = await runtime.conductor.laneRunRepository.list();
    const runIds = runs.map((run) => run.runId);
    entriesByRun = await runtime.conductor.laneRunJournal.listForRuns(runIds);
  } catch {
    journalRead = false;
  }
  try {
    items = (await runtime.coordination.listAttentionItems.listAttentionItems({ kind: 'conductor-park' })).items;
  } catch {
    attentionRead = false;
  }

  const sources = {
    runJournal: journalRead ? 'read' : 'not-read',
    attentionItems: attentionRead ? 'read' : 'not-read',
  };
  const admissionWait: AdmissionWaitMetric = journalRead
    ? measuredMetric(admissionWaitSamples(entriesByRun, weekStartMs))
    : { status: 'not-read' };
  const parkToNotify: ParkToNotifyMetric = journalRead && attentionRead
    ? measuredMetric(parkToNotifySamples(entriesByRun, items, weekStartMs))
    : { status: 'not-read' };
  const output = {
    outcome: journalRead && attentionRead ? 'completed' : 'refused',
    weekStartIso,
    weekEndIso,
    admissionWait,
    parkToNotify,
    sources,
  };

  io.stdout(`${JSON.stringify(output)}\n`);
  return output.outcome === 'completed' ? 0 : 1;
}

interface LaneUsageFlags {
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly generatedAtIso: string;
  readonly infraUsdPerHourEstimate: number | null;
  readonly infraRateSource: string | null;
  readonly infraUsdMeasured: number | null;
  readonly infraMinutes: number | null;
}

type ParseLaneUsageFlagsResult =
  | { readonly ok: true; readonly flags: LaneUsageFlags }
  | { readonly ok: false; readonly message: string };

const LANE_USAGE_FLAG_NAMES = new Set([
  '--since', '--until', '--infra-usd-per-hour', '--infra-rate-source',
  '--infra-usd-measured', '--infra-minutes',
]);

/** A strict non-negative finite number, or `undefined` for a malformed value. */
function laneUsageNumber(raw: string): number | undefined {
  if (raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || Object.is(value, -0)) {
    return undefined;
  }
  return value;
}

/**
 * Strict flag parse: unknown, repeated or valueless flags, non-zoned or
 * inverted windows, malformed numbers, and a rate source without a rate all
 * refuse before any store is read. The window defaults to the trailing 7 days.
 */
function parseLaneUsageFlags(argv: readonly string[], now: Date): ParseLaneUsageFlagsResult {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!LANE_USAGE_FLAG_NAMES.has(flag)) {
      return { ok: false, message: `Unknown lane-usage option: ${flag}` };
    }
    if (values.has(flag)) {
      return { ok: false, message: `Repeated lane-usage option: ${flag}` };
    }
    const raw = argv[index + 1];
    if (raw === undefined || LANE_USAGE_FLAG_NAMES.has(raw) || raw.startsWith('--')) {
      return { ok: false, message: `Missing value for ${flag}` };
    }
    values.set(flag, raw);
    index += 1;
  }

  const windowEndIso = values.get('--until') ?? now.toISOString();
  const windowStartIso = values.get('--since') ?? new Date(now.getTime() - WEEK_MS).toISOString();
  if (!isZonedIsoDateTime(windowStartIso) || !isZonedIsoDateTime(windowEndIso)) {
    return { ok: false, message: 'Invalid lane-usage window timestamp (expected a zoned ISO instant)' };
  }
  if (Date.parse(windowStartIso) > Date.parse(windowEndIso)) {
    return { ok: false, message: 'Inverted lane-usage window (--since is after --until)' };
  }

  const numericFlags: readonly (readonly [string, keyof LaneUsageFlags])[] = [
    ['--infra-usd-per-hour', 'infraUsdPerHourEstimate'],
    ['--infra-usd-measured', 'infraUsdMeasured'],
    ['--infra-minutes', 'infraMinutes'],
  ];
  const numbers: Record<string, number | null> = {
    infraUsdPerHourEstimate: null,
    infraUsdMeasured: null,
    infraMinutes: null,
  };
  for (const [flag, key] of numericFlags) {
    const raw = values.get(flag);
    if (raw === undefined) {
      continue;
    }
    const parsed = laneUsageNumber(raw);
    if (parsed === undefined) {
      return { ok: false, message: `Invalid non-negative number for ${flag}` };
    }
    numbers[key] = parsed;
  }

  const infraRateSource = values.get('--infra-rate-source') ?? null;
  if (infraRateSource !== null && numbers.infraUsdPerHourEstimate === null) {
    return { ok: false, message: '--infra-rate-source requires --infra-usd-per-hour' };
  }
  return {
    ok: true,
    flags: {
      windowStartIso,
      windowEndIso,
      generatedAtIso: now.toISOString(),
      infraUsdPerHourEstimate: numbers.infraUsdPerHourEstimate,
      infraRateSource,
      infraUsdMeasured: numbers.infraUsdMeasured,
      infraMinutes: numbers.infraMinutes,
    },
  };
}

/** The last conduct entry by recorded time gives the run's reported final state. */
function runMetaFromRuns(
  runs: readonly LaneRunRecord[],
  entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>,
): LaneUsageCostReportRunMeta[] {
  return runs.map((run) => {
    let lastConduct: LaneRunJournalEntryRecord | null = null;
    for (const entry of entriesByRun.get(run.runId) ?? []) {
      if (entry.kind !== 'conduct') {
        continue;
      }
      if (
        lastConduct === null ||
        Date.parse(entry.recordedAtIso) >= Date.parse(lastConduct.recordedAtIso)
      ) {
        lastConduct = entry;
      }
    }
    const state = lastConduct === null ? null : lastConduct.state;
    const finalState = state === 'merged' || state === 'stopped'
      ? state
      : state === null
        ? 'unknown'
        : 'active';
    return {
      runId: run.runId,
      tier: run.tier as 1 | 2,
      finalState,
      fixRounds: run.round,
      parkCount: run.parkCount,
    };
  });
}

/** `fleet-v2 report lane-usage`: read all three stores (fail closed) and print one JSON document. */
async function laneUsageCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ReportCliOptions,
): Promise<number> {
  const parsed = parseLaneUsageFlags(argv, options.now?.() ?? new Date());
  if (!parsed.ok) {
    io.stderr(`${parsed.message}\n`);
    return 2;
  }
  const flags = parsed.flags;
  const sources = { laneUsageLog: 'not-read', laneRuns: 'not-read', runJournal: 'not-read' };

  let rows: readonly LaneUsageLogRow[] | null = null;
  try {
    const read = await runtime.execution.laneUsageLog.read();
    if (read.outcome === 'read') {
      rows = read.rows;
      sources.laneUsageLog = 'read';
    }
  } catch {
    // An unreadable store is never reported as an empty store.
  }

  let runs: readonly LaneRunRecord[] | null = null;
  try {
    runs = await runtime.conductor.laneRunRepository.list();
    sources.laneRuns = 'read';
  } catch {
    // Fail closed below.
  }

  let entriesByRun: ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]> | null = null;
  try {
    if (runs !== null) {
      entriesByRun = await runtime.conductor.laneRunJournal.listForRuns(runs.map((run) => run.runId));
      sources.runJournal = 'read';
    }
  } catch {
    // Fail closed below.
  }

  if (rows === null || runs === null || entriesByRun === null) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'stores-unreadable', sources })}\n`);
    return 1;
  }

  const result = buildLaneUsageCostReport({
    rows,
    runMeta: runMetaFromRuns(runs, entriesByRun),
    windowStartIso: flags.windowStartIso,
    windowEndIso: flags.windowEndIso,
    generatedAtIso: flags.generatedAtIso,
    infraUsdPerHourEstimate: flags.infraUsdPerHourEstimate,
    infraRateSource: flags.infraRateSource,
    infraUsdMeasured: flags.infraUsdMeasured,
    infraMinutes: flags.infraMinutes,
  }, types.isProxy);
  if (!result.ok) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: result.reason, sources })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify({ outcome: 'completed', ...result.report, sources })}\n`);
  return 0;
}

/** `fleet-v2 report <subcommand>` dispatch. */
export async function reportCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ReportCliOptions,
): Promise<number> {
  const subcommand = argv[0] ?? '';
  if (
    subcommand === 'help' ||
    subcommand === '--help' ||
    subcommand === '-h' ||
    argv[1] === '--help' ||
    argv[1] === '-h'
  ) {
    io.stdout(`${REPORT_HELP}\n`);
    return 0;
  }
  if (subcommand === 'weekly') {
    return await weeklyCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand === 'lane-usage') {
    return await laneUsageCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand === 'change-cost') {
    return await changeCostCommand(argv.slice(1), io, runtime, options.now?.() ?? new Date());
  }
  if (subcommand === 'finding-verdicts') {
    return await findingVerdictsCommand(argv.slice(1), io, runtime, { now: options.now?.() ?? new Date() });
  }
  if (subcommand === 'repeated-failures') {
    return await repeatedFailuresCommand(argv.slice(1), io, runtime, options.now?.() ?? new Date());
  }
  io.stderr(`Unknown report subcommand\n`);
  return 2;
}
