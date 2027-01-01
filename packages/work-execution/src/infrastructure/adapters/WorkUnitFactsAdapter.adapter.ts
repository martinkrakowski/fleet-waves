import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type {
  CommandExecutorPort,
  CommandRunOptions,
} from '../../application/ports/out/CommandExecutorPort.out-port.js';
import type { LaneRunRepositoryPort } from '../../application/ports/out/LaneRunRepositoryPort.out-port.js';
import type { LaneRunJournalPort } from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import type {
  WorkUnitFacts,
  WorkUnitFactsBrief,
  WorkUnitFactsCapacity,
  WorkUnitFactsGeneratedCompanion,
  WorkUnitFactsHistory,
  WorkUnitFactsHost,
  WorkUnitFactsLimits,
  WorkUnitFactsMergedEvidence,
  WorkUnitFactsPort,
  WorkUnitFactsResult,
  WorkUnitFactsUnit,
} from '../../application/ports/out/WorkUnitFactsPort.out-port.js';
import {
  laneRunJournalState,
  type LaneRunJournalEntryRecord,
} from '../../domain/lane-run-journal.js';
import type { UnitStatus, UnitVenue } from '../../domain/unit-inventory.js';
import { BRIEF_LINT_MAX_BRIEFS, BRIEF_LINT_MAX_OWNED_FILES } from '../../domain/unit-brief-lint.js';
import { UNIT_INVENTORY_MAX_UNITS } from '../../domain/unit-inventory.js';
import { WAVE_PLANNER_MAX_SLOTS } from '../../domain/wave-planner.js';
import {
  LANE_RUN_ID_PATTERN,
  type LaneRunRecord,
} from '../../domain/lane-run-records.js';
import { pinnedLocalGitArgv } from './GitClonePinning.helper.js';

/**
 * The notes files one read accepts. The live directory holds about 900 and grows by a few a day, so the bound is
 * 2048 (each file at most 1 MiB, read one at a time); the inventory the domain accepts is still 512 units, which
 * `assembleFacts` keeps by leaving merged units out of `units`.
 */
const MAX_BRIEFS = 2048;
const MAX_BRIEF_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_PATH_LENGTH = 512;
const MAX_TITLE_LENGTH = 512;
const GIT_LOG_TIMEOUT_MS = 10_000;
const GIT_LOG_MAX_BUFFER_BYTES = 1024 * 1024;

const MERGED_EVIDENCE_HISTORY_SUBJECTS = 1000;

const GIT_LOG_ARGS = [
  'log',
  '--no-show-signature',
  '--first-parent',
  '--format=%s',
  '-n',
  '1000',
  'origin/main',
] as const;

/** The venues the unit inventory accepts. */
const VENUES: readonly UnitVenue[] = ['fleet-v2', 'fleet-waves', 'fleet'];
const UNIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * The tiers a brief may declare: 0, 1 and 2, the tiers the unit inventory
 * accepts. A tier-0 unit has no lane, but it is a unit, and a brief that
 * declares one is read, not refused.
 */
