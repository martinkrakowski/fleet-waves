/**
 * CiFailureDetailsAdapter (CB41): classifies the failing checks of one exact head from the same
 * `statusCheckRollup` the CI state reads (check runs and status contexts), through read-only `gh api`
 * calls, and lists the issues an allowlisted quality check annotated. `quality-only` only when every
 * context is complete, every non-success one is a failed check run whose exact name or app slug is on the
 * quality allowlist, and at least one such check failed. A completed skipped check run is left out of that
 * decision: it neither blocks the class nor counts as a failure, and it is never a pass. A neutral, pending,
 * cancelled, stale, timed-out or unreadable context, a failing status context, a truncated page or a context
 * not on the allowlist reads `unknown` (a complete failed non-allowlisted check run reads `other`), and either
 * parks as before.
 * `rerunFailedJobsOnce` is the one write: it asks the forge to rerun the failed jobs of a completed first attempt.
 * When the request names a positive-integer pull request and the class is `quality-only` or `pending`, the answer
 * also says whether a failing quality check is required there, and whether its annotations hit lines the pull
 * request added; `none` needs rating-only failed conditions, complete annotations, complete patches and no overlap,
 * and every doubt reads `unknown`.
 * Output is bounded, control, bidi and zero-width characters are stripped, nothing is executed, and
 * credentials stay in the host-bound `runGh` delegate.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import {
  MAX_CI_QUALITY_ISSUES,
  type CiFailureClass,
  type CiFailureDetailsPort,
  type CiQualityIssue,
  type HeadCiFailureDetails,
  type QualityOnChangedLines,
  type ReadHeadCiFailureDetailsRequest,
  type RerunFailedJobsOnceRequest,
  type RerunFailedJobsOnceResult,
} from '../../application/ports/out/CiFailureDetailsPort.out-port.js';

export interface CiFailureDetailsAdapterOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  /** Exact check names that are non-test quality checks; default the SonarCloud check. */
  readonly qualityCheckNames?: readonly string[];
  /** Exact GitHub app slugs whose check runs are non-test quality checks; default the SonarCloud apps. */
  readonly qualityAppSlugs?: readonly string[];
  readonly timeoutMs?: number;
}

const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_QUALITY_NAMES: readonly string[] = ['SonarCloud Code Analysis'];
const DEFAULT_QUALITY_APP_SLUGS: readonly string[] = ['sonarqubecloud', 'sonarcloud'];
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1_048_576;
const MAX_TEXT_CHARS = 300;
const MAX_RULE_CHARS = 80;
const MAX_PATH_CHARS = 300;
const PAGE_SIZE = 100;
/** Every Unicode format (Cf) character: bidi controls, zero-width, U+061C, BOM and the rest. */
const INVISIBLE_CHARS = /\p{Cf}/gu;
const CONTEXTS_QUERY =
  'query($owner:String!,$repo:String!,$oid:GitObjectID!){repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{databaseId name status conclusion title summary checkSuite{app{slug}}} ... on StatusContext{context state}}}}}}}}';
/** The same rollup read with a pull request number, so each check run also answers whether it is required there. */
const CONTEXTS_QUERY_WITH_PR =
  'query($owner:String!,$repo:String!,$oid:GitObjectID!,$pr:Int!){repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{databaseId name status conclusion title summary isRequired(pullRequestNumber:$pr) checkSuite{app{slug}}} ... on StatusContext{context state}}}}}}}}';
/** The only completed check run conclusion that counts as passing; skipped and neutral prove nothing. */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS']);
/** The check run statuses and status context states of a check that has not ended. */
const RUNNING_CHECK_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED']);
const RUNNING_STATUS_STATES: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED']);
/** The completed check run conclusions that are not red for a rerun decision; every other one is. */
const NOT_RED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
/** The status context states that read red for a rerun decision. */
const RED_STATUS_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);
/** The check runs a rerun may cover: the workflow's own app, never the security audits. */
const RERUNNABLE_APP_SLUG = 'github-actions';
const NEVER_RERUN_NAMES: ReadonlySet<string> = new Set(['gitleaks', 'audit']);
/** The gate workflow the rerun reads; only its own failed jobs are handed back. */
const RERUN_WORKFLOW_PATH = '.github/workflows/gate.yml';
/** The job conclusions of the run's latest attempt that a rerun may cover. */
const RERUNNABLE_JOB_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'cancelled', 'timed_out']);

