/**
 * ChangeCostReport: one row per merged change (a pull request), saying who made it, how long it took and
 * what it cost. The merged changes and the usage of workers outside the platform come in through a neutral
 * input file; lane runs and spend rows come from the platform's own stores. Pure: no clock, no I/O.
 *
 * Two rules hold everywhere. Costs of different kinds (metered USD, lane tokens, helper tokens) are never
 * added together, and a figure nobody measured is `null` or counted as missing, never `0`.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { readExactPlainRecord } from './plain-record-reads.js';
import type { SpendLedgerRow } from './spend-ledger.js';

export const CHANGE_COST_INPUT_SCHEMA_VERSION = 1 as const;
/** More changes or usage records than this are refused, never read partially. */
export const CHANGE_COST_MAX_ITEMS = 20_000;

export interface ChangeRef {
  /** `owner/name`. */
  readonly repository: string;
  readonly number: number;
}

export interface MergedChange extends ChangeRef {
  readonly branch: string;
  readonly tier: 0 | 1 | 2 | null;
  /** The earlier of the first commit and the opening of the pull request. */
  readonly startedAtIso: string;
  readonly mergedAtIso: string;
  readonly additions: number;
  readonly deletions: number;
}

/** `fresh` is input, output and cache writes; `cached` is cache reads, which cost a fraction of it. */
export interface TokenCount {
  readonly fresh: number;
  readonly cached: number;
}

/** One helper, or one day of an orchestrating session. `join` says how its changes were found. */
export interface OutsideUsage {
  readonly kind: 'helper' | 'session';
  readonly startedAtIso: string;
  readonly endedAtIso: string;
  readonly tokens: TokenCount;
  /** `exact`: it opened or pushed the change. `weak`: it only edited it. `none`: no change is known. */
  readonly join: 'exact' | 'weak' | 'none';
  readonly changes: readonly ChangeRef[];
}

export interface ChangeCostInput {
  readonly schemaVersion: typeof CHANGE_COST_INPUT_SCHEMA_VERSION;
  readonly changes: readonly MergedChange[];
  readonly usage: readonly OutsideUsage[];
  /** Repositories that changed their name: old `owner/name` to new. */
  readonly renamed: readonly { readonly from: string; readonly to: string }[];
  /** Seats on a flat plan or free: a USD figure of theirs is a list price and stays out of the metered column. */
  readonly planSeats: readonly string[];
  /** What the writer of the file could not measure, in plain words; printed with the report. */
  readonly notMeasured: readonly string[];
}

/** A lane run with the unit of work (its lane id) and the repository it belongs to. */
export interface ChangeCostRun {
  readonly run: Pick<LaneRunRecord, 'runId' | 'workOrderId' | 'round' | 'attemptIds' | 'prNumber' | 'branchName'>;
  readonly unit: string;
  /** The work order's clone URL. */
  readonly repository: string;
}

export type ChangeMaker = 'lane' | 'helper' | 'hand' | 'train';
export const CHANGE_MAKERS = ['lane', 'helper', 'hand'] as const;

/** What the lanes spent on a change, failed and stopped runs of the same unit included. */
export interface LaneCost {
  readonly runs: number;
  readonly attempts: number;
  /** Cancelled before a model session was opened. They count as attempts and have no cost to know. */
  readonly attemptsNotStarted: number;
  /** Started, but with no cost on record. */
  readonly attemptsWithoutFigure: number;
  /** Started, but with no complete token count on record. */
  readonly attemptsWithoutTokens: number;
  /** What is on record. With attempts missing above it is a lower bound, not the cost. */
  readonly meteredUsd: number | null;
  readonly tokens: TokenCount | null;
  readonly planTokens: TokenCount | null;
}

export interface ChangeCostRow extends MergedChange {
  readonly maker: ChangeMaker;
  readonly models: readonly string[];
  readonly firstStartIso: string;
  readonly hours: number;
  /** Lane attempts plus helpers; `null` when neither is known. */
  readonly attempts: number | null;
  /** Rounds of the run that merged, the first included; `null` outside the lanes, where nobody counts them. */
  readonly reviewRounds: number | null;
  /** `null` when no lane worked on the unit. */
  readonly lane: LaneCost | null;
  /** `null` when no helper could be joined: the cost is then unknown, unless a lane made the change. */
  readonly helperTokens: TokenCount | null;
  readonly helperJoin: 'exact' | 'weak' | 'none';
}

