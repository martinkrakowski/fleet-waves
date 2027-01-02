/**
 * CiSuiteResultsAdapter: the whole test suites of one exact head, read from CI's required `gate`.
 *
 * The evidence is the newest `pull_request` run of `.github/workflows/gate.yml` for that head in this
 * repository, under its earlier or its current name. A run of a fork or of another repository is left out; when
 * the newest run does not say readably whose it is, the answer is unreadable and no older run stands in for it.
 * The suites pass only when that run is finished, its one job named exactly `gate` succeeded and
 * every suite job did too. `gate` also succeeds when CI skipped the suites of a documents-only change; then the
 * files of the pull request are read here as well, and the suites are `not-applicable`, never passed. Suites
 * left out of any other change are `unavailable`.
 * No run, a running one, a finished one without a `gate` job (a title that withholds it reports another name)
 * and an unreadable answer are `pending`; the caller bounds the wait.
 *
 * On a failed `gate` each failing job is counted against the suite it runs. The first attempt is run again
 * once, failed jobs only, when a job ended without a result or when every file the failing logs name is on
 * the gate flake list. A suite with a job that ended without a result is never reported as passed. Log text is
 * bounded and screened as a local command's output is.
 */

import { sameRepository } from '@fleet/shared';

import type { GhInvocationResult } from './ForgeActionAdapter.adapter.js';
import { extractFailingFiles } from './GateFailingFile.helper.js';
import { boundedRedactedOutputTail } from './GatePredicateAdapter.adapter.js';
import { isValidRepositorySegment } from './gh-repository-ref.js';
import { classifyQuarantinedGateFailure } from '../../domain/gate-flake-quarantine.js';
import type {
  CiSuiteResult,
  CiSuiteResultsPort,
  ReadCiSuiteResultsRequest,
  ReadCiSuiteResultsResult,
} from '../../application/ports/out/CiSuiteResultsPort.out-port.js';

export interface CiSuiteResultsAdapterOptions {
  readonly owner?: string;
  readonly repo?: string;
  readonly runGh?: (args: readonly string[], timeoutMs?: number) => Promise<GhInvocationResult>;
  readonly now?: () => Date;
}

const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const WORKFLOW_PATH = '.github/workflows/gate.yml';
const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
/** Jobs that decide nothing about a suite: the aggregate itself and the report-only audit. */
const NOT_A_SUITE: ReadonlySet<string> = new Set(['gate', 'audit']);
/** The jobs `gate` accepts as skipped on a documents-only change; a matrix job is listed as `<name> (…)`. */
export const CI_SUITE_JOBS = ['build-test', 'tests', 'shell', 'e2e'] as const;
/** Markdown the workflow never counts as a document: tests or the agent rules read it. */
export const CI_NOT_DOCUMENTS: readonly string[] = ['AGENTS.md', 'CLAUDE.md', 'docs/runbooks/claude-code-permission-hook.md'];
/** GitHub's comparison lists at most this many files; a list that long may be cut off. */
const MAX_COMPARED_FILES = 300;
const MAX_LOGS = 4;
const EXCERPT_LINES = 45;
const JOB_NAME_CHARS = 60;

interface RunFact {
  readonly id: number;
  readonly attempt: number;
  readonly completed: boolean;
  /** The base commit of the one pull request this run is for; null when GitHub names none, or several. */
  readonly baseSha: string | null;
}

interface JobFact {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
}

