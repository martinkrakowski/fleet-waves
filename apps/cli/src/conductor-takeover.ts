/**
 * `fleet-v2 conductor takeover --run <runId>`: show how a parked run would be taken over by hand,
 * and with `--yes --handover <abs file>` prepare it.
 *
 * Without `--yes` the command is read-only: it creates no worktree or handover file, records
 * nothing and takes no lock. With `--yes` it reads and plans again under the driver lease guard,
 * creates the worktree on the new branch there, and then writes the handover to a new file. It
 * never changes the run, its journal, branch, worktree or pull request, and installs nothing.
 *
 * The durable stores own their full record decoding; this command reuses those decoded
 * values and applies the attempt record's own reader once. It plans only from a record whose every
 * key the reader kept and whose every commit is a full git object id: a record it cannot read
 * answers `unknown` with `store-unreadable`. The command arguments are plain text parsed once at
 * this boundary: anything other than `--run <id>`, alone or with both `--yes` and `--handover`, is
 * a usage error.
 */

import { lstat, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual, types } from 'node:util';

import { createCodec } from '@fleet/shared';
import {
  isSafeParkBranchName,
  LANE_RUN_ID_PATTERN,
  laneRunJournalState,
  LaneRunJournalAdapter,
  LaneRunRepositoryAdapter,
  parseForgeRepositoryCoordinates,
  ProjectProfileReadAdapter,
  readAttemptRecord,
  resolveWorkOrderBaseBranch,
  PARK_FINDINGS_MAX_COUNT,
  type AttemptRecord,
  type AttemptRunnerRecord,
  type LaneRunJournalEntryRecord,
  type ProjectProfileView,
  type ReadPullRequestResult,
} from '@fleet/work-execution';

import type { FleetCliRuntime } from './composition.js';
import { CONDUCTOR_HELP, recordUnderDriverLeaseGuard, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** The one argument schema; a wrong type, null or missing value is a usage error, never a named error. */
const TAKEOVER_ARGUMENTS_CODEC = createCodec('cli.conductor.takeover.arguments', {
  kind: 'object',
  exact: true,
  fields: {
    run: { kind: 'string', maxLength: 32 },
    yes: { optional: { kind: 'literal', value: true } },
    handover: { optional: { kind: 'string', maxLength: 4096 } },
  },
}, { isProxy: types.isProxy });

/** The most commits of one attempt that the plan and handover show. */
export const TAKEOVER_MAX_COMMITS_PER_ATTEMPT = 20;

/** The handover is short enough to carry by hand and is cut only at a line boundary. */
export const TAKEOVER_HANDOVER_MAX_CHARS = 8000;

/** The handover is a working note of this machine: the suggested pull request never takes it as its text. */
const HANDOVER_LOCAL_LINE =
  'The handover stays local; write a description of your own that names what the change does and what proves it.';

const HANDOVER_TRUNCATION_LINE = 'Handover truncated at the 8000-character limit.';

/** A clone is looked up only by an own, non-reserved host key. */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A commit the plan may name: a full git object id (SHA-1 or SHA-256), never a revision
 * expression such as `HEAD~`, never an abbreviation and never an unbounded string.
 */
const COMMIT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Whether the text is a full git object id, so it names exactly one commit. */
function isCommitId(value: string): boolean {
  return COMMIT_ID_PATTERN.test(value);
}

export type TakeoverRefusalReason =
  | 'not-found'
  | 'not-parked'
  | 'no-commit'
  | 'host-unknown'
  | 'clone-unknown'
  | 'branch-unsafe';

/** Every refusal of the worktree creation, printed under its own name. */
const CREATE_REFUSAL_REASONS = [
  'invalid-request',
  'protected-branch',
  'clone-config-untrusted',
  'outside-worktree-root',
  'path-exists',
  'commit-missing',
  'not-a-commit',
  'branch-exists',
  'git-refused',
  'head-mismatch',
  'branch-mismatch',
] as const;

export type TakeoverCreateRefusalReason = (typeof CREATE_REFUSAL_REASONS)[number];

/** The create refusal reasons that are not answered as the bare refused member of `TakeoverPrepareResult`. */
type ExcludeTakeoverCreateRefusal = Exclude<
  TakeoverCreateRefusalReason,
  'path-exists' | 'branch-exists' | 'head-mismatch' | 'branch-mismatch'
>;

/** The refusals that mean the worktree's path or branch was already there, so the handover is still needed. */
const REFUSED_WITH_HANDOVER: ReadonlySet<TakeoverCreateRefusalReason> = new Set(['path-exists', 'branch-exists']);

export interface TakeoverAttemptPlan {
  readonly attemptId: string;
  readonly headCommit: string | null;
  readonly commits: readonly string[];
  /** How many commits of this attempt were left out of `commits`. */
  readonly omittedCommits: number;
}

export interface TakeoverFindingPlan {
  readonly findingId: string;
  readonly severity: 'blocker' | 'major' | 'minor' | 'nit';
  readonly summary: string;
  readonly filePath: string | null;
  readonly line: number | null;
}

export type TakeoverPullRequestPlan =
  | {
      readonly outcome: 'open';
      readonly number: number;
      readonly headSha: string;
      readonly headRef: string;
      readonly baseRef: string;
    }
  | { readonly outcome: 'none' }
  | { readonly outcome: 'unknown' };

export interface TakeoverPlan {
  readonly runId: string;
  readonly workOrderId: string;
  readonly host: string;
  readonly clone: string;
  readonly lastCommit: string;
  readonly branchName: string;
  readonly worktreePath: string;
  /** The path of the frozen brief of the newest attempt with collected artifacts. */
  readonly briefPath: string | null;
  /** The run's own worktree, which may hold edits newer than the collected commit. */
  readonly runWorktreePath: string;
  readonly findings: readonly TakeoverFindingPlan[];
  readonly attempts: readonly TakeoverAttemptPlan[];
  readonly pullRequest: TakeoverPullRequestPlan;
  readonly handover: string;
  readonly nextSteps: readonly string[];
}

export type TakeoverPlanResult =
  | ({ readonly outcome: 'planned' } & TakeoverPlan)
  | { readonly outcome: 'refused'; readonly reason: TakeoverRefusalReason }
  | { readonly outcome: 'unknown'; readonly reason: 'store-unreadable' | 'attempt-mismatch' };

/** Where a worktree may have been left, and how to look before anything else is done. */
interface TakeoverLookFirst {
  readonly host: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly nextSteps: readonly string[];
}

/** The answer of `--yes`: the prepared plan, one named refusal, or an unknown state. */
export type TakeoverPrepareResult =
  | ({ readonly outcome: 'prepared'; readonly handoverPath: string; readonly handoverWritten: boolean } & TakeoverPlan)
  | Exclude<TakeoverPlanResult, { readonly outcome: 'planned' }>
  | { readonly outcome: 'refused'; readonly reason: 'driver-lease-live' | 'run-changed' }
  | ({ readonly outcome: 'refused'; readonly reason: ExcludeTakeoverCreateRefusal } & Partial<TakeoverLookFirst>)
  | ({ readonly outcome: 'refused'; readonly reason: 'path-exists' | 'branch-exists'; readonly handover: string } & TakeoverLookFirst)
  | ({ readonly outcome: 'unknown'; readonly reason: string } & TakeoverLookFirst);

type ReadFact<T> =
  | { readonly outcome: 'read'; readonly value: T }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'unreadable' };