/** The statuses GitHub gives a workflow run; any other one cannot be read as ended or still running. */
const RUN_STATUSES = ['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending'] as const;

/** The gate runs of one head, projected to exactly the fields the rerun reads (`repository` from the head repository). */
const GATE_RUNS_JQ =
  '{total: .total_count, runs: [.workflow_runs[] | {id, run_attempt, status, conclusion, head_sha, event, path, repository: .head_repository.full_name}]}';
/** The jobs of a gate run's latest attempt, projected to exactly the fields the rerun reads. */
const GATE_JOBS_JQ = '{total: .total_count, jobs: [.jobs[] | {name, conclusion, head_sha}]}';

const RERUN_GATE_RUNS = createCodec(
  'ci-failure-rerun-gate-runs',
  {
    kind: 'object',
    exact: true,
    fields: {
      total: { kind: 'integer', min: 0 },
      runs: {
        kind: 'array',
        maxItems: PAGE_SIZE,
        items: {
          kind: 'object',
          exact: true,
          fields: {
            id: { kind: 'integer', min: 1 },
            run_attempt: { kind: 'integer', min: 1 },
            status: { kind: 'enum', values: RUN_STATUSES },
            conclusion: { kind: 'nullable', of: { kind: 'string', maxLength: 32 } },
            head_sha: { kind: 'string', maxLength: 64, pattern: '^[0-9a-f]{40}$' },
            event: { kind: 'string', maxLength: 32 },
            path: { kind: 'string', maxLength: 300 },
            repository: { kind: 'string', maxLength: 300 },
          },
        },
      },
    },
  },
  { isProxy: types.isProxy },
);

const RERUN_GATE_JOBS = createCodec(
  'ci-failure-rerun-gate-jobs',
  {
    kind: 'object',
    exact: true,
    fields: {
      total: { kind: 'integer', min: 0 },
      jobs: {
        kind: 'array',
        maxItems: PAGE_SIZE,
        items: {
          kind: 'object',
          exact: true,
          fields: {
            name: { kind: 'string', maxLength: 128 },
            conclusion: { kind: 'nullable', of: { kind: 'string', maxLength: 32 } },
            head_sha: { kind: 'string', maxLength: 64, pattern: '^[0-9a-f]{40}$' },
          },
        },
      },
    },
  },
  { isProxy: types.isProxy },
);

/** One check-run annotation entry: exact known fields, strict types, and no reserved keys. */
const ANNOTATION_PAGE = createCodec(
  'ci-failure-annotations',
  {
    kind: 'array',
    maxItems: PAGE_SIZE - 1,
    items: {
      kind: 'object',
      exact: true,
      fields: {
        path: { kind: 'string' },
        start_line: { kind: 'integer', min: 1 },
        end_line: { optional: { kind: 'nullable', of: { kind: 'integer', min: 1 } } },
        start_column: { optional: { kind: 'nullable', of: { kind: 'integer', min: 0 } } },
        end_column: { optional: { kind: 'nullable', of: { kind: 'integer', min: 0 } } },
        annotation_level: { optional: { kind: 'string' } },
        message: { optional: { kind: 'string' } },
        title: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        raw_details: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        blob_href: { optional: { kind: 'string' } },
      },
    },
  },
  { isProxy: types.isProxy },
);

/** One pull-request file entry: exact known fields, strict types, and no reserved keys. */
const PR_FILES_PAGE = createCodec(
  'ci-failure-pull-request-files',
  {
    kind: 'array',
    maxItems: PAGE_SIZE - 1,
    items: {
      kind: 'object',
      exact: true,
      fields: {
        filename: { kind: 'string' },
        patch: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        previous_filename: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        sha: { optional: { kind: 'string' } },
        status: { optional: { kind: 'string' } },
        additions: { optional: { kind: 'integer', min: 0 } },
        deletions: { optional: { kind: 'integer', min: 0 } },
        changes: { optional: { kind: 'integer', min: 0 } },
        blob_url: { optional: { kind: 'string' } },
        raw_url: { optional: { kind: 'string' } },
        contents_url: { optional: { kind: 'string' } },
      },
    },
  },
  { isProxy: types.isProxy },
);

interface RerunRunFact {
  readonly id: number;
  readonly attempt: number;
  readonly completed: boolean;
}