/** An average over the changes whose figure is complete. A change with a gap is left out, not counted low. */
export interface KnownAverage<T> {
  readonly average: T | null;
  readonly known: number;
  /** The changes that should have such a figure. */
  readonly of: number;
}

/** USD on record (`null` when there is none) and the attempts that ran without a cost on record. */
export interface MeteredTotal {
  readonly usd: number | null;
  readonly attemptsWithoutFigure: number;
}

export interface ChangeKindSummary {
  readonly changes: number;
  readonly medianHours: number | null;
  /** Metered USD and tokens of lanes, over the changes that a lane worked on. */
  readonly laneUsdPerChange: KnownAverage<number>;
  readonly laneTokensPerChange: KnownAverage<TokenCount>;
  readonly helperTokensPerChange: KnownAverage<TokenCount>;
  /** Changes with no figure of any kind. */
  readonly changesWithoutFigure: number;
}

/** What the attempts of one model spent per merged change, whoever made the change. */
export interface ModelCostSummary {
  /** The last segment of the model id. */
  readonly model: string;
  /** Merged changes with at least one spend row of this model. */
  readonly changes: number;
  /** Metered USD of this model, over the changes on which no started attempt of any model lacks a figure. */
  readonly usdPerChange: KnownAverage<number>;
  /** Tokens of this model, plan and free seats included, over the changes with a complete token count. */
  readonly tokensPerChange: KnownAverage<TokenCount>;
}

export interface ChangeCostPeriod {
  readonly startIso: string;
  readonly endIso: string;
  readonly byMaker: Readonly<Record<(typeof CHANGE_MAKERS)[number], ChangeKindSummary>>;
  /** One entry per model with a spend row on a merged change, sorted by name. */
  readonly byModel: readonly ModelCostSummary[];
  readonly trainBatches: number;
  /** Metered USD booked in the period, and the part whose unit had not merged by the end of the period. */
  readonly meteredUsd: MeteredTotal;
  readonly meteredUsdWithoutMerge: MeteredTotal;
  readonly laneAttempts: number;
  readonly laneAttemptsNotStarted: number;
  readonly laneAttemptsWithoutFigure: number;
  /** `null` when no helper is on record. */
  readonly helperTokens: TokenCount | null;
  readonly helperTokensWithoutMerge: TokenCount | null;
  readonly helpers: number;
  readonly helpersWithoutMerge: number;
  readonly sessionTokens: TokenCount | null;
}

export interface ChangeCostReport {
  readonly schemaVersion: 1;
  readonly generatedAtIso: string;
  readonly period: ChangeCostPeriod;
  /** The period of equal length just before. */
  readonly before: ChangeCostPeriod;
  readonly rows: readonly ChangeCostRow[];
  readonly notMeasured: readonly string[];
}

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/#+-]{0,254}$/;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Printable text without the characters that would break a Markdown table. */
const NOTE = /^[^\p{C}|<>]{1,300}$/u;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const matches = (pattern: RegExp) => (value: unknown): value is string =>
  typeof value === 'string' && pattern.test(value);
const isRepository = matches(REPOSITORY);

/** Every element read, or `null` when one is not valid. */
function readAll<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: T[] = [];
  for (const item of value) {
    const one = read(item);
    if (one === null) {
      return null;
    }
    out.push(one);
  }
  return out;
}

function readRef(value: unknown): ChangeRef | null {
  const record = readExactPlainRecord(value, ['repository', 'number']);
  return record !== null && isRepository(record.repository) && isCount(record.number)
    ? { repository: record.repository, number: record.number }
    : null;
}