interface FailedJob {
  readonly job: JobFact;
  readonly excerpt: string;
  readonly files: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function baseShaOf(run: Record<string, unknown>, headSha: string): string | null {
  const pulls: readonly unknown[] = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  const pull = pulls[0];
  if (pulls.length !== 1 || !isRecord(pull) || !isRecord(pull.head) || !isRecord(pull.base) || pull.head.sha !== headSha) {
    return null;
  }
  return typeof pull.base.sha === 'string' && HEAD_PATTERN.test(pull.base.sha) ? pull.base.sha : null;
}

/** Whether every file of a comparison is a document; null when the list is unreadable, empty or may be cut off. */
function documentsOnly(text: string): boolean | null {
  const files = parseObject(text)?.files;
  if (!Array.isArray(files) || files.length === 0 || files.length >= MAX_COMPARED_FILES) {
    return null;
  }
  const paths: string[] = [];
  for (const file of files as unknown[]) {
    if (!isRecord(file) || typeof file.filename !== 'string') {
      return null;
    }
    // A renamed file changed at both of its paths.
    paths.push(file.filename, ...(typeof file.previous_filename === 'string' ? [file.previous_filename] : []));
  }
  return paths.every((path) => path.endsWith('.md') && !CI_NOT_DOCUMENTS.includes(path));
}

/** What the suite jobs of a run with a green `gate` did: all succeeded, all skipped, or neither. */
function suiteJobsOf(jobs: readonly JobFact[]): 'succeeded' | 'skipped' | 'neither' {
  const families = CI_SUITE_JOBS.map((name) => jobs.filter((job) => job.name === name || job.name.startsWith(name + ' (')));
  const all = (conclusion: string): boolean =>
    families.every((family) => family.length > 0 && family.every((job) => job.conclusion === conclusion));
  return all('success') ? 'succeeded' : all('skipped') ? 'skipped' : 'neither';
}

function isRepositoryName(value: unknown): value is string {
  const parts = typeof value === 'string' ? value.split('/') : [];
  return parts.length === 2 && parts.every(isValidRepositorySegment);
}

/** Whether a run and its head both belong to the repository asked for; null when one of the two names is unreadable. */
function isOwnRun(run: Record<string, unknown>, repository: string): boolean | null {
  const names = [run.head_repository, run.repository].map((named) => (isRecord(named) ? named.full_name : undefined));
  return names.every(isRepositoryName) ? names.every((name) => sameRepository(name, repository)) : null;
}

/** The newest gate run of this head, `null` when there is none, `undefined` when the answer cannot be read. */
function newestRunOf(text: string, headSha: string, repository: string): RunFact | null | undefined {
  const runs = parseObject(text)?.workflow_runs;
  if (!Array.isArray(runs)) {
    return undefined;
  }
  let newest: RunFact | null = null;
  let newestUnreadable = 0;
  for (const run of runs as unknown[]) {
    if (!isRecord(run) || !isId(run.id) || !isId(run.run_attempt)) {
      return undefined;
    }
    if ([run.head_sha, run.event, run.path].some((field) => typeof field !== 'string')) {
      return undefined;
    }
    if (run.head_sha !== headSha || run.event !== 'pull_request' || run.path !== WORKFLOW_PATH) {
      continue;
    }
    const own = isOwnRun(run, repository);
    if (own === null) {
      newestUnreadable = Math.max(newestUnreadable, run.id);
    }
    if (own !== true) {
      continue;
    }
    if (newest === null || run.id > newest.id) {
      newest = { id: run.id, attempt: run.run_attempt, completed: run.status === 'completed', baseSha: baseShaOf(run, headSha) };
    }
  }
  return newestUnreadable > (newest?.id ?? 0) ? undefined : newest;
}

/** Every job of the run's latest attempt, or null when the list is unreadable, incomplete or of another head. */
function jobsOf(text: string, headSha: string): readonly JobFact[] | null {
  const body = parseObject(text);
  if (body === null || !Array.isArray(body.jobs) || body.jobs.length !== body.total_count) {
    return null;
  }
  const jobs: JobFact[] = [];
  for (const job of body.jobs as unknown[]) {
    if (!isRecord(job) || !isId(job.id) || typeof job.name !== 'string' || job.head_sha !== headSha) {
      return null;
    }
    jobs.push({ id: job.id, name: job.name, conclusion: typeof job.conclusion === 'string' ? job.conclusion : '' });
  }
  return jobs;
}

/** The suite script a job runs; a job that runs none of its own (build, sync, changes) counts against `test`. */
function suiteOfJob(name: string): 'test' | 'test:bin' | 'test:e2e' {
  if (/^shell \(\d+\/\d+\)$/.test(name)) {
    return 'test:bin';
  }
  return name === 'e2e' ? 'test:e2e' : 'test';
}

/** A job name as shown: ordinary characters only, bounded. */
function shownJob(name: string): string {
  return name.replace(/[^\w ()/.-]/g, '?').slice(0, JOB_NAME_CHARS);
}

/** The failing part of one job log: from the first failing test it names, else the lines before the failing exit. */
function excerptOf(lines: readonly string[]): string {
  const firstFail = lines.findIndex((line) => /^\s*(?:FAIL\s|not ok\b)/.test(line));
  if (firstFail !== -1) {
    return lines.slice(firstFail, firstFail + EXCERPT_LINES).join('\n');
  }
  const exit = lines.findIndex((line) => line.startsWith('##[error]Process completed'));
  const end = exit === -1 ? lines.length : exit + 1;
  return lines.slice(Math.max(0, end - EXCERPT_LINES), end).join('\n');
}

/**
 * The repo-relative files a job log names. A workspace's own output names paths inside it, so each part of the
 * log is read with the workspace of the `command (…/<apps|packages>/<name>)` line that ends it, or with the
 * log's only workspace. The end-to-end job calls the test runner inside `apps/cli` itself, so its log holds no such
 * line unless a build failed before.
 */
function failingFilesOf(lines: readonly string[], jobName: string): readonly string[] {
  const ends: { readonly at: number; readonly name: string }[] = [];
  lines.forEach((line, at) => {
    const match = /^##\[error\]command \(\S*\/(?:apps|packages)\/([a-z0-9-]+)\)/.exec(line);
    if (match?.[1] !== undefined) {
      ends.push({ at, name: match[1] });
    }
  });
  const names = new Set(ends.map((end) => end.name));
  const read = (part: readonly string[], name: string | undefined): readonly string[] =>
    extractFailingFiles(part.join('\n'), '', '', name === undefined ? [] : ['yarn', 'workspace', '@fleet/' + name]);
  if (names.size <= 1) {
    return [...new Set(read(lines, ends[0]?.name ?? (suiteOfJob(jobName) === 'test:e2e' ? 'cli' : undefined)))];
  }
  let from = 0;
  const files: string[] = [];
  for (const end of ends) {
    files.push(...read(lines.slice(from, end.at), end.name));
    from = end.at;
  }
  return [...new Set(files)];
}

/** A raw job log as plain lines: no timestamps, no terminal colours. */
function logLines(text: string): readonly string[] {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
}

export class CiSuiteResultsAdapter implements CiSuiteResultsPort {
  constructor(private readonly options: CiSuiteResultsAdapterOptions = {}) {}