interface TakeoverRunFacts {
  readonly runId: string;
  readonly workOrderId: string;
  readonly attemptIds: readonly string[];
  readonly branchName?: string;
  readonly parked: { readonly findings?: readonly TakeoverFindingPlan[] | null } | null;
}

interface TakeoverWorkOrderFacts {
  readonly id: string;
  readonly projectId: string;
  readonly laneId: string;
  readonly repository: string;
  readonly baseBranch?: string;
}

/** The records read from the durable stores, with every store answer kept typed and never thrown. */
export interface TakeoverFacts {
  readonly run: ReadFact<TakeoverRunFacts>;
  readonly journal: ReadFact<readonly LaneRunJournalEntryRecord[]>;
  readonly workOrder: ReadFact<TakeoverWorkOrderFacts>;
  /** The run's attempts, oldest first. */
  readonly attempts: ReadFact<readonly AttemptRecord[]>;
  readonly profile: ReadFact<ProjectProfileView>;
  readonly pullRequest: ReadPullRequestResult;
}

/** One line of plain text, with control and format characters removed. */
function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/ +/g, ' ').trim();
}

/** Whether a stored path is absolute, in its normal form and carried unchanged by one printed line. */
function isPlainPath(path: string): boolean {
  return resolve(path) === path && oneLine(path) === path;
}

/** Quote a command argument without letting shell punctuation become syntax. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function refuse(reason: TakeoverRefusalReason): TakeoverPlanResult {
  return { outcome: 'refused', reason };
}

function unknownStore(): TakeoverPlanResult {
  return { outcome: 'unknown', reason: 'store-unreadable' };
}

function unreadable<T>(): ReadFact<T> {
  return { outcome: 'unreadable' };
}

/** The newest attempt with collected artifacts, or null when no attempt has artifacts. */
function newestCollectedAttempt(attempts: readonly AttemptRecord[]): AttemptRecord | null {
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = attempts[index];
    if (attempt?.artifacts !== null && attempt?.artifacts !== undefined) {
      return attempt;
    }
  }
  return null;
}

