// Implemented use case — acceptance & forge station (cross-context step).
/**
 * RequestAttemptAcceptanceUseCase implements RequestAttemptAcceptancePort.
 *
 * It requests verification and independent review of one exact candidate
 * head: the attempt must have ended and been collected, the candidate head
 * must match the collected artifacts exactly, and the reviewer's model
 * family must differ from the implementer's (a provider prefix or a tier/
 * suffix change alone is never independence).
 * The implementer is the attempt's own recorded seat — the runner model
 * dispatch wrote, or failing that the frozen brief manifest's model
 * assignment read through the artifact port. There is no default seat and no
 * worktree-file fallback: an attempt whose seat is unknown is refused, never
 * compared against an assumed model, and a model is never read from a file
 * inside the worker's worktree.
 * The evidence context's exact-head assessment is consumed through
 * AcceptanceAssessmentPort; a receipt for any other head is never propagated
 * as an acceptance of the requested one.
 * When the gate is wired, the frozen acceptance spec is evaluated predicate
 * by predicate before the evidence assessment, each result is journaled,
 * and the first predicate that does not pass rejects; model reports are
 * never an input. The gate also stands alone behind EvaluateAttemptGatePort,
 * with a typed verdict (passed, failed, unknown), and runs once per head
 * either way: a second evaluation reads the stored outcome.
 *
 * `resolveImplementerSeat` is the single binding of an attempt to the seat
 * that implemented it. Composition roots read it through the same function so
 * no boundary (CLI, API) can state an implementer model of its own.
 */

import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import { resolveShellTestRunner } from './shell-test-runner-opt-in.js';
import type {
  RequestAttemptAcceptancePort,
  RequestAttemptAcceptanceRequest,
  RequestAttemptAcceptanceResult,
} from '../ports/in/RequestAttemptAcceptancePort.in-port.js';
import type {
  EvaluateAttemptGatePort,
  EvaluateAttemptGateRequest,
  EvaluateAttemptGateResult,
} from '../ports/in/EvaluateAttemptGatePort.in-port.js';
import type {
  AcceptanceAssessmentPort,
  AcceptanceAssessmentResult,
} from '../ports/out/AcceptanceAssessmentPort.out-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { isPlatformRepository } from '../../domain/ci-gate-parity.js';
import { gateJobKey, laneFolderFormOf } from '../../domain/execution-records.js';
import type { AttemptRecord, WorkOrderRecord, ActionJournalEntryRecord } from '../../domain/execution-records.js';
import { CI_SUITE_WAIT_LIMIT_MINUTES } from '../../domain/lane-run-records.js';
import { WorkOrder } from '../../domain/entities/WorkOrder.js';
import {
  isCheckCoverage,
  isSameModelFamily,
  screenFailingFile,
  underlyingModelFamily,
} from '@fleet/evidence-and-acceptance';
import type { EvidenceArchivePort } from '@fleet/evidence-and-acceptance';
import type { AllowedSeatPort } from '../ports/out/AllowedSeatPort.out-port.js';
import { AcceptanceSpec, gateCommandPredicateName } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import type { GateCommand } from '../../domain/value-objects/AcceptanceSpec.vo.js';
import { SINGLE_GATE_PHASE_PLAN, gatePhaseIndexes, planGatePhases } from '../../domain/gate-phases.js';
import type { GatePhaseRequest } from '../../domain/gate-phases.js';
import { simpleDeterministicHexDigest } from './PrepareBriefPackageUseCase.use-case.js';
import { readFrozenManifestAtHostVerified } from './advance-lane-run/frozen-manifest.js';
import type { CiSuiteResultsPort } from '../ports/out/CiSuiteResultsPort.out-port.js';
import type {
  EvaluateGatePredicatesResult,
  GatePredicateCause,
  GatePredicateKind,
  GatePredicatePort,
  GateJobRecord,
  GatePredicateResult,
  GatePredicateVerdict,
} from '../ports/out/GatePredicatePort.out-port.js';
import {
  DuplicateJournalEntryError,
  GATE_JOB_RECORD_APPEND_BUDGET_MS,
  type ExecutionJournalPort,
} from '../ports/out/ExecutionJournalPort.out-port.js';
import { gateProgressEntryFor } from './gate-progress.js';
import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { readBoundedDenseArray } from '../../domain/plain-record-reads.js';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The most owned or expected entries the gate reads from a frozen manifest. */
const GATE_PATH_LIST_CAP = 4096;
/** Entries an owned or expected list may never carry: prototype-polluting names. */
const GATE_PATH_LIST_FORBIDDEN_ENTRIES: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/**
 * A present owned or expected list of a frozen manifest: a bounded dense array
 * of non-empty strings (non-empty itself when `requireNonEmpty`), or null.
 */
function readManifestPathList(value: unknown, requireNonEmpty: boolean): readonly string[] | null {
  const dense = readBoundedDenseArray(value, GATE_PATH_LIST_CAP);
  if (dense === null || (requireNonEmpty && dense.length === 0)) {
    return null;
  }
  const usable = dense.array.every(
    (entry) => isNonEmptyString(entry) && !GATE_PATH_LIST_FORBIDDEN_ENTRIES.includes(entry),
  );
  return usable ? (dense.array as string[]) : null;
}

/**
 * Ports that can read the frozen brief manifest; the artifact port reads the
 * product's frozen brief package, and is not assumed present.
 */
export interface ImplementerSeatPorts {
  readonly artifactPort?: Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'>;
  readonly computeDigest?: (content: string) => string;
}

/** The seat an attempt was implemented on, and the record that established it. */
export type ImplementerSeatResolution =
  | {
      readonly outcome: 'resolved';
      readonly model: string;
      readonly source: 'attempt-runner' | 'frozen-manifest';
    }
  | { readonly outcome: 'unknown'; readonly reason: string };

const GATE_PREDICATE_VERDICT_TO_STATUS: Record<
  GatePredicateVerdict,
  ActionJournalEntryRecord['status']
> = {
  pass: 'completed',
  fail: 'refused',
  unknown: 'ambiguous',
  skipped: 'refused',
  'not-applicable': 'completed',
};

const GATE_RESULTS_MISMATCH_REASON =
  'Gate predicate results do not match the frozen acceptance spec';

/** Maximum gate retry run number (KF-30c); run 0 is the initial run. */
const GATE_RUN_MAX = 9;

/**
 * The slow phase of a two-phase gate journals its runs 10..19 (run `n` of the phase is journal run
 * `GATE_SLOW_RUN_BASE + n`), so it never collides with, or seals, the fast phase's runs 0..9 at the same head.
 */
const GATE_SLOW_RUN_BASE = 10;

/**
 * The journal id prefix for one gate run of a head. Run 0 is exactly the
 * original `${attemptId}:accept:${headSha}:`; run `n >= 1` adds `/g${n}`
 * so retried runs never collide with or seal the earlier run.
 */
function gateRunPrefix(attemptId: string, candidateHeadSha: string, gateRun: number): string {
  return gateRun === 0
    ? `${attemptId}:accept:${candidateHeadSha}:`
    : `${attemptId}:accept:${candidateHeadSha}/g${gateRun}:`;
}

/**
 * Validate a request `gateRun`: absent means 'the highest stored run at the
 * head' (`'latest'`); a present value must be an integer 1–9. Any other value
 * is out of range and returns `null`. Explicit run 0 is out of range: the
 * initial run is only ever selected by omission.
 */
function normalizeGateRun(value: number | undefined): number | 'latest' | null {
  if (value === undefined) {
    return 'latest';
  }
  if (Number.isInteger(value) && value >= 1 && value <= GATE_RUN_MAX) {
    return value;
  }
  return null;
}

/**
 * The highest STORED gate run 0..9 at one head: the first run (scanning from
 * GATE_RUN_MAX down) whose journal has any stored outcome. When no run is
 * stored, run 0 executes as today.
 */
function highestStoredGateRun(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  candidateHeadSha: string,
  expected: readonly ExpectedGatePredicate[],
  runBase = 0,
): number {
  for (let run = GATE_RUN_MAX; run >= 0; run -= 1) {
    if (readStoredGateOutcome(entries, attemptId, candidateHeadSha, expected, run + runBase).kind !== 'none') {
      return run;
    }
  }
  return 0;
}

/** The gate's typed outcome, shared by acceptance and the standalone gate port. */
type GateVerdict = EvaluateAttemptGateResult;

function gatePassed(results: readonly GatePredicateResult[]): GateVerdict {
  return { verdict: 'passed', results };
}

/**
 * The detached gate jobs a run journalled (`<prefix>job:<ref>`), parsed from
 * untrusted stored detail; a malformed entry carries no job to poll.
 */
function readJournalledGateJobs(
  entries: readonly ActionJournalEntryRecord[],
  prefix: string,
): readonly GateJobRecord[] {
  const jobs: GateJobRecord[] = [];
  for (const entry of entries) {
    if (typeof entry.id !== 'string' || !entry.id.startsWith(prefix + 'job:')) {
      continue;
    }
    const record = decodeGateJobRecord(entry.detail);
    if (record !== null) {
      jobs.push(record);
    }
  }
  return jobs;
}

/**
 * A gate job record is journalled as five percent-encoded fields joined by
 * spaces (a plain field list, so no JSON is parsed in this layer). Decoding
 * is total: anything that is not exactly five well-formed fields is null.
 */