interface RerunJobFact {
  readonly name: string;
  readonly conclusion: string;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The pull request runs of this workflow, head and repository, or null when the list is unreadable or incomplete,
 * or holds an ended run without a conclusion.
 */
function rerunRunsOf(stdout: string, headSha: string, repository: string): readonly RerunRunFact[] | null {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return null;
  }
  const decoded = RERUN_GATE_RUNS.decode(safeParse(stdout));
  if (!decoded.ok || decoded.value.total !== decoded.value.runs.length) {
    return null;
  }
  const runs: RerunRunFact[] = [];
  for (const run of decoded.value.runs) {
    const completed = run.status === 'completed';
    if (completed && run.conclusion === null) {
      return null;
    }
    if (run.head_sha !== headSha || run.event !== 'pull_request' || run.path !== RERUN_WORKFLOW_PATH || run.repository !== repository) {
      continue;
    }
    runs.push({ id: run.id, attempt: run.run_attempt, completed });
  }
  return runs;
}

/** The jobs of the run's latest attempt, or null when the list is unreadable, incomplete or of another head. */
function rerunJobsOf(stdout: string, headSha: string): readonly RerunJobFact[] | null {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return null;
  }
  const decoded = RERUN_GATE_JOBS.decode(safeParse(stdout));
  if (!decoded.ok || decoded.value.total !== decoded.value.jobs.length) {
    return null;
  }
  const jobs: RerunJobFact[] = [];
  for (const job of decoded.value.jobs) {
    if (job.head_sha !== headSha) {
      return null;
    }
    jobs.push({ name: job.name, conclusion: job.conclusion ?? '' });
  }
  return jobs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One line of bounded text with control, bidi and zero-width characters removed. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') {
    return '';
  }
  let out = '';
  for (const char of value.replace(INVISIBLE_CHARS, '')) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : char;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

function relativePathOf(value: unknown): string | null {
  const path = cleanText(value, MAX_PATH_CHARS);
  if (path === '' || path.startsWith('/') || path.split('/').some((segment) => segment === '..' || segment === '.')) {
    return null;
  }
  return path;
}

interface ContextFact {
  readonly kind: 'check-run' | 'status';
  readonly id: number | null;
  readonly name: string;
  readonly appSlug: string;
  readonly complete: boolean;
  /** Not settled yet: a later read of the same head can answer differently. */
  readonly running: boolean;
  readonly passing: boolean;
  readonly failed: boolean;
  /** A check run that completed as skipped: not a pass and not a failure. */
  readonly skipped: boolean;
  /** Red for a rerun decision: a complete check run that is not a success, skip or neutral, or a failed status state. */
  readonly red: boolean;
  readonly title: string;
  readonly summary: string;
  /** The check run's own summary text exactly as the forge sent it, before cleaning; null when it is not a string. */
  readonly rawSummary: string | null;
  /** Whether the forge said this check run is required on the requested pull request; null when it did not answer. */
  readonly required: boolean | null;
}

type ContextRead = { readonly ok: true; readonly contexts: readonly ContextFact[] } | { readonly ok: false };

/** The validated `statusCheckRollup.contexts.nodes` of one untruncated, error-free response, or null. */
function extractRollupContextNodes(stdout: string): readonly unknown[] | null {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return null;
  }
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return null;
  }
  // A response carrying `errors`, even with partial data, is not a read.
  if (isRecord(root) && 'errors' in root) {
    return null;
  }
  const data = isRecord(root) ? root.data : undefined;
  const repository = isRecord(data) ? data.repository : undefined;
  const object = isRecord(repository) ? repository.object : undefined;
  const rollup = isRecord(object) ? object.statusCheckRollup : undefined;
  const contexts = isRecord(rollup) ? rollup.contexts : undefined;
  if (!isRecord(contexts) || !Array.isArray(contexts.nodes)) {
    return null;
  }
  const pageInfo = contexts.pageInfo;
  if (!isRecord(pageInfo) || pageInfo.hasNextPage !== false || contexts.nodes.length >= PAGE_SIZE) {
    return null;
  }
  return contexts.nodes as unknown[];
}

function parseStatusContext(raw: Record<string, unknown>): ContextFact | null {
  if (typeof raw.context !== 'string' || typeof raw.state !== 'string') {
    return null;
  }
  const ok = raw.state === 'SUCCESS';
  return { kind: 'status', id: null, name: raw.context, appSlug: '', complete: ok, running: RUNNING_STATUS_STATES.has(raw.state), passing: ok, failed: false, skipped: false, red: RED_STATUS_STATES.has(raw.state), title: '', summary: '', rawSummary: null, required: null };
}