function readChange(value: unknown): MergedChange | null {
  const record = readExactPlainRecord(value, [
    'repository', 'number', 'branch', 'tier', 'startedAtIso', 'mergedAtIso', 'additions', 'deletions',
  ]);
  const valid = record !== null
    && isRepository(record.repository) && isCount(record.number) && matches(BRANCH)(record.branch)
    && (record.tier === null || record.tier === 0 || record.tier === 1 || record.tier === 2)
    && isZonedIsoDateTime(record.startedAtIso) && isZonedIsoDateTime(record.mergedAtIso)
    && isCount(record.additions) && isCount(record.deletions);
  return valid ? (record as unknown as MergedChange) : null;
}

function readTokens(value: unknown): TokenCount | null {
  const record = readExactPlainRecord(value, ['fresh', 'cached']);
  return record !== null && isCount(record.fresh) && isCount(record.cached)
    ? { fresh: record.fresh, cached: record.cached }
    : null;
}

function readUsage(value: unknown): OutsideUsage | null {
  const record = readExactPlainRecord(value, ['kind', 'startedAtIso', 'endedAtIso', 'tokens', 'join', 'changes']);
  const tokens = readTokens(record?.tokens);
  const changes = readAll(record?.changes, readRef);
  const valid = record !== null && tokens !== null && changes !== null
    && (record.kind === 'helper' || record.kind === 'session')
    && isZonedIsoDateTime(record.startedAtIso) && isZonedIsoDateTime(record.endedAtIso)
    && (record.join === 'exact' || record.join === 'weak' || record.join === 'none')
    && (record.join === 'none') === (changes.length === 0);
  return valid ? ({ ...record, tokens, changes } as unknown as OutsideUsage) : null;
}

/** The input file's content, or `null` when any part of it is not exactly what is expected. Never throws. */
export function parseChangeCostInput(value: unknown, isProxy: IsProxy): ChangeCostInput | null {
  const snapshot = snapshotPlainData(value, isProxy, {
    maxDepth: 6, maxKeys: 16, maxArrayLength: CHANGE_COST_MAX_ITEMS, maxNodes: 1_000_000, maxStringLength: 512,
  });
  const root = snapshot.ok
    ? readExactPlainRecord(snapshot.value, ['schemaVersion', 'changes', 'usage', 'renamed', 'planSeats', 'notMeasured'])
    : null;
  if (root === null || root.schemaVersion !== CHANGE_COST_INPUT_SCHEMA_VERSION) {
    return null;
  }
  const changes = readAll(root.changes, readChange);
  const usage = readAll(root.usage, readUsage);
  const renamed = readAll(root.renamed, (item) => {
    const record = readExactPlainRecord(item, ['from', 'to']);
    return record !== null && isRepository(record.from) && isRepository(record.to)
      ? { from: record.from, to: record.to }
      : null;
  });
  const planSeats = readAll(root.planSeats, (item) => (matches(SEAT)(item) ? item : null));
  const notMeasured = readAll(root.notMeasured, (item) => (matches(NOTE)(item) ? item : null));
  if (changes === null || usage === null || renamed === null || planSeats === null || notMeasured === null) {
    return null;
  }
  if (new Set(changes.map(keyOf)).size !== changes.length) {
    return null;
  }
  return { schemaVersion: CHANGE_COST_INPUT_SCHEMA_VERSION, changes, usage, renamed, planSeats, notMeasured };
}

const keyOf = (ref: ChangeRef): string => `${ref.repository.toLowerCase()}#${ref.number}`;
const unitKey = (repository: string, unit: string): string => `${repository.toLowerCase()} ${unit.toLowerCase()}`;
const lastSegment = (text: string): string => text.slice(text.lastIndexOf('/') + 1);

const ULID_DIGITS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The start of a run: the time in its id (`run-` and a ULID). */
function runStartMs(runId: string): number {
  return [...runId.slice(4, 14)].reduce((total, digit) => total * 32 + ULID_DIGITS.indexOf(digit), 0);
}

export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) {
    return null;
  }
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The sum, or `null` when there is nothing to add: no figure is not a figure of zero. */
function sumTokens(items: readonly TokenCount[]): TokenCount | null {
  return items.length === 0
    ? null
    : items.reduce((total, item) => ({ fresh: total.fresh + item.fresh, cached: total.cached + item.cached }));
}