function takeoverBranchName(order: TakeoverWorkOrderFacts, runId: string): string {
  const laneName = order.laneId.startsWith('lane-') ? order.laneId.slice('lane-'.length) : order.laneId;
  return `takeover/${laneName.toLowerCase()}-${runId.slice(-8).toLowerCase()}`;
}

/** The clone of the recorded host, read only through an own and non-reserved key. */
function cloneOf(profile: ProjectProfileView, host: string): { readonly path: string; readonly worktreeRoot: string } | null {
  const clones: unknown = profile.clones;
  if (typeof clones !== 'object' || clones === null || Array.isArray(clones)) {
    return null;
  }
  if (RESERVED_KEYS.has(host) || !Object.hasOwn(clones, host)) {
    return null;
  }
  const clone: unknown = (clones as Record<string, unknown>)[host];
  if (typeof clone !== 'object' || clone === null || Array.isArray(clone)) {
    return null;
  }
  const path = (clone as { readonly path?: unknown }).path;
  const worktreeRoot = (clone as { readonly worktreeRoot?: unknown }).worktreeRoot;
  if (
    typeof path !== 'string'
    || !isPlainPath(path)
    || typeof worktreeRoot !== 'string'
    || !isPlainPath(worktreeRoot)
  ) {
    return null;
  }
  return { path, worktreeRoot };
}

/**
 * The attempts and their commits, when every stored commit string names a full git object id.
 * A stored head that names a revision instead of a commit, or a commit list that carries one,
 * is a record this command cannot show: the answer is `unknown`, never a plan.
 */
function attemptPlans(attempts: readonly AttemptRecord[]): TakeoverDecision<TakeoverAttemptPlan[]> {
  const plans: TakeoverAttemptPlan[] = [];
  for (const attempt of attempts) {
    const artifacts = attempt.artifacts ?? null;
    if (artifacts !== null) {
      const namesCommits = isCommitId(artifacts.headCommit)
        && artifacts.commitsSinceBase.every((commit) => isCommitId(commit));
      if (!namesCommits) {
        return reject(unknownStore());
      }
    }
    const commits = artifacts?.commitsSinceBase ?? [];
    plans.push({
      attemptId: oneLine(attempt.id),
      headCommit: artifacts === null ? null : artifacts.headCommit,
      commits: commits.slice(0, TAKEOVER_MAX_COMMITS_PER_ATTEMPT),
      omittedCommits: Math.max(0, commits.length - TAKEOVER_MAX_COMMITS_PER_ATTEMPT),
    });
  }
  return accept(plans);
}

function findingPlans(run: TakeoverRunFacts): TakeoverFindingPlan[] {
  const findings = run.parked?.findings ?? [];
  return findings.slice(0, PARK_FINDINGS_MAX_COUNT).map((finding) => ({
    findingId: oneLine(finding.findingId),
    severity: finding.severity,
    summary: oneLine(finding.summary),
    filePath: finding.filePath === null ? null : oneLine(finding.filePath),
    line: finding.line,
  }));
}

function pullRequestPlan(answer: ReadPullRequestResult): TakeoverPullRequestPlan {
  if (answer.outcome === 'not-found') {
    return { outcome: 'none' };
  }
  if (answer.outcome !== 'found') {
    return { outcome: 'unknown' };
  }
  if (answer.pullRequest.state !== 'open') {
    return { outcome: 'none' };
  }
  // A pull request whose head is not a git object id cannot be shown as one.
  if (!isCommitId(answer.pullRequest.headSha)) {
    return { outcome: 'unknown' };
  }
  return {
    outcome: 'open',
    number: answer.pullRequest.number,
    headSha: answer.pullRequest.headSha,
    headRef: oneLine(answer.pullRequest.headRef),
    baseRef: oneLine(answer.pullRequest.baseRef),
  };
}

function findingLocation(finding: TakeoverFindingPlan): string {
  if (finding.filePath === null) {
    return '';
  }
  if (finding.line === null) {
    return ` (${finding.filePath})`;
  }
  return ` (${finding.filePath}:${finding.line})`;
}

function findingLine(finding: TakeoverFindingPlan, number: number): string {
  return `${number}. [${finding.severity}] ${finding.summary}${findingLocation(finding)}`;
}

function handoverLines(
  workOrderId: string,
  briefPath: string | null,
  findings: readonly TakeoverFindingPlan[],
  attempts: readonly TakeoverAttemptPlan[],
): string[] {
  const lines = [
    `Work order: ${oneLine(workOrderId)}`,
    '',
    '# Manual takeover handover',
    '',
    HANDOVER_LOCAL_LINE,
    '',
    `Brief: ${briefPath ?? 'not recorded'}`,
    '',
    '## Findings',
    '',
  ];
  if (findings.length === 0) {
    lines.push('None recorded.');
  } else {
    findings.forEach((finding, index) => lines.push(findingLine(finding, index + 1)));
  }
  lines.push('', '## Attempts', '');
  for (const attempt of attempts) {
    lines.push(`### ${attempt.attemptId}`);
    if (attempt.commits.length === 0) {
      lines.push('- No collected commits.');
    } else {
      attempt.commits.forEach((commit) => lines.push(`- ${commit}`));
    }
    if (attempt.omittedCommits > 0) {
      lines.push(`- ${attempt.omittedCommits} more commits not shown.`);
    }
    lines.push('');
  }
  return lines;
}