function parseCheckRun(raw: Record<string, unknown>): ContextFact | null {
  if (typeof raw.name !== 'string' || typeof raw.status !== 'string') {
    return null;
  }
  const complete = raw.status === 'COMPLETED';
  const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion : '';
  const suite = isRecord(raw.checkSuite) ? raw.checkSuite : {};
  const app = isRecord(suite.app) ? suite.app : {};
  return {
    kind: 'check-run',
    id: typeof raw.databaseId === 'number' && Number.isSafeInteger(raw.databaseId) ? raw.databaseId : null,
    name: raw.name,
    appSlug: typeof app.slug === 'string' ? app.slug : '',
    complete,
    running: RUNNING_CHECK_STATUSES.has(raw.status),
    passing: complete && PASSING_CONCLUSIONS.has(conclusion),
    failed: complete && conclusion === 'FAILURE',
    skipped: complete && conclusion === 'SKIPPED',
    red: complete && !NOT_RED_CHECK_CONCLUSIONS.has(conclusion),
    title: cleanText(raw.title, MAX_TEXT_CHARS),
    summary: cleanText(raw.summary, MAX_TEXT_CHARS),
    rawSummary: typeof raw.summary === 'string' ? raw.summary : null,
    required: typeof raw.isRequired === 'boolean' ? raw.isRequired : null,
  };
}

/** One rollup node as a `ContextFact`, or null when it is not a readable status context or check run. */
function parseContextNode(raw: unknown): ContextFact | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (raw.__typename === 'StatusContext') {
    return parseStatusContext(raw);
  }
  if (raw.__typename === 'CheckRun') {
    return parseCheckRun(raw);
  }
  return null;
}

function contextsOf(stdout: string): ContextRead {
  const nodes = extractRollupContextNodes(stdout);
  if (nodes === null) {
    return { ok: false };
  }
  const facts: ContextFact[] = [];
  for (const raw of nodes) {
    const fact = parseContextNode(raw);
    if (fact === null) {
      return { ok: false };
    }
    facts.push(fact);
  }
  return { ok: true, contexts: facts };
}

function issuesOfAnnotations(stdout: string, room: number): readonly CiQualityIssue[] {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return [];
  }
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(root)) {
    return [];
  }
  const issues: CiQualityIssue[] = [];
  for (const raw of root as unknown[]) {
    if (issues.length >= room) {
      break;
    }
    if (!isRecord(raw)) {
      continue;
    }
    const message = cleanText(raw.message, MAX_TEXT_CHARS);
    if (message === '') {
      continue;
    }
    const line = typeof raw.start_line === 'number' && Number.isSafeInteger(raw.start_line) && raw.start_line >= 0 ? raw.start_line : null;
    issues.push({ rule: cleanText(raw.title, MAX_RULE_CHARS), filePath: relativePathOf(raw.path), line, message });
  }
  return issues;
}

/**
 * Anything not complete, or not a plain success, failure or skip of a check run, is not provable: `unknown`.
 * A skipped check run is ignored, so skipped checks alone are still `unknown`.
 * A failing non-quality context is `other`; failing quality checks only, `quality-only`. While checks still run
 * the answer is `pending` when the settled ones alone read `quality-only`, because only then can waiting help.
 */
function classifyContexts(contexts: readonly ContextFact[], isQuality: (context: ContextFact) => boolean): CiFailureClass {
  const settled = contexts.filter((context) => !context.running);
  if (settled.length < contexts.length) {
    return classifyContexts(settled, isQuality) === 'quality-only' ? 'pending' : 'unknown';
  }
  if (contexts.some((context) => !context.complete)) {
    return 'unknown';
  }
  const notPassing = contexts.filter((context) => !context.passing && !context.skipped);
  if (notPassing.length === 0 || notPassing.some((context) => !context.failed)) {
    return 'unknown';
  }
  return notPassing.every(isQuality) ? 'quality-only' : 'other';
}