const sumUsd = (items: readonly number[]): number | null =>
  items.length === 0 ? null : items.reduce((total, one) => total + one, 0);

function averageUsd(known: readonly number[], of: number): KnownAverage<number> {
  const sum = sumUsd(known);
  return { average: sum === null ? null : sum / known.length, known: known.length, of };
}

function averageTokens(known: readonly TokenCount[], of: number): KnownAverage<TokenCount> {
  const sum = sumTokens(known);
  return {
    average: sum && { fresh: Math.round(sum.fresh / known.length), cached: Math.round(sum.cached / known.length) },
    known: known.length,
    of,
  };
}

/** The tokens of a spend row; `null` when any part of the count is missing. */
function rowTokens(row: SpendLedgerRow): TokenCount | null {
  const { tokensInput, tokensOutput, tokensReasoning, tokensCacheWrite, tokensCacheRead } = row;
  return tokensInput === null || tokensOutput === null || tokensReasoning === null
    || tokensCacheWrite === null || tokensCacheRead === null
    ? null
    : { fresh: tokensInput + tokensOutput + tokensReasoning + tokensCacheWrite, cached: tokensCacheRead };
}

interface Join {
  readonly spendByAttempt: ReadonlyMap<string, SpendLedgerRow>;
  readonly planSeats: ReadonlySet<string>;
  readonly notStarted: ReadonlySet<string>;
}

const isPlan = (row: SpendLedgerRow, join: Join): boolean =>
  row.costBasis === 'plan-estimate' || (row.seatId !== null && join.planSeats.has(row.seatId));

/** The metered USD of a spend row; `null` for a plan seat and for a row without a metered cost. */
function meteredUsdOf(row: SpendLedgerRow, join: Join): number | null {
  return row.costBasis === 'metered' && !isPlan(row, join) ? row.costUsd : null;
}

/** An attempt that has no figure: `not-started` when no model ever worked on it, else `unknown`. */
function missingFigure(attemptId: string, join: Join): 'not-started' | 'unknown' | null {
  const row = join.spendByAttempt.get(attemptId);
  if (row !== undefined && (isPlan(row, join) ? rowTokens(row) !== null : meteredUsdOf(row, join) !== null)) {
    return null;
  }
  return row === undefined && join.notStarted.has(attemptId) ? 'not-started' : 'unknown';
}

function countMissing(attemptIds: readonly string[], join: Join): { notStarted: number; unknown: number } {
  const missing = attemptIds.map((id) => missingFigure(id, join));
  return {
    notStarted: missing.filter((one) => one === 'not-started').length,
    unknown: missing.filter((one) => one === 'unknown').length,
  };
}

function laneCostOf(runs: readonly ChangeCostRun[], join: Join): LaneCost | null {
  if (runs.length === 0) {
    return null;
  }
  const attemptIds = runs.flatMap(({ run }) => run.attemptIds);
  const spend = attemptIds.flatMap((id) => join.spendByAttempt.get(id) ?? []);
  const usd = spend.flatMap((row) => meteredUsdOf(row, join) ?? []);
  const tokensOf = (plan: boolean): TokenCount | null =>
    sumTokens(spend.filter((row) => isPlan(row, join) === plan).flatMap((row) => rowTokens(row) ?? []));
  const missing = countMissing(attemptIds, join);
  return {
    runs: runs.length,
    attempts: attemptIds.length,
    attemptsNotStarted: missing.notStarted,
    attemptsWithoutFigure: missing.unknown,
    attemptsWithoutTokens: attemptIds.filter((id) => {
      const row = join.spendByAttempt.get(id);
      return row === undefined ? !join.notStarted.has(id) : rowTokens(row) === null;
    }).length,
    meteredUsd: sumUsd(usd),
    tokens: tokensOf(false),
    planTokens: tokensOf(true),
  };
}

export interface ChangeCostReportRequest {
  readonly input: ChangeCostInput;
  readonly runs: readonly ChangeCostRun[];
  readonly spend: readonly SpendLedgerRow[];
  /** Attempts cancelled before a model session was opened. */
  readonly notStarted: ReadonlySet<string>;
  readonly startIso: string;
  readonly endIso: string;
  readonly generatedAtIso: string;
}