function encodeGateJobRecord(job: GateJobRecord): string | null {
  // encodeURIComponent throws a URIError on a lone surrogate; refuse up front.
  const fields = [job.jobRef, job.host, job.startedAtIso, job.deadlineIso, job.key];
  if (!fields.every((field) => typeof field === 'string' && !LONE_SURROGATE.test(field))) {
    return null;
  }
  return fields.map(encodeURIComponent).join(' ');
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function decodeGateJobRecord(detail: unknown): GateJobRecord | null {
  if (typeof detail !== 'string' || detail.length > 4096) {
    return null;
  }
  const fields = detail.split(' ');
  if (fields.length !== 5) {
    return null;
  }
  try {
    const [jobRef, host, startedAtIso, deadlineIso, key] = fields.map(decodeURIComponent) as [string, string, string, string, string];
    return { jobRef, host, startedAtIso, deadlineIso, key };
  } catch {
    return null;
  }
}

function gateUnknown(reason: string): GateVerdict {
  return { verdict: 'unknown', reason };
}

function gateFailed(reason: string, results: readonly GatePredicateResult[]): GateVerdict {
  return { verdict: 'failed', reason, results };
}

interface ExpectedGatePredicate {
  readonly name: string;
  readonly kind: GatePredicateKind;
}

function expectedGatePredicates(commands: readonly GateCommand[]): readonly ExpectedGatePredicate[] {
  return [
    { name: 'commit', kind: 'commit' },
    { name: 'diff-check', kind: 'diff-check' },
    ...commands.map((command, index) => ({
      name: gateCommandPredicateName(command.argv, index),
      kind: 'command' as const,
    })),
  ];
}

function resultsMatchExpectedPredicates(
  results: readonly GatePredicateResult[],
  expected: readonly ExpectedGatePredicate[],
): boolean {
  // A non-array (null, a string, a record) is a mismatch, never a throw and never a pass.
  if (!Array.isArray(results) || results.length !== expected.length) {
    return false;
  }
  return expected.every(
    (predicate, index) =>
      results[index]?.name === predicate.name && results[index]?.kind === predicate.kind,
  );
}

/**
 * The typed verdict for one evaluated head: a mismatch is `unknown`, and
 * otherwise the first non-`pass`, non-`skipped` result IN DECLARED ORDER decides (KS3: the
 * commands may have run concurrently, so a later predicate's real outcome
 * never overrides an earlier non-pass): a `fail` there is `failed`, an
 * `unknown` or `skipped` there is `unknown` (a skipped predicate before any
 * failure means the gate did not finish), and all pass is `passed`. A command
 * that does not apply to the change (`not-applicable`) decides nothing. When
 * that first non-pass is a gate-slot congestion (KF-30c), the `unknown`
 * verdict carries `congested: true`. A changed `.git` folder decides before all.
 */
function gateVerdictForResults(
  results: readonly GatePredicateResult[],
  expected: readonly ExpectedGatePredicate[],
): GateVerdict {
  if (!resultsMatchExpectedPredicates(results, expected)) {
    return gateUnknown(GATE_RESULTS_MISMATCH_REASON);
  }
  const reasonFor = (result: GatePredicateResult): string => {
    const exitText = result.exitCode === null ? '' : ' with exit code ' + String(result.exitCode);
    return (
      'Gate predicate ' + result.name + ' ' + result.verdict + exitText + ': ' + result.detail
    );
  };
  const changed = results.find((result) => result.verdict === 'unknown' && result.cause === 'git-folder-changed');
  if (changed !== undefined) {
    return { verdict: 'unknown', reason: reasonFor(changed), gitFolderChanged: changed.detail };
  }
  const nonPassing = results.filter(
    (result) => result.verdict !== 'pass' && !(result.kind === 'command' && result.verdict === 'not-applicable'),
  );
  // A skipped result is neutral: it never hides a real non-pass that sits beside it.
  const first = nonPassing.find((result) => result.verdict !== 'skipped') ?? nonPassing[0];
  if (first === undefined) {
    return gatePassed(results);
  }
  if (first.verdict === 'fail') {
    return gateFailed(reasonFor(first), results);
  }
  const reason = reasonFor(first);
  const congested = first.verdict === 'unknown' && isCongestionCause(first.cause);
  return congested ? { verdict: 'unknown', reason, congested: true } : gateUnknown(reason);
}

function isGatePredicateKind(value: unknown): value is GatePredicateKind {
  return value === 'commit' || value === 'diff-check' || value === 'command';
}

function isGatePredicateVerdict(value: unknown): value is GatePredicateVerdict {
  return value === 'pass' || value === 'fail' || value === 'unknown' || value === 'skipped' || value === 'not-applicable';
}

/**
 * A congestion-like cause routes an `unknown` gate verdict to the retry path:
 * host congestion, an OS/cgroup kill, or a worktree whose dependencies were
 * never installed (installing them is bounded work the next attempt retried
 * under the same backoff, never a hard failure of the command itself).
 */
function isCongestionCause(value: unknown): value is GatePredicateCause {
  return (
    value === 'gate-slot-wait-limit' ||
    value === 'resource-exhausted' ||
    value === 'environment-not-installed'
  );
}

/**
 * Every `GatePredicateCause` a stored predicate result may carry, including
 * the typed host-side causes (`missing-generated-types`, `lint-arch-timeout`,
 * `sandbox-start-failed`, `git-folder-changed`). Unlike `isCongestionCause` this does not route to the
 * retry path — it only lets a stored result round-trip without being
 * discarded as malformed.
 */
function isGatePredicateCause(value: unknown): value is GatePredicateCause {
  return (
    isCongestionCause(value) ||
    value === 'missing-generated-types' ||
    value === 'lint-arch-timeout' ||
    value === 'sandbox-start-failed' ||
    value === 'git-folder-changed'
  );
}

/** A stored row's detail as a JSON object, else null. */
export function storedDetailOf(entry: ActionJournalEntryRecord): Record<string, unknown> | null {
  // PT1a hostile-record guard: a null/undefined record, a non-object or a
  // record whose `detail` accessor throws is ignored as null — a stored
  // journal entry is untrusted input, never a crash. The guard itself is
  // O(1); the JSON parse below is bounded by the stored detail's length.
  if (entry === null || typeof entry !== 'object') {
    return null;
  }
  // The detail is read through its own data descriptor, so an accessor (or a
  // Proxy whose descriptor trap throws) is refused without ever being invoked.
  let detail: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(entry, 'detail');
    if (descriptor === undefined || Object.hasOwn(descriptor, 'get') || Object.hasOwn(descriptor, 'set')) {
      return null;
    }
    detail = descriptor.value;
  } catch {
    return null;
  }
  if (typeof detail !== 'string') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/** GT2a: the most failing files one gate command journals; a longer list is capped and flagged `truncated`. */
export const MAX_JOURNAL_FAILING_FILES = 20;

export function parseStoredPredicateResult(entry: ActionJournalEntryRecord): GatePredicateResult | null {
  const record = storedDetailOf(entry);
  if (record === null) {
    return null;
  }
  if (
    typeof record.predicate !== 'string' ||
    !isGatePredicateKind(record.kind) ||
    !isGatePredicateVerdict(record.verdict) ||
    (record.exitCode !== null && typeof record.exitCode !== 'number') ||
    typeof record.durationMs !== 'number' ||
    typeof record.detail !== 'string' ||
    (record.cause !== undefined && !isGatePredicateCause(record.cause))
  ) {
    return null;
  }
  const cause = record.cause === undefined ? undefined : record.cause;
  // PT1a: a stored failing file is screened again; an unusable one reads as null, never echoed.
  const failingFile =
    record.failingFile === undefined ? undefined : screenFailingFile(record.failingFile);
  // GT2a: every stored failing file is screened again and kept distinct; a non-array list is ignored.
  const failingFiles = Array.isArray(record.failingFiles)
    ? storedFailingFiles(record.failingFiles)
    : undefined;
  const failingFilesTruncated =
    Array.isArray(record.failingFiles) &&
    (record.failingFiles.length > MAX_JOURNAL_FAILING_FILES || record.truncated === true);
  // GD2: an archived tail reference is kept only when well formed; anything
  // else reads as absent, never a throw.
  // GATERETRY1: a replayed stored pass feeds the receipts, so the stored
  // coverage declaration must round-trip; a malformed one reads as absent.
  const coverage = isCheckCoverage(record.coverage) ? record.coverage : undefined;
  const outputEvidenceRef =
    typeof record.outputEvidenceRef === 'string' &&
    record.outputEvidenceRef.startsWith('evidence://') &&
    record.outputEvidenceRef.length <= 512
      ? record.outputEvidenceRef
      : undefined;
  return {
    name: record.predicate,
    kind: record.kind,
    verdict: record.verdict,
    exitCode: record.exitCode,
    durationMs: record.durationMs,
    detail: record.detail,
    ...(cause === undefined ? {} : { cause }),
    ...(coverage === undefined ? {} : { coverage }),
    ...(failingFile === undefined ? {} : { failingFile }),
    ...(failingFiles === undefined ? {} : { failingFiles }),
    ...(failingFilesTruncated ? { failingFilesTruncated: true } : {}),
    ...(outputEvidenceRef === undefined ? {} : { outputEvidenceRef }),
  };
}

function storedFailingFiles(entries: readonly unknown[]): string[] {
  const files: string[] = [];
  for (const entry of entries) {
    if (files.length >= MAX_JOURNAL_FAILING_FILES) {
      break;
    }
    const screened = screenFailingFile(entry);
    if (screened !== null && !files.includes(screened)) {
      files.push(screened);
    }
  }
  return files;
}

/**
 * Whether the highest stored gate run of an attempt head holds a predicate row that does not parse, or one
 * naming a failing file the screen drops. The projection below leaves both out, so a caller that needs every
 * failure asks this too. A run's intent row is not a predicate row. With `slowRun`, only that run of the slow
 * phase is read (0 is its first).
 */
export function hasUnreadableGateRow(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
  slowRun?: number,
): boolean {
  const onlyRun = slowRun === undefined ? undefined : GATE_SLOW_RUN_BASE + slowRun;
  for (let run = onlyRun ?? GATE_SLOW_RUN_BASE + GATE_RUN_MAX; run >= (onlyRun ?? 0); run -= 1) {
    const prefix = gateRunPrefix(attemptId, headSha, run);
    const rows = entries.filter(
      (entry) =>
        entry.id.startsWith(prefix) &&
        entry.action === 'accept' &&
        entry.attemptId === attemptId &&
        /^\d+$/.test(entry.id.slice(prefix.length)),
    );
    if (rows.length > 0) {
      return rows.some((entry) => entry.status !== 'intent-recorded' && !isWholeGateRow(entry));
    }
  }
  return false;
}

/** The row parses and every failing file it lists survives the screen. */
function isWholeGateRow(entry: ActionJournalEntryRecord): boolean {
  if (parseStoredPredicateResult(entry) === null) {
    return false;
  }
  const files: unknown = storedDetailOf(entry)?.failingFiles;
  return !Array.isArray(files) || files.every((file) => screenFailingFile(file) !== null);
}

/**
 * Pure projection of the stored gate predicate results for one attempt head:
 * the highest STORED run's entries (`${attemptId}:accept:${headSha}:` for run
 * 0, `.../g${n}:` for run n), parsed, with verdict `fail` or `unknown` only,
 * in the id's numeric `n` order. A later retry run's non-passing predicates
 * replace an earlier run's (KF-30c2) — a fix handover names the real failing
 * predicate, never a congestion an earlier retry already recovered from.
 * `durationMs` is dropped; `detail` is kept for a `diff-check` predicate only.
 */
export function nonPassingGatePredicatesOf(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
  onlyRun?: number,
): Array<{
  name: string;
  kind: GatePredicateKind;
  verdict: 'fail' | 'unknown';
  exitCode: number | null;
  outputEvidenceRef?: string;
  failingFiles?: readonly string[];
  failingFilesTruncated?: true;
  detail?: string;
}> {
  for (let run = onlyRun ?? GATE_SLOW_RUN_BASE + GATE_RUN_MAX; run >= (onlyRun ?? 0); run -= 1) {
    const prefix = gateRunPrefix(attemptId, headSha, run);
    const collected: Array<{
      readonly order: number;
      readonly value: {
        name: string;
        kind: GatePredicateKind;
        verdict: 'fail' | 'unknown';
        exitCode: number | null;
        outputEvidenceRef?: string;
        failingFiles?: readonly string[];
        failingFilesTruncated?: true;
        detail?: string;
      };
    }> = [];
    let stored = false;
    for (const entry of entries) {
      // The id prefix alone is not trusted: the row must be this attempt's own
      // acceptance entry.
      if (!entry.id.startsWith(prefix) || entry.action !== 'accept' || entry.attemptId !== attemptId) {
        continue;
      }
      const indexText = entry.id.slice(prefix.length);
      if (!/^\d+$/.test(indexText)) {
        continue;
      }
      stored = true;
      const parsed = parseStoredPredicateResult(entry);
      if (parsed === null || (parsed.verdict !== 'fail' && parsed.verdict !== 'unknown')) {
        continue;
      }
      collected.push({
        order: Number.parseInt(indexText, 10),
        value: {
          name: parsed.name,
          kind: parsed.kind,
          verdict: parsed.verdict,
          exitCode: parsed.exitCode,
          ...(parsed.outputEvidenceRef === undefined ? {} : { outputEvidenceRef: parsed.outputEvidenceRef }),
          ...(parsed.failingFiles === undefined || parsed.failingFiles.length === 0
            ? {}
            : { failingFiles: parsed.failingFiles }),
          ...(parsed.failingFilesTruncated === true ? { failingFilesTruncated: true as const } : {}),
          ...(parsed.kind === 'diff-check' && parsed.detail.length > 0 ? { detail: parsed.detail } : {}),
        },
      });
    }
    if (stored) {
      collected.sort((a, b) => a.order - b.order);
      return collected.map((item) => item.value);
    }
  }
  return [];
}

/**
 * The non-passing predicates of the slow phase's journal run `gateRun` ALONE (0 is its first run): an empty list when
 * that run stored no row, never an earlier run's predicates.
 */
export function nonPassingSlowGatePredicatesOfRun(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
  gateRun: number,
): ReturnType<typeof nonPassingGatePredicatesOf> {
  return nonPassingGatePredicatesOf(entries, attemptId, headSha, GATE_SLOW_RUN_BASE + gateRun);
}

/** Whether a run of the slow phase later than run `gateRun` was started at the head, finished or not. */
export function slowGateRunStartedAfter(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
  gateRun: number,
): boolean {
  for (let run = gateRun + 1; run <= GATE_RUN_MAX; run += 1) {
    const prefix = gateRunPrefix(attemptId, headSha, GATE_SLOW_RUN_BASE + run);
    if (entries.some((entry) => entry.id.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

/**
 * Journal detail for the retrievable projection: secret-shaped text is
 * withheld in full; other detail is cut to the same 300-character bound the
 * gate adapter applies before journalling.
 */
function boundedJournalDetail(detail: string): string {
  if (containsSecretShape(detail) || LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(detail))) {
    return 'detail withheld: secret-shaped text';
  }
  return detail.length <= 300 ? detail : detail.slice(0, 300);
}

export interface NonPassingGatePredicateDetail {
  readonly name: string;
  readonly kind: GatePredicateKind;
  readonly verdict: 'fail' | 'unknown';
  readonly exitCode: number | null;
  readonly detail: string;
  readonly cause?: GatePredicateCause;
}

/**
 * Retrivable companion of `nonPassingGatePredicatesOf`: the same highest
 * stored gate run scan, but keeping the first non-passing predicate's
 * bounded, secret-screened `detail` and its `cause`, so a resource kill
 * (exit 137/143), a timeout, and a real failure can be told apart after the
 * fact without re-running. `null` when no run stored a non-passing predicate.
 */
/**
 * The entry's numeric predicate index when `entry` is this attempt's own
 * acceptance entry under `prefix`; `null` otherwise. The id prefix alone is
 * not trusted: the row must be this attempt's own acceptance entry.
 */
function acceptanceEntryIndexOf(
  entry: ActionJournalEntryRecord,
  attemptId: string,
  prefix: string,
): number | null {
  if (!entry.id.startsWith(prefix) || entry.action !== 'accept' || entry.attemptId !== attemptId) {
    return null;
  }
  const indexText = entry.id.slice(prefix.length);
  if (!/^\d+$/.test(indexText)) {
    return null;
  }
  return Number.parseInt(indexText, 10);
}

/**
 * Exits that stay congestion even on a repeated `environment-not-installed`:
 * 75 is the gate-slot wait limit, 137 SIGKILL and 143 SIGTERM. A null exit
 * (timeout, throw, budget) is not an integer, so it stays congested too.
 * Only some other non-zero integer is a persistent install failure.
 */
function isPersistentInstallFailureExit(exitCode: number | null): boolean {
  return (
    typeof exitCode === 'number' &&
    Number.isInteger(exitCode) &&
    exitCode !== 0 &&
    exitCode !== 75 &&
    exitCode !== 137 &&
    exitCode !== 143
  );
}

/**
 * The first non-passing predicate stored for one gate run, or null when that
 * run stored none that parse. A null entry, a throwing id, or a throwing or
 * malformed detail is skipped — never treated as `environment-not-installed`.
 */
function firstStoredNonPassingOfRun(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  candidateHeadSha: string,
  gateRun: number,
): GatePredicateResult | null {
  const prefix = gateRunPrefix(attemptId, candidateHeadSha, gateRun);
  let first: GatePredicateResult | null = null;
  let firstOrder = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    let order: number | null;
    try {
      order = acceptanceEntryIndexOf(entry, attemptId, prefix);
    } catch {
      continue;
    }
    if (order === null || order >= firstOrder) {
      continue;
    }
    const parsed = parseStoredPredicateResult(entry);
    if (parsed === null || (parsed.verdict !== 'fail' && parsed.verdict !== 'unknown')) {
      continue;
    }
    first = parsed;
    firstOrder = order;
  }
  return first;
}

/**
 * The 2nd consecutive `environment-not-installed` at one head, when its exit
 * is a persistent install failure, becomes `fail` so the tail is archived and
 * the gate verdict is `failed`. Anything else is returned unchanged: the first
 * occurrence, a prior run whose first non-pass was a different cause, and a
 * null or congestion exit all stay congested `unknown`.
 */
function promoteConsecutiveEnvironmentFailure(
  results: readonly GatePredicateResult[],
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  candidateHeadSha: string,
  effectiveRun: number,
): readonly GatePredicateResult[] {
  // The first run of the slow phase has no earlier run of its own (run 9 belongs to the fast phase).
  if (effectiveRun < 1 || effectiveRun === GATE_SLOW_RUN_BASE) {
    return results;
  }
  let priorCause: GatePredicateCause | undefined;
  try {
    priorCause = firstStoredNonPassingOfRun(
      entries,
      attemptId,
      candidateHeadSha,
      effectiveRun - 1,
    )?.cause;
  } catch {
    return results;
  }
  if (priorCause !== 'environment-not-installed') {
    return results;
  }
  return results.map((result) => {
    if (
      result.verdict === 'unknown' &&
      result.cause === 'environment-not-installed' &&
      isPersistentInstallFailureExit(result.exitCode)
    ) {
      return { ...result, verdict: 'fail' as const };
    }
    return result;
  });
}

function nonPassingDetailOf(parsed: GatePredicateResult): NonPassingGatePredicateDetail {
  return {
    name: parsed.name,
    kind: parsed.kind,
    verdict: parsed.verdict as 'fail' | 'unknown',
    exitCode: parsed.exitCode,
    detail: boundedJournalDetail(parsed.detail),
    ...(parsed.cause === undefined ? {} : { cause: parsed.cause }),
  };
}

export function firstNonPassingGatePredicateOf(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
): NonPassingGatePredicateDetail | null {
  for (let run = GATE_SLOW_RUN_BASE + GATE_RUN_MAX; run >= 0; run -= 1) {
    const prefix = gateRunPrefix(attemptId, headSha, run);
    let stored = false;
    let first: NonPassingGatePredicateDetail | null = null;
    let firstOrder = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
      const order = acceptanceEntryIndexOf(entry, attemptId, prefix);
      if (order === null) {
        continue;
      }
      stored = true;
      // A stable sort of the run's entries by index puts the lowest-order
      // entry first; ties keep the earlier-encountered row.
      if (first !== null && order >= firstOrder) {
        continue;
      }
      const parsed = parseStoredPredicateResult(entry);
      if (parsed === null || (parsed.verdict !== 'fail' && parsed.verdict !== 'unknown')) {
        continue;
      }
      first = nonPassingDetailOf(parsed);
      firstOrder = order;
    }
    if (stored) {
      return first;
    }
  }
  return null;
}

/**
 * The slow phase taken from CI, in the shape a local run answers. The commit and diff checks are those of the
 * fast phase stored at the same head: without a passed fast phase there is no answer. A run that has waited
 * longer than `CI_SUITE_WAIT_LIMIT_MINUTES` since its journalled intent ends `unavailable`.
 */
async function ciSuitePredicates(
  deps: RequestAttemptAcceptanceDependencies,
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  headSha: string,
  fastCommands: readonly GateCommand[],
  suites: readonly GateCommand[],
  runNumber: number,
): Promise<EvaluateGatePredicatesResult> {
  if (deps.ciSuites === undefined) {
    return { outcome: 'unavailable', reason: 'CI suite results are not wired' };
  }
  const fastExpected = expectedGatePredicates(fastCommands);
  const fastRun = highestStoredGateRun(entries, attemptId, headSha, fastExpected, 0);
  const fast = readStoredGateOutcome(entries, attemptId, headSha, fastExpected, fastRun);
  if (fast.kind !== 'completed' || fast.verdict.verdict !== 'passed' || fast.verdict.results === undefined) {
    return { outcome: 'unavailable', reason: 'the fast phase has no stored pass at this head' };
  }
  const [commit, diffCheck] = fast.verdict.results;
  const read = await deps.ciSuites.readCiSuiteResults({ headSha, suites: suites.map((suite) => suite.argv) });
  if (read.outcome === 'pending') {
    const intent = entries.find((entry) => entry.id === gateRunPrefix(attemptId, headSha, runNumber) + '0');
    const nowMs = Date.parse(deps.now?.() ?? new Date().toISOString());
    const waitedMs = intent === undefined ? 0 : nowMs - Date.parse(intent.recordedAtIso);
    // An unreadable time compares false below, so it ends the wait instead of extending it for ever.
    return waitedMs < CI_SUITE_WAIT_LIMIT_MINUTES * 60_000
      ? { outcome: 'pending', jobs: [] }
      : { outcome: 'unavailable', reason: 'CI did not decide within the time limit: ' + read.reason };
  }
  if (read.outcome === 'unavailable') {
    return read;
  }
  return {
    outcome: 'evaluated',
    results: [
      commit,
      diffCheck,
      ...read.results.map((result, index) => ({
        name: gateCommandPredicateName(suites[index]?.argv ?? [], index),
        kind: 'command' as const,
        verdict: result.verdict,
        exitCode: result.verdict === 'not-applicable' ? null : result.verdict === 'pass' ? 0 : 1,
        durationMs: 0,
        detail: result.detail,
        ...(result.outputTail === undefined ? {} : { outputTail: result.outputTail }),
        ...(result.verdict === 'fail'
          ? { failingFiles: result.failingFiles ?? [], failingFile: result.failingFiles?.[0] ?? null }
          : {}),
      })),
    ],
  };
}

type StoredGateOutcome =
  | { readonly kind: 'none' }
  | { readonly kind: 'completed'; readonly verdict: GateVerdict }
  | { readonly kind: 'incomplete'; readonly reason: string };

/**
 * SLOWGATE: the commands a slow-phase retry run re-runs. A retry run (journal run n >= 1 of the slow phase) re-runs
 * ONLY the commands that did not pass in the run before it (its stored predicate results: `fail`, `unknown` or
 * `skipped`); a command that passed there is carried over with its stored result, so the journal of run n still
 * holds every predicate and both runs stay recorded. `null` when nothing can be carried: the prior run's results are
 * not all stored and readable, no command passed, or nothing is left to re-run (the whole phase runs, as before).
 * Cost: O(entries).
 */
function slowRetrySubsetOf(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  candidateHeadSha: string,
  priorRunNumber: number,
  expected: readonly ExpectedGatePredicate[],
): { readonly indexes: readonly number[]; readonly carried: ReadonlyMap<number, GatePredicateResult> } | null {
  const prefix = gateRunPrefix(attemptId, candidateHeadSha, priorRunNumber);
  const byId = new Map<string, ActionJournalEntryRecord>();
  for (const entry of entries) {
    if (typeof entry.id === 'string' && entry.attemptId === attemptId && entry.action === 'accept' && entry.id.startsWith(prefix)) {
      byId.set(entry.id, entry);
    }
  }
  const indexes: number[] = [];
  const carried = new Map<number, GatePredicateResult>();
  for (let position = 0; position < expected.length; position += 1) {
    const entry = byId.get(`${prefix}${position + 1}`);
    const parsed = entry === undefined ? null : parseStoredPredicateResult(entry);
    if (parsed === null || parsed.name !== expected[position].name || parsed.kind !== expected[position].kind) {
      return null;
    }
    if (position < 2) {
      continue;
    }
    if (parsed.verdict === 'pass') {
      carried.set(position - 2, parsed);
    } else {
      indexes.push(position - 2);
    }
  }
  return indexes.length > 0 && carried.size > 0 ? { indexes, carried } : null;
}

function readStoredGateOutcome(
  entries: readonly ActionJournalEntryRecord[],
  attemptId: string,
  candidateHeadSha: string,
  expected: readonly ExpectedGatePredicate[],
  gateRun: number,
): StoredGateOutcome {
  const prefix = gateRunPrefix(attemptId, candidateHeadSha, gateRun);
  const headSuffix = ` for head ${candidateHeadSha}`;
  // The intent-detail fallback matches only run 0's own intent ids and never
  // a `/g{n}` retry-run id, so a later run's intent cannot block or pollute
  // an earlier run's stored outcome.
  const matching = entries.filter(
    (entry) =>
      typeof entry.id === 'string' &&
      entry.attemptId === attemptId &&
      entry.action === 'accept' &&
      (entry.id.startsWith(prefix) ||
        (gateRun === 0 &&
          entry.status === 'intent-recorded' &&
          typeof entry.detail === 'string' &&
          entry.detail.endsWith(headSuffix) &&
          !/\/g(?:[1-9]|1[0-9]):/.test(entry.id))),
  );
  if (matching.length === 0) {
    return { kind: 'none' };
  }

  const byId = new Map<string, ActionJournalEntryRecord>();
  for (const entry of matching) {
    byId.set(entry.id, entry);
  }

  const firstResultEntry = byId.get(prefix + '1');
  if (firstResultEntry !== undefined && parseStoredPredicateResult(firstResultEntry) === null) {
    if (firstResultEntry.status === 'ambiguous') {
      return {
        kind: 'completed',
        verdict: gateUnknown('Unknown: gate predicates unavailable: ' + (firstResultEntry.detail ?? '')),
      };
    }
    if (firstResultEntry.status === 'refused') {
      return {
        kind: 'completed',
        verdict: gateUnknown(firstResultEntry.detail ?? GATE_RESULTS_MISMATCH_REASON),
      };
    }
  }

  const parsedResults: GatePredicateResult[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const entry = byId.get(`${prefix}${index + 1}`);
    if (entry === undefined) {
      return {
        kind: 'incomplete',
        reason: `Unknown: gate evaluation for head ${candidateHeadSha} has an unfinished intent in the journal`,
      };
    }
    const parsed = parseStoredPredicateResult(entry);
    if (parsed === null) {
      return {
        kind: 'incomplete',
        reason: `Unknown: gate evaluation for head ${candidateHeadSha} has an unfinished intent in the journal`,
      };
    }
    parsedResults.push(parsed);
  }

  const extraPredicateEntries = matching.some((entry) => {
    if (!entry.id.startsWith(prefix)) {
      return false;
    }
    const indexText = entry.id.slice(prefix.length);
    if (!/^\d+$/.test(indexText)) {
      return false;
    }
    const index = Number.parseInt(indexText, 10);
    return index > expected.length;
  });
  if (extraPredicateEntries) {
    return { kind: 'completed', verdict: gateUnknown(GATE_RESULTS_MISMATCH_REASON) };
  }

  return {
    kind: 'completed',
    verdict: gateVerdictForResults(parsedResults, expected),
  };
}

const inFlightGateRuns = new WeakMap<object, Map<string, Promise<void>>>();

function noRecordedSeatReason(attemptId: string): string {
  return `Attempt ${attemptId} records no implementer seat: neither the dispatched runner model nor the frozen brief manifest's model assignment is known`;
}

function unverifiedFrozenManifestReason(attemptId: string): string {
  return `Frozen brief manifest for attempt ${attemptId} could not be verified against the recorded briefDigest`;
}

function manifestModelOf(manifest: Record<string, unknown>): string | null {
  const model = (manifest as { readonly modelAssignment?: { readonly model?: unknown } })
    .modelAssignment?.model;
  return isNonEmptyString(model) ? model.trim() : null;
}

/**
 * Bind an attempt to the seat that implemented it: the runner model dispatch
 * recorded on the attempt, otherwise the digest-verified frozen brief
 * manifest's model assignment read through the artifact port. The manifest
 * fallback verifies prose + manifest against the attempt's recorded
 * `briefDigest` (SEC-5b-3) and fails closed on `unverified`: a tampered or
 * missing manifest, prose file or digest is never a seat authority. Neither
 * known is `unknown`, never an assumed default seat, and an attempt with no
 * recorded runner model and no wired artifact port is refused.
 */
export async function resolveImplementerSeat(
  attempt: AttemptRecord,
  ports: ImplementerSeatPorts = {},
): Promise<ImplementerSeatResolution> {
  const recorded = attempt.runner?.model;
  if (isNonEmptyString(recorded)) {
    return { outcome: 'resolved', model: recorded.trim(), source: 'attempt-runner' };
  }
  const manifestRead = await readFrozenManifestAtHostVerified(
    attempt,
    ports.artifactPort,
    attempt.runner ?? null,
    ports.computeDigest,
  );
  if (manifestRead.kind === 'unverified') {
    return { outcome: 'unknown', reason: unverifiedFrozenManifestReason(attempt.id) };
  }
  if (manifestRead.kind === 'verified') {
    const manifestModel = manifestModelOf(manifestRead.manifest);
    if (manifestModel !== null) {
      return { outcome: 'resolved', model: manifestModel, source: 'frozen-manifest' };
    }
  }
  return { outcome: 'unknown', reason: noRecordedSeatReason(attempt.id) };
}

export interface RequestAttemptAcceptanceDependencies {
  /** Attempt lookup is read-only; acceptance never mutates an attempt. */
  readonly attemptRepo: AttemptRepositoryPort;
  /**
   * The work order supplies the approved policy revision that scopes the
   * assessment, and receives the 'ready-to-merge' state on acceptance.
   * Without it no policy-scoped assessment can be requested.
   */
  readonly workOrderRepo?: WorkOrderRepositoryPort;
  /** Resolves the project's `shellTestRunner` gate opt-in from the stored profile; absent means never opted in. */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /** Consumes the evidence context's exact-head assessment. */
  readonly acceptancePort: AcceptanceAssessmentPort;
  /** Reads the frozen brief package (prose and manifest) for the gate. */
  readonly artifactPort?: Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'>;
  /**
   * Plan S2: evaluates the frozen acceptance spec before the evidence
   * assessment. When absent the gate is not run (composition roots wire it).
   */
  readonly gatePredicates?: GatePredicatePort;
  /** Required with gatePredicates: one entry per predicate. */
  readonly journal?: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listJournalEntriesForAttempt'>;
  /** Infrastructure digest (SHA-256); the FNV fallback is for tests. */
  readonly computeDigest?: (content: string) => string;
  /** Free-seat check (plan F5): refuses a free or unknown reviewer when wired. */
  readonly allowedSeats?: AllowedSeatPort;
  /**
   * Composition-root clock for revision timestamps; the wall-clock default
   * is a scaffold convenience, not an authority source.
   */
  readonly now?: () => string;
  /** Monotonic millisecond clock for the job-record append budget; defaults to performance.now. A backward step is ignored. */
  readonly nowMs?: () => number;
  /**
   * GD2: the evidence archive a failing predicate's bounded output tail is
   * archived into; the journal then carries only its `evidence://` reference.
   * Absent → failed tails are never archived and no reference is journalled.
   */
  readonly evidenceArchive?: EvidenceArchivePort;
  /**
   * Two-phase gate (GATEPHASE): when `true`, a gate whose command list splits into a fast part and a slow part
   * (see `planGatePhases`) is evaluated in two journalled halves: `phase: 'fast'` before review and `phase:
   * 'slow'` after it. Absent or `false`: every phase request evaluates the whole gate, as before.
   */
  readonly gatePhases?: boolean;
  /** CI's results for the whole test suites at one head, for a request that sets `slowInCi`. Absent: such a slow phase is unknown. */
  readonly ciSuites?: CiSuiteResultsPort;
}

function validateCollectedHead(
  attempt: AttemptRecord,
  candidateHeadSha: string,
): string | null {
  if (attempt.state !== 'collected' && attempt.state !== 'ended') {
    return `Attempt is not ready for acceptance: state is '${attempt.state}'`;
  }
  if (attempt.artifacts === null) {
    return 'Attempt has no collected artifacts';
  }
  if (attempt.artifacts.headCommit !== candidateHeadSha) {
    return `Candidate head mismatch: expected ${attempt.artifacts.headCommit}, got ${candidateHeadSha}`;
  }
  return null;
}

async function findSeatPlanFamilyClash(
  attemptRepo: AttemptRepositoryPort,
  workOrderId: string,
  reviewerModel: string,
): Promise<string | undefined> {
  const lane = await attemptRepo.listAttemptsByWorkOrder(workOrderId);
  const reviewerFamily = underlyingModelFamily(reviewerModel);
  for (const record of lane) {
    const model = record.runner?.model;
    if (isNonEmptyString(model) && isSameModelFamily(underlyingModelFamily(model), reviewerFamily)) {
      return model;
    }
  }
  return undefined;
}

async function validateReviewerEligibility(
  deps: RequestAttemptAcceptanceDependencies,
  attempt: AttemptRecord,
  implementerModel: string,
  reviewerModel: string,
): Promise<string | null> {
  if (!isNonEmptyString(reviewerModel)) {
    return 'reviewerModel is required';
  }
  if (isSameModelFamily(underlyingModelFamily(implementerModel), underlyingModelFamily(reviewerModel))) {
    return `Reviewer model ${reviewerModel} matches implementer model ${implementerModel}; an independent reviewer is required`;
  }
  // S1: with a seat plan the lane may rotate implementers across families;
  // the reviewer must be independent of every model that ran in the lane.
  if (attempt.seatPlan) {
    const clash = await findSeatPlanFamilyClash(deps.attemptRepo, attempt.workOrderId, reviewerModel);
    if (clash !== undefined) {
      return (
        'Reviewer model ' +
        reviewerModel +
        ' shares a model family with implementer model ' +
        clash +
        ' earlier in this lane; an independent reviewer is required'
      );
    }
  }
  // Free-seat policy (plan F5): with the flag off, a reviewer model must be
  // a catalogue seat that is not free; a free or unknown reviewer is
  // rejected before any verification is requested.
  if (deps.allowedSeats) {
    const verdict = deps.allowedSeats.checkReviewerModel({ model: reviewerModel });
    if (!verdict.allowed) {
      return verdict.reason;
    }
  }
  return null;
}

/** The pending reason when a gate job record could not be written; the next pass retries. */
const GATE_RECORD_NOT_WRITTEN_REASON = 'gate job record could not be written to the journal (the job is not running, or will be re-polled); head ';

/** The failed pass at which an unwritable job record stops answering `pending`. */
export const GATE_RECORD_FAILURE_LIMIT = 5;

export class RequestAttemptAcceptanceUseCase
  implements RequestAttemptAcceptancePort, EvaluateAttemptGatePort
{
  constructor(private readonly deps?: RequestAttemptAcceptanceDependencies) {}

  async requestAttemptAcceptance(
    request: RequestAttemptAcceptanceRequest,
  ): Promise<RequestAttemptAcceptanceResult> {
    const deps = this.deps;
    if (!deps) {
      throw new Error('Not implemented: RequestAttemptAcceptanceUseCase');
    }

    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (attempt === null) {
      return { outcome: 'rejected', reason: 'Attempt not found' };
    }
    const headError = validateCollectedHead(attempt, request.candidateHeadSha);
    if (headError !== null) {
      return { outcome: 'rejected', reason: headError };
    }

    // The implementer is the attempt's own seat; an unknown seat is refused
    // rather than compared against an assumed default.
    const implementerSeat = await resolveImplementerSeat(attempt, {
      artifactPort: deps.artifactPort,
      computeDigest: deps.computeDigest,
    });
    if (implementerSeat.outcome === 'unknown') {
      return { outcome: 'rejected', reason: implementerSeat.reason };
    }

    // The reviewer seat must be named; a missing one is refused before any
    // independence or free-seat check is evaluated. Independence is the
    // owner-decided family rule: the same underlying model family (after the
    // provider path and any `#`, `:` or `@` suffix are dropped) is never
    // independence, and an empty family fails closed.
    const reviewerError = await validateReviewerEligibility(
      deps,
      attempt,
      implementerSeat.model,
      request.reviewerModel,
    );
    if (reviewerError !== null) {
      return { outcome: 'rejected', reason: reviewerError };
    }

    const workOrder = deps.workOrderRepo
      ? await deps.workOrderRepo.findWorkOrderById(attempt.workOrderId)
      : null;
    if (workOrder === null) {
      return {
        outcome: 'rejected',
        reason: 'Acceptance requires the work order policy revision; no work order is available',
      };
    }

    if (deps.gatePredicates !== undefined) {
      const gate = await this.runGate(deps, deps.gatePredicates, attempt, request.candidateHeadSha, 'latest');
      if (gate.verdict !== 'passed') {
        return { outcome: 'rejected', reason: gate.reason };
      }
    }

    const verdict = await deps.acceptancePort.assessHeadAcceptance({
      attemptId: request.attemptId,
      workOrderId: attempt.workOrderId,
      candidateHeadSha: request.candidateHeadSha,
      policyRevision: workOrder.policyRevision,
    });
    return this.finalizeAssessmentVerdict(deps, workOrder, request.candidateHeadSha, verdict);
  }

  /** A receipt for a different head is stale evidence, never a pass. */
  private async finalizeAssessmentVerdict(
    deps: RequestAttemptAcceptanceDependencies,
    workOrder: WorkOrderRecord,
    candidateHeadSha: string,
    verdict: AcceptanceAssessmentResult,
  ): Promise<RequestAttemptAcceptanceResult> {
    if (verdict.outcome === 'accepted') {
      if (verdict.assessedHeadSha !== candidateHeadSha) {
        return {
          outcome: 'rejected',
          reason: `Stale: assessed head ${verdict.assessedHeadSha} does not match candidate head ${candidateHeadSha}`,
        };
      }
      await this.markReadyToMerge(deps, workOrder);
      return {
        outcome: 'accepted',
        candidateHeadSha: verdict.assessedHeadSha,
        receiptId: verdict.receiptId,
      };
    }
    if (verdict.outcome === 'unknown') {
      return { outcome: 'rejected', reason: `Unknown: ${verdict.reason}` };
    }
    return { outcome: 'rejected', reason: verdict.reason };
  }

  async execute(input?: unknown): Promise<RequestAttemptAcceptanceResult> {
    // Unconfigured is 501 and is checked before any request validation.
    if (!this.deps) {
      throw new Error('Not implemented: RequestAttemptAcceptanceUseCase');
    }
    // A configured runtime still refuses a missing request object instead of
    // inventing one; the HTTP boundary always supplies an object body, and an
    // empty object body flows into the validation below as a rejection.
    if (!input || typeof input !== 'object') {
      throw new Error('Not implemented: RequestAttemptAcceptanceUseCase');
    }
    return this.requestAttemptAcceptance(input as RequestAttemptAcceptanceRequest);
  }

  /**
   * EvaluateAttemptGatePort: the frozen gate alone, with a typed verdict and
   * no reviewer, work order, assessment or free-seat check. The gate still
   * runs once per head; a second call reads the stored outcome. With no
   * `gateRun`, the highest stored run 0..9 at the head decides — so an
   * auto-merge read after a congested run 0 sees the retry's outcome, never
   * run 0's congestion (KF-30c2).
   */
  async evaluateAttemptGate(request: EvaluateAttemptGateRequest): Promise<EvaluateAttemptGateResult> {
    const deps = this.deps;
    if (!deps) {
      throw new Error('Not implemented: RequestAttemptAcceptanceUseCase');
    }
    const gateRun = normalizeGateRun(request.gateRun);
    if (gateRun === null) {
      return gateUnknown(`Unknown: gate run ${String(request.gateRun)} is out of range`);
    }
    if (deps.gatePredicates === undefined) {
      return gateUnknown('Gate predicates are not wired');
    }
    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (attempt === null) {
      return gateUnknown('Attempt not found');
    }
    if (attempt.state !== 'collected' && attempt.state !== 'ended') {
      return gateUnknown('Attempt is not ready for the gate');
    }
    if (attempt.artifacts === null) {
      return gateUnknown('Attempt has no collected artifacts');
    }
    if (attempt.artifacts.headCommit !== request.candidateHeadSha) {
      return gateUnknown('Candidate head is not the collected head');
    }
    return this.runGate(
      deps,
      deps.gatePredicates,
      attempt,
      request.candidateHeadSha,
      gateRun,
      request.allowPending === true,
      request.phase ?? 'all',
      request.slowInCi === true,
    );
  }

  /** Accepted heads may move a non-terminal work order to 'ready-to-merge'. */
  private async markReadyToMerge(
    deps: RequestAttemptAcceptanceDependencies,
    workOrderRecord: WorkOrderRecord,
  ): Promise<void> {
    if (deps.workOrderRepo === undefined) {
      return;
    }
    const workOrder = WorkOrder.fromRecord(workOrderRecord);
    if (workOrder.isTerminal()) {
      return;
    }
    await deps.workOrderRepo.saveWorkOrder({
      ...workOrderRecord,
      state: 'ready-to-merge',
      revision: workOrder.nextRevision(),
      updatedAtIso: deps.now?.() ?? new Date().toISOString(),
    });
  }

  /**
   * Plan S2: evaluate the frozen acceptance spec predicate by predicate before
   * the evidence assessment. Returns the typed gate verdict; a run journals
   * under its own prefix (`gateRun` 0 is the original prefix; run `n >= 1`
   * adds `/g${n}`) so a congested run never seals the head against a later
   * run, and a later call for the same run reads the stored outcome.
   * `requestedRun` 'latest' resolves the highest STORED gate run 0..9 at the
   * head and returns that run's stored outcome; when no run is stored, run 0
   * executes as today. An explicit run n ≥ 1 is refused (`unknown`, nothing
   * run) unless run n-1 is stored and congested, unknown or the single failed run.
   */
  private async runGate(
    deps: RequestAttemptAcceptanceDependencies,
    gatePort: GatePredicatePort,
    attempt: AttemptRecord,
    candidateHeadSha: string,
    requestedRun: number | 'latest',
    allowPending = false,
    phase: GatePhaseRequest = 'all',
    slowInCi = false,
  ): Promise<GateVerdict> {
    const scope: { commandIndexes?: readonly number[] } = {};
    const verdict = await this.runGateCore(
      deps, gatePort, attempt, candidateHeadSha, requestedRun, allowPending, phase, scope, slowInCi,
    );
    return scope.commandIndexes !== undefined && (verdict.verdict === 'passed' || verdict.verdict === 'failed')
      ? { ...verdict, commandIndexes: scope.commandIndexes }
      : verdict;
  }

  private async runGateCore(
    deps: RequestAttemptAcceptanceDependencies,
    gatePort: GatePredicatePort,
    attempt: AttemptRecord,
    candidateHeadSha: string,
    requestedRun: number | 'latest',
    allowPending: boolean,
    phase: GatePhaseRequest,
    scope: { commandIndexes?: readonly number[] },
    slowInCi: boolean,
  ): Promise<GateVerdict> {
    const id = attempt.id;
    if (deps.journal === undefined) {
      return gateUnknown('Gate predicates need the execution journal');
    }
    const journal = deps.journal;
    if (!isNonEmptyString(attempt.briefPackagePath) || !isNonEmptyString(attempt.briefDigest)) {
      return gateUnknown(`Attempt ${id} records no frozen brief; the gate cannot be read`);
    }
    const artifactPort = deps.artifactPort;
    if (artifactPort?.readBriefFile === undefined || artifactPort.readBriefManifest === undefined) {
      return gateUnknown('No artifact port can read the frozen brief');
    }

    let prose: string | null;
    let manifestRaw: string | null;
    try {
      prose = await artifactPort.readBriefFile(
        attempt.worktreePath,
        attempt.briefPackagePath,
        attempt.runner ?? null,
      );
      manifestRaw = await artifactPort.readBriefManifest(
        attempt.worktreePath,
        attempt.briefPackagePath.replace(/\.md$/, '-manifest.json'),
        attempt.runner ?? null,
      );
    } catch {
      return gateUnknown(`Unable to read the frozen brief for attempt ${id}`);
    }
    if (prose === null || manifestRaw === null) {
      return gateUnknown(`Unable to read the frozen brief for attempt ${id}`);
    }

    const digest = (deps.computeDigest ?? simpleDeterministicHexDigest)(
      prose + '\n' + manifestRaw,
    );
    if (digest !== attempt.briefDigest) {
      return gateUnknown(
        `Frozen brief digest mismatch for attempt ${id}: the brief or its manifest changed after it was prepared`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestRaw);
    } catch {
      return gateUnknown(`Frozen brief manifest for attempt ${id} is not a JSON object`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return gateUnknown(`Frozen brief manifest for attempt ${id} is not a JSON object`);
    }
    const manifest = parsed as Record<string, unknown>;
    if (manifest.baseCommit !== attempt.baseCommit) {
      return gateUnknown('Frozen brief base commit does not match the attempt base commit');
    }
    // `manifest` is fresh JSON.parse output of the stored manifest text: plain data, never a getter or Proxy.
    const ownedPathsField = manifest['ownedPaths'];
    const ownedPaths =
      ownedPathsField === undefined ? undefined : readManifestPathList(ownedPathsField, true);
    if (ownedPaths === null) {
      return gateUnknown(
        `Frozen brief manifest 'ownedPaths' for attempt ${id} must be a non-empty bounded array of non-empty strings`,
      );
    }
    const expectedArtifactsField = manifest['expectedArtifacts'];
    const expectedArtifacts =
      expectedArtifactsField === undefined ? undefined : readManifestPathList(expectedArtifactsField, false);
    if (expectedArtifacts === null) {
      return gateUnknown(
        `Frozen brief manifest 'expectedArtifacts' for attempt ${id} must be a bounded array of non-empty strings`,
      );
    }
    // The opt-in is re-resolved from the stored profile of the attempt's work order at every gate, never from the
    // frozen manifest, so an edited brief cannot widen it.
    const gateWorkOrder = deps.workOrderRepo ? await deps.workOrderRepo.findWorkOrderById(attempt.workOrderId) : null;
    const created = AcceptanceSpec.create(manifest.acceptanceSpec, {
      shellTestRunner: await resolveShellTestRunner(deps.profileRead, gateWorkOrder?.projectId),
    });
    if (!created.success || created.value === undefined) {
      return gateUnknown(
        `Frozen brief has no valid acceptance spec: ${created.error?.message ?? 'unknown error'}`,
      );
    }
    const spec = created.value;

    const rawPrefixes = manifest.allowedPathPrefixes;
    const allowedPathPrefixes =
      Array.isArray(rawPrefixes) && rawPrefixes.every((item) => typeof item === 'string')
        ? (rawPrefixes as string[])
        : [];

    // GATEPHASE: a two-phase gate evaluates one half per call; `all` runs the fast half and then the slow half.
    const allCommands = spec.getCommands();
    const plan = deps.gatePhases === true ? planGatePhases(allCommands, slowInCi) : SINGLE_GATE_PHASE_PLAN;
    if (plan.kind === 'single' && phase === 'slow') {
      // Nothing was deferred: the whole gate ran as the fast phase.
      return { verdict: 'passed', results: [], commandIndexes: [] };
    }
    if (plan.kind === 'two-phase' && phase === 'all') {
      const fast = await this.runGate(deps, gatePort, attempt, candidateHeadSha, requestedRun, allowPending, 'fast', slowInCi);
      if (fast.verdict !== 'passed') {
        return fast;
      }
      const slow = await this.runGate(deps, gatePort, attempt, candidateHeadSha, 'latest', allowPending, 'slow', slowInCi);
      return slow.verdict === 'passed'
        ? gatePassed([...(fast.results ?? []), ...(slow.results ?? [])])
        : slow;
    }
    const phaseIndexes = gatePhaseIndexes(plan, allCommands.length, phase);
    const phaseCommands = phaseIndexes.map((index) => allCommands[index]);
    const runBase = plan.kind === 'two-phase' && phase === 'slow' ? GATE_SLOW_RUN_BASE : 0;
    if (plan.kind === 'two-phase') {
      scope.commandIndexes = phaseIndexes;
    }
    const expected = expectedGatePredicates(phaseCommands);

    // The effective run is resolved before anything is run (KF-30c2): the
    // omitted run reads the highest stored run; an explicit run n >= 1 needs a
    // stored congested run n-1 and is refused without running anything else.
    const resolutionEntries = await journal.listJournalEntriesForAttempt(id);
    let effectiveRun: number;
    if (requestedRun === 'latest') {
      effectiveRun = highestStoredGateRun(resolutionEntries, id, candidateHeadSha, expected, runBase);
    } else {
      // GC2: the run granted is the highest STORED run + 1, never the caller's
      // lane retry index. A lane retry whose earlier gate runs were refused (so
      // nothing was stored for them) would otherwise ask for a run whose
      // predecessor does not exist and be refused again on every resume.
      let grantedRun = requestedRun;
      let continuingInFlight = false;
      if (
        requestedRun >= 1 &&
        readStoredGateOutcome(resolutionEntries, id, candidateHeadSha, expected, requestedRun + runBase).kind === 'none'
      ) {
        let highestStored = -1;
        let highestStoredIncomplete = false;
        for (let run = Math.min(requestedRun - 1, GATE_RUN_MAX); run >= 0; run -= 1) {
          const stored = readStoredGateOutcome(resolutionEntries, id, candidateHeadSha, expected, run + runBase);
          if (stored.kind !== 'none') {
            highestStored = run;
            highestStoredIncomplete = stored.kind === 'incomplete';
            break;
          }
        }
        // GRF1: an in-flight (incomplete) highest run is continued, not stepped
        // over. The stored outcome is read under this head's own key prefix, so a
        // run started at another head is never found here and never continued.
        if (highestStoredIncomplete && allowPending) {
          grantedRun = highestStored;
          continuingInFlight = true;
        } else {
          grantedRun = Math.min(requestedRun, highestStored + 1);
        }
      }
      if (grantedRun >= 1 && !continuingInFlight) {
        const priorRun = readStoredGateOutcome(
          resolutionEntries,
          id,
          candidateHeadSha,
          expected,
          grantedRun - 1 + runBase,
        );
        // H30: an `unknown` prior run (congested or not: a diff-check I/O
        // error, a no-exit-code timeout, an ssh failure) is transient
        // infrastructure and grants the next run. The caller is the lane-run
        // decider, which asks for run n only on an explicit resume or after
        // its own bounded automatic retry (GATE_UNKNOWN_MAX_RETRIES), and the
        // run number is capped by GATE_RUN_MAX, so a flapping gate cannot loop.
        // GD1: a retry run is granted over a congested prior run (KF-30c2) or
        // over a failed prior run (the decider's single gate-failed retry).
        // A failed prior run grants the next run only when it is the single
        // gate-failed run among runs 0..n-1 (earlier runs being congestion
        // retries), matching the decider; a second failure no longer
        // authorizes the next run, so failed-run retries cannot be chained. Congestion
        // retries keep their own chaining policy. Any other prior outcome (a
        // pass, a non-congestion unknown, nothing stored) refuses without
        // running anything.
        let failedRuns = 0;
        for (let run = 0; run < grantedRun; run += 1) {
          const stored = readStoredGateOutcome(resolutionEntries, id, candidateHeadSha, expected, run + runBase);
          if (stored.kind === 'completed' && stored.verdict.verdict === 'failed') {
            failedRuns += 1;
          }
        }
        const priorEligible =
          priorRun.kind === 'completed' &&
          (priorRun.verdict.verdict === 'unknown' ||
            (priorRun.verdict.verdict === 'failed' && failedRuns === 1));
        // GATERETRY1: a stored `passed` predecessor is REPLAYED, never re-run
        // and never refused. The lane journal can hold that run as ambiguous
        // because its receipts could not be recorded; the caller then records
        // them again from this stored verdict (receipt ids carry no run
        // number, so the recording is idempotent) and appends its own result.
        // No new run is stored, so no failed-run count moves; a stored
        // `failed` keeps its single GD1 retry and two failures stay terminal.
        if (!priorEligible && priorRun.kind === 'completed' && priorRun.verdict.verdict === 'passed') {
          return priorRun.verdict;
        }
        if (!priorEligible) {
          // GC2: a refusal runs nothing and journals nothing; it carries a typed
          // `refused` signal so the caller never mistakes it for an unknown
          // gate read. Two stored failures route to the failure path.
          return {
            verdict: 'unknown',
            reason:
              'Unknown: gate run ' + String(grantedRun) +
              ' requires a stored congested, unknown or failed gate run ' + String(grantedRun - 1) +
              ' for head ' + candidateHeadSha,
            refused: failedRuns >= 2 ? 'failures-exhausted' : 'prior-run-ineligible',
          };
        }
      }
      effectiveRun = grantedRun;
    }

    // The journal's run number: the phase's own run offset by its base.
    const runNumber = effectiveRun + runBase;
    const gateKey = gateJobKey(id, candidateHeadSha, runNumber);
    let journalInFlight = inFlightGateRuns.get(journal);
    if (journalInFlight === undefined) {
      journalInFlight = new Map<string, Promise<void>>();
      inFlightGateRuns.set(journal, journalInFlight);
    }

    const existingInFlight = journalInFlight.get(gateKey);
    if (existingInFlight !== undefined) {
      await existingInFlight;
    }

    const priorEntries = await journal.listJournalEntriesForAttempt(id);
    const storedBefore = readStoredGateOutcome(priorEntries, id, candidateHeadSha, expected, runNumber);
    if (storedBefore.kind === 'completed') {
      return storedBefore.verdict;
    }
    // ASYNC-GATE: a caller that accepts `pending` continues an unfinished intent
    // (jobs still running, or lost to a restart) by asking the gate again under
    // the same key. This is polling, not a resume of a finished run: an `unknown`
    // gate parks and is only re-run by an explicit retry run. The adapter's job start is
    // idempotent (an existing job is polled, never started twice), so this is
    // safe whether or not the jobs were journalled before a restart; the
    // journalled records only add the lost-job and unreachable-host handling.
    const knownJobs = allowPending ? readJournalledGateJobs(priorEntries, gateRunPrefix(id, candidateHeadSha, runNumber)) : null;
    const resuming = storedBefore.kind === 'incomplete' && allowPending;
    if (storedBefore.kind === 'incomplete' && !resuming) {
      return gateUnknown(storedBefore.reason);
    }

    const isOwner = !journalInFlight.has(gateKey);
    let finishInFlight: (() => void) | undefined;
    if (isOwner) {
      const runPromise = new Promise<void>((resolve) => {
        finishInFlight = resolve;
      });
      journalInFlight.set(gateKey, runPromise);
    }

    try {
      try {
        if (!resuming) {
          await journal.appendJournalEntry({
            id: gateRunPrefix(id, candidateHeadSha, runNumber) + '0',
            attemptId: id,
            workOrderId: attempt.workOrderId,
            action: 'accept',
            baseCommit: attempt.baseCommit,
            recordedAtIso: deps.now?.() ?? new Date().toISOString(),
            sessionId: attempt.sessionId,
            status: 'intent-recorded',
            detail:
              'gate: ' +
              String(expected.length) +
              ' predicates for head ' +
              candidateHeadSha,
          });
        }
      } catch {
        return await this.readAfterCollision(
          journal,
          journalInFlight,
          gateKey,
          isOwner,
          id,
          candidateHeadSha,
          expected,
          runNumber,
        );
      }

      if (!isOwner) {
        return await this.readAfterCollision(
          journal,
          journalInFlight,
          gateKey,
          isOwner,
          id,
          candidateHeadSha,
          expected,
          runNumber,
        );
      }

      // Each job's record is journalled before its job starts (the adapter awaits this), under the shared
      // append budget; a duplicate means an earlier poll journalled it, any other failure stops the start.
      const recordNowMs = deps.nowMs ?? (() => performance.now());
      // The budget measures only time spent inside appends: the gate's own commit, diff and install
      // preamble runs before the first record and must never count against it.
      let recordElapsedMs = 0;
      let recordFailed = false;
      const recordJob = async (job: GateJobRecord): Promise<void> => {
        const remainingMs = GATE_JOB_RECORD_APPEND_BUDGET_MS - recordElapsedMs;
        if (remainingMs <= 0) {
          recordFailed = true;
          throw new Error('Gate job record append budget spent');
        }
        const detail = encodeGateJobRecord(job);
        if (detail === null) {
          recordFailed = true;
          throw new Error('Gate job record is not well-formed text');
        }
        const beganMs = recordNowMs();
        try {
          await journal.appendJournalEntry({
            id: gateRunPrefix(id, candidateHeadSha, runNumber) + 'job:' + job.jobRef,
            attemptId: id,
            workOrderId: attempt.workOrderId,
            action: 'accept',
            baseCommit: attempt.baseCommit,
            recordedAtIso: deps.now?.() ?? new Date().toISOString(),
            sessionId: attempt.sessionId,
            status: 'intent-recorded',
            detail,
          }, { lockTimeoutMs: remainingMs });
        } catch (error: unknown) {
          if (!(error instanceof DuplicateJournalEntryError)) {
            recordFailed = true;
            throw error;
          }
        } finally {
          recordElapsedMs += Math.max(0, recordNowMs() - beganMs);
        }
      };
      // SLOWGATE: a slow-phase retry run re-runs only the commands that did not pass in the run before it.
      const retrySubset =
        plan.kind === 'two-phase' && phase === 'slow' && effectiveRun >= 1
          ? slowRetrySubsetOf(priorEntries, id, candidateHeadSha, runNumber - 1, expected)
          : null;
      const evaluated: GatePredicatePort =
        plan.kind === 'two-phase' && phase === 'slow' && slowInCi
          ? {
              evaluateGatePredicates: ({ spec: asked }) =>
                ciSuitePredicates(deps, priorEntries, id, candidateHeadSha, plan.fast.map((index) => allCommands[index]), asked.commands, runNumber),
            }
          : gatePort;
      const gateResult = await evaluated.evaluateGatePredicates({
        ...(allowPending
          ? { jobKey: gateKey, knownJobs: knownJobs ?? [], recordJob }
          : {}),
        attemptId: id,
        worktreePath: attempt.worktreePath,
        laneFolder: laneFolderFormOf(attempt),
        runner: attempt.runner ?? null,
        baseCommit: attempt.baseCommit,
        candidateHeadSha,
        allowedPathPrefixes,
        ...(ownedPaths !== undefined ? { ownedPaths } : {}),
        ...(expectedArtifacts !== undefined ? { expectedArtifacts } : {}),
        ...(gateWorkOrder !== null && isPlatformRepository(gateWorkOrder.repository) ? { platformRepository: true } : {}),
        spec: plan.kind === 'two-phase'
          ? { ...spec.toJSON(), commands: retrySubset === null ? phaseCommands : retrySubset.indexes.map((index) => phaseCommands[index]) }
          : spec.toJSON(),
      });
      if (gateResult.outcome === 'pending') {
        // The jobs are journalled once each (a repeat collides and is ignored);
        // no predicate result and no verdict is journalled until they end.
        const prefix = gateRunPrefix(id, candidateHeadSha, runNumber);
        const records: { ref: string; detail: string }[] = [];
        for (const job of gateResult.jobs) {
          const detail = encodeGateJobRecord(job);
          if (detail === null) {
            // A job record that cannot be journalled can never be polled again: fail closed.
            return gateUnknown('Unknown: a gate job record is not well-formed text; the gate cannot be tracked');
          }
          records.push({ ref: job.jobRef, detail });
        }
        if (recordFailed) {
          return await this.recordNotWritten(journal, attempt, candidateHeadSha, runNumber);
        }
        const nowMs = deps.nowMs ?? (() => performance.now());
        let lastMs = nowMs();
        let elapsedMs = recordElapsedMs;
        for (const record of records) {
          // Elapsed time only accumulates forward steps, so a clock stepping backward never refreshes the budget.
          const tickMs = nowMs();
          elapsedMs += Math.max(0, tickMs - lastMs);
          lastMs = tickMs;
          const remainingMs = GATE_JOB_RECORD_APPEND_BUDGET_MS - elapsedMs;
          if (remainingMs <= 0) {
            // The whole batch shares one budget inside the conductor lease: stop; the next pass re-polls.
            return await this.recordNotWritten(journal, attempt, candidateHeadSha, runNumber);
          }
          try {
            await journal.appendJournalEntry({
              id: prefix + 'job:' + record.ref,
              attemptId: id,
              workOrderId: attempt.workOrderId,
              action: 'accept',
              baseCommit: attempt.baseCommit,
              recordedAtIso: deps.now?.() ?? new Date().toISOString(),
              sessionId: attempt.sessionId,
              status: 'intent-recorded',
              detail: record.detail,
            }, { lockTimeoutMs: remainingMs });
          } catch (error: unknown) {
            // Already journalled by an earlier poll of the same job. Any other failure (for example a
            // lock timeout) is not success, and must not end the pass for every run: this gate stays
            // pending, the remaining records are not appended, and the next pass re-polls.
            if (!(error instanceof DuplicateJournalEntryError)) {
              return await this.recordNotWritten(journal, attempt, candidateHeadSha, runNumber);
            }
          }
        }
        // Best-effort progress marker for the status view; it never changes the verdict. It is stored
        // `completed` (a terminal status, like a predicate result) so a pending intent never pins the
        // attempt against compaction or extends the zombie reaper's young-intent grace.
        const progress = gateProgressEntryFor({
          prefix,
          jobRefs: gateResult.jobs.map((job) => job.jobRef),
          commandNames: expected.filter((p) => p.kind === 'command').map((p) => p.name),
        });
        if (progress !== null) {
          try {
            await journal.appendJournalEntry({
              id: progress.id,
              attemptId: id,
              workOrderId: attempt.workOrderId,
              action: 'accept',
              baseCommit: attempt.baseCommit,
              recordedAtIso: deps.now?.() ?? new Date().toISOString(),
              sessionId: attempt.sessionId,
              status: 'completed',
              detail: progress.detail,
            }, { lockTimeoutMs: 2_000 });
          } catch {
            // A duplicate, a timeout or any other failure leaves the pass pending.
          }
        }
        return { verdict: 'pending', reason: 'gate jobs are running for head ' + candidateHeadSha };
      }
      if (gateResult.outcome === 'unavailable') {
        try {
          await journal.appendJournalEntry({
            id: gateRunPrefix(id, candidateHeadSha, runNumber) + '1',
            attemptId: id,
            workOrderId: attempt.workOrderId,
            action: 'accept',
            baseCommit: attempt.baseCommit,
            recordedAtIso: deps.now?.() ?? new Date().toISOString(),
            sessionId: attempt.sessionId,
            status: 'ambiguous',
            detail: gateResult.reason,
          });
        } catch {
          return await this.readAfterCollision(
            journal,
            journalInFlight,
            gateKey,
            isOwner,
            id,
            candidateHeadSha,
            expected,
            runNumber,
          );
        }
        return gateUnknown('Unknown: gate predicates unavailable: ' + gateResult.reason);
      }

      // The retry run's results are the commit and diff checks of this run, the re-run commands (named by their
      // own place in the phase) and the carried passes of the run before: one full row set, as every run stores.
      const gotResults =
        retrySubset !== null && Array.isArray(gateResult.results) && gateResult.results.length === 2 + retrySubset.indexes.length
          ? [
              gateResult.results[0],
              gateResult.results[1],
              ...phaseCommands.map((_, index) => {
                const carried = retrySubset.carried.get(index);
                if (carried !== undefined) {
                  return carried;
                }
                const ran = gateResult.results[2 + retrySubset.indexes.indexOf(index)];
                return { ...ran, name: expected[2 + index].name };
              }),
            ]
          : gateResult.results;
      if (!resultsMatchExpectedPredicates(gotResults, expected)) {
        try {
          await journal.appendJournalEntry({
            id: gateRunPrefix(id, candidateHeadSha, runNumber) + '1',
            attemptId: id,
            workOrderId: attempt.workOrderId,
            action: 'accept',
            baseCommit: attempt.baseCommit,
            recordedAtIso: deps.now?.() ?? new Date().toISOString(),
            sessionId: attempt.sessionId,
            status: 'refused',
            detail: GATE_RESULTS_MISMATCH_REASON,
          });
        } catch {
          return await this.readAfterCollision(
            journal,
            journalInFlight,
            gateKey,
            isOwner,
            id,
            candidateHeadSha,
            expected,
            runNumber,
          );
        }
        return gateUnknown(GATE_RESULTS_MISMATCH_REASON);
      }

      // CB1b: the 2nd consecutive persistent install failure at this head is a
      // gate failure. Promotion happens before archiving, journalling and the
      // verdict, so the tail is archived and `gateVerdictForResults` returns
      // `failed`. A first occurrence, a different prior cause, or a null /
      // congestion exit (75, 137, 143) is left as congested `unknown`.
      const results = promoteConsecutiveEnvironmentFailure(
        gotResults,
        resolutionEntries,
        id,
        candidateHeadSha,
        runNumber,
      );

      // GD2: a failing command's bounded output tail is archived before the
      // predicate is journalled; the journal carries only the evidence
      // reference, never the tail. An absent archive, a malformed result or a
      // throw leaves the predicate journalled without a reference.
      const evidenceRefs = new Map<number, string>();
      for (let offset = 0; offset < results.length; offset += 1) {
        const result = results[offset];
        if (
          deps.evidenceArchive === undefined ||
          result.verdict !== 'fail' ||
          typeof result.outputTail !== 'string' ||
          result.outputTail.length === 0
        ) {
          continue;
        }
        try {
          const archived = await deps.evidenceArchive.archiveEvidence({
            artifactId: `${gateRunPrefix(id, candidateHeadSha, runNumber)}${offset + 1}:output-tail`,
            candidateHeadSha,
            content: result.outputTail,
          });
          if (
            typeof archived?.evidenceRef === 'string' &&
            archived.evidenceRef.startsWith('evidence://') &&
            archived.evidenceRef.length > 'evidence://'.length
          ) {
            evidenceRefs.set(offset, archived.evidenceRef);
          }
        } catch {
          // Archiving never gates the verdict: journal without a reference.
        }
      }
      const entries = results.map((result, offset) =>
        this.gateJournalEntry(deps, attempt, id, candidateHeadSha, offset + 1, result, runNumber, evidenceRefs.get(offset)),
      );
      try {
        await entries.reduce(
          (chain, entry) => chain.then(() => journal.appendJournalEntry(entry)),
          Promise.resolve(),
        );
      } catch {
        return await this.readAfterCollision(
          journal,
          journalInFlight,
          gateKey,
          isOwner,
          id,
          candidateHeadSha,
          expected,
          runNumber,
        );
      }

      return gateVerdictForResults(results, expected);
    } finally {
      if (isOwner) {
        journalInFlight.delete(gateKey);
        finishInFlight?.();
      }
    }
  }

  /**
   * The answer to a pass whose gate job record could not be journalled. Each
   * such pass leaves a `recfail:<count>:<ordinal>` entry under the run's
   * prefix, counted since the last journalled job record or limit marker, so
   * the count survives a restart. The pass that reaches the limit answers
   * `unknown` with `recordsUnwritable` instead of `pending`.
   */
  private async recordNotWritten(
    journal: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listJournalEntriesForAttempt'>,
    attempt: AttemptRecord,
    candidateHeadSha: string,
    gateRun: number,
  ): Promise<GateVerdict> {
    const prefix = gateRunPrefix(attempt.id, candidateHeadSha, gateRun);
    let entries: readonly ActionJournalEntryRecord[] = [];
    try {
      entries = await journal.listJournalEntriesForAttempt(attempt.id);
    } catch {
      // An unreadable journal counts as no earlier failure.
    }
    const failurePrefix = prefix + 'recfail:';
    const markerPrefix = failurePrefix + String(GATE_RECORD_FAILURE_LIMIT) + ':';
    const taken = new Set<string>();
    let count = 0;
    for (const entry of entries) {
      if (typeof entry.id !== 'string') {
        continue;
      }
      if (entry.id.startsWith(failurePrefix)) {
        taken.add(entry.id);
        count += 1;
      }
      if (entry.id.startsWith(prefix + 'job:') || entry.id.startsWith(markerPrefix)) {
        count = 0;
      }
    }
    const atLimit = count >= GATE_RECORD_FAILURE_LIMIT - 1;
    const stem = atLimit ? markerPrefix : failurePrefix + String(count + 1) + ':';
    let ordinal = 1;
    while (taken.has(stem + String(ordinal))) {
      ordinal += 1;
    }
    try {
      await journal.appendJournalEntry({
        id: stem + String(ordinal),
        attemptId: attempt.id,
        workOrderId: attempt.workOrderId,
        action: 'accept',
        baseCommit: attempt.baseCommit,
        recordedAtIso: this.deps?.now?.() ?? new Date().toISOString(),
        sessionId: attempt.sessionId,
        status: 'ambiguous',
        detail: 'record-not-written',
      }, { lockTimeoutMs: 2_000 });
    } catch {
      // Best effort: an entry that is not written does not advance the count.
    }
    if (atLimit) {
      return {
        verdict: 'unknown',
        reason: 'Unknown: gate job records could not be journalled after repeated attempts; head ' + candidateHeadSha,
        recordsUnwritable: true,
      };
    }
    return { verdict: 'pending', reason: GATE_RECORD_NOT_WRITTEN_REASON + candidateHeadSha };
  }

  private async readAfterCollision(
    journal: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listJournalEntriesForAttempt'>,
    journalInFlight: Map<string, Promise<void>>,
    gateKey: string,
    isOwner: boolean,
    attemptId: string,
    candidateHeadSha: string,
    expected: readonly ExpectedGatePredicate[],
    gateRun: number,
  ): Promise<GateVerdict> {
    if (!isOwner) {
      const active = journalInFlight.get(gateKey);
      if (active !== undefined) {
        await active;
      }
    }
    const entries = await journal.listJournalEntriesForAttempt(attemptId);
    const stored = readStoredGateOutcome(entries, attemptId, candidateHeadSha, expected, gateRun);
    if (stored.kind === 'none') {
      return gateUnknown(
        `Unknown: gate evaluation for head ${candidateHeadSha} has an unfinished intent in the journal`,
      );
    }
    if (stored.kind === 'completed') {
      return stored.verdict;
    }
    return gateUnknown(stored.reason);
  }

  private gateJournalEntry(
    deps: RequestAttemptAcceptanceDependencies,
    attempt: AttemptRecord,
    id: string,
    candidateHeadSha: string,
    predicateIndex: number,
    result: GatePredicateResult,
    gateRun: number,
    outputEvidenceRef?: string,
  ): ActionJournalEntryRecord {
    const detailObject: Record<string, unknown> = {
      predicate: result.name,
      kind: result.kind,
      verdict: result.verdict,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      detail: result.detail,
    };
    if (result.coverage !== undefined) {
      detailObject.coverage = result.coverage;
    }
    if (result.cause !== undefined) {
      detailObject.cause = result.cause;
    }
    if (result.failingFile !== undefined) {
      detailObject.failingFile = result.failingFile;
    }
    if (result.failingFiles !== undefined) {
      detailObject.failingFiles = result.failingFiles.slice(0, MAX_JOURNAL_FAILING_FILES);
      if (result.failingFiles.length > MAX_JOURNAL_FAILING_FILES || result.failingFilesTruncated === true) {
        detailObject.truncated = true;
      }
    }
    if (outputEvidenceRef !== undefined) {
      detailObject.outputEvidenceRef = outputEvidenceRef;
    }
    return {
      id: gateRunPrefix(id, candidateHeadSha, gateRun) + String(predicateIndex),
      attemptId: id,
      workOrderId: attempt.workOrderId,
      action: 'accept',
      baseCommit: attempt.baseCommit,
      recordedAtIso: deps.now?.() ?? new Date().toISOString(),
      sessionId: attempt.sessionId,
      status: GATE_PREDICATE_VERDICT_TO_STATUS[result.verdict],
      detail: JSON.stringify(detailObject),
    };
  }
}
