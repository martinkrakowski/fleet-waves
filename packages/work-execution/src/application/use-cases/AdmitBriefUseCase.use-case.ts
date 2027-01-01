/**
 * Runs the intent, tree, dependency and done checks of one brief, asks `decideBriefAdmission` for the one verdict and
 * stores one record per (digest, base). A stored verdict other than `unknown` is returned as it is, except that a
 * stored `ready` is checked against the merged orders again and gives way to `done-evidence`. The request is read once, through `snapshotPlainData`. A check that throws or cannot be read is `unknown`, never `ready`. It
 * starts no model and echoes no input text.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import { buildAdmissionRecord, decideBriefAdmission } from '../../domain/brief-admission.js';
import type { AdmissionVerdict, BriefAdmissionDecision, BriefAdmissionRecord } from '../../domain/brief-admission.js';
import { checkBriefDepends } from '../../domain/brief-depends-check.js';
import type { BriefDependsCheckAnswer } from '../../domain/brief-depends-check.js';
import { compareBriefIntent } from '../../domain/brief-intent.js';
import {
  changedModulesOf,
  namesRealCommandRun,
  realCommandWarnings,
  requiredTestTitlesOf,
  unlistedTestWarnings,
  unitIdOf,
} from '../../domain/brief-test-references.js';
import { checkMeasuredBriefRules } from '../../domain/brief-measured-rules.js';
import type { MeasuredBriefFinding, MeasuredBriefRule } from '../../domain/brief-measured-rules.js';
import { briefOwnedPaths, briefTreePaths, checkBriefTree } from '../../domain/brief-tree-check.js';
import type { BriefTreeEntry } from '../../domain/brief-tree-check.js';
import type {
  AdmitBriefPort,
  AdmitBriefReason,
  AdmitBriefRequest,
  AdmitBriefResult,
  ReportWorkOnBaseRequest,
  ReportWorkOnBaseResult,
} from '../ports/in/AdmitBriefPort.in-port.js';
import type { JudgeDoneEvidencePort } from '../ports/in/JudgeDoneEvidencePort.in-port.js';
import type { BriefAdmissionStorePort } from '../ports/out/BriefAdmissionStorePort.out-port.js';
import type { PinnedCommitReadPort } from '../ports/out/PinnedCommitReadPort.out-port.js';

export interface AdmitBriefDependencies {
  readonly isProxy: IsProxy;
  /** The sha256 hex of a string's UTF-8 bytes. */
  readonly digestText: (value: string) => string;
  readonly commitRead: PinnedCommitReadPort;
  readonly doneEvidence: JudgeDoneEvidencePort;
  readonly store: BriefAdmissionStorePort;
}

const MAX_BRIEF_LENGTH = 65_536;
const MAX_ID_LENGTH = 4096;
const MAX_LOOKUPS = 128;
/** The owned paths read for the real-command check when the tree check's entries cannot be reused. */
const MAX_COMMAND_PATHS = 64;
/**
 * The owned paths the measured rules read. The cap is the measured checker's own cap for the list of owned files,
 * so a brief that names more owned paths than that is measured on its first paths only: the paths past the cap keep
 * no fact and are never asked of the base.
 */
const MAX_MEASURED_PATHS = 64;
/** The dependency ids outside the batch asked of the base in one admission; ids past the cap stay reported. */
const MAX_MERGED_DEPENDENCIES = 8;
const REQUEST_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 8,
  maxArrayLength: 1024,
  maxNodes: 2048,
  maxStringLength: 4 * 1024 * 1024,
});
const REPORT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: 3,
  maxArrayLength: 1024,
  maxNodes: 2048,
  maxStringLength: 4 * 1024 * 1024,
});
const REQUIRED_KEYS = ['workOrderId', 'repositoryPath', 'baseCommit', 'dispatch', 'notes', 'batchIds'] as const;
const KEYS: ReadonlySet<string> = new Set<string>([...REQUIRED_KEYS, 'candidateNotes', 'platformGate']);
const TEST_FILE = /(?:(?:^|\/)__tests__\/|\.test\.(?:ts|tsx|js|mjs)$)/;
const ALL_WARN_MODES: Readonly<Record<MeasuredBriefRule, 'warn'>> = Object.freeze({
  'id-length': 'warn',
  'owned-cap': 'warn',
  'size-estimate': 'warn',
  'gate-tests': 'warn',
  'break-restore': 'warn',
  'notes-missing': 'warn',
  'depends-mismatch': 'warn',
  'depends-unresolved': 'warn',
  'wide-test-command': 'warn',
});
const REPORT_KEYS = ['repositoryPath', 'baseCommit', 'dispatch'] as const;
const BASE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A NUL separates the digest fields, and a lone surrogate encodes like any other. */
const AMBIGUOUS = /[\0\p{Cs}]/u;
const WORD = /[A-Za-z0-9-]+/g;
const DEPENDENCY_ID = /^[A-Z][A-Z-]*[0-9]/;