/** Bounded issue list for the failing quality runs, falling back to the check's own headline. */
async function collectQualityIssues(
  failedRuns: readonly ContextFact[],
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
  owner: string,
  repo: string,
  timeoutMs: number,
): Promise<readonly CiQualityIssue[]> {
  const issues: CiQualityIssue[] = [];
  for (const run of failedRuns) {
    if (issues.length >= MAX_CI_QUALITY_ISSUES) {
      break;
    }
    let found: readonly CiQualityIssue[] = [];
    if (run.id !== null) {
      const annotated = await runGh(['api', `repos/${owner}/${repo}/check-runs/${run.id}/annotations?per_page=${PAGE_SIZE}`], timeoutMs);
      found = annotated.exitCode === 0 ? issuesOfAnnotations(annotated.stdout, MAX_CI_QUALITY_ISSUES - issues.length) : [];
    }
    issues.push(...found);
    if (found.length === 0) {
      // No annotation: the check's own headline still names what failed.
      const headline = run.title !== '' ? run.title : run.summary;
      issues.push({ rule: cleanText(run.name, MAX_RULE_CHARS), filePath: null, line: null, message: headline === '' ? 'the check failed' : headline });
    }
  }
  return issues.slice(0, MAX_CI_QUALITY_ISSUES);
}

/** The only failed conditions that rate the pull request's new code without annotating a line. */
const RATING_CONDITIONS: ReadonlySet<string> = new Set([
  'Maintainability Rating on New Code',
  'Reliability Rating on New Code',
  'Security Rating on New Code',
]);

/**
 * The condition entries of a check run summary's `Failed conditions` section, or null when the summary
 * is missing, has no such section, or holds a line that is not a markdown condition entry.
 */
function failedConditionsOf(rawSummary: string | null): readonly string[] | null {
  if (rawSummary === null || rawSummary === '') {
    return null;
  }
  const at = rawSummary.indexOf('Failed conditions');
  if (at < 0) {
    return null;
  }
  const afterMarker = rawSummary.slice(at + 'Failed conditions'.length);
  const firstNewline = afterMarker.indexOf('\n');
  if (firstNewline < 0) {
    return null;
  }
  const conditions: string[] = [];
  for (const line of afterMarker.slice(firstNewline + 1).split('\n')) {
    const text = line.trim();
    if (text === '') {
      continue;
    }
    const entry = /^[-*•]?\s*\[([^\]]+)\]\([^)]*\)/.exec(text);
    if (entry === null) {
      return null;
    }
    conditions.push(entry[1].trim());
  }
  return conditions.length > 0 ? conditions : null;
}

/** The condition name without a leading quality grade, so `B Maintainability Rating on New Code` is the rating condition. */
function conditionNameOf(label: string): string {
  const graded = /^([A-F])\s+(.+)$/.exec(label);
  return graded === null ? label : graded[2];
}

/** True only when every failing quality run fails solely on the three new-code rating conditions. */
function isRatingOnlySummary(rawSummary: string | null): boolean {
  const conditions = failedConditionsOf(rawSummary);
  return conditions !== null && conditions.every((condition) => RATING_CONDITIONS.has(conditionNameOf(condition)));
}

/** One annotation placed on the pull request's side of a file, with a whole-number line range. */
interface PlacedAnnotation {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
}

type AnnotationPlacementRead = { readonly ok: false } | { readonly ok: true; readonly annotations: readonly PlacedAnnotation[] };

/**
 * The annotations of one check run as line-anchored placements. Not ok when the page is unreadable,
 * truncated, not an array, or holds an entry without a repository-relative path or a whole-number
 * `start_line` of at least 1.
 */
function annotationPlacementsOf(stdout: string): AnnotationPlacementRead {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return { ok: false };
  }
  const decoded = ANNOTATION_PAGE.decode(safeParse(stdout));
  if (!decoded.ok) {
    return { ok: false };
  }
  const placements: PlacedAnnotation[] = [];
  for (const raw of decoded.value) {
    const filePath = relativePathOf(raw.path);
    if (filePath === null) {
      return { ok: false };
    }
    const startLine = raw.start_line;
    const rawEnd = raw.end_line;
    const endLine = rawEnd !== undefined && rawEnd !== null && rawEnd >= startLine ? rawEnd : startLine;
    placements.push({ filePath, startLine, endLine });
  }
  return { ok: true, annotations: placements };
}