/** Keep the handover within its character limit and cut it only between whole lines. */
function boundedHandover(lines: readonly string[]): string {
  const characters = Array.from(lines.join('\n'));
  if (characters.length <= TAKEOVER_HANDOVER_MAX_CHARS) {
    return characters.join('');
  }
  const suffix = `\n${HANDOVER_TRUNCATION_LINE}`;
  const room = TAKEOVER_HANDOVER_MAX_CHARS - Array.from(suffix).length;
  const prefix = characters.slice(0, room).join('');
  const boundary = prefix.lastIndexOf('\n');
  const kept = boundary < 0 ? '' : prefix.slice(0, boundary);
  return kept === '' ? HANDOVER_TRUNCATION_LINE : `${kept}${suffix}`;
}

interface NextStepFacts {
  readonly runId: string;
  readonly workOrderId: string;
  readonly baseBranch: string;
  readonly host: string;
  readonly clone: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly runWorktreePath: string;
  readonly lastCommit: string;
}

/** The steps that make the worktree, or once it is made (`handoverPath` given) the ones that follow. */
function worktreeSteps(facts: NextStepFacts, handoverPath: string | null): string[] {
  if (handoverPath === null) {
    return [
      `git -C ${shellQuote(facts.clone)} worktree add -b ${shellQuote(facts.branchName)} ${shellQuote(facts.worktreePath)} ${shellQuote(facts.lastCommit)}`,
    ];
  }
  return [
    `The new worktree is on ${facts.host}; the handover file is on the machine that ran this command.`,
    `cd ${shellQuote(facts.worktreePath)} && yarn install --immutable  # the dependencies are not installed yet`,
  ];
}

function nextSteps(facts: NextStepFacts, handoverPath: string | null): string[] {
  const { runId, workOrderId, baseBranch, branchName, worktreePath, runWorktreePath } = facts;
  const bodyLine = `Work order: ${workOrderId}`;
  return [
    `The conductor may resume a parked run; fleet-v2 conductor stop ${runId} prevents that.`,
    'The close accepts a stopped run; fleet-v2 conductor close-work-order --bind-external needs a run that has ended.',
    `fleet-v2 conductor stop ${runId}`,
    `git -C ${shellQuote(runWorktreePath)} status --short  # the run's own worktree may hold edits after the last collected commit`,
    ...worktreeSteps(facts, handoverPath),
    `git -C ${shellQuote(worktreePath)} push --set-upstream origin ${shellQuote(branchName)}`,
    HANDOVER_LOCAL_LINE,
    `gh pr create --base ${shellQuote(baseBranch)} --head ${shellQuote(branchName)} --title ${shellQuote(bodyLine)} --body-file ${shellQuote('<your-description.md>')}  # the body starts with: ${bodyLine}`,
    `fleet-v2 conductor close-work-order --work-order-id ${shellQuote(workOrderId)} --pr '<pr-number>' --merge-sha '<merge-sha>' --bind-external --yes`,
  ];
}

type TakeoverDecision<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly result: TakeoverPlanResult };

function accept<T>(value: T): TakeoverDecision<T> {
  return { ok: true, value };
}

function reject<T>(result: TakeoverPlanResult): TakeoverDecision<T> {
  return { ok: false, result };
}

function runDecision(facts: TakeoverFacts): TakeoverDecision<TakeoverRunFacts> {
  if (facts.run.outcome === 'unreadable') {
    return reject(unknownStore());
  }
  if (facts.run.outcome === 'absent') {
    return reject(refuse('not-found'));
  }
  if (!LANE_RUN_ID_PATTERN.test(facts.run.value.runId)) {
    return reject(unknownStore());
  }
  return accept(facts.run.value);
}

function journalDecision(facts: TakeoverFacts, run: TakeoverRunFacts): TakeoverDecision<void> {
  if (facts.journal.outcome !== 'read') {
    return reject(unknownStore());
  }
  if (run.parked === null || laneRunJournalState(facts.journal.value, run.runId) !== 'parked') {
    return reject(refuse('not-parked'));
  }
  return accept(undefined);
}

function workOrderDecision(facts: TakeoverFacts): TakeoverDecision<TakeoverWorkOrderFacts> {
  if (facts.workOrder.outcome !== 'read') {
    return reject(unknownStore());
  }
  return accept(facts.workOrder.value);
}