/**
 * The merged change each run counts towards: its own pull request, else the first change of the same unit
 * that merged after the run started. A run with neither is absent from the map.
 */
function changeOfRuns(
  changes: readonly MergedChange[],
  runs: readonly ChangeCostRun[],
  renamed: ReadonlyMap<string, string>,
): Map<ChangeCostRun, string> {
  const byBranch = new Map<string, string>();
  const byNumber = new Set<string>();
  const byUnit = new Map<string, MergedChange[]>();
  for (const change of changes) {
    byNumber.add(keyOf(change));
    byBranch.set(unitKey(change.repository, change.branch), keyOf(change));
    const unit = unitKey(change.repository, lastSegment(change.branch));
    byUnit.set(unit, [...(byUnit.get(unit) ?? []), change]);
  }
  const out = new Map<ChangeCostRun, string>();
  const slugOf = (url: string): string => {
    const slug = url.replace(/\.git$/, '').split(/[/:]/).slice(-2).join('/');
    return renamed.get(slug.toLowerCase()) ?? slug;
  };
  for (const item of runs) {
    const { run } = item;
    const repository = slugOf(item.repository);
    const own = run.prNumber === null ? null : keyOf({ repository, number: run.prNumber });
    const target = own !== null && byNumber.has(own)
      ? own
      : byBranch.get(unitKey(repository, run.branchName ?? `fleet/${run.runId}`));
    if (target !== undefined) {
      out.set(item, target);
    }
  }
  // A lane's own pull request is on a run branch, so the units of runs that merged are added here.
  const changeByKey = new Map(changes.map((change) => [keyOf(change), change]));
  for (const [item, target] of out) {
    const unit = unitKey(slugOf(item.repository), item.unit);
    byUnit.set(unit, [...(byUnit.get(unit) ?? []), changeByKey.get(target)!]);
  }
  for (const item of runs) {
    if (out.has(item)) {
      continue;
    }
    const started = runStartMs(item.run.runId);
    const [first] = (byUnit.get(unitKey(slugOf(item.repository), item.unit)) ?? [])
      .filter((change) => Date.parse(change.mergedAtIso) >= started)
      .sort((left, right) => Date.parse(left.mergedAtIso) - Date.parse(right.mergedAtIso));
    if (first !== undefined) {
      out.set(item, keyOf(first));
    }
  }
  return out;
}

function groupBy<T>(items: Iterable<readonly [string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, item] of items) {
    const group = out.get(key);
    if (group === undefined) {
      out.set(key, [item]);
    } else {
      group.push(item);
    }
  }
  return out;
}

function makerOf(change: MergedChange, hasOwnRun: boolean, hasHelper: boolean): ChangeMaker {
  if (change.branch.startsWith('train/')) {
    return 'train';
  }
  if (hasOwnRun || change.branch.startsWith('fleet/run-')) {
    return 'lane';
  }
  return hasHelper || change.branch.startsWith('helper/') ? 'helper' : 'hand';
}

/** A helper with several changes counts in equal parts towards each. */
function shareOf(usage: OutsideUsage): TokenCount {
  const parts = usage.changes.length;
  return { fresh: Math.round(usage.tokens.fresh / parts), cached: Math.round(usage.tokens.cached / parts) };
}