  async readCiSuiteResults({ headSha, suites }: ReadCiSuiteResultsRequest): Promise<ReadCiSuiteResultsResult> {
    const { owner, repo, runGh } = this.options;
    if (!HEAD_PATTERN.test(headSha) || runGh === undefined || !isValidRepositorySegment(owner) || !isValidRepositorySegment(repo)) {
      return { outcome: 'unavailable', reason: 'CI results are not configured for this repository' };
    }
    const repository = `${owner}/${repo}`;
    const gh = async (...args: readonly string[]): Promise<string | null> => {
      try {
        const answer = await runGh(['api', ...args], TIMEOUT_MS);
        return answer.exitCode === 0 ? answer.stdout : null;
      } catch {
        return null;
      }
    };
    const readRun = async (): Promise<RunFact | null | undefined> => {
      const text = await gh(
        `repos/${repository}/actions/workflows/gate.yml/runs?head_sha=${headSha}&event=pull_request&per_page=${PAGE_SIZE}`,
      );
      return text === null ? undefined : newestRunOf(text, headSha, repository);
    };

    const run = await readRun();
    if (run === undefined || run === null) {
      return { outcome: 'pending', reason: run === null ? 'no gate run at this head' : 'the gate runs could not be read' };
    }
    if (!run.completed) {
      return { outcome: 'pending', reason: `gate run ${run.id} is running` };
    }
    const listed = await gh(`repos/${repository}/actions/runs/${run.id}/jobs?filter=latest&per_page=${PAGE_SIZE}`);
    const jobs = listed === null ? null : jobsOf(listed, headSha);
    if (jobs === null) {
      return { outcome: 'pending', reason: `the jobs of gate run ${run.id} could not be read` };
    }
    const gates = jobs.filter((job) => job.name === 'gate');
    if (gates.length !== 1) {
      return { outcome: 'pending', reason: `gate run ${run.id} reports no single gate` };
    }
    if (gates[0]?.conclusion === 'success') {
      const suiteJobs = suiteJobsOf(jobs);
      if (suiteJobs === 'succeeded') {
        return { outcome: 'evaluated', results: suites.map(() => ({ verdict: 'pass', detail: `gate succeeded in CI run ${run.id}` })) };
      }
      if (suiteJobs === 'neither') {
        return { outcome: 'unavailable', reason: `gate run ${run.id} succeeded without every suite` };
      }
      const compared = run.baseSha === null ? null : await gh(`repos/${repository}/compare/${run.baseSha}...${headSha}`);
      const documents = compared === null ? null : documentsOnly(compared);
      if (documents === null) {
        return { outcome: 'pending', reason: `gate run ${run.id} skipped the suites and its changed files could not be read` };
      }
      return documents
        ? { outcome: 'evaluated', results: suites.map(() => ({ verdict: 'not-applicable', detail: `suites not applicable, documents only: skipped in CI run ${run.id}` })) }
        : { outcome: 'unavailable', reason: `gate run ${run.id} skipped the suites of a change that is not documents only` };
    }

    const notPassed = jobs.filter((job) => !NOT_A_SUITE.has(job.name) && job.conclusion !== 'success' && job.conclusion !== 'skipped');
    const failed = await this.failedJobs(gh, repository, notPassed.filter((job) => job.conclusion === 'failure'));
    // A job without a result, or a failed gate that no job explains, is CI's own trouble, not the lane's.
    const undecided = notPassed.length === 0 || notPassed.some((job) => job.conclusion !== 'failure');
    if (run.attempt === 1 && (undecided || this.allKnownFlaky(failed))) {
      const started = await gh('--method', 'POST', `repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`);
      const after = started === null ? await readRun() : null;
      if (started !== null || (after !== null && after !== undefined && (after.attempt > 1 || !after.completed))) {
        return { outcome: 'pending', reason: `gate run ${run.id} is being run again` };
      }
      if (after?.id !== run.id) {
        return { outcome: 'pending', reason: `the state of gate run ${run.id} could not be read again` };
      }
    }
    // A suite whose job ended without a result is unknown, unless another of its jobs failed.
    const failedSuites = new Set(failed.map(({ job }) => suiteIndexOf(suites, job.name)));
    if (failed.length === 0 || notPassed.some((job) => !failedSuites.has(suiteIndexOf(suites, job.name)))) {
      return { outcome: 'unavailable', reason: `gate run ${run.id} ended without a test result` };
    }
    return { outcome: 'evaluated', results: suiteResults(suites, failed, run.id) };
  }