function attemptsDecision(facts: TakeoverFacts, run: TakeoverRunFacts): TakeoverDecision<readonly AttemptRecord[]> {
  if (facts.attempts.outcome !== 'read') {
    return reject(unknownStore());
  }
  if (facts.attempts.value.some((attempt) => attempt.workOrderId !== run.workOrderId)) {
    return reject({ outcome: 'unknown', reason: 'attempt-mismatch' });
  }
  return accept(facts.attempts.value);
}

function profileDecision(facts: TakeoverFacts): TakeoverDecision<ProjectProfileView> {
  if (facts.profile.outcome === 'unreadable') {
    return reject(unknownStore());
  }
  if (facts.profile.outcome === 'absent') {
    return reject(refuse('clone-unknown'));
  }
  return accept(facts.profile.value);
}

function hostDecision(attempt: AttemptRecord): TakeoverDecision<string> {
  const host = attempt.runner?.hostName;
  if (typeof host !== 'string' || host.trim() === '') {
    return reject(refuse('host-unknown'));
  }
  return accept(host);
}

function cloneDecision(profile: ProjectProfileView, host: string): TakeoverDecision<{ readonly path: string; readonly worktreeRoot: string }> {
  const clone = cloneOf(profile, host);
  if (clone === null) {
    return reject(refuse('clone-unknown'));
  }
  return accept(clone);
}

/**
 * The stored attempt paths the plan prints, and the planned worktree directly under the stored root.
 * A path that is not plain is a record this command cannot show: it would send a person elsewhere.
 */
function pathsDecision(
  collected: AttemptRecord,
  latest: AttemptRecord,
  worktreeRoot: string,
  branchName: string,
): TakeoverDecision<{ readonly briefPath: string | null; readonly runWorktreePath: string; readonly worktreePath: string }> {
  const briefPath = collected.briefPackagePath;
  const runWorktreePath = latest.worktreePath;
  const worktreePath = join(worktreeRoot, branchName.replaceAll('/', '-'));
  const plain = (briefPath === null || isPlainPath(briefPath)) && isPlainPath(runWorktreePath);
  if (!plain || dirname(worktreePath) !== worktreeRoot) {
    return reject(unknownStore());
  }
  return accept({ briefPath, runWorktreePath, worktreePath });
}

/**
 * The pure decision over the records read: a plan, one named refusal, or an unreadable store. It
 * never reads a store, takes a lock or writes anything. With `handoverPath` the next steps are the
 * ones that follow once the worktree is made and that file is written.
 */
export function planTakeover(facts: TakeoverFacts, handoverPath: string | null = null): TakeoverPlanResult {
  const run = runDecision(facts);
  if (!run.ok) {
    return run.result;
  }
  const parked = journalDecision(facts, run.value);
  if (!parked.ok) {
    return parked.result;
  }
  const order = workOrderDecision(facts);
  if (!order.ok) {
    return order.result;
  }
  const attempts = attemptsDecision(facts, run.value);
  if (!attempts.ok) {
    return attempts.result;
  }
  const attemptPlan = attemptPlans(attempts.value);
  if (!attemptPlan.ok) {
    return attemptPlan.result;
  }
  const collected = newestCollectedAttempt(attempts.value);
  const lastCommit = collected?.artifacts?.headCommit ?? null;
  if (collected === null || lastCommit === null) {
    return refuse('no-commit');
  }
  const host = hostDecision(collected);
  if (!host.ok) {
    return host.result;
  }
  const profile = profileDecision(facts);
  if (!profile.ok) {
    return profile.result;
  }
  const clone = cloneDecision(profile.value, host.value);
  if (!clone.ok) {
    return clone.result;
  }
  const branchName = takeoverBranchName(order.value, run.value.runId);
  if (!isSafeParkBranchName(branchName)) {
    return refuse('branch-unsafe');
  }
  const paths = pathsDecision(collected, attempts.value.at(-1) ?? collected, clone.value.worktreeRoot, branchName);
  if (!paths.ok) {
    return paths.result;
  }
  const { briefPath, runWorktreePath, worktreePath } = paths.value;
  const findings = findingPlans(run.value);
  const handover = boundedHandover(handoverLines(order.value.id, briefPath, findings, attemptPlan.value));
  const workOrderId = oneLine(order.value.id);
  return {
    outcome: 'planned',
    runId: run.value.runId,
    workOrderId,
    host: oneLine(host.value),
    clone: clone.value.path,
    lastCommit,
    branchName,
    worktreePath,
    briefPath,
    runWorktreePath,
    findings,
    attempts: attemptPlan.value,
    pullRequest: pullRequestPlan(facts.pullRequest),
    handover,
    nextSteps: nextSteps({
      runId: run.value.runId,
      workOrderId,
      baseBranch: resolveWorkOrderBaseBranch(order.value),
      host: oneLine(host.value),
      clone: clone.value.path,
      branchName,
      worktreePath,
      runWorktreePath,
      lastCommit,
    }, handoverPath),
  };
}