function unknown(reason: AdmitBriefReason): AdmitBriefResult {
  return Object.freeze({ outcome: 'unknown', verdict: 'unknown', reason });
}

const INVALID = unknown('invalid-input');
const TOO_LONG: AdmitBriefResult = Object.freeze({ outcome: 'blocked', verdict: 'format', reason: 'too-long' });
const REPORT_INVALID: ReportWorkOnBaseResult = Object.freeze({ outcome: 'unknown', reason: 'invalid-input' });
const REPORT_TOO_LONG: ReportWorkOnBaseResult = Object.freeze({ outcome: 'unknown', reason: 'too-long' });
const REPORT_UNREADABLE: ReportWorkOnBaseResult = Object.freeze({
  outcome: 'unknown',
  reason: 'work-on-base-check-unreadable',
});

function outcomeOf(verdict: AdmissionVerdict): AdmitBriefResult['outcome'] {
  if (verdict === 'ready' || verdict === 'unknown') {
    return verdict;
  }
  return 'blocked';
}

function stored(record: BriefAdmissionRecord): AdmitBriefResult {
  const { digest, base, verdict, reason } = record;
  return Object.freeze({ outcome: outcomeOf(verdict), verdict, reason, digest, base });
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && !AMBIGUOUS.test(value);
}

function isId(value: unknown): value is string {
  return isText(value) && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

/** A comma joins the batch ids in the digest, so no id may hold one. */
function isBatch(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((id) => isId(id) && !id.includes(','));
}

function hasExactKeys(record: object): boolean {
  return Object.keys(record).every((key) => KEYS.has(key)) && REQUIRED_KEYS.every((key) => Object.hasOwn(record, key));
}

function isRequest(value: unknown): value is AdmitBriefRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactKeys(value)) {
    return false;
  }
  const request = value as Readonly<Record<string, unknown>>;
  const { candidateNotes, platformGate } = request;
  const candidate = !Object.hasOwn(request, 'candidateNotes') || (isText(candidateNotes) && candidateNotes !== '');
  const platform = platformGate === undefined || typeof platformGate === 'boolean';
  return (
    candidate &&
    platform &&
    isId(request.workOrderId) &&
    isId(request.repositoryPath) &&
    typeof request.baseCommit === 'string' &&
    BASE.test(request.baseCommit) &&
    isText(request.dispatch) &&
    isText(request.notes) &&
    isBatch(request.batchIds)
  );
}

function hasExactReportKeys(record: object): boolean {
  return Object.keys(record).every((key) => (REPORT_KEYS as readonly string[]).includes(key))
    && REPORT_KEYS.every((key) => Object.hasOwn(record, key));
}

function isReportRequest(value: unknown): value is ReportWorkOnBaseRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !hasExactReportKeys(value)) {
    return false;
  }
  const request = value as Readonly<Record<string, unknown>>;
  return (
    isId(request.repositoryPath) &&
    typeof request.baseCommit === 'string' &&
    BASE.test(request.baseCommit) &&
    isText(request.dispatch)
  );
}

function canonicalText(request: AdmitBriefRequest): string {
  const { workOrderId, dispatch, notes, candidateNotes = '', batchIds } = request;
  return [workOrderId, dispatch, notes, candidateNotes, [...batchIds].sort().join(',')].join('\0');
}

function lineCountOf(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

function gateCommandsOf(notes: string): readonly string[] {
  return notes
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('GATE:'))
    .map((line) => line.slice('GATE:'.length).trim())
    .filter((command) => command.length > 0);
}

const DEPENDS_ID = /^[A-Z][A-Z-]*\d[A-Za-z0-9-]*$/;