const HUNK_PATTERN = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** Parses a hunk header's new-side start and optional count, or null when either is not a safe integer. */
function hunkStartOf(match: RegExpExecArray): number | null {
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 1) {
    return null;
  }
  if (match[2] !== undefined) {
    const count = Number(match[2]);
    if (!Number.isSafeInteger(count) || count < 0) {
      return null;
    }
  }
  return start;
}

/** The new-side lines a unified diff hunk walk records as added, or null when a hunk header is unparseable. */
function addedLinesOfPatch(patch: string): ReadonlySet<number> | null {
  const added = new Set<number>();
  let line = 0;
  for (const text of patch.split('\n')) {
    if (text.startsWith('@@')) {
      const hunk = HUNK_PATTERN.exec(text);
      const start = hunk === null ? null : hunkStartOf(hunk);
      if (start === null) {
        return null;
      }
      line = start;
    } else if (line === 0) {
      continue; // file header lines before the first hunk
    } else if (text.startsWith('+')) {
      if (!Number.isSafeInteger(line)) {
        return null;
      }
      added.add(line);
      line += 1;
    } else if (text.startsWith('-')) {
      continue; // old-side lines do not move the new-side counter
    } else if (text.startsWith(' ')) {
      if (!Number.isSafeInteger(line)) {
        return null;
      }
      line += 1;
    }
  }
  return added;
}

type ChangedLinesRead = { readonly ok: false } | { readonly ok: true; readonly byFile: ReadonlyMap<string, ReadonlySet<number>> };

/**
 * The added new-side lines of the pull request's changed files. Not ok when the page is unreadable,
 * truncated, not an array, holds an invalid filename, or an annotated file's entry has no string
 * `patch`, an unparseable hunk or appears more than once.
 */
function changedLinesOfFiles(stdout: string, annotated: ReadonlySet<string>): ChangedLinesRead {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return { ok: false };
  }
  const decoded = PR_FILES_PAGE.decode(safeParse(stdout));
  if (!decoded.ok) {
    return { ok: false };
  }
  const byFile = new Map<string, ReadonlySet<number>>();
  for (const raw of decoded.value) {
    const filePath = relativePathOf(raw.filename);
    if (filePath === null) {
      return { ok: false };
    }
    if (!annotated.has(filePath)) {
      continue; // only an annotated file's own entry carries the patch that matters
    }
    if (byFile.has(filePath)) {
      return { ok: false };
    }
    if (typeof raw.patch !== 'string') {
      return { ok: false };
    }
    const added = addedLinesOfPatch(raw.patch);
    if (added === null) {
      return { ok: false };
    }
    byFile.set(filePath, added);
  }
  return { ok: true, byFile };
}