function rowOf(
  change: MergedChange,
  runs: readonly ChangeCostRun[],
  helpers: readonly OutsideUsage[],
  join: Join,
): ChangeCostRow {
  const own = runs.filter(({ run }) =>
    run.prNumber === change.number || (run.branchName ?? `fleet/${run.runId}`) === change.branch);
  const maker = makerOf(change, own.length > 0, helpers.length > 0);
  const spent = own.flatMap(({ run }) => run.attemptIds).flatMap((id) => join.spendByAttempt.get(id) ?? []);
  const starts = [
    Date.parse(change.startedAtIso),
    ...runs.map(({ run }) => runStartMs(run.runId)),
    // A helper with several changes started before it began with this one.
    ...helpers.filter((usage) => usage.changes.length === 1).map((usage) => Date.parse(usage.startedAtIso)),
  ];
  const mergedAt = Date.parse(change.mergedAtIso);
  const firstStart = Math.min(mergedAt, ...starts);
  const lane = laneCostOf(runs, join);
  const attempts = (lane?.attempts ?? 0) + helpers.length;
  return {
    ...change,
    maker,
    models: maker === 'lane' ? [...new Set(spent.map((row) => lastSegment(row.model)))] : [],
    firstStartIso: new Date(firstStart).toISOString(),
    hours: (mergedAt - firstStart) / 3_600_000,
    attempts: attempts === 0 ? null : attempts,
    reviewRounds: own.length === 0 ? null : Math.max(...own.map(({ run }) => run.round)) + 1,
    lane,
    helperTokens: sumTokens(helpers.map(shareOf)),
    helperJoin: helpers.length === 0 ? 'none' : helpers.some((usage) => usage.join === 'exact') ? 'exact' : 'weak',
  };
}

function kindSummary(rows: readonly ChangeCostRow[]): ChangeKindSummary {
  const withLane = rows.filter((row) => row.maker === 'lane' || row.lane !== null);
  const usd = withLane.flatMap(({ lane }) => (lane?.attemptsWithoutFigure === 0 ? lane.meteredUsd ?? [] : []));
  return {
    changes: rows.length,
    medianHours: median(rows.map((row) => row.hours)),
    laneUsdPerChange: averageUsd(usd, withLane.length),
    laneTokensPerChange: averageTokens(
      withLane.flatMap(({ lane }) => (lane?.attemptsWithoutTokens === 0 ? lane.tokens ?? [] : [])),
      withLane.length,
    ),
    helperTokensPerChange: averageTokens(rows.flatMap((row) => row.helperTokens ?? []), rows.length),
    changesWithoutFigure: rows.filter((row) =>
      row.helperTokens === null && row.lane?.meteredUsd == null && row.lane?.planTokens == null).length,
  };
}

/** What one model spent on one change; `null` when the figure of the change is not complete or there is none. */
interface ModelShare {
  readonly usd: number | null;
  readonly tokens: TokenCount | null;
}

/** The share of every model with a spend row on an attempt of these runs, which all count towards one change. */
function modelSharesOf(runs: readonly ChangeCostRun[], join: Join): (readonly [string, ModelShare])[] {
  const cost = laneCostOf(runs, join);
  const spend = runs.flatMap(({ run }) => run.attemptIds).flatMap((id) => join.spendByAttempt.get(id) ?? []);
  const byModel = groupBy(spend.map((row) => [lastSegment(row.model), row] as const));
  return [...byModel].map(([model, rows]) => [model, {
    usd: cost?.attemptsWithoutFigure === 0 ? sumUsd(rows.flatMap((row) => meteredUsdOf(row, join) ?? [])) : null,
    tokens: cost?.attemptsWithoutTokens === 0 ? sumTokens(rows.flatMap((row) => rowTokens(row) ?? [])) : null,
  }]);
}

function modelSummaries(runsOfChanges: readonly (readonly ChangeCostRun[])[], join: Join): ModelCostSummary[] {
  return [...groupBy(runsOfChanges.flatMap((runs) => modelSharesOf(runs, join)))]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([model, shares]) => ({
      model,
      changes: shares.length,
      usdPerChange: averageUsd(shares.flatMap(({ usd }) => usd ?? []), shares.length),
      tokensPerChange: averageTokens(shares.flatMap(({ tokens }) => tokens ?? []), shares.length),
    }));
}