const BRIEF_TIER_PATTERN = /^[012]$/;
const PATH_PATTERN = /^[A-Za-z0-9._@+*()[\]{}-]+(?:\/[A-Za-z0-9._@+*()[\]{}-]+)*$/;
const MERGED_UNIT_TOKEN_PATTERN = /wo-fleet-v2-([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/g;
const WORK_ORDER_PREFIX = 'wo-fleet-v2-';
/** `helper/<ID>` branch names and a trailing `(<ID>)` in a subject name a unit; `(#123)` does not. */
const BRANCH_UNIT_PATTERN = /\bhelper\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/g;
const TRAILING_UNIT_PATTERN = /\(([A-Za-z][A-Za-z0-9._-]*)\)(?:\s*\(#\d+\))?\s*$/;
const RUN_BRANCH_PATTERN = /\bfleet\/(run-[0-9A-Z]{26})\b/g;
/** A squash-merged subject ends with its pull request number; its other subjects are plain commits. */
const PR_TITLE_SUFFIX_PATTERN = /\(#\d+\)\s*$/;
/**
 * What follows a unit id in a work-order token: exactly a dispatch suffix, four digits with an optional letter
 * (`wuo6-1218u`, `pr3c-1211`) or a date (`2026-12-07`). A bare number or a label first (`ot-domain-2-1218u`) could
 * name a longer unit whose brief is missing, so it matches nothing and is counted.
 */
const TOKEN_SUFFIX_PATTERN = /^(?:\d{4}[a-z]?|\d{4}-\d{2}-\d{2})$/;

export type WorkUnitFactsLaneRunSource = Pick<LaneRunRepositoryPort, 'list'>;

export type WorkUnitFactsRunJournalSource = Pick<LaneRunJournalPort, 'listForRun'> &
  Partial<Pick<LaneRunJournalPort, 'listForRuns'>>;

/** The installation-host seam. It is read-only and returns the raw capacity input. */
export interface WorkUnitFactsHostSource {
  readHosts(): Promise<readonly WorkUnitFactsHost[]>;
}

export interface WorkUnitFactsAdapterOptions {
  /** The orchestrator's briefs directory, containing `<id>.notes.md` and `<id>.dispatch.md`. */
  readonly briefsDirectory: string;
  /** The repository root used as the working directory of the one fixed git command. */
  readonly repositoryDirectory: string;
  /** The repository name recorded with each unit. */
  readonly repository: string;
  /** Existing lane-run storage; only its list read is used. */
  readonly laneRuns: WorkUnitFactsLaneRunSource;
  /** Existing run-journal storage; only list reads are used. */
  readonly runJournal: WorkUnitFactsRunJournalSource;
  /** The installation's current hosts. */
  readonly hosts: WorkUnitFactsHostSource;
  /**
   * The capacity the previous plan assumed, read by the caller from its plan-latest snapshot. Required: this
   * adapter has no way to know it and never stands the current capacity in for it. A caller with no snapshot
   * passes `{ hosts: [] }` knowingly (every host then reads as added); the port has no "unknown" form, so the
   * unit that owns the port and the plan use case (WUO6p/WUO6) should make it optional and skip the capacity
   * comparison when there is no snapshot.
   */
  readonly previousCapacity: WorkUnitFactsCapacity;
  /**
   * The host each run holds a lane on (the run's latest attempt's host), by run id; a run absent from the answer
   * holds a lane on a host this read cannot name. Absent: no run's host is known.
   */
  readonly runHosts?: (runIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** The reviewed command transport. It is called with one fixed argv only. */
  readonly commandExecutor: CommandExecutorPort;
  /** Optional limits and lint inputs supplied by the installation. */
  readonly limits?: WorkUnitFactsLimits;
  readonly generatedCompanions?: readonly WorkUnitFactsGeneratedCompanion[];
}

interface ParsedBrief {
  readonly unitId: string;
  readonly tier: number;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
  readonly venue: string;
  readonly acceptanceTitles: readonly string[];
  readonly briefFile: string;
}

interface ReadRun {
  readonly record: LaneRunRecord;
  readonly entries: readonly LaneRunJournalEntryRecord[];
}

/**
 * The status one run reports to the inventory: `active` while it runs, `parked`
 * while a park record is held, `merged` once the run merged and `stopped` once
 * it was stopped. The last two are terminal and are never `active`.
 */
type RunStatus = 'active' | 'parked' | 'merged' | 'stopped';

/**
 * The order a unit's runs are ranked in, when the unit has more than one: a
 * merged run wins (the unit is merged), then a parked one (a parked run holds
 * the unit), then a live one, and a stopped run last — a unit whose every run
 * was stopped is `briefed` again.
 */
const RUN_STATUS_RANK: Readonly<Record<RunStatus, number>> = {
  merged: 3,
  parked: 2,
  active: 1,
  stopped: 0,
};

/** A brief this read leaves out, with a fixed reason: the live directory holds many briefs of earlier formats. */
export type WorkUnitFactsBriefSkipReason =
  | 'no-dispatch' | 'unreadable' | 'no-id' | 'bad-id' | 'bad-tier' | 'no-owned' | 'bad-owned' | 'bad-depends'
  | 'no-venue' | 'bad-venue' | 'no-titles' | 'bad-titles' | 'duplicate-id';

class BriefSkip extends Error {
  constructor(readonly reason: WorkUnitFactsBriefSkipReason) {
    super('work-unit brief left out');
  }
}

type FactsReadError = Error;

function readError(): FactsReadError {
  return new Error('work-unit facts source could not be read');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isUnitId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    UNIT_ID_PATTERN.test(value)
  );
}

function isOwnedPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !path.posix.isAbsolute(value) &&
    !value.split('/').includes('..') &&
    PATH_PATTERN.test(value)
  );
}

function readCapacity(hosts: unknown): WorkUnitFactsCapacity {
  if (!Array.isArray(hosts)) {
    throw readError();
  }
  const names = new Set<string>();
  const readHosts: WorkUnitFactsHost[] = [];
  for (const host of hosts) {
    if (!isPlainRecord(host)) {
      throw readError();
    }
    const name = host.name;
    const eligible = host.eligible;
    const maxLanes = host.maxLanes;
    if (
      typeof name !== 'string' ||
      name.length > MAX_ID_LENGTH ||
      !HOST_NAME_PATTERN.test(name) ||
      typeof eligible !== 'boolean' ||
      typeof maxLanes !== 'number' ||
      !Number.isSafeInteger(maxLanes) ||
      maxLanes < 0 ||
      names.has(name)
    ) {
      throw readError();
    }
    names.add(name);
    readHosts.push({ name, eligible, maxLanes });
  }
  return { hosts: readHosts };
}

function readTextFile(filePath: string): Promise<string> {
  return (async () => {
    const metadata = await fs.lstat(filePath);
    if (!metadata.isFile() || metadata.size > MAX_BRIEF_BYTES) {
      throw readError();
    }
    const bytes = await fs.readFile(filePath);
    if (bytes.byteLength > MAX_BRIEF_BYTES) {
      throw readError();
    }
    return bytes.toString('utf8');
  })();
}

function parseOwnedPaths(lines: readonly string[]): readonly string[] {
  if (lines.length === 0) {
    throw new BriefSkip('no-owned');
  }
  const paths: string[] = [];
  for (const line of lines) {
    for (const candidate of line.split(',')) {
      const ownedPath = candidate.trim();
      if (!isOwnedPath(ownedPath)) {
        throw new BriefSkip('bad-owned');
      }
      paths.push(ownedPath);
    }
  }
  if (paths.length === 0) {
    throw new BriefSkip('no-owned');
  }
  return paths;
}

function parseDependencies(lines: readonly string[]): readonly string[] {
  if (lines.length === 0) {
    throw new BriefSkip('bad-depends');
  }
  const dependencies: string[] = [];
  for (const line of lines) {
    for (const candidate of line.split(/[\s,]+/)) {
      const dependency = candidate.trim();
      if (dependency === '' || dependency === 'none' || dependency === '-' || dependency === '—') {
        continue;
      }
      if (!isUnitId(dependency)) {
        throw new BriefSkip('bad-depends');
      }
      dependencies.push(dependency);
    }
  }
  return dependencies;
}

function parseNotes(text: string): {
  readonly unitId: string;
  readonly tier: number;
  readonly dependsOn: readonly string[];
  readonly ownedPaths: readonly string[];
} {
  let unitId: string | null = null;
  let tier: number | null = null;
  const dependencyLines: string[] = [];
  const ownedLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(ID|TIER|DEPENDS|OWNED):\s*(.*?)\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    const label = match[1];
    const value = match[2];
    if (label === 'ID') {
      if (unitId !== null || !isUnitId(value)) {
        throw new BriefSkip('bad-id');
      }
      unitId = value;
    } else if (label === 'TIER') {
      if (tier !== null || !BRIEF_TIER_PATTERN.test(value)) {
        throw new BriefSkip('bad-tier');
      }
      tier = Number(value);
    } else if (label === 'DEPENDS') {
      dependencyLines.push(value);
    } else {
      ownedLines.push(value);
    }
  }
  if (unitId === null) {
    throw new BriefSkip('no-id');
  }
  if (tier === null) {
    throw new BriefSkip('bad-tier');
  }
  return {
    unitId,
    tier,
    dependsOn: parseDependencies(dependencyLines),
    ownedPaths: parseOwnedPaths(ownedLines),
  };
}

function isVenue(value: string): value is UnitVenue {
  return (VENUES as readonly string[]).includes(value);
}

function parseDispatch(text: string): {
  readonly venue: string;
  readonly acceptanceTitles: readonly string[];
} {
  let venue: string | null = null;
  let inTitles = false;
  const acceptanceTitles: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^Venue:/.test(line)) {
      const venueMatch = /^Venue:\s*(\S+)(?:\s+.*)?$/.exec(line);
      if (venueMatch === null || venue !== null) {
        throw new BriefSkip('bad-venue');
      }
      const candidate = venueMatch[1].replace(/^`|`$/g, '');
      if (!isVenue(candidate)) {
        throw new BriefSkip('bad-venue');
      }
      venue = candidate;
      continue;
    }
    if (line.trim() === '## Required Test Titles') {
      if (inTitles) {
        throw new BriefSkip('bad-titles');
      }
      inTitles = true;
      continue;
    }
    if (!inTitles) {
      continue;
    }
    if (/^##\s+/.test(line)) {
      break;
    }
    if (line.trim() === '') {
      continue;
    }
    const titleMatch = /^\s*[-*]\s+`([^`\r\n]+)`(?:\s+.*)?$/.exec(line);
    if (titleMatch === null) {
      if (/^\s*[-*]\s+/.test(line)) {
        throw new BriefSkip('bad-titles');
      }
      continue;
    }
    const title = titleMatch[1].trim();
    if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
      throw new BriefSkip('bad-titles');
    }
    acceptanceTitles.push(title);
  }
  if (venue === null) {
    throw new BriefSkip('no-venue');
  }
  if (!inTitles || acceptanceTitles.length === 0) {
    throw new BriefSkip('no-titles');
  }
  return { venue, acceptanceTitles };
}

function parseBrief(
  briefsDirectory: string,
  fileId: string,
  notes: string,
  dispatch: string,
): ParsedBrief {
  const parsedNotes = parseNotes(notes);
  const parsedDispatch = parseDispatch(dispatch);
  return {
    unitId: parsedNotes.unitId,
    tier: parsedNotes.tier,
    dependsOn: parsedNotes.dependsOn,
    ownedPaths: parsedNotes.ownedPaths,
    venue: parsedDispatch.venue,
    acceptanceTitles: parsedDispatch.acceptanceTitles,
    briefFile: path.join(briefsDirectory, `${fileId}.notes.md`),
  };
}

/** Resolves a work-order token or a unit name to a brief's unit id, case-insensitively; never a longer unit's id. */
interface UnitResolver {
  /** An exact (case-insensitive) unit id; null when none or when two ids differ only by case. */
  exact(name: string): string | null;
  /** A work-order token (`wuo6-1218u`): an exact id, or the longest id followed by a date-like suffix. */
  token(token: string): string | null;
}

function unitResolverOf(unitIds: readonly string[]): UnitResolver {
  const byLower = new Map<string, string | null>();
  for (const id of unitIds) {
    const lower = id.toLowerCase();
    byLower.set(lower, byLower.has(lower) ? null : id);
  }
  const exact = (name: string): string | null => byLower.get(name.toLowerCase()) ?? null;
  const token = (value: string): string | null => {
    const lower = value.toLowerCase();
    const whole = byLower.get(lower);
    if (whole !== undefined) {
      return whole;
    }
    let best: string | null = null;
    for (const [candidate, id] of byLower) {
      const longer = best === null || candidate.length > best.length;
      if (id !== null && longer && lower.startsWith(`${candidate}-`) && TOKEN_SUFFIX_PATTERN.test(lower.slice(candidate.length + 1))) {
        best = candidate;
      }
    }
    return best === null ? null : (byLower.get(best) ?? null);
  };
  return { exact, token };
}

/** The unit a run's work-order id names: `wo-fleet-v2-<token>`, or the id itself; null when no brief matches. */
function unitOfWorkOrder(resolver: UnitResolver, workOrderId: string): string | null {
  const stripped = workOrderId.startsWith(WORK_ORDER_PREFIX) ? workOrderId.slice(WORK_ORDER_PREFIX.length) : workOrderId;
  return resolver.token(stripped);
}

/** What the evidence read could not attribute, reported by `lastReadReport` and never silent. */
interface EvidenceTally {
  mergeSubjectsWithoutUnit: number;
  tokensUnmatched: number;
}

function unitsOfSubject(
  subject: string,
  resolver: UnitResolver,
  runUnits: ReadonlyMap<string, string>,
  tally: EvidenceTally,
): readonly string[] {
  const units: string[] = [];
  const add = (unitId: string | null): void => {
    if (unitId !== null && isUnitId(unitId) && !units.includes(unitId)) {
      units.push(unitId);
    }
  };
  for (const match of subject.matchAll(MERGED_UNIT_TOKEN_PATTERN)) {
    // A work-order token naming no brief keeps its raw name, as evidence of a unit outside the directory.
    const resolved = resolver.token(match[1]);
    if (resolved === null) {
      tally.tokensUnmatched += 1;
    }
    add(resolved ?? match[1]);
  }
  for (const match of subject.matchAll(BRANCH_UNIT_PATTERN)) {
    add(resolver.exact(match[1]));
  }
  const trailing = TRAILING_UNIT_PATTERN.exec(subject);
  if (trailing !== null) {
    add(resolver.exact(trailing[1]));
  }
  for (const match of subject.matchAll(RUN_BRANCH_PATTERN)) {
    add(runUnits.get(match[1]) ?? null);
  }
  return units;
}

/**
 * The merged evidence of the first-parent subjects. A squash subject is a `pr-title`, any other a `commit`
 * (the two sources the stale detector accepts); the subject itself is never carried. Train batch merges name no
 * unit and are counted in `tally`, the known gap of this source.
 */
function mergedEvidenceOf(
  stdout: string,
  resolver: UnitResolver,
  runUnits: ReadonlyMap<string, string>,
  tally: EvidenceTally,
): readonly WorkUnitFactsMergedEvidence[] {
  const evidence: WorkUnitFactsMergedEvidence[] = [];
  const seen = new Set<string>();
  for (const rawSubject of stdout.split(/\r?\n/)) {
    const subject = rawSubject.trim();
    if (subject === '') {
      continue;
    }
    const units = unitsOfSubject(subject, resolver, runUnits, tally);
    if (units.length === 0 && subject.startsWith('Merge pull request')) {
      tally.mergeSubjectsWithoutUnit += 1;
    }
    const source = PR_TITLE_SUFFIX_PATTERN.test(subject) ? 'pr-title' : 'commit';
    for (const unitId of units) {
      if (!seen.has(unitId)) {
        seen.add(unitId);
        evidence.push({ unitId, source });
      }
    }
  }
  return evidence;
}

function noOpFixCounts(
  entries: readonly LaneRunJournalEntryRecord[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.reasonCode !== 'fix-no-progress') {
      continue;
    }
    const segments = entry.key?.split('/') ?? [];
    if (
      segments.length < 4 ||
      segments[0] !== entry.runId ||
      !/^r[0-2]$/.test(segments[1] ?? '') ||
      segments[2] !== 'collect' ||
      !/^(?:0|[1-9]\d{0,2})$/.test(segments[3] ?? '')
    ) {
      // Not a collect key, so it names no seat: it is not counted, and it
      // does not make the whole read unreadable.
      continue;
    }
    const seat = segments[3];
    counts.set(seat, (counts.get(seat) ?? 0) + 1);
  }
  return counts;
}

function journalParkCount(entries: readonly LaneRunJournalEntryRecord[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.kind === 'conduct' && entry.state === 'parked') {
      count += 1;
    }
  }
  return count;
}

/**
 * The status of one run: the terminal state its journal's last conduct entry
 * names (`merged` or `stopped`), else `parked` while the record holds a park,
 * else `active`. A terminal run carries no park record, so the parked record
 * alone never decides that a run is live.
 */
function runStatusOf(
  record: LaneRunRecord,
  entries: readonly LaneRunJournalEntryRecord[],
): RunStatus {
  const state = laneRunJournalState(entries, record.runId);
  if (state === 'merged') {
    return 'merged';
  }
  if (state === 'stopped') {
    return 'stopped';
  }
  return record.parked === null ? 'active' : 'parked';
}

/**
 * The status a unit reports to the inventory: the status of its runs, or
 * `briefed` (a brief and no live run) when it has none or when every one was stopped.
 */
function unitStatusOf(status: RunStatus | undefined): UnitStatus {
  if (status === undefined || status === 'stopped') {
    return 'briefed';
  }
  return status;
}

function readLimits(limits: unknown): WorkUnitFactsLimits {
  if (!isPlainRecord(limits)) {
    throw readError();
  }
  const maxOwnedFiles = limits.maxOwnedFiles;
  if (
    typeof maxOwnedFiles !== 'number' ||
    !Number.isSafeInteger(maxOwnedFiles) ||
    maxOwnedFiles < 1
  ) {
    throw readError();
  }
  return { maxOwnedFiles };
}

function readGeneratedCompanions(
  companions: unknown,
): readonly WorkUnitFactsGeneratedCompanion[] {
  if (!Array.isArray(companions)) {
    throw readError();
  }
  const readCompanions: WorkUnitFactsGeneratedCompanion[] = [];
  for (const companion of companions) {
    if (!isPlainRecord(companion)) {
      throw readError();
    }
    const source = companion.source;
    const generatedCompanion = companion.companion;
    if (!isOwnedPath(source) || !isOwnedPath(generatedCompanion)) {
      throw readError();
    }
    readCompanions.push({ source, companion: generatedCompanion });
  }
  return readCompanions;
}

/** What the last read left out or could not know, as counts and fixed codes; never a name, path or text. */
export interface WorkUnitFactsReadReport {
  readonly briefs: number;
  /** Briefs left out, by fixed reason (the directory holds many of earlier formats). */
  readonly skippedBriefs: readonly { readonly reason: WorkUnitFactsBriefSkipReason; readonly count: number }[];
  readonly units: number;
  /** Units left out of `units` because their run merged (the inventory holds at most 512). */
  readonly mergedUnitsLeftOut: number;
  /** Units not linted: only a unit that can still be planned (briefed) is, so merged, active and parked ones are not. */
  readonly unitsNotLinted: number;
  /** Unit ids beyond the lint's 512 per list that were not listed as known or merged. */
  readonly idsNotListed: number;
  /** The merged evidence covers only this many of the newest first-parent subjects of `origin/main`. */
  readonly mergedEvidenceHistoryLimit: number;
  /** Runs left out because their work order names no brief, by fixed reason. */
  readonly skippedRuns: readonly { readonly reason: 'no-brief'; readonly count: number }[];
  /** Merge subjects that name no unit (train batches): the evidence source has a known gap there. */
  readonly mergeSubjectsWithoutUnit: number;
  /** Work-order tokens in merge subjects that name no brief (they might name a longer, unknown unit). */
  readonly evidenceTokensUnmatched: number;
  /** Active runs whose host is not known; each is subtracted from the free slots as a whole. */
  readonly activeRunsOnUnknownHost: number;
}

export class WorkUnitFactsAdapter implements WorkUnitFactsPort {
  private report: WorkUnitFactsReadReport | null = null;

  constructor(private readonly options: WorkUnitFactsAdapterOptions) {}

  /** The report of the last successful read; null before one. */
  lastReadReport(): WorkUnitFactsReadReport | null {
    return this.report;
  }

  async readFacts(): Promise<WorkUnitFactsResult> {
    try {
      if (!isUnitId(this.options.repository)) {
        throw readError();
      }
      const { briefs, skipped: skippedBriefs } = await this.readBriefs();
      const resolver = unitResolverOf(briefs.map((brief) => brief.unitId));
      const allRuns = await this.readRuns();
      const runs = allRuns.filter((run) => unitOfWorkOrder(resolver, run.record.workOrderId) !== null);
      const currentCapacity = readCapacity(await this.options.hosts.readHosts());
      const previousCapacity = readCapacity(this.options.previousCapacity.hosts);
      const runUnits = new Map<string, string>();
      for (const run of runs) {
        runUnits.set(run.record.runId, unitOfWorkOrder(resolver, run.record.workOrderId) ?? '');
      }
      const tally: EvidenceTally = { mergeSubjectsWithoutUnit: 0, tokensUnmatched: 0 };
      const mergedEvidence = await this.readMergedEvidence(resolver, runUnits, tally);
      const runHosts = await this.readRunHosts(allRuns);
      const assembled = this.assembleFacts(briefs, runs, allRuns, resolver, currentCapacity, previousCapacity, mergedEvidence, runHosts);
      this.report = {
        briefs: briefs.length,
        skippedBriefs: [...skippedBriefs.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([reason, count]) => ({ reason, count })),
        units: assembled.facts.units.length,
        mergedUnitsLeftOut: assembled.mergedUnitsLeftOut,
        unitsNotLinted: assembled.unitsNotLinted,
        idsNotListed: assembled.idsNotListed,
        mergedEvidenceHistoryLimit: MERGED_EVIDENCE_HISTORY_SUBJECTS,
        skippedRuns: allRuns.length === runs.length ? [] : [{ reason: 'no-brief', count: allRuns.length - runs.length }],
        mergeSubjectsWithoutUnit: tally.mergeSubjectsWithoutUnit,
        evidenceTokensUnmatched: tally.tokensUnmatched,
        activeRunsOnUnknownHost: assembled.activeRunsOnUnknownHost,
      };
      return { ok: true, facts: assembled.facts };
    } catch {
      return { ok: false, reason: 'facts-unreadable' };
    }
  }

  private async readBriefs(): Promise<{ readonly briefs: readonly ParsedBrief[]; readonly skipped: ReadonlyMap<WorkUnitFactsBriefSkipReason, number> }> {
    const directoryEntries = await fs.readdir(this.options.briefsDirectory, {
      withFileTypes: true,
    });
    const notesEntries = directoryEntries
      .filter((entry) => entry.name.endsWith('.notes.md'))
      .sort((left, right) => left.name.localeCompare(right.name));
    if (notesEntries.length > MAX_BRIEFS) {
      throw readError();
    }
    const briefs: ParsedBrief[] = [];
    const skipped = new Map<WorkUnitFactsBriefSkipReason, number>();
    const unitIds = new Map<string, number>();
    for (const entry of notesEntries) {
      const fileId = entry.name.slice(0, -'.notes.md'.length);
      if (!isUnitId(fileId)) {
        throw readError();
      }
      const brief = await this.readBrief(fileId).catch((error: unknown) => {
        if (error instanceof BriefSkip) {
          return error.reason;
        }
        throw error;
      });
      if (typeof brief === 'string') {
        skipped.set(brief, (skipped.get(brief) ?? 0) + 1);
        continue;
      }
      unitIds.set(brief.unitId.toLowerCase(), (unitIds.get(brief.unitId.toLowerCase()) ?? 0) + 1);
      briefs.push(brief);
    }
    // Two briefs of one unit id (compared without case, as the resolver does) cannot say which is the unit: both are left out, visibly, never one at random.
    const unique = briefs.filter((brief) => unitIds.get(brief.unitId.toLowerCase()) === 1);
    if (unique.length !== briefs.length) {
      skipped.set('duplicate-id', briefs.length - unique.length);
    }
    return { briefs: unique, skipped };
  }

  /** One brief; a file that is missing or unreadable, or a line it lacks, leaves that brief out with a fixed reason. */
  private async readBrief(fileId: string): Promise<ParsedBrief> {
    const read = async (name: string, missing: WorkUnitFactsBriefSkipReason): Promise<string> =>
      readTextFile(path.join(this.options.briefsDirectory, name)).catch((error: unknown) => {
        throw new BriefSkip((error as { code?: unknown }).code === 'ENOENT' ? missing : 'unreadable');
      });
    const notes = await read(`${fileId}.notes.md`, 'unreadable');
    const dispatch = await read(`${fileId}.dispatch.md`, 'no-dispatch');
    return parseBrief(this.options.briefsDirectory, fileId, notes, dispatch);
  }

  private async readRuns(): Promise<readonly ReadRun[]> {
    const records = await this.options.laneRuns.list();
    if (!Array.isArray(records)) {
      throw readError();
    }
    const runIds = new Set<string>();
    for (const record of records) {
      if (
        !isPlainRecord(record) ||
        typeof record.runId !== 'string' ||
        !LANE_RUN_ID_PATTERN.test(record.runId) ||
        runIds.has(record.runId) ||
        typeof record.workOrderId !== 'string' ||
        !isUnitId(record.workOrderId) ||
        (record.tier !== 1 && record.tier !== 2) ||
        (record.parked !== null && !isPlainRecord(record.parked)) ||
        typeof record.parkCount !== 'number' ||
        !Number.isSafeInteger(record.parkCount) ||
        record.parkCount < 0
      ) {
        throw readError();
      }
      runIds.add(record.runId);
    }
    const journalEntries = await this.readJournalEntries(records.map((record) => record.runId));
    return records.map((record) => ({
      record,
      entries: journalEntries.get(record.runId) ?? [],
    }));
  }

  private async readJournalEntries(
    runIds: readonly string[],
  ): Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>> {
    if (runIds.length === 0) {
      return new Map<string, readonly LaneRunJournalEntryRecord[]>();
    }
    if (this.options.runJournal.listForRuns !== undefined) {
      const grouped = await this.options.runJournal.listForRuns(runIds);
      if (!(grouped instanceof Map)) {
        throw readError();
      }
      for (const runId of runIds) {
        const entries = grouped.get(runId);
        if (entries === undefined || !Array.isArray(entries)) {
          throw readError();
        }
        for (const entry of entries) {
          if (!isPlainRecord(entry) || entry.runId !== runId) {
            throw readError();
          }
        }
      }
      return grouped;
    }
    const grouped = new Map<string, readonly LaneRunJournalEntryRecord[]>();
    const entriesByRun = await Promise.all(
      runIds.map((runId) => this.options.runJournal.listForRun(runId)),
    );
    for (let index = 0; index < runIds.length; index += 1) {
      const entries = entriesByRun[index];
      if (!Array.isArray(entries)) {
        throw readError();
      }
      for (const entry of entries) {
        if (!isPlainRecord(entry) || entry.runId !== runIds[index]) {
          throw readError();
        }
      }
      grouped.set(runIds[index], entries);
    }
    return grouped;
  }

  private async readRunHosts(runs: readonly ReadRun[]): Promise<ReadonlyMap<string, string>> {
    const source = this.options.runHosts;
    const activeIds = runs.filter((run) => runStatusOf(run.record, run.entries) === 'active').map((run) => run.record.runId);
    if (source === undefined || activeIds.length === 0) {
      return new Map<string, string>();
    }
    const answer = await source(activeIds);
    if (!(answer instanceof Map)) {
      throw readError();
    }
    for (const [runId, host] of answer) {
      if (typeof runId !== 'string' || typeof host !== 'string' || !HOST_NAME_PATTERN.test(host)) {
        throw readError();
      }
    }
    return answer;
  }

  private async readMergedEvidence(
    resolver: UnitResolver,
    runUnits: ReadonlyMap<string, string>,
    tally: EvidenceTally,
  ): Promise<readonly WorkUnitFactsMergedEvidence[]> {
    const options: CommandRunOptions = {
      timeoutMs: GIT_LOG_TIMEOUT_MS,
      maxBufferBytes: GIT_LOG_MAX_BUFFER_BYTES,
    };
    const result = await this.options.commandExecutor.run(pinnedLocalGitArgv(this.options.repositoryDirectory, GIT_LOG_ARGS), options);
    if (!isPlainRecord(result) || result.exitCode !== 0 || typeof result.stdout !== 'string') {
      throw readError();
    }
    return mergedEvidenceOf(result.stdout, resolver, runUnits, tally);
  }

  private assembleFacts(
    briefs: readonly ParsedBrief[],
    runs: readonly ReadRun[],
    allRuns: readonly ReadRun[],
    resolver: UnitResolver,
    currentCapacity: WorkUnitFactsCapacity,
    previousCapacity: WorkUnitFactsCapacity,
    mergedEvidence: readonly WorkUnitFactsMergedEvidence[],
    runHosts: ReadonlyMap<string, string>,
  ): {
    readonly facts: WorkUnitFacts;
    readonly mergedUnitsLeftOut: number;
    readonly unitsNotLinted: number;
    readonly idsNotListed: number;
    readonly activeRunsOnUnknownHost: number;
  } {
    const statuses = new Map<string, RunStatus>();
    const historyById = new Map<string, WorkUnitFactsHistory>();
    for (const run of runs) {
      const unitId = unitOfWorkOrder(resolver, run.record.workOrderId);
      if (unitId === null) {
        throw readError();
      }
      const status = runStatusOf(run.record, run.entries);
      const known = statuses.get(unitId);
      if (known === undefined || RUN_STATUS_RANK[status] > RUN_STATUS_RANK[known]) {
        statuses.set(unitId, status);
      }
      historyById.set(unitId, historyWith(historyById.get(unitId), unitId, run.entries));
    }

    const allUnits: WorkUnitFactsUnit[] = briefs.map((brief) => ({
      id: brief.unitId,
      repository: this.options.repository,
      ownedPaths: brief.ownedPaths,
      dependsOn: brief.dependsOn,
      tier: brief.tier,
      venue: brief.venue,
      seatHints: [],
      status: unitStatusOf(statuses.get(brief.unitId)),
      briefFile: brief.briefFile,
    }));
    const units = trimmedUnits(allUnits);
    if (units.length > UNIT_INVENTORY_MAX_UNITS) {
      throw readError();
    }
    // The brief lint takes at most 512 briefs: only a unit that can still be planned (briefed) is linted, in id order.
    const lintable = units
      .filter((unit) => unit.status === 'briefed')
      .sort((left, right) => compareIds(left.id, right.id));
    const lintedIds = new Set(lintable.map((unit) => unit.id));
    const briefFacts: WorkUnitFactsBrief[] = briefs
      .filter((brief) => lintedIds.has(brief.unitId))
      .sort((left, right) => compareIds(left.unitId, right.unitId))
      .map((brief) => ({
        unitId: brief.unitId,
        venue: brief.venue,
        tier: brief.tier,
        acceptanceTitles: brief.acceptanceTitles,
        ownedPaths: brief.ownedPaths,
        dependsOn: brief.dependsOn,
      }));
    const mergedIds = [...new Set(mergedEvidence.map((evidence) => evidence.unitId))];
    // The lint takes at most 512 ids of each list: what the linted briefs depend on comes first.
    const needed = [...new Set(briefFacts.flatMap((brief) => brief.dependsOn))];
    const priority = (first: readonly string[], rest: readonly string[]): readonly string[] => [...new Set([...first, ...rest])];
    const knownAll = priority(needed, [...units.map((unit) => unit.id), ...briefs.map((brief) => brief.unitId), ...mergedIds]);
    const mergedAll = priority(needed.filter((id) => mergedIds.includes(id)), mergedIds);
    const knownUnitIds = knownAll.slice(0, BRIEF_LINT_MAX_BRIEFS);
    const mergedUnitIds = mergedAll.slice(0, BRIEF_LINT_MAX_BRIEFS);
    // Capacity is taken by every active run, whether or not its brief was read: skipping concerns units only.
    const slots = freeSlotsOf(currentCapacity, allRuns, runHosts);
    return {
      facts: {
        units,
        freeSlots: Math.min(WAVE_PLANNER_MAX_SLOTS, slots.free),
        scores: [],
        mergedEvidence,
        splits: [],
        briefs: briefFacts,
        knownUnitIds,
        mergedUnitIds,
        generatedCompanions: readGeneratedCompanions(this.options.generatedCompanions ?? []),
        limits: readLimits(this.options.limits ?? { maxOwnedFiles: BRIEF_LINT_MAX_OWNED_FILES }),
        previousCapacity,
        currentCapacity,
        history: [...historyById.values()].sort((left, right) => left.unitId.localeCompare(right.unitId)),
      },
      mergedUnitsLeftOut: allUnits.length - units.length,
      unitsNotLinted: units.length - lintable.length,
      idsNotListed: knownAll.length - knownUnitIds.length + (mergedAll.length - mergedUnitIds.length),
      activeRunsOnUnknownHost: slots.unknownHost,
    };
  }
}

/**
 * The units the inventory takes (at most 512). Over the bound, merged units that no remaining unit depends on are
 * dropped, in id order (the directory carries no age), repeating as dropping one frees its own dependencies. A unit
 * a remaining unit depends on is never dropped; a merged pair `b` on `a` may both go, one after the other, because
 * once both are gone nothing that remains depends on either, so no remaining dependency becomes unknown. What is still over the bound is returned whole for the caller to refuse.
 */
function trimmedUnits(units: readonly WorkUnitFactsUnit[]): readonly WorkUnitFactsUnit[] {
  const kept = new Map(units.map((unit) => [unit.id, unit]));
  const dependents = new Map<string, number>();
  for (const unit of units) {
    for (const dependency of unit.dependsOn) {
      dependents.set(dependency, (dependents.get(dependency) ?? 0) + 1);
    }
  }
  const leaves = units
    .filter((unit) => unit.status === 'merged' && (dependents.get(unit.id) ?? 0) === 0)
    .map((unit) => unit.id)
    .sort(compareIds);
  while (kept.size > UNIT_INVENTORY_MAX_UNITS && leaves.length > 0) {
    const id = leaves.shift() as string;
    const dropped = kept.get(id);
    kept.delete(id);
    for (const dependency of dropped?.dependsOn ?? []) {
      const left = (dependents.get(dependency) ?? 1) - 1;
      dependents.set(dependency, left);
      const freed = kept.get(dependency);
      if (left === 0 && freed?.status === 'merged') {
        leaves.push(dependency);
        leaves.sort(compareIds);
      }
    }
  }
  return units.filter((unit) => kept.has(unit.id));
}

/** The history of a unit after one more of its runs: parks and no-op fixes add up. */
function compareIds(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function historyWith(
  existing: WorkUnitFactsHistory | undefined,
  unitId: string,
  entries: readonly LaneRunJournalEntryRecord[],
): WorkUnitFactsHistory {
  const counts = new Map<string, number>(existing?.noOpFixes.map((entry) => [entry.seat, entry.count]));
  for (const [seat, count] of noOpFixCounts(entries)) {
    counts.set(seat, (counts.get(seat) ?? 0) + count);
  }
  return {
    unitId,
    parkCount: (existing?.parkCount ?? 0) + journalParkCount(entries),
    noOpFixes: [...counts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([seat, count]) => ({ seat, count })),
  };
}

/**
 * The free slots: each eligible host's `maxLanes` less the active runs known to hold a lane on it (never below
 * zero), less every active run whose host is not known (it holds a lane somewhere, so it is taken off the total).
 */
function freeSlotsOf(
  capacity: WorkUnitFactsCapacity,
  runs: readonly ReadRun[],
  runHosts: ReadonlyMap<string, string>,
): { readonly free: number; readonly unknownHost: number } {
  const perHost = new Map<string, number>();
  let unknownHost = 0;
  for (const run of runs) {
    if (runStatusOf(run.record, run.entries) !== 'active') {
      continue;
    }
    const host = runHosts.get(run.record.runId);
    if (host === undefined || !capacity.hosts.some((candidate) => candidate.name === host)) {
      unknownHost += 1;
    } else {
      perHost.set(host, (perHost.get(host) ?? 0) + 1);
    }
  }
  const total = capacity.hosts.reduce(
    (sum, host) => sum + (host.eligible ? Math.max(0, host.maxLanes - (perHost.get(host.name) ?? 0)) : 0),
    0,
  );
  return { free: Math.max(0, total - unknownHost), unknownHost };
}