/** Whether any placed annotation's line range covers an added line of its own file. */
function annotationHitsAddedLine(annotations: readonly PlacedAnnotation[], byFile: ReadonlyMap<string, ReadonlySet<number>>): boolean {
  for (const annotation of annotations) {
    const added = byFile.get(annotation.filePath);
    if (added === undefined) {
      continue;
    }
    for (const line of added) {
      if (line >= annotation.startLine && line <= annotation.endLine) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether any failing quality check annotates a line the pull request changed. `none` only when every
 * failing run's summary names rating conditions alone and no complete annotation page overlaps a
 * complete patch page; every doubt reads `unknown`.
 */
async function qualityOnChangedLinesOf(
  failedRuns: readonly ContextFact[],
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
  owner: string,
  repo: string,
  pullRequestNumber: number,
  timeoutMs: number,
): Promise<QualityOnChangedLines> {
  if (failedRuns.length === 0) {
    return 'unknown';
  }
  const ratingOnly = failedRuns.every((run) => isRatingOnlySummary(run.rawSummary));
  const placements: PlacedAnnotation[] = [];
  for (const run of failedRuns) {
    if (run.id === null) {
      return 'unknown';
    }
    const annotated = await runGh(['api', `repos/${owner}/${repo}/check-runs/${run.id}/annotations?per_page=${PAGE_SIZE}`], timeoutMs);
    if (annotated.exitCode !== 0) {
      return 'unknown';
    }
    const read = annotationPlacementsOf(annotated.stdout);
    if (!read.ok || read.annotations.length === 0) {
      return 'unknown';
    }
    placements.push(...read.annotations);
  }
  const files = await runGh(['api', `repos/${owner}/${repo}/pulls/${pullRequestNumber}/files?per_page=${PAGE_SIZE}`], timeoutMs);
  if (files.exitCode !== 0) {
    return 'unknown';
  }
  const annotatedFiles = new Set(placements.map((placement) => placement.filePath));
  const changed = changedLinesOfFiles(files.stdout, annotatedFiles);
  if (!changed.ok) {
    return 'unknown';
  }
  if (annotationHitsAddedLine(placements, changed.byFile)) {
    return 'some';
  }
  return ratingOnly ? 'none' : 'unknown';
}

/** Whether any failing quality check is required on the pull request; `unknown` when one did not answer. */
function qualityCheckRequiredOf(failedRuns: readonly ContextFact[]): boolean | 'unknown' {
  if (failedRuns.some((run) => run.required === true)) {
    return true;
  }
  return failedRuns.every((run) => run.required === false) ? false : 'unknown';
}

/** One `gh api` call: its text, or null when the forge refused it. A throw is the caller's to settle. */
type GhApiRead = (args: readonly string[]) => Promise<string | null>;

async function rerunRunsAt(gh: GhApiRead, repository: string, headSha: string): Promise<readonly RerunRunFact[] | null> {
  const text = await gh(
    [`repos/${repository}/actions/workflows/gate.yml/runs?head_sha=${headSha}&event=pull_request&per_page=${PAGE_SIZE}`, '--jq', GATE_RUNS_JQ],
  );
  return text === null ? null : rerunRunsOf(text, headSha, repository);
}

/** Whether the forge took the POST; a throw counts as refused, because the request may still have arrived. */
async function postRerun(gh: GhApiRead, repository: string, runId: number): Promise<boolean> {
  try {
    return (await gh(['--method', 'POST', `repos/${repository}/actions/runs/${runId}/rerun-failed-jobs`])) !== null;
  } catch {
    return false;
  }
}

/** Reruns the failed jobs of a completed first attempt when they explain every red context. */
async function rerunFirstAttempt(
  gh: GhApiRead,
  repository: string,
  headSha: string,
  runId: number,
  red: readonly ContextFact[],
): Promise<RerunFailedJobsOnceResult> {
  const text = await gh([`repos/${repository}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE_SIZE}`, '--jq', GATE_JOBS_JQ]);
  const jobs = text === null ? null : rerunJobsOf(text, headSha);
  if (jobs === null) {
    return { outcome: 'unknown' };
  }
  const rerunnable = new Set(jobs.filter((job) => RERUNNABLE_JOB_CONCLUSIONS.has(job.conclusion)).map((job) => job.name));
  if (!red.every((context) => rerunnable.has(context.name))) {
    return { outcome: 'not-eligible' };
  }
  if (await postRerun(gh, repository, runId)) {
    return { outcome: 'rerunning' };
  }
  // Only the run that was asked for proves the rerun; another run of the same head may also be past attempt 1.
  const after = await rerunRunsAt(gh, repository, headSha);
  const target = after?.find((run) => run.id === runId);
  return { outcome: target !== undefined && target.attempt > 1 ? 'rerunning' : 'unknown' };
}

export class CiFailureDetailsAdapter implements CiFailureDetailsPort {
  constructor(private readonly options: CiFailureDetailsAdapterOptions = {}) {}

  async readHeadCiFailureDetails({ headSha, pullRequestNumber }: ReadHeadCiFailureDetailsRequest): Promise<HeadCiFailureDetails> {
    const unknown: HeadCiFailureDetails = { headSha, failureClass: 'unknown', issues: [] };
    const { owner, repo, runGh } = this.options;
    if (!HEAD_PATTERN.test(headSha) || runGh === undefined || !isValidRepositorySegment(owner) || !isValidRepositorySegment(repo)) {
      return unknown;
    }
    const asksAboutPullRequest = pullRequestNumber !== undefined;
    const pullRequest =
      asksAboutPullRequest && Number.isSafeInteger(pullRequestNumber) && pullRequestNumber >= 1 ? pullRequestNumber : null;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const names = this.options.qualityCheckNames ?? DEFAULT_QUALITY_NAMES;
    const slugs = this.options.qualityAppSlugs ?? DEFAULT_QUALITY_APP_SLUGS;
    const isQuality = (context: ContextFact): boolean =>
      context.kind === 'check-run' && (names.includes(context.name) || (context.appSlug !== '' && slugs.includes(context.appSlug)));
    let classified: { readonly classification: 'quality-only' | 'pending'; readonly issues: readonly CiQualityIssue[] } | null = null;
    try {
      const listed = await runGh(
        [
          'api',
          'graphql',
          '-f',
          `query=${pullRequest === null ? CONTEXTS_QUERY : CONTEXTS_QUERY_WITH_PR}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-f',
          `oid=${headSha}`,
          ...(pullRequest === null ? [] : ['-F', `pr:=${pullRequest}`]),
        ],
        timeoutMs,
      );
      if (listed.exitCode !== 0) {
        return unknown;
      }
      const read = contextsOf(listed.stdout);
      if (!read.ok) {
        return unknown;
      }
      const classification = classifyContexts(read.contexts, isQuality);
      if (classification !== 'quality-only' && classification !== 'pending') {
        return { headSha, failureClass: classification, issues: [] };
      }
      const failedQuality = read.contexts.filter((context) => context.failed && isQuality(context));
      classified = { classification, issues: [] };
      const issues =
        classification === 'pending'
          ? []
          : await collectQualityIssues(read.contexts.filter((context) => context.failed), runGh, owner, repo, timeoutMs);
      classified = { classification, issues };
      if (!asksAboutPullRequest) {
        return { headSha, failureClass: classification, issues };
      }
      if (pullRequest === null) {
        return { headSha, failureClass: classification, issues, qualityOnChangedLines: 'unknown', qualityCheckRequired: 'unknown' };
      }
      const qualityOnChangedLines = await qualityOnChangedLinesOf(failedQuality, runGh, owner, repo, pullRequest, timeoutMs);
      return { headSha, failureClass: classification, issues, qualityOnChangedLines, qualityCheckRequired: qualityCheckRequiredOf(failedQuality) };
    } catch {
      if (classified !== null && asksAboutPullRequest) {
        return {
          headSha,
          failureClass: classified.classification,
          issues: classified.issues,
          qualityOnChangedLines: 'unknown',
          qualityCheckRequired: 'unknown',
        };
      }
      return unknown;
    }
  }

  /** The red contexts a rerun may cover: red check runs of the workflow's own app, never the audits. */
  private rerunnableRedContexts(contexts: readonly ContextFact[]): readonly ContextFact[] | null {
    const red = contexts.filter((context) => context.red);
    if (red.length === 0) {
      return null;
    }
    for (const context of red) {
      if (context.kind !== 'check-run' || NEVER_RERUN_NAMES.has(context.name)) {
        return null;
      }
      if (context.appSlug !== RERUNNABLE_APP_SLUG) {
        return null;
      }
    }
    return red;
  }

  async rerunFailedJobsOnce({ headSha }: RerunFailedJobsOnceRequest): Promise<RerunFailedJobsOnceResult> {
    const notEligible: RerunFailedJobsOnceResult = { outcome: 'not-eligible' };
    const unreadable: RerunFailedJobsOnceResult = { outcome: 'unknown' };
    const { owner, repo, runGh } = this.options;
    if (!HEAD_PATTERN.test(headSha) || runGh === undefined || !isValidRepositorySegment(owner) || !isValidRepositorySegment(repo)) {
      return unreadable;
    }
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const repository = `${owner}/${repo}`;
    const gh: GhApiRead = async (args) => {
      const answer = await runGh(['api', ...args], timeoutMs);
      return answer.exitCode === 0 ? answer.stdout : null;
    };
    try {
      const listed = await gh(['graphql', '-f', `query=${CONTEXTS_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-f', `oid=${headSha}`]);
      const read = listed === null ? null : contextsOf(listed);
      if (read?.ok !== true) {
        return unreadable;
      }
      const red = this.rerunnableRedContexts(read.contexts);
      if (red === null) {
        return notEligible;
      }
      const runs = await rerunRunsAt(gh, repository, headSha);
      if (runs === null) {
        return unreadable;
      }
      const newest = runs.reduce<RerunRunFact | null>((best, run) => (best === null || run.id > best.id ? run : best), null);
      if (newest === null) {
        return notEligible;
      }
      if (!newest.completed) {
        return { outcome: newest.attempt === 1 ? 'still-running' : 'rerunning' };
      }
      // Once per head, not per run: a reopened pull request starts another first attempt at the same head.
      return runs.some((run) => run.attempt > 1) ? notEligible : await rerunFirstAttempt(gh, repository, headSha, newest.id, red);
    } catch {
      return unreadable;
    }
  }
}
