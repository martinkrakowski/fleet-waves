/**
 * `fleet-v2 report finding-verdicts`: one verdict per review finding of the
 * selected period, grouped per reviewer model, review kind and finding class,
 * with the same table as Markdown in the document's `markdown` field.
 *
 * Read-only: it reads the lane runs, the attempts and their assessments, and
 * the cited line of a finding through git when a git directory is given. It
 * stores nothing, appends nothing and writes no file; a store that cannot be
 * read refuses the report instead of printing zero findings.
 */

import { assessmentIdForAttempt, classifyFindingCauses } from '@fleet/evidence-and-acceptance';
import type { EvidenceAssessmentRecord, ReviewFindingRecord, ReviewReceiptRecord } from '@fleet/evidence-and-acceptance';
import {
  deriveFindingVerdicts,
  isZonedIsoDateTime,
  normalisedRepoPathOf,
  summariseFindingVerdicts,
} from '@fleet/work-execution';
import type {
  AttemptRecord,
  FindingVerdictFinding,
  FindingVerdictReview,
  FindingVerdictRun,
  FindingVerdictSummaryRow,
  LaneRunRecord,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { readFindingLineEvidence } from './finding-line-evidence.js';
import type { FindingLineEvidence, FindingLineEvidenceRequest } from './finding-line-evidence.js';
import type { CliIo } from './index.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** A run whose attempts were all last changed longer ago than this is skipped unread. */
const STALE_RUN_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_GIT_READS = 5000;
const MAX_FLAG_VALUE_BYTES = 4096;
const FLAG_NAMES = ['--since', '--until', '--git-dir'] as const;

/** The checked command line: the period and the optional git directory. */
export interface FindingVerdictsFlags {
  readonly startIso: string;
  readonly endIso: string;
  readonly gitDir: string | null;
}

type ParseFlagsResult =
  | { readonly ok: true; readonly flags: FindingVerdictsFlags }
  | { readonly ok: false; readonly message: string };

/**
 * Read `--flag value` pairs once: only the three known flags, each at most
 * once, with a value of at most 4,096 bytes. A reserved name such as
 * `--__proto__` is simply unknown, and a repeated flag is never merged.
 */
function readFlagValues(argv: readonly string[]): Map<string, string> | string {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!;
    if (!(FLAG_NAMES as readonly string[]).includes(flag)) {
      return `Unknown finding-verdicts option: ${flag}`;
    }
    if (values.has(flag)) {
      return `Repeated finding-verdicts option: ${flag}`;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      return `Missing value for ${flag}`;
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_FLAG_VALUE_BYTES) {
      return `Flag value too long for ${flag}`;
    }
    values.set(flag, value);
  }
  return values;
}

/** The period defaults to the trailing 7 days; both bounds must be zoned instants, start before end. */
function parseFindingVerdictsFlags(argv: readonly string[], now: Date): ParseFlagsResult {
  const values = readFlagValues(argv);
  if (typeof values === 'string') {
    return { ok: false, message: values };
  }
  const endIso = values.get('--until') ?? now.toISOString();
  if (!isZonedIsoDateTime(endIso)) {
    return { ok: false, message: 'Invalid finding-verdicts period (expected zoned ISO instants)' };
  }
  const startIso = values.get('--since') ?? new Date(Date.parse(endIso) - WEEK_MS).toISOString();
  if (!isZonedIsoDateTime(startIso) || Date.parse(startIso) >= Date.parse(endIso)) {
    return { ok: false, message: 'Invalid finding-verdicts period (--since must be before --until)' };
  }
  return { ok: true, flags: { startIso, endIso, gitDir: values.get('--git-dir') ?? null } };
}

interface StoreReads {
  readonly runs: readonly LaneRunRecord[];
  readonly attemptsById: ReadonlyMap<string, AttemptRecord>;
}

/** Reads the runs and the attempts once; any unreadable store is null (refused later). */
async function readStores(runtime: FleetCliRuntime): Promise<StoreReads | null> {
  try {
    const runs = await runtime.conductor.laneRunRepository.list();
    const attempts = await runtime.execution.attemptRepository.listAllAttempts();
    return { runs, attemptsById: new Map(attempts.map((attempt) => [attempt.id, attempt])) };
  } catch {
    return null;
  }
}

