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
import { WAVE_PLANNER_MAX_SLOTS } from '../../domain/wave-planner.js';
import {
  LANE_RUN_ID_PATTERN,
  type LaneRunRecord,
} from '../../domain/lane-run-records.js';

const MAX_BRIEFS = 512;
const MAX_BRIEF_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_PATH_LENGTH = 512;
const MAX_TITLE_LENGTH = 512;
const GIT_LOG_TIMEOUT_MS = 10_000;
const GIT_LOG_MAX_BUFFER_BYTES = 1024 * 1024;

const GIT_LOG_ARGV = [
  'git',
  'log',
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
  /** The capacity carried by the previous plan-latest snapshot, when one exists. */
  readonly previousCapacity?: WorkUnitFactsCapacity;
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
 * was stopped leaves the inventory.
 */
const RUN_STATUS_RANK: Readonly<Record<RunStatus, number>> = {
  merged: 3,
  parked: 2,
  active: 1,
  stopped: 0,
};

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
    throw readError();
  }
  const paths: string[] = [];
  for (const line of lines) {
    for (const candidate of line.split(',')) {
      const ownedPath = candidate.trim();
      if (!isOwnedPath(ownedPath)) {
        throw readError();
      }
      paths.push(ownedPath);
    }
  }
  if (paths.length === 0) {
    throw readError();
  }
  return paths;
}

