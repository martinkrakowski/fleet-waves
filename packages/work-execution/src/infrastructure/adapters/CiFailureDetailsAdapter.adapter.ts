/**
 * CiFailureDetailsAdapter (CB41): classifies the failing check runs of one exact head through
 * read-only `gh api` GET calls and, for a quality check (SonarCloud and kin), lists the issues the
 * check run annotated. A check is a quality check when its name matches the configured patterns
 * (default `sonar`); any other failing check makes the failure `other`. Fail closed: anything not a
 * clean read is `unknown`. Output is bounded, control characters are stripped, nothing is executed,
 * and credentials stay in the host-bound `runGh` delegate.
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
  /** Check-name patterns that mark a non-test quality check; default `[/sonar/i]`. */
  readonly qualityCheckPatterns?: readonly RegExp[];
  readonly timeoutMs?: number;
}

const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_QUALITY_PATTERNS: readonly RegExp[] = [/sonar/i];
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1_048_576;
const MAX_TEXT_CHARS = 300;
const MAX_RULE_CHARS = 80;
const MAX_PATH_CHARS = 300;
const PAGE_SIZE = 100;
/** A check run conclusion that counts as a failure. */
const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One line of bounded text with control characters removed. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') {
    return '';
  }
  let out = '';
  for (const char of value) {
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

interface CheckRunFact {
  readonly id: number;
  readonly name: string;
  readonly failing: boolean;
  readonly title: string;
  readonly summary: string;
}

function checkRunsOf(stdout: string): readonly CheckRunFact[] | null {
  if (stdout.length > MAX_STDOUT_BYTES) {
    return null;
  }
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(root) || !Array.isArray(root.check_runs)) {
    return null;
  }
  // A page that may have more runs than it lists cannot prove "only quality checks failed".
  if (root.check_runs.length >= PAGE_SIZE) {
    return null;
  }
  const runs: CheckRunFact[] = [];
  for (const raw of root.check_runs as unknown[]) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id)) {
      return null;
    }
    const output = isRecord(raw.output) ? raw.output : {};
    runs.push({
      id: raw.id,
      name: raw.name,
      failing: typeof raw.conclusion === 'string' && FAILING_CONCLUSIONS.has(raw.conclusion),
      title: cleanText(output.title, MAX_TEXT_CHARS),
      summary: cleanText(output.summary, MAX_TEXT_CHARS),
    });
  }
  return runs;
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
    try {
      const listed = await runGh(['api', `repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=${PAGE_SIZE}`], timeoutMs);
      if (listed.exitCode !== 0) {
        return unknown;
      }
      const runs = checkRunsOf(listed.stdout);
      if (runs === null) {
        return unknown;
      }
      const patterns = this.options.qualityCheckPatterns ?? DEFAULT_QUALITY_PATTERNS;
      const failing = runs.filter((run) => run.failing);
      if (failing.length === 0) {
        return unknown;
      }
      const isQuality = (run: CheckRunFact): boolean => patterns.some((pattern) => pattern.test(run.name));
      if (!failing.every(isQuality)) {
        return { headSha, failureClass: 'other', issues: [] };
      }
      const issues: CiQualityIssue[] = [];
      for (const run of failing) {
        if (issues.length >= MAX_CI_QUALITY_ISSUES) {
          break;
        }
        const annotated = await runGh(['api', `repos/${owner}/${repo}/check-runs/${run.id}/annotations?per_page=${PAGE_SIZE}`], timeoutMs);
        const found = annotated.exitCode === 0 ? issuesOfAnnotations(annotated.stdout, MAX_CI_QUALITY_ISSUES - issues.length) : [];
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
