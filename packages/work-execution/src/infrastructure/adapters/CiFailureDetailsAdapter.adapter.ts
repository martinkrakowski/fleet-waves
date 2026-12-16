/**
 * CiFailureDetailsAdapter (CB41): classifies the failing checks of one exact head from the same
 * `statusCheckRollup` the CI state reads (check runs and status contexts), through read-only `gh api`
 * calls, and lists the issues an allowlisted quality check annotated. `quality-only` only when every
 * context is complete, every non-success one is a failed check run whose exact name or app slug is on the
 * quality allowlist, and at least one such check failed. A pending, cancelled, stale, timed-out or
 * unreadable context, a failing status context, a truncated page or a context not on the allowlist reads
 * `unknown` (a complete failed non-allowlisted check run reads `other`), and either parks as before.
 * Output is bounded, control, bidi and zero-width characters are stripped, nothing is executed, and
 * credentials stay in the host-bound `runGh` delegate.
 */

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import {
  MAX_CI_QUALITY_ISSUES,
  type CiFailureDetailsPort,
  type CiQualityIssue,
  type HeadCiFailureDetails,
  type ReadHeadCiFailureDetailsRequest,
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
/** The only completed check run conclusion that counts as passing; skipped and neutral prove nothing. */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['SUCCESS']);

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
  readonly passing: boolean;
  readonly failed: boolean;
  readonly title: string;
  readonly summary: string;
}

type ContextRead = { readonly ok: true; readonly contexts: readonly ContextFact[] } | { readonly ok: false };

function contextsOf(stdout: string): ContextRead {
  if (stdout.length > MAX_STDOUT_BYTES) {
    return { ok: false };
  }
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return { ok: false };
  }
  // A response carrying `errors`, even with partial data, is not a read.
  if (isRecord(root) && 'errors' in root) {
    return { ok: false };
  }
  const data = isRecord(root) ? root.data : undefined;
  const repository = isRecord(data) ? data.repository : undefined;
  const object = isRecord(repository) ? repository.object : undefined;
  const rollup = isRecord(object) ? object.statusCheckRollup : undefined;
  const contexts = isRecord(rollup) ? rollup.contexts : undefined;
  if (!isRecord(contexts) || !Array.isArray(contexts.nodes)) {
    return { ok: false };
  }
  const pageInfo = contexts.pageInfo;
  if (!isRecord(pageInfo) || pageInfo.hasNextPage !== false || contexts.nodes.length >= PAGE_SIZE) {
    return { ok: false };
  }
  const facts: ContextFact[] = [];
  for (const raw of contexts.nodes as unknown[]) {
    if (!isRecord(raw)) {
      return { ok: false };
    }
    if (raw.__typename === 'StatusContext') {
      if (typeof raw.context !== 'string' || typeof raw.state !== 'string') {
        return { ok: false };
      }
      const ok = raw.state === 'SUCCESS';
      facts.push({ kind: 'status', id: null, name: raw.context, appSlug: '', complete: ok, passing: ok, failed: false, title: '', summary: '' });
    } else if (raw.__typename === 'CheckRun') {
      if (typeof raw.name !== 'string' || typeof raw.status !== 'string') {
        return { ok: false };
      }
      const complete = raw.status === 'COMPLETED';
      const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion : '';
      const suite = isRecord(raw.checkSuite) ? raw.checkSuite : {};
      const app = isRecord(suite.app) ? suite.app : {};
      facts.push({
        kind: 'check-run',
        id: typeof raw.databaseId === 'number' && Number.isSafeInteger(raw.databaseId) ? raw.databaseId : null,
        name: raw.name,
        appSlug: typeof app.slug === 'string' ? app.slug : '',
        complete,
        passing: complete && PASSING_CONCLUSIONS.has(conclusion),
        failed: complete && conclusion === 'FAILURE',
        title: cleanText(raw.title, MAX_TEXT_CHARS),
        summary: cleanText(raw.summary, MAX_TEXT_CHARS),
      });
    } else {
      return { ok: false };
    }
  }
  return { ok: true, contexts: facts };
}

function issuesOfAnnotations(stdout: string, room: number): readonly CiQualityIssue[] {
  if (stdout.length > MAX_STDOUT_BYTES) {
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

export class CiFailureDetailsAdapter implements CiFailureDetailsPort {
  constructor(private readonly options: CiFailureDetailsAdapterOptions = {}) {}

  async readHeadCiFailureDetails({ headSha }: ReadHeadCiFailureDetailsRequest): Promise<HeadCiFailureDetails> {
    const unknown: HeadCiFailureDetails = { headSha, failureClass: 'unknown', issues: [] };
    const { owner, repo, runGh } = this.options;
    if (!HEAD_PATTERN.test(headSha) || runGh === undefined || !isValidRepositorySegment(owner) || !isValidRepositorySegment(repo)) {
      return unknown;
    }
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const names = this.options.qualityCheckNames ?? DEFAULT_QUALITY_NAMES;
    const slugs = this.options.qualityAppSlugs ?? DEFAULT_QUALITY_APP_SLUGS;
    const isQuality = (context: ContextFact): boolean =>
      context.kind === 'check-run' && (names.includes(context.name) || (context.appSlug !== '' && slugs.includes(context.appSlug)));
    try {
      const listed = await runGh(
        ['api', 'graphql', '-f', `query=${CONTEXTS_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-f', `oid=${headSha}`],
        timeoutMs,
      );
      if (listed.exitCode !== 0) {
        return unknown;
      }
      const read = contextsOf(listed.stdout);
      if (!read.ok) {
        return unknown;
      }
      // Anything not complete, or not a plain success or failure of a check run, is not provable.
      if (read.contexts.some((context) => !context.complete)) {
        return unknown;
      }
      const notPassing = read.contexts.filter((context) => !context.passing);
      if (notPassing.length === 0 || notPassing.some((context) => !context.failed)) {
        return unknown;
      }
      if (!notPassing.every(isQuality)) {
        return { headSha, failureClass: 'other', issues: [] };
      }
      const issues: CiQualityIssue[] = [];
      for (const run of notPassing) {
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
      return { headSha, failureClass: 'quality-only', issues: issues.slice(0, MAX_CI_QUALITY_ISSUES) };
    } catch {
      return unknown;
    }
  }
}