  private async failedJobs(
    gh: (...args: readonly string[]) => Promise<string | null>,
    repository: string,
    jobs: readonly JobFact[],
  ): Promise<readonly FailedJob[]> {
    const failed: FailedJob[] = [];
    for (const [index, job] of jobs.entries()) {
      const text = index < MAX_LOGS
        ? await gh('--allow-escape-sequences', `repos/${repository}/actions/jobs/${job.id}/logs`)
        : null;
      const lines = text === null ? [] : logLines(text);
      failed.push({ job, excerpt: text === null ? '(log not read)' : excerptOf(lines), files: failingFilesOf(lines, job.name) });
    }
    return failed;
  }

  /** Every failed job names files, and every one of them is on the gate flake list and still in force. */
  private allKnownFlaky(failed: readonly FailedJob[]): boolean {
    const today = (this.options.now?.() ?? new Date()).toISOString().slice(0, 10);
    return (
      failed.length > 0 &&
      failed.every(
        ({ files }) => files.length > 0 && files.every((file) => classifyQuarantinedGateFailure(file, today)?.outcome === 'active'),
      )
    );
  }
}

/** The asked suite a job counts against. One that no asked suite explains counts against the first, so a red gate never reads as passed. */
function suiteIndexOf(suites: readonly (readonly string[])[], jobName: string): number {
  return Math.max(0, suites.findIndex((argv) => argv[argv.length - 1] === suiteOfJob(jobName)));
}

/** One result per suite asked for. */
function suiteResults(
  suites: readonly (readonly string[])[],
  failed: readonly FailedJob[],
  runId: number,
): readonly CiSuiteResult[] {
  return suites.map((_, index) => {
    const mine = failed.filter((entry) => suiteIndexOf(suites, entry.job.name) === index);
    if (mine.length === 0) {
      return { verdict: 'pass', detail: `its jobs succeeded in CI run ${runId}` };
    }
    const detail = `failed in CI run ${runId}: ${mine.map(({ job }) => shownJob(job.name)).join(', ')}`.slice(0, 300);
    const text = mine.map(({ job, excerpt }) => `CI job ${shownJob(job.name)}, run ${runId}\n${excerpt}`).join('\n\n');
    const outputTail = boundedRedactedOutputTail(text, undefined);
    return {
      verdict: 'fail',
      detail,
      ...(outputTail === undefined ? {} : { outputTail }),
      failingFiles: [...new Set(mine.flatMap(({ files }) => files))],
    };
  });
}