/** One attempt of a run whose assessment was read; the order is the run's attempt order. */
interface ReadAttempt {
  readonly attemptId: string;
  readonly worktreePath: string;
  readonly assessment: EvidenceAssessmentRecord;
}

interface ReadRun {
  readonly runId: string;
  readonly attempts: readonly ReadAttempt[];
}

interface AssessmentReads {
  readonly runs: readonly ReadRun[];
  readonly attempts: number;
  readonly attemptsWithoutAssessment: number;
  readonly runsSkipped: number;
}

/** True when the run has attempts and every one of them was last changed before the cutoff. */
function isRunStale(records: readonly (AttemptRecord | undefined)[], cutoffMs: number): boolean {
  if (records.length === 0) {
    return false;
  }
  return records.every((record) => record !== undefined && Date.parse(record.updatedAtIso) < cutoffMs);
}

/**
 * Walks every run in attempt order, skipping a stale run before any assessment
 * of it is read, and reads each attempt's assessment by its derived id. An
 * attempt with no assessment is counted, never dropped in silence.
 */
async function readAssessments(
  runtime: FleetCliRuntime,
  stores: StoreReads,
  cutoffMs: number,
): Promise<AssessmentReads | null> {
  const runs: ReadRun[] = [];
  let attempts = 0;
  let attemptsWithoutAssessment = 0;
  let runsSkipped = 0;
  try {
    for (const run of stores.runs) {
      const records = run.attemptIds.map((attemptId) => stores.attemptsById.get(attemptId));
      if (isRunStale(records, cutoffMs)) {
        runsSkipped += 1;
        continue;
      }
      const readAttempts: ReadAttempt[] = [];
      for (const record of records) {
        attempts += 1;
        if (record === undefined) {
          attemptsWithoutAssessment += 1;
          continue;
        }
        const assessment = await runtime.evidence.evidenceAssessmentRepository.findAssessmentById(
          assessmentIdForAttempt(record.id),
        );
        if (assessment === null) {
          attemptsWithoutAssessment += 1;
          continue;
        }
        readAttempts.push({ attemptId: record.id, worktreePath: record.worktreePath, assessment });
      }
      runs.push({ runId: run.runId, attempts: readAttempts });
    }
  } catch {
    return null;
  }
  return { runs, attempts, attemptsWithoutAssessment, runsSkipped };
}

interface Period {
  readonly startMs: number;
  readonly endMs: number;
}

/** Start included, end excluded; a time that does not parse is outside. */
function isInPeriod(completedAtIso: string, period: Period): boolean {
  const completedMs = Date.parse(completedAtIso);
  return completedMs >= period.startMs && completedMs < period.endMs;
}

/** The next head of the same run that differs from `head`, in attempt order, or null. */
function nextDifferentHead(heads: readonly string[], index: number, head: string): string | null {
  for (let later = index + 1; later < heads.length; later += 1) {
    if (heads[later] !== head) {
      return heads[later]!;
    }
  }
  return null;
}

type LineEvidenceReader = (request: FindingLineEvidenceRequest) => Promise<FindingLineEvidence>;

/** One call's git reads and the count left unread past the cap. */
interface LineReads {
  readonly gitDir: string | null;
  readonly read: LineEvidenceReader;
  reads: number;
  skipped: number;
}

interface LineRequest {
  readonly headSha: string;
  readonly nextHeadSha: string | null;
  readonly filePath: string | null;
  readonly line: number | null;
}

/**
 * The evidence about one finding's line. No later head needs no git; a missing
 * path or line, or no git directory, is unreadable; past the cap the rest are
 * unreadable and counted.
 */
async function lineEvidenceOf(request: LineRequest, reads: LineReads): Promise<FindingLineEvidence> {
  if (request.nextHeadSha === null) {
    return 'no-later-head';
  }
  if (request.filePath === null || request.line === null || reads.gitDir === null) {
    return 'unreadable';
  }
  if (reads.reads >= MAX_GIT_READS) {
    reads.skipped += 1;
    return 'unreadable';
  }
  reads.reads += 1;
  return await reads.read({
    gitDir: reads.gitDir,
    headSha: request.headSha,
    nextHeadSha: request.nextHeadSha,
    filePath: request.filePath,
    line: request.line,
  });
}