function parseDependencies(lines: readonly string[]): readonly string[] {
  if (lines.length === 0) {
    throw readError();
  }
  const dependencies: string[] = [];
  for (const line of lines) {
    for (const candidate of line.split(/[\s,]+/)) {
      const dependency = candidate.trim();
      if (dependency === '' || dependency === 'none' || dependency === '-' || dependency === '—') {
        continue;
      }
      if (!isUnitId(dependency)) {
        throw readError();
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
        throw readError();
      }
      unitId = value;
    } else if (label === 'TIER') {
      if (tier !== null || !BRIEF_TIER_PATTERN.test(value)) {
        throw readError();
      }
      tier = Number(value);
    } else if (label === 'DEPENDS') {
      dependencyLines.push(value);
    } else {
      ownedLines.push(value);
    }
  }
  if (unitId === null || tier === null) {
    throw readError();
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
        throw readError();
      }
      const candidate = venueMatch[1].replace(/^`|`$/g, '');
      if (!isVenue(candidate)) {
        throw readError();
      }
      venue = candidate;
      continue;
    }
    if (line.trim() === '## Required Test Titles') {
      if (inTitles) {
        throw readError();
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
        throw readError();
      }
      continue;
    }
    const title = titleMatch[1].trim();
    if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
      throw readError();
    }
    acceptanceTitles.push(title);
  }
  if (venue === null || !inTitles || acceptanceTitles.length === 0) {
    throw readError();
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

function mergedEvidenceOf(stdout: string): readonly WorkUnitFactsMergedEvidence[] {
  const evidence: WorkUnitFactsMergedEvidence[] = [];
  const seen = new Set<string>();
  for (const rawSubject of stdout.split(/\r?\n/)) {
    const subject = rawSubject.trim();
    if (subject === '') {
      continue;
    }
    const subjectUnits = new Set<string>();
    for (const match of subject.matchAll(MERGED_UNIT_TOKEN_PATTERN)) {
      const unitId = match[1];
      if (!isUnitId(unitId) || subjectUnits.has(unitId)) {
        continue;
      }
      subjectUnits.add(unitId);
      const evidenceKey = JSON.stringify([unitId, subject]);
      if (!seen.has(evidenceKey)) {
        seen.add(evidenceKey);
        evidence.push({ unitId, source: subject });
      }
    }
    MERGED_UNIT_TOKEN_PATTERN.lastIndex = 0;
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
      !/^(?:0|[1-9][0-9]{0,2})$/.test(segments[3] ?? '')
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
 * `briefed` (a brief and no run) when it has none. A unit whose every run was stopped leaves the
 * inventory altogether, so it never reaches here.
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

export class WorkUnitFactsAdapter implements WorkUnitFactsPort {
  constructor(private readonly options: WorkUnitFactsAdapterOptions) {}

  async readFacts(): Promise<WorkUnitFactsResult> {
    try {
      if (!isUnitId(this.options.repository)) {
        throw readError();
      }
      const briefs = await this.readBriefs();
      const runs = await this.readRuns();
      const currentCapacity = readCapacity(await this.options.hosts.readHosts());
      const previousCapacity = readCapacity(this.options.previousCapacity?.hosts ?? []);
      const mergedEvidence = await this.readMergedEvidence();
      const facts = this.assembleFacts(
        briefs,
        runs,
        currentCapacity,
        previousCapacity,
        mergedEvidence,
      );
      return { ok: true, facts };
    } catch {
      return { ok: false, reason: 'facts-unreadable' };
    }
  }

  private async readBriefs(): Promise<readonly ParsedBrief[]> {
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
    const unitIds = new Set<string>();
    for (const entry of notesEntries) {
      const fileId = entry.name.slice(0, -'.notes.md'.length);
      if (!isUnitId(fileId)) {
        throw readError();
      }
      const notesPath = path.join(this.options.briefsDirectory, entry.name);
      const dispatchPath = path.join(
        this.options.briefsDirectory,
        `${fileId}.dispatch.md`,
      );
      const [notes, dispatch] = await Promise.all([
        readTextFile(notesPath),
        readTextFile(dispatchPath),
      ]);
      const brief = parseBrief(this.options.briefsDirectory, fileId, notes, dispatch);
      if (unitIds.has(brief.unitId)) {
        throw readError();
      }
      unitIds.add(brief.unitId);
      briefs.push(brief);
    }
    return briefs;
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

  private async readMergedEvidence(): Promise<readonly WorkUnitFactsMergedEvidence[]> {
    const options: CommandRunOptions = {
      cwd: this.options.repositoryDirectory,
      timeoutMs: GIT_LOG_TIMEOUT_MS,
      maxBufferBytes: GIT_LOG_MAX_BUFFER_BYTES,
    };
    const result = await this.options.commandExecutor.run([...GIT_LOG_ARGV], options);
    if (!isPlainRecord(result) || result.exitCode !== 0 || typeof result.stdout !== 'string') {
      throw readError();
    }
    return mergedEvidenceOf(result.stdout);
  }

  private assembleFacts(
    briefs: readonly ParsedBrief[],
    runs: readonly ReadRun[],
    currentCapacity: WorkUnitFactsCapacity,
    previousCapacity: WorkUnitFactsCapacity,
    mergedEvidence: readonly WorkUnitFactsMergedEvidence[],
  ): WorkUnitFacts {
    const briefsById = new Map(briefs.map((brief) => [brief.unitId, brief]));
    const statuses = new Map<string, RunStatus>();
    const historyById = new Map<string, WorkUnitFactsHistory>();
    for (const run of runs) {
      const unitId = run.record.workOrderId;
      const brief = briefsById.get(unitId);
      if (brief === undefined) {
        throw readError();
      }
      const status = runStatusOf(run.record, run.entries);
      const known = statuses.get(unitId);
      if (known === undefined || RUN_STATUS_RANK[status] > RUN_STATUS_RANK[known]) {
        statuses.set(unitId, status);
      }
      const existing = historyById.get(unitId);
      const counts = noOpFixCounts(run.entries);
      const noOpFixes = [...counts.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([seat, count]) => ({ seat, count }));
      const parkCount = journalParkCount(run.entries);
      if (existing === undefined) {
        historyById.set(unitId, { unitId, parkCount, noOpFixes });
        continue;
      }
      const mergedNoOpFixes = new Map(
        existing.noOpFixes.map((entry) => [entry.seat, entry.count]),
      );
      for (const entry of noOpFixes) {
        mergedNoOpFixes.set(entry.seat, (mergedNoOpFixes.get(entry.seat) ?? 0) + entry.count);
      }
      historyById.set(unitId, {
        unitId,
        parkCount: existing.parkCount + parkCount,
        noOpFixes: [...mergedNoOpFixes.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([seat, count]) => ({ seat, count })),
      });
    }

    const units: WorkUnitFactsUnit[] = briefs
      .filter((brief) => statuses.get(brief.unitId) !== 'stopped')
      .map((brief) => ({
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
    const briefFacts: WorkUnitFactsBrief[] = briefs.map((brief) => ({
      unitId: brief.unitId,
      venue: brief.venue,
      tier: brief.tier,
      acceptanceTitles: brief.acceptanceTitles,
      ownedPaths: brief.ownedPaths,
      dependsOn: brief.dependsOn,
    }));
    const mergedUnitIds: string[] = [];
    const mergedUnitIdSet = new Set<string>();
    const knownUnitIds = new Set(briefs.map((brief) => brief.unitId));
    for (const evidence of mergedEvidence) {
      knownUnitIds.add(evidence.unitId);
      if (!mergedUnitIdSet.has(evidence.unitId)) {
        mergedUnitIdSet.add(evidence.unitId);
        mergedUnitIds.push(evidence.unitId);
      }
    }
    const freeSlots = Math.min(
      WAVE_PLANNER_MAX_SLOTS,
      currentCapacity.hosts.reduce(
        (total, host) => total + (host.eligible ? host.maxLanes : 0),
        0,
      ),
    );
    return {
      units,
      freeSlots,
      scores: [],
      mergedEvidence,
      splits: [],
      briefs: briefFacts,
      knownUnitIds: [...knownUnitIds],
      mergedUnitIds,
      generatedCompanions: readGeneratedCompanions(
        this.options.generatedCompanions ?? [],
      ),
      limits: readLimits(this.options.limits ?? { maxOwnedFiles: 1 }),
      previousCapacity,
      currentCapacity,
      history: [...historyById.values()].sort((left, right) =>
        left.unitId.localeCompare(right.unitId),
      ),
    };
  }
}
