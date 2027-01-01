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
 * A read for a fix round lists what failed so far whatever the class: the issues of the failed quality
 * checks and the names of the other red checks, both from the same rollup, also while other checks still run.
 * `rerunFailedJobsOnce` is the one write: it asks the forge to rerun the failed jobs of a completed first attempt.
 * When the request names a positive-integer pull request and the class is `quality-only` or `pending`, the answer
 * also says whether a failing quality check is required there, and whether its annotations hit lines the pull
 * request added; `none` needs rating-only failed conditions, complete annotations, complete patches and no overlap,
 * `none` and `some` need the pull request to still have the head that was asked about, and every doubt reads
 * `unknown`.
 * A read with an attestation rule also says whether every check the rule names is listed and passed, from the same
 * rollup, and leaves one pending commit status out once the forge shows that the named poster set it.
 * Output is bounded, control, bidi and zero-width characters are stripped, nothing is executed, and
 * credentials stay in the host-bound `runGh` delegate. The rollup answer is read through a strict
 * schema: an unknown key, a reserved key, a wrong type, a missing field or a second page is refused
 * instead of half-read.
 */

import { types } from 'node:util';

import { createCodec } from '@fleet/shared';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import {
  MAX_CI_FAILED_CHECKS,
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
/** The head answer is one commit id: more bytes than that are refused before the text is matched. */
const MAX_HEAD_BYTES = 128;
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

/**
 * The gate runs of one head, projected to exactly the fields the rerun reads. The forge answers a renamed repository
 * under its old name too, but always names it by the new one, so a fork is told by the run's own two repositories.
 */
const GATE_RUNS_JQ =
  '{total: .total_count, runs: [.workflow_runs[] | {id, run_attempt, status, conclusion, head_sha, event, path, head_repository: .head_repository.full_name, base_repository: .repository.full_name}]}';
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
            head_repository: { kind: 'string', maxLength: 300 },
            base_repository: { kind: 'string', maxLength: 300 },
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

/**
 * The app of a check run's suite, read strictly: the suite holds exactly `app` and the app exactly
 * `slug`, so an unknown key, a reserved key or a wrong type is refused instead of half-read.
 */
const CHECK_SUITE_APP = createCodec(
  'ci-failure-check-suite-app',
  {
    kind: 'object',
    exact: true,
    fields: {
      app: {
        optional: {
          kind: 'nullable',
          of: {
            kind: 'object',
            exact: true,
            fields: { slug: { optional: { kind: 'nullable', of: { kind: 'string' } } } },
          },
        },
      },
    },
  },
  { isProxy: types.isProxy },
);

/**
 * One rollup node: the projected fields of a check run or a status context, and nothing else, so an
 * unknown key, a reserved key, a wrong type or a missing field is refused instead of half-read. The
 * suite's own shape is read by `CHECK_SUITE_APP`, which the shared schema depth cannot hold here.
 */
const ROLLUP_NODES = createCodec(
  'ci-failure-rollup-nodes',
  {
    kind: 'array',
    maxItems: PAGE_SIZE - 1,
    items: {
      kind: 'object',
      exact: true,
      fields: {
        __typename: { kind: 'enum', values: ['CheckRun', 'StatusContext'] },
        databaseId: { optional: { kind: 'nullable', of: { kind: 'integer' } } },
        name: { optional: { kind: 'string' } },
        status: { optional: { kind: 'string' } },
        conclusion: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        title: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        summary: { optional: { kind: 'nullable', of: { kind: 'string' } } },
        isRequired: { optional: { kind: 'nullable', of: { kind: 'boolean' } } },
        context: { optional: { kind: 'string' } },
        state: { optional: { kind: 'string' } },
        checkSuite: { optional: { kind: 'nullable', of: { kind: 'open-object', fields: {} } } },
      },
    },
  },
  { isProxy: types.isProxy },
);

/** One rollup node as the strict node schema decoded it. */
interface RollupNode {
  readonly __typename: 'CheckRun' | 'StatusContext';
  readonly databaseId?: number | null;
  readonly name?: string;
  readonly status?: string;
  readonly conclusion?: string | null;
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly isRequired?: boolean | null;
  readonly context?: string;
  readonly state?: string;
  readonly checkSuite?: Record<string, never> | null;
}

/** The keys a check run node may carry; every other key belongs to another kind of node. */
const CHECK_RUN_KEYS: ReadonlySet<string> = new Set([
  '__typename',
  'databaseId',
  'name',
  'status',
  'conclusion',
  'title',
  'summary',
  'isRequired',
  'checkSuite',
]);
/** The keys a status context node may carry; every other key belongs to another kind of node. */
const STATUS_CONTEXT_KEYS: ReadonlySet<string> = new Set(['__typename', 'context', 'state']);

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
 * The pull request runs of this workflow and head, without a fork's, or null when the list is unreadable or incomplete,
 * or holds an ended run without a conclusion.
 */
function rerunRunsOf(stdout: string, headSha: string): readonly RerunRunFact[] | null {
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
    if (run.head_sha !== headSha || run.event !== 'pull_request' || run.path !== RERUN_WORKFLOW_PATH || run.head_repository !== run.base_repository) {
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

type ContextRead = { readonly ok: true; readonly oid: unknown; readonly contexts: readonly ContextFact[] } | { readonly ok: false };

/**
 * The value of a plain record at `key`, when the record carries only `keys`; null when the record is
 * not plain, carries another key (a reserved one included), or has no such key.
 */
function strictFieldOf(value: unknown, keys: readonly string[], key: string): unknown {
  if (!isRecord(value)) {
    return null;
  }
  for (const name of Object.keys(value)) {
    if (!keys.includes(name)) {
      return null;
    }
  }
  return Object.hasOwn(value, key) ? value[key] : null;
}

/**
 * The `statusCheckRollup.contexts.nodes` of the answer, or null when a level of the answer is not the
 * plain record it must be, carries a key it must not, or the page is not the last one. The chain below
 * is the shape of the answer: data → repository → object → statusCheckRollup → contexts → pageInfo and
 * nodes. The envelope is walked level by level: the shared schema depth does not reach the nesting of
 * a GraphQL answer.
 */
function rollupNodesOf(root: unknown): { readonly oid: unknown; readonly nodes: readonly unknown[] } | null {
  const data = strictFieldOf(root, ['data'], 'data');
  const repository = strictFieldOf(data, ['repository'], 'repository');
  const object = strictFieldOf(repository, ['object'], 'object');
  const rollup = strictFieldOf(object, ['oid', 'statusCheckRollup'], 'statusCheckRollup');
  const contexts = strictFieldOf(rollup, ['contexts'], 'contexts');
  const pageInfo = strictFieldOf(contexts, ['pageInfo', 'nodes'], 'pageInfo');
  const nodes = strictFieldOf(contexts, ['pageInfo', 'nodes'], 'nodes');
  const hasNextPage = strictFieldOf(pageInfo, ['hasNextPage'], 'hasNextPage');
  if (hasNextPage !== false || !Array.isArray(nodes)) {
    return null;
  }
  return { oid: strictFieldOf(object, ['oid', 'statusCheckRollup'], 'oid'), nodes };
}

/** The app slug of a check run's suite, or null when the suite is not readable as it must be. */
function appSlugOf(node: RollupNode, rawNode: unknown): string | null {
  if (node.checkSuite === undefined || node.checkSuite === null) {
    return '';
  }
  const suite = isRecord(rawNode) ? rawNode['checkSuite'] : undefined;
  const decoded = CHECK_SUITE_APP.decode(suite);
  if (!decoded.ok) {
    return null;
  }
  const slug = decoded.value.app?.slug;
  return typeof slug === 'string' ? slug : '';
}

/** Whether a node carries only the keys its own kind may carry; another kind's key is malformed. */
function onlyKeysOf(node: RollupNode, allowed: ReadonlySet<string>): boolean {
  return Object.keys(node).every((key) => allowed.has(key));
}

function parseStatusContext(node: RollupNode): ContextFact | null {
  if (!onlyKeysOf(node, STATUS_CONTEXT_KEYS) || typeof node.context !== 'string' || typeof node.state !== 'string') {
    return null;
  }
  const ok = node.state === 'SUCCESS';
  return { kind: 'status', id: null, name: node.context, appSlug: '', complete: ok, running: RUNNING_STATUS_STATES.has(node.state), passing: ok, failed: false, skipped: false, red: RED_STATUS_STATES.has(node.state), title: '', summary: '', rawSummary: null, required: null };
}

function parseCheckRun(node: RollupNode, rawNode: unknown): ContextFact | null {
  if (!onlyKeysOf(node, CHECK_RUN_KEYS) || typeof node.name !== 'string' || typeof node.status !== 'string') {
    return null;
  }
  const appSlug = appSlugOf(node, rawNode);
  if (appSlug === null) {
    return null;
  }
  const complete = node.status === 'COMPLETED';
  const conclusion = typeof node.conclusion === 'string' ? node.conclusion : '';
  return {
    kind: 'check-run',
    id: typeof node.databaseId === 'number' ? node.databaseId : null,
    name: node.name,
    appSlug,
    complete,
    running: RUNNING_CHECK_STATUSES.has(node.status),
    passing: complete && PASSING_CONCLUSIONS.has(conclusion),
    failed: complete && conclusion === 'FAILURE',
    skipped: complete && conclusion === 'SKIPPED',
    red: complete && !NOT_RED_CHECK_CONCLUSIONS.has(conclusion),
    title: cleanText(node.title, MAX_TEXT_CHARS),
    summary: cleanText(node.summary, MAX_TEXT_CHARS),
    rawSummary: typeof node.summary === 'string' ? node.summary : null,
    required: typeof node.isRequired === 'boolean' ? node.isRequired : null,
  };
}

/** One rollup node as a `ContextFact`, or null when it is not a readable status context or check run. */
function parseContextNode(node: RollupNode, rawNode: unknown): ContextFact | null {
  if (node.__typename === 'StatusContext') {
    return parseStatusContext(node);
  }
  if (node.__typename === 'CheckRun') {
    return parseCheckRun(node, rawNode);
  }
  return null;
}

/** The longest text a schema string holds; a longer check summary or file patch is no malformed answer. */
const SCHEMA_TEXT_MAX_CHARS = 16_384;

function isLongText(value: unknown): value is string {
  return typeof value === 'string' && value.length > SCHEMA_TEXT_MAX_CHARS;
}

/**
 * The node as the strict schema reads it: a non-boolean `isRequired` is the forge not answering
 * whether the check is required, and a summary too long for the schema counts as no summary, so both
 * read as null there; every other key stays as it was sent.
 */
function nodeForSchema(node: unknown): unknown {
  if (!isRecord(node)) {
    return node;
  }
  const answer = Object.hasOwn(node, 'isRequired') ? node['isRequired'] : null;
  return {
    ...node,
    ...(answer === null || typeof answer === 'boolean' ? {} : { isRequired: null }),
    ...(isLongText(node['summary']) ? { summary: null } : {}),
  };
}

/**
 * The contexts of one untruncated, error-free answer, every node read through the strict node schema;
 * not ok when the answer is unreadable, truncated, or holds a node that is not a readable context.
 */
function contextsOf(stdout: string): ContextRead {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_STDOUT_BYTES) {
    return { ok: false };
  }
  const rollup = rollupNodesOf(safeParse(stdout));
  if (rollup === null) {
    return { ok: false };
  }
  const rawNodes = rollup.nodes;
  const decoded = ROLLUP_NODES.decode(rawNodes.map(nodeForSchema));
  if (!decoded.ok) {
    return { ok: false };
  }
  const facts: ContextFact[] = [];
  for (let index = 0; index < decoded.value.length; index += 1) {
    const node = decoded.value[index];
    const rawNode = rawNodes[index];
    if (node === undefined || rawNode === undefined) {
      return { ok: false };
    }
    const fact = parseContextNode(node, rawNode);
    if (fact === null) {
      return { ok: false };
    }
    facts.push(fact);
  }
  return { ok: true, oid: rollup.oid, contexts: facts };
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

/** The rollup contexts of one head, asked with the pull request number when there is one; a refused call is not ok. */
async function readRollup(
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
  owner: string,
  repo: string,
  headSha: string,
  pullRequest: number | null,
  timeoutMs: number,
): Promise<ContextRead> {
  const query = pullRequest === null ? CONTEXTS_QUERY : CONTEXTS_QUERY_WITH_PR;
  const listed = await runGh(
    [
      'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-f', `oid=${headSha}`,
      ...(pullRequest === null ? [] : ['-F', `pr=${pullRequest}`]),
    ],
    timeoutMs,
  );
  return listed.exitCode === 0 ? contextsOf(listed.stdout) : { ok: false };
}

type AttestationRule = NonNullable<ReadHeadCiFailureDetailsRequest['attestation']>;

const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
const MAX_MUST_PASS_APPS = 16;

/** A rule that names one of these as a check or an app is refused. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** One own data property, never running a getter or a Proxy trap; `ok` is false for either of those. */
function ownDataOf(source: unknown, key: string): { readonly ok: boolean; readonly value?: unknown } {
  if (typeof source !== 'object' || source === null || types.isProxy(source)) {
    return { ok: false };
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) {
    return { ok: true };
  }
  return 'value' in descriptor ? { ok: true, value: descriptor.value } : { ok: false };
}

/**
 * The app of each app-named check of the rule, by check name: empty when the rule has no such field, and null
 * when it has one that is unusable (an empty list included), which makes the whole rule not passed.
 */
function namedAppsOf(attestation: AttestationRule): ReadonlyMap<string, string> | null {
  const apps = new Map<string, string>();
  const field = ownDataOf(attestation, 'mustPassApps');
  if (!field.ok) {
    return null;
  }
  const raw = field.value;
  if (raw === undefined) {
    return apps;
  }
  if (types.isProxy(raw) || !Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MUST_PASS_APPS) {
    return null;
  }
  for (let index = 0; index < raw.length; index += 1) {
    const entry = ownDataOf(raw, String(index)).value;
    const context = ownDataOf(entry, 'context').value;
    const appSlug = ownDataOf(entry, 'appSlug').value;
    if (!isNewCheckName(context, attestation.mustPass, apps) || !isAppSlug(appSlug)) {
      return null;
    }
    apps.set(context, appSlug);
  }
  return apps;
}

function isNewCheckName(value: unknown, mustPass: readonly string[], seen: ReadonlyMap<string, string>): value is string {
  return typeof value === 'string' && mustPass.includes(value) && !seen.has(value) && !RESERVED_NAMES.has(value);
}

function isAppSlug(value: unknown): value is string {
  return typeof value === 'string' && APP_SLUG_PATTERN.test(value) && !RESERVED_NAMES.has(value);
}

/** True only when the answer shows no check run at all under the asked name. */
function hasNoCheckRun(payload: unknown): boolean {
  return isRecord(payload) && payload['total_count'] === 0;
}

/** The newest commit status of this context (the forge lists newest first) is pending and by this login. */
function isOwnPendingStatus(payload: unknown, context: string, posterLogin: string): boolean {
  const latest: unknown = Array.isArray(payload) ? payload.find((item: unknown) => isRecord(item) && item['context'] === context) : undefined;
  if (!isRecord(latest) || latest['state'] !== 'pending') {
    return false;
  }
  const creator = latest['creator'];
  return isRecord(creator) && creator['login'] === posterLogin;
}

/**
 * The contexts without the rule's pending status, by the same proof the CI state read asks for: the name is listed
 * once, as a pending commit status, no check run carries it and the named poster set it. Any doubt keeps it, so the
 * head still reads as running.
 */
async function withoutOwnPendingStatus(
  contexts: readonly ContextFact[],
  ignore: AttestationRule['ignorePendingStatus'],
  gh: GhApiRead,
  commitPath: string,
): Promise<readonly ContextFact[]> {
  if (ignore === undefined) {
    return contexts;
  }
  const named = contexts.filter((context) => context.name === ignore.context);
  const own = named[0];
  if (named.length !== 1 || own === undefined || own.kind !== 'status' || !own.running) {
    return contexts;
  }
  const runs = await gh([`${commitPath}/check-runs?check_name=${encodeURIComponent(ignore.context)}&filter=all`]);
  if (runs === null || !hasNoCheckRun(safeParse(runs))) {
    return contexts;
  }
  const statuses = await gh([`${commitPath}/statuses?per_page=${PAGE_SIZE}`]);
  return statuses !== null && isOwnPendingStatus(safeParse(statuses), ignore.context, ignore.posterLogin)
    ? contexts.filter((context) => context !== own)
    : contexts;
}

/** The contexts that count for this read, or null when the rollup is unreadable or, for an attestation, not shown to be this head's. */
async function countedContextsOf(
  read: ContextRead,
  attestation: AttestationRule | undefined,
  headSha: string,
  gh: GhApiRead,
  commitPath: string,
): Promise<readonly ContextFact[] | null> {
  if (!read.ok) {
    return null;
  }
  if (attestation === undefined) {
    return read.contexts;
  }
  return read.oid === headSha ? await withoutOwnPendingStatus(read.contexts, attestation.ignorePendingStatus, gh, commitPath) : null;
}

/**
 * Whether every check the rule names is listed and passed each time it is listed; a skipped one is not passed.
 * Where the rule names an app, each listed one must also be a check run of that app.
 */
function mustPassField(contexts: readonly ContextFact[], attestation: AttestationRule | undefined): { readonly mustPassPassed?: boolean } {
  if (attestation === undefined) {
    return {};
  }
  const apps = namedAppsOf(attestation);
  if (apps === null) {
    return { mustPassPassed: false };
  }
  const { mustPass } = attestation;
  const passed = (name: string): boolean => {
    const named = contexts.filter((context) => context.name === name);
    const app = apps.get(name);
    const byApp = (context: ContextFact): boolean => app === undefined || (context.kind === 'check-run' && context.appSlug === app);
    return named.length > 0 && named.every((context) => context.passing && byApp(context));
  };
  return { mustPassPassed: mustPass.length > 0 && mustPass.every(passed) };
}

/** The same calls, but a throw reads as a refused call, so what was already read is kept. */
function refusingOnThrow(
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
): (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult> {
  return async (args, timeoutMs) => {
    try {
      return await runGh(args, timeoutMs);
    } catch {
      return { exitCode: 1, stdout: '', stderr: '' };
    }
  };
}

/** The names of the red contexts that are not a failed quality check: cleaned, without repeats, bounded; no field when there is none. */
function failedChecksField(contexts: readonly ContextFact[], isQuality: (context: ContextFact) => boolean): { readonly failedChecks?: readonly string[] } {
  const names = contexts
    .filter((context) => context.red && !(context.failed && isQuality(context)))
    .map((context) => cleanText(context.name, MAX_RULE_CHARS))
    .filter((name) => name !== '');
  return names.length > 0 ? { failedChecks: [...new Set(names)].slice(0, MAX_CI_FAILED_CHECKS) } : {};
}

/** The only failed conditions that rate the pull request's new code without annotating a line. */
const RATING_CONDITIONS: ReadonlySet<string> = new Set([
  'Maintainability Rating on New Code',
  'Reliability Rating on New Code',
  'Security Rating on New Code',
]);

/** The line that opens the section: the marker alone, so running text that mentions it opens nothing. */
const FAILED_CONDITIONS_LINE = /^Failed conditions:?$/;
/** The link the quality check puts behind its conditions; nothing after it belongs to the section. */
const ANALYSIS_LINK_START = '[See analysis details';
/**
 * One condition entry: an optional bullet, an optional icon, a link whose label is the condition, and
 * at most a requirement note. The whole line must match, so trailing text that names another
 * condition is not read as the rating condition alone.
 */
const CONDITION_ENTRY = /^(?:[-*•]\s+)?(?:!\[[^\]]*\]\([^()]*\)\s*)?\[([^\]]+)\]\([^()]+\)(?:\s*\(required\b[^()]*\))?$/i;

/**
 * The condition entries of a check run summary's `Failed conditions` section, or null when the summary
 * is missing, does not have exactly one such section, or the section holds a line that is no entry.
 */
function failedConditionsOf(rawSummary: string | null): readonly string[] | null {
  const lines = (rawSummary ?? '').split('\n').map((line) => line.trim());
  const at = lines.findIndex((line) => FAILED_CONDITIONS_LINE.test(line));
  if (at < 0 || lines.slice(at + 1).some((line) => FAILED_CONDITIONS_LINE.test(line))) {
    return null;
  }
  const conditions: string[] = [];
  for (const text of lines.slice(at + 1)) {
    if (text.startsWith(ANALYSIS_LINK_START)) {
      break;
    }
    if (text === '') {
      continue;
    }
    const entry = CONDITION_ENTRY.exec(text);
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

const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface HunkRange {
  readonly start: number;
  readonly oldCount: number;
  readonly newCount: number;
}

/**
 * The parsed unified diff hunk header, or null when a number of the header is not a safe integer or
 * when the new side does not start at a line of at least 1. A count the header leaves out is one
 * line, as the unified diff format reads it.
 */
function hunkRangeOf(match: RegExpExecArray): HunkRange | null {
  const oldStart = Number(match[1]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  if (!Number.isSafeInteger(oldStart) || oldStart < 0 || !Number.isSafeInteger(oldCount) || oldCount < 0) {
    return null;
  }
  if (!Number.isSafeInteger(newStart) || newStart < 1 || !Number.isSafeInteger(newCount) || newCount < 0) {
    return null;
  }
  return { start: newStart, oldCount, newCount };
}

/**
 * The new-side lines a unified diff hunk walk records as added, or null when a hunk header is
 * unparseable, a hunk does not contain the lines its header declares, the patch names no hunk at
 * all, or a line inside a hunk cannot be read. Inside a hunk a line carries one of the four markers
 * (`+`, `-`, a space or a backslash); the empty text after the patch's final line feed is the end of
 * the patch, but any other line leaves the walk unable to number the lines after it, so the patch is
 * not read at all.
 */
function addedLinesOfPatch(patch: string): ReadonlySet<number> | null {
  const added = new Set<number>();
  let line = 0;
  let hunks = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  const texts = patch.split('\n');
  for (const [index, text] of texts.entries()) {
    if (text.startsWith('@@')) {
      if (inHunk && (oldLeft !== 0 || newLeft !== 0)) {
        return null; // the previous hunk ended before the line counts its header declares
      }
      const hunk = HUNK_PATTERN.exec(text);
      const range = hunk === null ? null : hunkRangeOf(hunk);
      if (range === null) {
        return null;
      }
      line = range.start;
      oldLeft = range.oldCount;
      newLeft = range.newCount;
      inHunk = true;
      hunks += 1;
    } else if (!inHunk) {
      continue; // file header lines before the first hunk
    } else if (text === '') {
      if (index !== texts.length - 1) {
        return null; // an empty line inside a hunk: the lines after it cannot be numbered
      }
      continue; // the empty text after the patch's final line feed
    } else if (text.startsWith('+')) {
      if (!Number.isSafeInteger(line) || newLeft <= 0) {
        return null;
      }
      added.add(line);
      line += 1;
      newLeft -= 1;
    } else if (text.startsWith('-')) {
      if (oldLeft <= 0) {
        return null;
      }
      oldLeft -= 1; // old-side lines do not move the new-side counter
    } else if (text.startsWith(' ')) {
      if (!Number.isSafeInteger(line) || oldLeft <= 0 || newLeft <= 0) {
        return null;
      }
      line += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else if (text.startsWith('\\')) {
      continue; // the no-newline marker of the line above it
    } else {
      return null; // a line inside a hunk that carries no marker
    }
  }
  if (hunks === 0 || oldLeft !== 0 || newLeft !== 0) {
    return null;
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
  const page = safeParse(stdout);
  if (!Array.isArray(page)) {
    return { ok: false };
  }
  // A patch longer than a schema string is checked as an empty one and read from the page itself.
  const patches = page.map((entry: unknown) => (isRecord(entry) ? entry['patch'] : undefined));
  const decoded = PR_FILES_PAGE.decode(page.map((entry: unknown, index) => (isLongText(patches[index]) ? { ...(entry as object), patch: '' } : entry)));
  if (!decoded.ok) {
    return { ok: false };
  }
  const byFile = new Map<string, ReadonlySet<number>>();
  for (const [index, raw] of decoded.value.entries()) {
    const patch = patches[index];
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
    if (typeof patch !== 'string') {
      return { ok: false };
    }
    const added = addedLinesOfPatch(patch);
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
 * The commit id one answer names, or null when the text is not one commit id: the answer is one line,
 * and a line that is not 40 lowercase hex characters names no commit. An answer that is not text at
 * all names no commit either, and never leaves this reader as an error.
 */
function headShaOf(stdout: unknown): string | null {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > MAX_HEAD_BYTES) {
    return null;
  }
  const text = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  return HEAD_PATTERN.test(text) ? text : null;
}

/**
 * The head the pull request has now, or null when the forge refuses the call or answers with
 * anything but one commit id.
 */
async function readPullRequestHead(
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
  owner: string,
  repo: string,
  pullRequestNumber: number,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const answer = await runGh(['api', `repos/${owner}/${repo}/pulls/${pullRequestNumber}`, '--jq', '.head.sha'], timeoutMs);
    return answer.exitCode === 0 ? headShaOf(answer.stdout) : null;
  } catch {
    return null; // a throw is settled here so the caller's other fields stay as they were
  }
}

/**
 * Whether any failing quality check annotates a line the pull request changed. `none` only when every
 * failing run's summary names rating conditions alone and no complete annotation page overlaps a
 * complete patch page; `some` only when such an overlap is there. Both need the pull request to still
 * have the head that was asked about, because the changed files belong to the head the pull request has
 * now; every doubt reads `unknown`.
 */
async function qualityOnChangedLinesOf(
  failedRuns: readonly ContextFact[],
  runGh: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>,
  owner: string,
  repo: string,
  pullRequestNumber: number,
  headSha: string,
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
  const overlap = annotationHitsAddedLine(placements, changed.byFile);
  if (!overlap && !ratingOnly) {
    return 'unknown'; // the answer is unknown anyway, so the head is not asked for
  }
  const head = await readPullRequestHead(runGh, owner, repo, pullRequestNumber, timeoutMs);
  if (head !== headSha) {
    return 'unknown';
  }
  return overlap ? 'some' : 'none';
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
  return text === null ? null : rerunRunsOf(text, headSha);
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

  async readHeadCiFailureDetails({ headSha, pullRequestNumber, forFixRound, attestation }: ReadHeadCiFailureDetailsRequest): Promise<HeadCiFailureDetails> {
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
      const gh: GhApiRead = async (args) => {
        const answer = await runGh(['api', ...args], timeoutMs);
        return answer.exitCode === 0 ? answer.stdout : null;
      };
      const read = await readRollup(runGh, owner, repo, headSha, pullRequest, timeoutMs);
      const contexts = await countedContextsOf(read, attestation, headSha, gh, `repos/${owner}/${repo}/commits/${headSha}`);
      if (contexts === null) {
        return unknown;
      }
      const classification = classifyContexts(contexts, isQuality);
      const failedQuality = contexts.filter((context) => context.failed && isQuality(context));
      if (forFixRound === true) {
        const issues = await collectQualityIssues(failedQuality, refusingOnThrow(runGh), owner, repo, timeoutMs);
        return { headSha, failureClass: classification, issues, ...failedChecksField(contexts, isQuality) };
      }
      if (classification !== 'quality-only' && classification !== 'pending') {
        return { headSha, failureClass: classification, issues: [] };
      }
      classified = { classification, issues: [] };
      const issues =
        classification === 'pending'
          ? []
          : await collectQualityIssues(failedQuality, runGh, owner, repo, timeoutMs);
      classified = { classification, issues };
      if (!asksAboutPullRequest) {
        return { headSha, failureClass: classification, issues };
      }
      if (pullRequest === null) {
        return { headSha, failureClass: classification, issues, qualityOnChangedLines: 'unknown', qualityCheckRequired: 'unknown' };
      }
      const qualityOnChangedLines = await qualityOnChangedLinesOf(failedQuality, runGh, owner, repo, pullRequest, headSha, timeoutMs);
      return {
        headSha,
        failureClass: classification,
        issues,
        qualityOnChangedLines,
        qualityCheckRequired: qualityCheckRequiredOf(failedQuality),
        ...mustPassField(contexts, attestation),
      };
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