/** The one cause code of a finding classified alone; a refusal is `other`. */
function causeOf(finding: ReviewFindingRecord): string {
  const result = classifyFindingCauses([{ severity: finding.severity, summary: finding.summary }]);
  if (!result.ok || result.causeCodes.length !== 1) {
    return 'other';
  }
  return result.causeCodes[0]!;
}

/** The repository-relative path, or null when the finding names none or an unrecognised spelling. */
function normalisedPathOf(filePath: string | null, worktreePath: string): string | null {
  if (filePath === null) {
    return null;
  }
  return normalisedRepoPathOf(filePath, worktreePath);
}

async function findingsOf(
  receipt: ReviewReceiptRecord,
  worktreePath: string,
  nextHeadSha: string | null,
  reads: LineReads,
): Promise<readonly FindingVerdictFinding[]> {
  const findings: FindingVerdictFinding[] = [];
  for (const finding of receipt.findings) {
    const filePath = normalisedPathOf(finding.filePath, worktreePath);
    const lineEvidence = await lineEvidenceOf(
      { headSha: receipt.candidateHeadSha, nextHeadSha, filePath, line: finding.line },
      reads,
    );
    findings.push({
      findingId: finding.findingId,
      severity: finding.severity,
      summary: finding.summary,
      filePath,
      line: finding.line,
      state: finding.state,
      dispositionReason: finding.dispositionReason,
      dispositionEvidenceRef: finding.dispositionEvidenceRef,
      cause: causeOf(finding),
      lineEvidence,
    });
  }
  return findings;
}

/** The run's reviews completed in the period, each finding joined to its next head. */
async function reviewsOfRun(
  run: ReadRun,
  period: Period,
  reads: LineReads,
): Promise<readonly FindingVerdictReview[]> {
  const heads = run.attempts.map((attempt) => attempt.assessment.candidateHeadSha);
  const reviews: FindingVerdictReview[] = [];
  for (let index = 0; index < run.attempts.length; index += 1) {
    const attempt = run.attempts[index]!;
    for (const receipt of attempt.assessment.reviewReceipts) {
      if (!isInPeriod(receipt.completedAtIso, period)) {
        continue;
      }
      const nextHeadSha = nextDifferentHead(heads, index, receipt.candidateHeadSha);
      reviews.push({
        receiptId: receipt.id,
        headSha: receipt.candidateHeadSha,
        reviewerModel: receipt.reviewerModel,
        kind: receipt.kind ?? 'code-review',
        completedAtIso: receipt.completedAtIso,
        findings: await findingsOf(receipt, attempt.worktreePath, nextHeadSha, reads),
      });
    }
  }
  return reviews;
}

/** The document's totals: the reading counts plus the summed verdict columns. */
export interface FindingVerdictsTotals {
  readonly runs: number;
  readonly runsSkipped: number;
  readonly attempts: number;
  readonly attemptsWithoutAssessment: number;
  readonly reviews: number;
  readonly findings: number;
  readonly fixedConfirmed: number;
  readonly fixedLinesChanged: number;
  readonly wrong: number;
  readonly deferred: number;
  readonly outOfScope: number;
  readonly open: number;
  readonly gitReads: number;
  readonly gitReadsSkipped: number;
}

type TotalsCounts = Pick<
  FindingVerdictsTotals,
  'runs' | 'runsSkipped' | 'attempts' | 'attemptsWithoutAssessment' | 'reviews' | 'gitReads' | 'gitReadsSkipped'
>;

function totalsOf(rows: readonly FindingVerdictSummaryRow[], counts: TotalsCounts): FindingVerdictsTotals {
  const sum = (pick: (row: FindingVerdictSummaryRow) => number): number =>
    rows.reduce((total, row) => total + pick(row), 0);
  return {
    ...counts,
    findings: sum((row) => row.findings),
    fixedConfirmed: sum((row) => row.fixedConfirmed),
    fixedLinesChanged: sum((row) => row.fixedLinesChanged),
    wrong: sum((row) => row.wrong),
    deferred: sum((row) => row.deferred),
    outOfScope: sum((row) => row.outOfScope),
    open: sum((row) => row.open),
  };
}