async function capture<T>(read: () => Promise<T | null>): Promise<ReadFact<T>> {
  try {
    const value = await read();
    return value === null ? { outcome: 'absent' } : { outcome: 'read', value };
  } catch {
    return { outcome: 'unreadable' };
  }
}

async function readPullRequest(
  runtime: FleetCliRuntime,
  run: TakeoverRunFacts,
  order: TakeoverWorkOrderFacts | null,
): Promise<ReadPullRequestResult> {
  if (order === null) {
    return { outcome: 'unavailable', reason: 'forge-failed' };
  }
  const repository = parseForgeRepositoryCoordinates(order.repository);
  if (repository === null) {
    return { outcome: 'unavailable', reason: 'forge-failed' };
  }
  const branchName = run.branchName ?? `fleet/${run.runId}`;
  try {
    return await runtime.execution.forgeRead.readPullRequest({
      ref: { kind: 'branch', branchName },
      repository,
    });
  } catch {
    return { outcome: 'unavailable', reason: 'forge-failed' };
  }
}

/** Production uses read-only lane stores; a fake runtime keeps its own read ports. */
function laneStores(runtime: FleetCliRuntime, stateDir: string): {
  readonly runs: Pick<FleetCliRuntime['conductor']['laneRunRepository'], 'get'>;
  readonly journal: Pick<FleetCliRuntime['conductor']['laneRunJournal'], 'listForRun'>;
} {
  if (runtime.conductor.laneRunRepository instanceof LaneRunRepositoryAdapter) {
    return {
      runs: new LaneRunRepositoryAdapter({ stateDir, readOnly: true }),
      journal: new LaneRunJournalAdapter({ stateDir, readOnly: true }),
    };
  }
  return {
    runs: runtime.conductor.laneRunRepository,
    journal: runtime.conductor.laneRunJournal,
  };
}

/** The project's profile through the instance that never quarantines, locks or follows a link. */
function readProfile(runtime: FleetCliRuntime, projectId: string): Promise<ProjectProfileView | null> {
  const profiles = new ProjectProfileReadAdapter({
    inspect: async () => {
      const listed = await runtime.coordination.listProjectProfilesReadOnly.listProjectProfiles({});
      if (listed.outcome !== 'listed') return listed;
      const profile = listed.profiles.find((entry) => entry.projectId === projectId);
      return profile === undefined ? { outcome: 'not-found' } : { outcome: 'found', profile };
    },
  });
  return profiles.readProjectProfile(projectId);
}

/**
 * Whether every own key the stored attempt carries is a key the domain reader kept. The reader
 * rebuilds a record of the fields it knows and drops the rest, so a key it dropped is one this
 * command never validated; the stored record is then not one to plan from. The record was read
 * through the reader with the proxy detector, so it is plain data by the time its keys are listed.
 */
function hasOnlyValidatedKeys(stored: unknown, validated: AttemptRecord): boolean {
  if (typeof stored !== 'object' || stored === null) {
    return false;
  }
  return Object.keys(stored).every((key) => Object.hasOwn(validated, key));
}

/**
 * The run's attempts, each read through the domain reader. A record the reader refuses, one it
 * could not keep whole, and one that is absent are all records this command cannot plan from.
 */
async function readAttempts(
  attemptReader: (attemptId: string) => Promise<AttemptRecord | null>,
  attemptIds: readonly string[],
): Promise<ReadFact<readonly AttemptRecord[]>> {
  const reads = await Promise.all(attemptIds.map((attemptId) => capture(() => attemptReader(attemptId))));
  const attempts: AttemptRecord[] = [];
  for (const attemptRead of reads) {
    if (attemptRead.outcome !== 'read') {
      return unreadable();
    }
    const decodedAttempt = readAttemptRecord(attemptRead.value, { isProxy: types.isProxy });
    if (!decodedAttempt.ok || !hasOnlyValidatedKeys(attemptRead.value, decodedAttempt.record)) {
      return unreadable();
    }
    attempts.push(decodedAttempt.record);
  }
  return { outcome: 'read', value: attempts };
}