function dependsIdsOf(text: string): readonly string[] {
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('DEPENDS:');
    if (at < 0) {
      continue;
    }
    for (const match of line.slice(at + 'DEPENDS:'.length).matchAll(/[A-Za-z0-9-]+/g)) {
      const word = match[0];
      if (word.toLowerCase() !== 'none' && DEPENDS_ID.test(word)) {
        ids.add(word);
      }
    }
  }
  return [...ids];
}

function commandInVerificationLine(raw: string): readonly string[] {
  let line = raw.trim();
  if (line === '') {
    return [];
  }
  line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '');
  if (line === '') {
    return [];
  }
  if (/^`[^`]*`$/.test(line)) {
    const command = line.slice(1, -1).trim();
    return command === '' ? [] : [command];
  }
  const spans = [...line.matchAll(/`([^`]+)`/g)].map((match) => (match[1] ?? '').trim()).filter((text) => text !== '');
  if (spans.length > 0) {
    return spans;
  }
  if (/^[A-Za-z0-9_./-]+(?:\s|$)/.test(line) && !/[.!?]$/.test(line)) {
    return [line];
  }
  return [];
}

interface FenceMarker {
  readonly char: string;
  readonly length: number;
  readonly info: string;
}

interface OpenFence {
  readonly char: string;
  readonly length: number;
}

function fenceMarkerOf(raw: string): FenceMarker | null {
  let index = 0;
  while (index < 3 && raw.charAt(index) === ' ') {
    index += 1;
  }
  const char = raw.charAt(index);
  if (char !== '`' && char !== '~') {
    return null;
  }
  let end = index;
  while (raw.charAt(end) === char) {
    end += 1;
  }
  const length = end - index;
  return length < 3 ? null : { char, length, info: raw.slice(end) };
}

function closesFence(marker: FenceMarker | null, open: OpenFence): boolean {
  return (
    marker !== null &&
    marker.char.startsWith(open.char) &&
    marker.length >= open.length &&
    marker.info.trim() === ''
  );
}