const TABLE_COLUMNS = [
  'Reviewer', 'Kind', 'Class', 'Findings', 'Fixed, confirmed', 'Fixed, lines changed',
  'Wrong', 'Deferred', 'Out of scope', 'Open',
];

function markdownRowOf(row: FindingVerdictSummaryRow): string {
  const cells: readonly (string | number)[] = [
    row.reviewerModel,
    row.kind,
    row.cause,
    row.findings,
    row.fixedConfirmed,
    row.fixedLinesChanged,
    row.wrong,
    row.deferred,
    row.outOfScope,
    row.open,
  ];
  return `| ${cells.join(' | ')} |`;
}

function markdownOf(input: {
  readonly startIso: string;
  readonly endIso: string;
  readonly gitRead: boolean;
  readonly rows: readonly FindingVerdictSummaryRow[];
}): string {
  const lines = [
    `# Finding verdicts, ${input.startIso} to ${input.endIso}`,
    '',
    `| ${TABLE_COLUMNS.join(' | ')} |`,
    `|${' --- |'.repeat(TABLE_COLUMNS.length)}`,
    ...input.rows.map(markdownRowOf),
    '',
  ];
  if (!input.gitRead) {
    lines.push('Git was not read (no --git-dir): a finding that needed it is unreadable.');
  }
  lines.push('Lines changed: the finding was followed to a later head, which does not prove that it was right.');
  return lines.join('\n');
}

/** The completed report document; the refusal is a separate, smaller shape. */
export interface FindingVerdictsDocument {
  readonly outcome: 'completed';
  readonly startIso: string;
  readonly endIso: string;
  readonly gitRead: boolean;
  readonly totals: FindingVerdictsTotals;
  readonly rows: readonly FindingVerdictSummaryRow[];
  readonly markdown: string;
}

async function buildDocument(
  runtime: FleetCliRuntime,
  flags: FindingVerdictsFlags,
  read: LineEvidenceReader,
): Promise<FindingVerdictsDocument | null> {
  const stores = await readStores(runtime);
  if (stores === null) {
    return null;
  }
  const startMs = Date.parse(flags.startIso);
  const assessments = await readAssessments(runtime, stores, startMs - STALE_RUN_MS);
  if (assessments === null) {
    return null;
  }
  const period: Period = { startMs, endMs: Date.parse(flags.endIso) };
  const reads: LineReads = { gitDir: flags.gitDir, read, reads: 0, skipped: 0 };
  const runs: FindingVerdictRun[] = [];
  let reviews = 0;
  for (const run of assessments.runs) {
    const runReviews = await reviewsOfRun(run, period, reads);
    reviews += runReviews.length;
    if (runReviews.length > 0) {
      runs.push({ runId: run.runId, reviews: runReviews });
    }
  }
  const rows = summariseFindingVerdicts(deriveFindingVerdicts(runs));
  const gitRead = flags.gitDir !== null;
  const totals = totalsOf(rows, {
    runs: stores.runs.length,
    runsSkipped: assessments.runsSkipped,
    attempts: assessments.attempts,
    attemptsWithoutAssessment: assessments.attemptsWithoutAssessment,
    reviews,
    gitReads: reads.reads,
    gitReadsSkipped: reads.skipped,
  });
  return {
    outcome: 'completed',
    startIso: flags.startIso,
    endIso: flags.endIso,
    gitRead,
    totals,
    rows,
    markdown: markdownOf({ startIso: flags.startIso, endIso: flags.endIso, gitRead, rows }),
  };
}

export interface FindingVerdictsOptions {
  readonly now: Date;
  /** Injectable for tests; production reads the line through git. */
  readonly readLineEvidence?: LineEvidenceReader;
}

/** `fleet-v2 report finding-verdicts`: check the arguments, read, and print one JSON document. */
export async function findingVerdictsCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: FindingVerdictsOptions,
): Promise<number> {
  const parsed = parseFindingVerdictsFlags(argv, options.now);
  if (!parsed.ok) {
    io.stderr(`${parsed.message}\n`);
    return 2;
  }
  const document = await buildDocument(
    runtime,
    parsed.flags,
    options.readLineEvidence ?? readFindingLineEvidence,
  );
  if (document === null) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'stores-unreadable' })}\n`);
    return 1;
  }
  io.stdout(`${JSON.stringify(document)}\n`);
  return 0;
}