/** Reads every record. A `knownPullRequest` is reused, so a second read never waits for the forge. */
async function readFacts(
  runtime: FleetCliRuntime,
  runId: string,
  stateDir: string,
  knownPullRequest?: ReadPullRequestResult,
): Promise<TakeoverFacts> {
  const stores = laneStores(runtime, stateDir);
  const runRead = await capture(() => stores.runs.get(runId));
  if (runRead.outcome !== 'read') {
    return {
      run: runRead,
      journal: unreadable(),
      workOrder: unreadable(),
      attempts: unreadable(),
      profile: unreadable(),
      pullRequest: { outcome: 'not-found' },
    };
  }
  const run: TakeoverRunFacts = runRead.value;
  // The read-only instances of both stores, never the writable repositories.
  const { readSeatAttempt, readSeatWorkOrder } = runtime.execution;
  const [journalRead, workOrderRead, attempts] = await Promise.all([
    capture(() => stores.journal.listForRun(runId)),
    capture(() => readSeatWorkOrder(run.workOrderId)),
    readAttempts(readSeatAttempt, run.attemptIds),
  ]);
  const workOrder: TakeoverWorkOrderFacts | null = workOrderRead.outcome === 'read'
    ? workOrderRead.value
    : null;
  const profile = workOrder === null
    ? unreadable<ProjectProfileView>()
    : await capture(() => readProfile(runtime, workOrder.projectId));
  return {
    run: { outcome: 'read', value: run },
    journal: journalRead,
    workOrder: workOrder === null ? unreadable() : { outcome: 'read', value: workOrder },
    attempts,
    profile,
    pullRequest: knownPullRequest ?? await readPullRequest(runtime, run, workOrder),
  };
}

interface TakeoverArguments {
  readonly run: string;
  /** The new file of `--yes --handover`, or null for the dry run. */
  readonly handover: string | null;
}

/** The options as one plain record, or null when one is unknown, repeated or lacks its value. */
function optionRecord(argv: readonly string[]): Record<string, unknown> | null {
  const options = new Map<string, unknown>();
  const words = [...argv];
  while (words.length > 0) {
    const word = words.shift();
    const isFlag = word === '--yes';
    if ((!isFlag && word !== '--run' && word !== '--handover') || options.has(word) || (!isFlag && words.length === 0)) {
      return null;
    }
    options.set(word, isFlag ? true : words.shift());
  }
  return Object.fromEntries([...options].map(([name, value]) => [name.slice(2), value]));
}

/** Decode the arguments once; `--yes` and `--handover` are accepted only together. */
function takeoverArguments(argv: readonly string[]): TakeoverArguments | null {
  const decoded = TAKEOVER_ARGUMENTS_CODEC.decode(optionRecord(argv));
  if (!decoded.ok || !LANE_RUN_ID_PATTERN.test(decoded.value.run)) {
    return null;
  }
  const { run, yes, handover } = decoded.value;
  if ((yes === undefined) !== (handover === undefined)) {
    return null;
  }
  return { run, handover: handover ?? null };
}

/** Whether the path is absolute and plain, names nothing yet (not even a link) and has an existing folder. */
async function isNewFilePath(path: string): Promise<boolean> {
  if (!isPlainPath(path)) {
    return false;
  }
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return false;
    }
  }
  try {
    return (await stat(dirname(path))).isDirectory();
  } catch {
    return false;
  }
}

function lookFirst(plan: TakeoverPlan): TakeoverLookFirst {
  return {
    host: plan.host,
    branchName: plan.branchName,
    worktreePath: plan.worktreePath,
    nextSteps: [
      `Look at ${plan.worktreePath} on ${plan.host} first: the worktree or its branch may have been made.`,
      `git -C ${shellQuote(plan.clone)} worktree list`,
      `git -C ${shellQuote(plan.clone)} branch --list ${shellQuote(plan.branchName)}`,
    ],
  };
}

/** Create the planned worktree; null when it was created. The adapter bounds every command it runs. */
async function createWorktree(
  runtime: FleetCliRuntime,
  plan: TakeoverPlan,
  recordedHost: AttemptRunnerRecord,
): Promise<TakeoverPrepareResult | null> {
  let answer: Awaited<ReturnType<FleetCliRuntime['conductor']['takeoverWorkspace']['createWorktreeOnNewBranch']>>;
  try {
    answer = await runtime.conductor.takeoverWorkspace.createWorktreeOnNewBranch({
      clonePath: plan.clone,
      // The plan puts the worktree directly under the stored root.
      worktreeRoot: dirname(plan.worktreePath),
      worktreePath: plan.worktreePath,
      branchName: plan.branchName,
      startCommit: plan.lastCommit,
      recordedHost,
    });
  } catch {
    return { outcome: 'unknown', reason: 'create-failed', ...lookFirst(plan) };
  }
  if (answer.outcome === 'created') {
    return null;
  }
  const { outcome, reason } = answer;
  if (outcome === 'unknown') {
    return { outcome, reason, ...lookFirst(plan) };
  }
  const known = CREATE_REFUSAL_REASONS.find((entry) => entry === reason);
  if (known === undefined) {
    return { outcome: 'unknown', reason: 'create-refusal-unrecognised', ...lookFirst(plan) };
  }
  if (known === 'head-mismatch' || known === 'branch-mismatch') {
    // git added the worktree, so the state is not the refused one; it is only not the one asked for.
    return { outcome: 'unknown', reason: known, ...lookFirst(plan) };
  }
  if (REFUSED_WITH_HANDOVER.has(known)) {
    // The path or the branch may have been made by an earlier step; the install steps would be wrong.
    return { outcome, reason: known, handover: plan.handover, ...lookFirst(plan) };
  }
  // `find` does not narrow, so the four reasons handled above are named out here.
  return { outcome, reason: known as ExcludeTakeoverCreateRefusal };
}