function headingLevelOf(raw: string): number | null {
  const heading = /^(#{1,6})(?:\s|$)/.exec(raw);
  return heading === null ? null : (heading[1]?.length ?? 0);
}

function scanUnfencedLine(
  raw: string,
  sectionLevel: number,
): { readonly sectionLevel: number; readonly commands: readonly string[] } {
  const level = headingLevelOf(raw);
  if (level === null) {
    return { sectionLevel, commands: sectionLevel > 0 ? commandInVerificationLine(raw) : [] };
  }
  const title = raw.slice(level).trim().replace(/:$/, '').toLowerCase();
  if (title === 'verification') {
    return { sectionLevel: level, commands: [] };
  }
  const next = sectionLevel > 0 && level <= sectionLevel ? 0 : sectionLevel;
  return { sectionLevel: next, commands: [] };
}

function scanFencedLine(raw: string, sectionLevel: number): readonly string[] {
  const command = sectionLevel > 0 ? raw.trim() : '';
  return command === '' ? [] : [command];
}

function laneCommandsOf(dispatch: string): readonly string[] {
  const commands: string[] = [];
  let sectionLevel = 0;
  let fence: OpenFence | null = null;
  for (const raw of dispatch.split('\n')) {
    const marker = fenceMarkerOf(raw);
    if (fence !== null) {
      if (closesFence(marker, fence)) {
        fence = null;
      } else {
        commands.push(...scanFencedLine(raw, sectionLevel));
      }
      continue;
    }
    if (marker !== null) {
      fence = { char: marker.char, length: marker.length };
      continue;
    }
    const scanned = scanUnfencedLine(raw, sectionLevel);
    sectionLevel = scanned.sectionLevel;
    commands.push(...scanned.commands);
  }
  return commands;
}

function hasBreakAndRestoreStep(dispatch: string): boolean {
  return dispatch
    .split('\n')
    .some((line) => /\bbreak\b.{0,120}\brestore\b/i.test(line));
}

function hasSplitWaiver(dispatch: string): boolean {
  return dispatch.split('\n').some((line) => line.trim().startsWith('SPLIT-WAIVER:'));
}

/** The most code points a quoted subject keeps; the last one of a longer, cut subject is an ellipsis. */
const WARNING_SUBJECT_LENGTH = 160;

/** One clean line: control, format and separator characters become blanks, runs of blanks become one, ends trimmed. */
function cleanSubjectOf(subject: string): string {
  const line = subject.replace(/[\p{C}\p{Z}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const points = [...line];
  return points.length > WARNING_SUBJECT_LENGTH ? `${points.slice(0, WARNING_SUBJECT_LENGTH - 1).join('')}…` : line;
}

function warningOf(finding: MeasuredBriefFinding): string {
  return finding.subject === null
    ? `measured-rule: ${finding.rule}`
    : `measured-rule: ${finding.rule}: ${cleanSubjectOf(finding.subject)}`;
}

/** Every id-shaped word of a line that names the field: a superset of the ids the dependency check can ask about. */
function dependencyIds(request: AdmitBriefRequest): readonly string[] {
  const batch = new Set(request.batchIds);
  const lines = [request.notes, request.dispatch].flatMap((text) => text.split('\n'));
  const words = lines.filter((line) => line.includes('DEPENDS:')).flatMap((line) => line.match(WORD) ?? []);
  return [...new Set(words)].filter((word) => DEPENDENCY_ID.test(word) && !batch.has(word));
}

/** Whether a brief names neither a test title nor a unit id, so that the base is never asked about it. */
function namesNothingToCheck(dispatch: string): boolean {
  return requiredTestTitlesOf(dispatch)?.length === 0 && unitIdOf(dispatch) === null;
}

/** Set by the tree check when the pinned commit answered for no path; also keeps the entries it read. */
interface CommitSeen {
  commitUnreadable: boolean;
  /** Whether the tree check read its entries; false when a stored record answered before it ran. */
  treeChecked: boolean;
  treeEntries: readonly BriefTreeEntry[];
  /** The answer of `mergedFinding` once the admission asked for it; undefined when it was not asked. */
  merged?: readonly string[] | null;
}

async function settle(check: () => Promise<AdmissionVerdict> | AdmissionVerdict): Promise<AdmissionVerdict> {
  try {
    return await check();
  } catch {
    return 'unknown';
  }
}

export class AdmitBriefUseCase implements AdmitBriefPort {
  constructor(private readonly deps: AdmitBriefDependencies) {}

  async execute(input: AdmitBriefRequest): Promise<AdmitBriefResult> {
    const snapshot = snapshotPlainData(input, this.deps.isProxy, REQUEST_LIMITS);
    if (!snapshot.ok || !isRequest(snapshot.value)) {
      return INVALID;
    }
    const request = snapshot.value;
    const { dispatch, notes, candidateNotes = '' } = request;
    if ([dispatch, notes, candidateNotes].some((text) => text.length > MAX_BRIEF_LENGTH)) {
      return TOO_LONG;
    }
    try {
      const seen: CommitSeen = { commitUnreadable: false, treeChecked: false, treeEntries: [] };
      const result = await this.admit(request, seen);
      const warnings = await this.testWarnings(request, seen);
      const baseWarnings = seen.commitUnreadable ? [] : await this.workOnBaseWarnings(request, seen.merged);
      const measuredWarnings = await this.measuredWarnings(request, seen);
      const all = [...warnings, ...baseWarnings, ...measuredWarnings];
      return all.length === 0 ? result : Object.freeze({ ...result, warnings: Object.freeze([...all]) });
    } catch {
      return unknown('store-unreadable');
    }
  }

  async reportWorkOnBase(input: ReportWorkOnBaseRequest): Promise<ReportWorkOnBaseResult> {
    const snapshot = snapshotPlainData(input, this.deps.isProxy, REPORT_LIMITS);
    if (!snapshot.ok || !isReportRequest(snapshot.value)) {
      return REPORT_INVALID;
    }
    const request = snapshot.value;
    if (request.dispatch.length > MAX_BRIEF_LENGTH) {
      return REPORT_TOO_LONG;
    }
    const findings = await this.workOnBaseFindings(request);
    if (findings === null || namesNothingToCheck(request.dispatch)) {
      return REPORT_UNREADABLE;
    }
    const frozenFindings = Object.freeze([...findings]);
    const testWarnings = await this.reportTestWarnings(request);
    return testWarnings.length === 0
      ? Object.freeze({ outcome: 'reported', findings: frozenFindings })
      : Object.freeze({ outcome: 'reported', findings: frozenFindings, testWarnings: Object.freeze([...testWarnings]) });
  }

  /** Never throws; an unreadable search is advisory and never changes the reported outcome or findings. */
  private async reportTestWarnings(request: ReportWorkOnBaseRequest): Promise<readonly string[]> {
    try {
      const owned = briefOwnedPaths(request.dispatch, '');
      return await this.referenceWarnings(request, owned, ['test-reference-check-unreadable']);
    } catch {
      return ['test-reference-check-unreadable'];
    }
  }

  /** Never throws, reads no store; null when a check that was asked for could not be read. */
  private async workOnBaseFindings(
    request: ReportWorkOnBaseRequest,
    merged?: readonly string[] | null,
  ): Promise<readonly string[] | null> {
    const { repositoryPath, baseCommit, dispatch } = request;
    try {
      const titles = requiredTestTitlesOf(dispatch);
      if (titles === null) {
        return null;
      }
      const findings: string[] = [];
      if (titles.length > 0) {
        const found = await this.titleFindings(repositoryPath, baseCommit, titles);
        if (found === null) {
          return null;
        }
        findings.push(...found);
      }
      const id = unitIdOf(dispatch);
      if (id !== null) {
        const answer = merged === undefined ? await this.mergedFinding(repositoryPath, baseCommit, id) : merged;
        if (answer === null) {
          return null;
        }
        findings.push(...answer);
      }
      return findings;
    } catch {
      return null;
    }
  }

  private async titleFindings(
    repositoryPath: string,
    baseCommit: string,
    titles: readonly string[],
  ): Promise<readonly string[] | null> {
    const answer = await this.deps.commitRead.findTestTitles?.({ repositoryPath, commit: baseCommit, titles });
    if (typeof answer !== 'object' || answer === null || answer.status !== 'read' || !Array.isArray(answer.titles)) {
      return null;
    }
    const all = titles.every((title) => answer.titles.includes(title));
    return all ? [`work-on-base: all ${titles.length} required test titles exist`] : [];
  }

  private async mergedFinding(
    repositoryPath: string,
    baseCommit: string,
    id: string,
  ): Promise<readonly string[] | null> {
    const answer = await this.deps.commitRead.mergedUnitOrder?.({ repositoryPath, commit: baseCommit, id });
    if (typeof answer !== 'object' || answer === null || answer.status !== 'read') {
      return null;
    }
    if (answer.order === null) {
      return [];
    }
    if (typeof answer.order !== 'string' || answer.order === '') {
      return null;
    }
    return [`work-on-base: merged as ${answer.order}`];
  }

  private async workOnBaseWarnings(
    request: AdmitBriefRequest,
    merged?: readonly string[] | null,
  ): Promise<readonly string[]> {
    const findings = await this.workOnBaseFindings(request, merged);
    return findings === null ? ['work-on-base-check-unreadable'] : findings;
  }

  /**
   * Advice about existing tests and about a run of the own program. Never throws, never changes the verdict. Without
   * titles, or for titles that name a run of the real command, no owned file is read for that advice.
   */
  private async testWarnings(request: AdmitBriefRequest, seen: CommitSeen): Promise<readonly string[]> {
    const { dispatch, notes } = request;
    try {
      const owned = briefOwnedPaths(dispatch, notes);
      const titles = requiredTestTitlesOf(dispatch);
      const reference = seen.commitUnreadable ? [] : await this.referenceWarnings(request, owned, []);
      if (titles === null || titles.length === 0 || titles.some(namesRealCommandRun)) {
        return reference;
      }
      const entries = await this.commandEntries(request, owned, seen);
      return [...reference, ...realCommandWarnings(entries, titles)];
    } catch {
      return ['test-reference-check-unreadable'];
    }
  }

  /** Measured brief rules are advice only: they never refuse and never alter the verdict, reason or outcome. */
  private async measuredWarnings(request: AdmitBriefRequest, seen: CommitSeen): Promise<readonly string[]> {
    try {
      const facts = await this.measuredFacts(request, seen);
      const checked = checkMeasuredBriefRules(facts, this.deps.isProxy);
      if (!checked.ok) {
        return ['measured-rules-check-unreadable'];
      }
      // Two findings that read the same after the subject is cleaned are one warning.
      return [...new Set(checked.findings.map(warningOf))];
    } catch {
      return ['measured-rules-check-unreadable'];
    }
  }

  private async measuredBaseFacts(
    request: AdmitBriefRequest,
    path: string,
    seen: CommitSeen,
  ): Promise<{ readonly isNew: boolean; readonly lineCountAtBase: number | null }> {
    if (seen.commitUnreadable) {
      return { isNew: false, lineCountAtBase: null };
    }
    const entry = seen.treeChecked ? seen.treeEntries.find((candidate) => candidate.path === path) : undefined;
    if (entry !== undefined) {
      if (entry.kind === 'absent') {
        return { isNew: true, lineCountAtBase: null };
      }
      if (entry.kind === 'blob') {
        return { isNew: false, lineCountAtBase: lineCountOf(entry.text) };
      }
      return { isNew: false, lineCountAtBase: null };
    }
    try {
      const read = await this.deps.commitRead.readText({
        repositoryPath: request.repositoryPath,
        commit: request.baseCommit,
        path,
      });
      if (read.status === 'read') {
        return { isNew: false, lineCountAtBase: lineCountOf(read.text) };
      }
      return { isNew: read.status === 'absent', lineCountAtBase: null };
    } catch {
      return { isNew: false, lineCountAtBase: null };
    }
  }

  /**
   * The ids the dependency check may treat as resolved: the dependency ids of the brief and the notes that are in
   * the batch or that a merged order on the base carries. The rest of the batch is left out, because the checker
   * takes a bounded list. When the commit cannot be read nothing is asked and only the batch answers. An id past
   * the cap, and one whose answer is not a read order, stays reported.
   */
  private async resolvedUnitIds(request: AdmitBriefRequest, seen: CommitSeen): Promise<readonly string[]> {
    const depends = [...new Set([...dependsIdsOf(request.dispatch), ...dependsIdsOf(request.notes)])];
    const inBatch = depends.filter((id) => request.batchIds.includes(id));
    if (seen.commitUnreadable) {
      return inBatch;
    }
    const candidates = depends.filter((id) => !request.batchIds.includes(id));
    const merged: string[] = [];
    for (const id of candidates.slice(0, MAX_MERGED_DEPENDENCIES)) {
      if (await this.mergedOnBase(request, id)) {
        merged.push(id);
      }
    }
    return [...inBatch, ...merged];
  }

  /** One question per id: a throw, a missing reader, an unreadable answer or an empty order is not merged. */
  private async mergedOnBase(request: AdmitBriefRequest, id: string): Promise<boolean> {
    try {
      const answer = await this.deps.commitRead.mergedUnitOrder?.({
        repositoryPath: request.repositoryPath,
        commit: request.baseCommit,
        id,
      });
      return answer?.status === 'read' && typeof answer.order === 'string' && answer.order !== '';
    } catch {
      return false;
    }
  }

  private async measuredFacts(request: AdmitBriefRequest, seen: CommitSeen): Promise<Readonly<Record<string, unknown>>> {
    const { dispatch, notes } = request;
    const owned: { path: string; isNew: boolean; lineCountAtBase: number | null }[] = [];
    // The base is read for a bounded number of paths: a brief may name more owned paths than the tree check reads,
    // and then the tree check's entries cannot be reused, so every path past the cap would be a commit read of its
    // own. The paths past the cap keep no fact, and the checker would refuse them anyway.
    for (const path of briefOwnedPaths(dispatch, notes).slice(0, MAX_MEASURED_PATHS)) {
      const base = await this.measuredBaseFacts(request, path, seen);
      owned.push({ path, ...base });
    }
    const addedTests = seen.commitUnreadable
      ? []
      : owned.filter((file) => file.isNew && TEST_FILE.test(file.path)).map((file) => file.path);
    return {
      unitId: unitIdOf(dispatch) ?? request.workOrderId,
      owned,
      addedTests,
      gateCommands: gateCommandsOf(notes),
      laneCommands: laneCommandsOf(dispatch),
      hasBreakAndRestoreStep: hasBreakAndRestoreStep(dispatch),
      platformGate: request.platformGate === true,
      briefDepends: dependsIdsOf(dispatch),
      resolvedUnitIds: await this.resolvedUnitIds(request, seen),
      notesDepends: notes.trim() === '' ? null : dependsIdsOf(notes),
      splitWaiver: hasSplitWaiver(dispatch),
      modes: ALL_WARN_MODES,
    };
  }

  /**
   * Existing tests of the owned modules that the brief does not own. A port without the reader answers in the
   * caller's own way: the admission stays silent, the report says that the check could not be read.
   */
  private async referenceWarnings(
    request: Pick<ReportWorkOnBaseRequest, 'repositoryPath' | 'baseCommit'>,
    owned: readonly string[],
    absent: readonly string[],
  ): Promise<readonly string[]> {
    const modules = changedModulesOf(owned);
    if (modules.length === 0) {
      return [];
    }
    if (this.deps.commitRead.findReferencingTests === undefined) {
      return absent;
    }
    const found = await this.deps.commitRead.findReferencingTests({
      repositoryPath: request.repositoryPath,
      commit: request.baseCommit,
      modules,
    });
    return found.status === 'read' ? unlistedTestWarnings(found.paths, owned, modules) : ['test-reference-check-unreadable'];
  }

  /** The entries of the owned paths for the real-command check: the tree check's when it ran, else read anew. */
  private async commandEntries(
    request: AdmitBriefRequest,
    owned: readonly string[],
    seen: CommitSeen,
  ): Promise<readonly BriefTreeEntry[]> {
    if (seen.treeChecked) {
      const ownedPaths = new Set(owned);
      return seen.treeEntries.filter((entry) => ownedPaths.has(entry.path));
    }
    const entries: BriefTreeEntry[] = [];
    for (const path of owned.slice(0, MAX_COMMAND_PATHS)) {
      entries.push(await this.commandEntry(request, path));
    }
    return entries;
  }

  /** One read for the real-command check; a reader that throws counts as `unreadable` and never changes the result. */
  private async commandEntry(request: AdmitBriefRequest, path: string): Promise<BriefTreeEntry> {
    try {
      return await this.readEntry(request, path);
    } catch {
      return { path, kind: 'unreadable', text: '' };
    }
  }

  /** Only the digest and the store can throw out of here; each check settles itself. */
  private async admit(request: AdmitBriefRequest, seen: CommitSeen): Promise<AdmitBriefResult> {
    const digest = this.deps.digestText(canonicalText(request));
    const found = await this.deps.store.find(digest, request.baseCommit);
    if (found.status === 'unreadable') {
      return unknown('store-unreadable');
    }
    if (found.status === 'found' && found.record.verdict !== 'unknown') {
      if (found.record.verdict !== 'ready') {
        return stored(found.record);
      }
      return this.recheckReady(request, found.record, seen);
    }
    const decision = await this.decide(request, seen);
    const built = buildAdmissionRecord({ digest, base: request.baseCommit, ...decision }, this.deps.isProxy);
    if (!built.ok) {
      return INVALID;
    }
    if (found.status === 'found' && decision.verdict === 'unknown') {
      return stored(built.record);
    }
    return this.keep(built.record);
  }

  /** A stored `ready` record stands unless a merged order carries its unit id; an unread answer is stored as `unknown`. */
  private async recheckReady(
    request: AdmitBriefRequest,
    record: BriefAdmissionRecord,
    seen: CommitSeen,
  ): Promise<AdmitBriefResult> {
    const { digest, base } = record;
    const verdict = await this.mergedVerdict(request, seen);
    if (verdict === 'ready') {
      return stored(record);
    }
    if (verdict === 'unknown') {
      const built = buildAdmissionRecord({ digest, base, verdict: 'unknown', reason: 'check-unknown' }, this.deps.isProxy);
      return built.ok ? this.keep(built.record) : INVALID;
    }
    const built = buildAdmissionRecord({ digest, base, verdict, reason: 'check-done' }, this.deps.isProxy);
    return built.ok ? this.keep(built.record) : INVALID;
  }

  private async keep(record: BriefAdmissionRecord): Promise<AdmitBriefResult> {
    const saved = await this.deps.store.save(record);
    if (saved.status === 'stored') {
      return stored(saved.record);
    }
    return unknown(saved.status === 'full' ? 'store-full' : `store-${saved.status}`);
  }

  private async decide(request: AdmitBriefRequest, seen: CommitSeen): Promise<BriefAdmissionDecision> {
    const { notes, candidateNotes } = request;
    const intent = await settle(() => compareBriefIntent(notes, candidateNotes ?? notes, this.deps.isProxy).verdict);
    const tree = await settle(() => this.checkTree(request, seen));
    const depends = await settle(() => this.checkDepends(request));
    const done = await settle(() => this.doneVerdict(request, seen));
    const checks = [
      { name: 'intent', verdict: intent },
      { name: 'symbols', verdict: tree },
      { name: 'citations', verdict: tree },
      { name: 'depends', verdict: depends },
      { name: 'done', verdict: done },
    ];
    return decideBriefAdmission({ checks }, this.deps.isProxy);
  }

  /** The done check settles from the merged order only when the done evidence is ready and the base was read. */
  private async doneVerdict(request: AdmitBriefRequest, seen: CommitSeen): Promise<AdmissionVerdict> {
    const answer = await this.deps.doneEvidence.execute({ workOrderId: request.workOrderId });
    return answer.verdict !== 'ready' || seen.commitUnreadable ? answer.verdict : this.mergedVerdict(request, seen);
  }

  /** `done-evidence` when a merged order carries the unit id, `unknown` when that cannot be read, else `ready`. */
  private async mergedVerdict(
    request: AdmitBriefRequest,
    seen: CommitSeen,
  ): Promise<'ready' | 'done-evidence' | 'unknown'> {
    const id = unitIdOf(request.dispatch);
    if (id === null) {
      return 'ready';
    }
    let merged: readonly string[] | null;
    try {
      merged = await this.mergedFinding(request.repositoryPath, request.baseCommit, id);
    } catch {
      merged = null;
    }
    seen.merged = merged;
    if (merged === null) {
      return 'unknown';
    }
    return merged.length > 0 ? 'done-evidence' : 'ready';
  }

  private async checkTree(request: AdmitBriefRequest, seen: CommitSeen): Promise<AdmissionVerdict> {
    const { dispatch, notes } = request;
    const needed = briefTreePaths(dispatch, notes);
    if (!needed.ok) {
      return needed.verdict;
    }
    const entries: BriefTreeEntry[] = [];
    for (const path of needed.paths) {
      entries.push(await this.readEntry(request, path));
    }
    // One unreadable path is that path's fault; every path unreadable is the repository's or the commit's.
    seen.commitUnreadable = entries.length > 0 && entries.every((entry) => entry.kind === 'unreadable');
    seen.treeEntries = entries;
    seen.treeChecked = true;
    return checkBriefTree({ dispatch, notes, entries }, this.deps.isProxy).verdict;
  }

  /** The text read answers for a file; a directory is unreadable as text, so its kind is asked for. */
  private async readEntry(request: AdmitBriefRequest, path: string): Promise<BriefTreeEntry> {
    const at = { repositoryPath: request.repositoryPath, commit: request.baseCommit, path };
    const read = await this.deps.commitRead.readText(at);
    if (read.status === 'read') {
      return { path, kind: 'blob', text: read.text };
    }
    if (read.status !== 'unreadable') {
      return { path, kind: read.status, text: '' };
    }
    const kind = await this.deps.commitRead.readKind(at);
    return { path, kind: kind === 'tree' ? 'tree' : 'unreadable', text: '' };
  }

  /** History is searched only when the texts and the batch alone leave an id unanswered. */
  private async checkDepends(request: AdmitBriefRequest): Promise<AdmissionVerdict> {
    const { notes, dispatch, batchIds, repositoryPath, baseCommit } = request;
    const input = { notes, dispatch, batch: batchIds };
    const unasked = checkBriefDepends({ ...input, lookup: {} }, this.deps.isProxy);
    const ids = dependencyIds(request);
    if (unasked.reason !== 'depends-unreadable' || ids.length > MAX_LOOKUPS) {
      return unasked.verdict;
    }
    const lookup: Record<string, BriefDependsCheckAnswer> = {};
    for (const token of ids) {
      lookup[token] = await this.deps.commitRead.commitMentionsToken({ repositoryPath, commit: baseCommit, token });
    }
    return checkBriefDepends({ ...input, lookup }, this.deps.isProxy).verdict;
  }
}