/** Build the report. Every record is already validated: the input by its parser, the rest by its store. */
export function buildChangeCostReport(request: ChangeCostReportRequest): ChangeCostReport {
  const { input, runs } = request;
  const end = Date.parse(request.endIso);
  const start = Date.parse(request.startIso);
  const join: Join = {
    spendByAttempt: new Map(request.spend.map((row) => [row.attemptId, row])),
    planSeats: new Set(input.planSeats),
    notStarted: request.notStarted,
  };
  const renamed = new Map(input.renamed.map(({ from, to }) => [from.toLowerCase(), to]));

  const periodOf = (from: number, to: number): { period: ChangeCostPeriod; rows: ChangeCostRow[] } => {
    const within = (iso: string): boolean => Date.parse(iso) >= from && Date.parse(iso) < to;
    // Only what had merged by the end of the period counts, so an old report can be made again.
    const changes = input.changes.filter((change) => Date.parse(change.mergedAtIso) < to);
    const merged = new Set(changes.map(keyOf));
    const target = changeOfRuns(changes, runs, renamed);
    const runsByChange = groupBy([...target].map(([run, key]) => [key, run] as const));
    const helpers = input.usage.filter((usage) => usage.kind === 'helper');
    const helpersByChange = groupBy(
      helpers.flatMap((usage) => usage.changes.map((ref) => [keyOf(ref), usage] as const)),
    );
    const rows = changes
      .filter((change) => within(change.mergedAtIso))
      .map((change) => rowOf(change, runsByChange.get(keyOf(change)) ?? [], helpersByChange.get(keyOf(change)) ?? [], join))
      .sort((left, right) => Date.parse(left.mergedAtIso) - Date.parse(right.mergedAtIso));

    const mergedAttempts = new Set([...target.keys()].flatMap(({ run }) => run.attemptIds));
    const booked = request.spend.filter((row) => within(row.recordedAtIso));
    const attemptIds = runs
      .filter(({ run }) => runStartMs(run.runId) >= from && runStartMs(run.runId) < to)
      .flatMap(({ run }) => run.attemptIds);
    const missing = countMissing(attemptIds, join);
    const totalOf = (counts: (attemptId: string) => boolean): MeteredTotal => {
      const usd = booked.filter((row) => counts(row.attemptId)).flatMap((row) => meteredUsdOf(row, join) ?? []);
      // An attempt without a spend row has no booking time, so it counts in the period in which its run started.
      const ids = [...new Set([...attemptIds, ...booked.map((row) => row.attemptId)])].filter(counts);
      return {
        usd: sumUsd(usd),
        attemptsWithoutFigure: countMissing(ids, join).unknown,
      };
    };
    const active = helpers.filter((usage) => within(usage.endedAtIso));
    const lost = active.filter((usage) => !usage.changes.some((ref) => merged.has(keyOf(ref))));
    const sessions = input.usage.filter((usage) => usage.kind === 'session' && within(usage.endedAtIso));
    const tokensOf = (list: readonly OutsideUsage[]): TokenCount | null => sumTokens(list.map((usage) => usage.tokens));
    const ofMaker = (maker: ChangeMaker): ChangeCostRow[] => rows.filter((row) => row.maker === maker);
    return {
      rows,
      period: {
        startIso: new Date(from).toISOString(),
        endIso: new Date(to).toISOString(),
        byMaker: {
          lane: kindSummary(ofMaker('lane')),
          helper: kindSummary(ofMaker('helper')),
          hand: kindSummary(ofMaker('hand')),
        },
        // A train batch only carries changes, so its runs, if any, are not a change of their own.
        byModel: modelSummaries(
          rows.filter((row) => row.maker !== 'train').map((row) => runsByChange.get(keyOf(row)) ?? []),
          join,
        ),
        trainBatches: ofMaker('train').length,
        meteredUsd: totalOf(() => true),
        meteredUsdWithoutMerge: totalOf((id) => !mergedAttempts.has(id)),
        laneAttempts: attemptIds.length,
        laneAttemptsNotStarted: missing.notStarted,
        laneAttemptsWithoutFigure: missing.unknown,
        helperTokens: tokensOf(active),
        helperTokensWithoutMerge: tokensOf(lost),
        helpers: active.length,
        helpersWithoutMerge: lost.length,
        sessionTokens: tokensOf(sessions),
      },
    };
  };

  const current = periodOf(start, end);
  return {
    schemaVersion: 1,
    generatedAtIso: request.generatedAtIso,
    period: current.period,
    before: periodOf(start - (end - start), start).period,
    rows: current.rows,
    notMeasured: input.notMeasured,
  };
}