type GuardedCreation = { readonly created: TakeoverPlan } | { readonly stopped: TakeoverPrepareResult };

/** Under the guard: read again, refuse any difference from the first read, then create the worktree. */
async function replanAndCreate(
  runtime: FleetCliRuntime,
  stateDir: string,
  runId: string,
  first: TakeoverFacts,
  handoverPath: string,
): Promise<GuardedCreation> {
  const facts = await readFacts(runtime, runId, stateDir, first.pullRequest);
  const plan = planTakeover(facts, handoverPath);
  if (plan.outcome === 'unknown') {
    return { stopped: plan };
  }
  // The whole records are compared: a resume that is only journaled leaves the plan itself the same.
  if (plan.outcome !== 'planned' || !isDeepStrictEqual(facts, first)) {
    return { stopped: { outcome: 'refused', reason: 'run-changed' } };
  }
  const attempts = facts.attempts.outcome === 'read' ? facts.attempts.value : [];
  const recordedHost = newestCollectedAttempt(attempts)?.runner ?? null;
  if (recordedHost === null) {
    return { stopped: { outcome: 'refused', reason: 'host-unknown' } };
  }
  const stopped = await createWorktree(runtime, plan, recordedHost);
  return stopped === null ? { created: plan } : { stopped };
}

/** Write the handover to a new file only; false when it could not be written in full. */
async function writeHandover(path: string, text: string): Promise<boolean> {
  try {
    await writeFile(path, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** The `--yes` path, after a first read that could be planned from. */
async function prepareTakeover(
  runtime: FleetCliRuntime,
  stateDir: string,
  runId: string,
  first: TakeoverFacts,
  handoverPath: string,
  nowIso: string,
): Promise<TakeoverPrepareResult> {
  // Kept outside the guard: a guard that fails after the creation must not hide what was created.
  const answers: GuardedCreation[] = [];
  await recordUnderDriverLeaseGuard(runtime, stateDir, nowIso, async () => {
    answers.push(await replanAndCreate(runtime, stateDir, runId, first, handoverPath));
  });
  const [answer] = answers;
  if (answer === undefined) {
    return { outcome: 'refused', reason: 'driver-lease-live' };
  }
  if ('stopped' in answer) {
    return answer.stopped;
  }
  const plan = answer.created;
  const handoverWritten = await writeHandover(handoverPath, plan.handover);
  const missing = 'The handover file was not written in full: put the handover text of this document in a file first.';
  return {
    ...plan,
    outcome: 'prepared',
    handoverPath,
    handoverWritten,
    nextSteps: handoverWritten ? plan.nextSteps : [missing, ...plan.nextSteps],
  };
}

async function takeoverResult(
  runtime: FleetCliRuntime,
  stateDir: string,
  { run, handover }: TakeoverArguments,
  nowIso: string,
): Promise<TakeoverPlanResult | TakeoverPrepareResult> {
  let first: TakeoverFacts;
  let plan: TakeoverPlanResult;
  try {
    first = await readFacts(runtime, run, stateDir);
    plan = planTakeover(first);
  } catch {
    return unknownStore();
  }
  if (handover === null || plan.outcome !== 'planned') {
    return plan;
  }
  return prepareTakeover(runtime, stateDir, run, first, handover, nowIso);
}

function exitCodeOf(result: TakeoverPlanResult | TakeoverPrepareResult): number {
  const done = result.outcome === 'planned' || (result.outcome === 'prepared' && result.handoverWritten);
  return done ? 0 : 1;
}

/**
 * `conductor takeover --run <runId> [--yes --handover <abs file>]`: one JSON document; 0 for a plan
 * or a complete preparation, 1 for a refusal, an unknown state or a handover that was not written.
 */
export async function takeoverCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const parsed = takeoverArguments(argv);
  if (parsed === null) {
    io.stderr(`conductor takeover takes --run <runId>, alone or with both --yes and --handover <abs file>\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const { stateDir } = options;
  if (stateDir === undefined || stateDir.trim() === '') {
    io.stderr(`conductor takeover needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  if (parsed.handover !== null && !(await isNewFilePath(parsed.handover))) {
    io.stderr(`conductor takeover --handover takes the absolute path of a file that does not exist, in an existing folder\n${CONDUCTOR_HELP}\n`);
    return 2;
  }
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const result = await takeoverResult(runtime, stateDir, parsed, nowIso);
  io.stdout(`${JSON.stringify(result)}\n`);
  return exitCodeOf(result);
}
