/**
 * The `merge` command group of the CLI driver (plan DT4). Flags only; the
 * driver mints ULIDs and computes fresh deadlines, never the store.
 */

import {
  str,
  strArr,
  optNum,
  optStr,
  parseDurationOption,
  sleep,
  CliUsageError,
  DEFAULT_WAIT_MAX_MS,
  DEFAULT_WAIT_INTERVAL_MS,
  type Payload,
} from './commands/payload.js';
import type { CommandHandler } from './commands/payload.js';
import type { InspectMergeReadinessResult } from '@fleet/work-execution';
import type { ImportTrainStateRefusal } from '@fleet/work-execution';
import type {
  BaseBranchValue,
  DecideShadowMergeRequest,
  DecideShadowMergeResult,
} from '@fleet/work-execution';
import { parseBaseBranch } from '@fleet/work-execution';
import { findMergeRepository } from '@fleet/installation';
import { toDaemonRepositoryRefs } from './composition/daemon.js';
import type { FleetCliRuntime } from './composition.js';
import { newUlid } from './ulid.js';

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const HEAD40_PATTERN = /^[0-9a-f]{40}$/;

/** Parse `--repository owner/repo`; undefined when absent, usage error when malformed. */
function repositoryFromPayload(p: Payload): { owner: string; repo: string } | undefined {
  const raw = str(p, 'repository').trim();
  if (raw === '') {
    return undefined;
  }
  const segments = raw.split('/');
  if (segments.length !== 2) {
    throw new CliUsageError('merge commands require --repository as owner/repo');
  }
  const [owner, repo] = segments;
  if (
    !REPOSITORY_SEGMENT_PATTERN.test(owner) ||
    !REPOSITORY_SEGMENT_PATTERN.test(repo) ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    throw new CliUsageError('merge commands require --repository as owner/repo with valid segments');
  }
  return { owner, repo };
}

function requiredEntryId(p: Payload, subcommand: string): string {
  const entryId = str(p, 'entryId').trim();
  if (entryId === '') {
    throw new CliUsageError(`merge ${subcommand} requires --entry-id`);
  }
  return entryId;
}

/** CO25: the default `--timeout` for one readiness read (30 s). */
const DEFAULT_READINESS_TIMEOUT_MS = 30 * 1000;
/** S1U2: the default and the cap for one `merge decide` shadow decision. */
const DEFAULT_DECIDE_TIMEOUT_MS = 20_000;

/** The outcomes a decide result may carry; anything else is a malformed result. */
const DECIDE_OUTCOMES: ReadonlySet<string> = new Set([
  'journalled',
  'already-journalled',
  'not-ready',
  'refused',
  'budget-exhausted',
]);

/** The full typed shape one decide result must carry: a known outcome, a non-empty string reasonCode and a string-or-null journalKey. */
function isDecideResultShape(value: unknown): value is DecideShadowMergeResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const view = value as { outcome?: unknown; reasonCode?: unknown; journalKey?: unknown };
  if (!DECIDE_OUTCOMES.has(view.outcome as string)) {
    return false;
  }
  if (typeof view.reasonCode !== 'string' || view.reasonCode.length === 0) {
    return false;
  }
  return view.journalKey === null || typeof view.journalKey === 'string';
}
const MAX_DECIDE_TIMEOUT_MS = 120_000;

/** S1U2: the base the pair was queued for; `main` unless `--base` says otherwise. */
function decideBaseBranchOf(p: Payload): BaseBranchValue {
  const raw = optStr(p, 'base');
  if (raw === undefined) {
    return 'main';
  }
  const parsed = parseBaseBranch(raw);
  if (parsed === undefined) {
    throw new CliUsageError('merge decide: --base must be main or chain/<lowercase-dashes>');
  }
  return parsed;
}
/** CO25: one required context name pattern (mirrors the CLI repository segments). */
const CONTEXT_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;

function requiredPullRequest(p: Payload, subcommand: string): number {
  const raw = p['pullRequest'];
  if (typeof raw === 'boolean') {
    throw new CliUsageError(`merge ${subcommand}: --pull-request must be a positive integer`);
  }
  const n = optNum(p, 'pullRequest');
  if (n === undefined || !Number.isSafeInteger(n) || n < 1) {
    throw new CliUsageError(`merge ${subcommand}: --pull-request must be a positive integer`);
  }
  return n;
}

function optionalHead(p: Payload, subcommand: string): string | null {
  const head = optStr(p, 'head');
  if (head === undefined) {
    return null;
  }
  if (!HEAD40_PATTERN.test(head)) {
    throw new CliUsageError(`merge ${subcommand}: --head must be 40 lowercase hex characters`);
  }
  return head;
}

function requiredContextsOf(p: Payload, subcommand: string): string[] {
  const raw = p['contexts'];
  if (raw === undefined) {
    return ['gate'];
  }
  if (typeof raw !== 'string' && !Array.isArray(raw)) {
    throw new CliUsageError(`merge ${subcommand}: --contexts must be a comma-separated list of context names`);
  }
  const contexts = strArr(p, 'contexts');
  for (const name of contexts) {
    if (!CONTEXT_NAME_PATTERN.test(name)) {
      throw new CliUsageError(`merge ${subcommand}: --contexts must be a comma-separated list of context names`);
    }
  }
  return contexts;
}

/** Cap on how many own flags `parseMergeImportFlags` reads; linear cost. */
const MAX_MERGE_IMPORT_OWN_KEYS = 64;
/** Cap on one string flag's length before validation; linear cost. */
const MAX_MERGE_IMPORT_FLAG_LENGTH = 4096;

const PROTOTYPE_POLLUTING_FLAGS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** The parsed, validated `merge import` flags (GR1b). */
export interface MergeImportFlags {
  readonly repository: { readonly owner: string; readonly repo: string };
  readonly stateDir: string;
  readonly apply: boolean;
  /** From `--grant`; `null` when absent or not a non-empty string. */
  readonly grantId: string | null;
  /** From `--project`; `null` when absent or not a non-empty string. */
  readonly projectId: string | null;
  /** OD7a1: from `--scheduled`; grant pickup moves to run time. */
  readonly scheduled: boolean;
}

/**
 * Pure, descriptor-safe parse of the `merge import` flags (GR1b). It reads
 * own enumerable data-property descriptors only — a getter or a Proxy `get`
 * trap never runs — and its cost is linear in the capped input (see
 * `MAX_MERGE_IMPORT_OWN_KEYS` / `MAX_MERGE_IMPORT_FLAG_LENGTH`). It throws
 * `CliUsageError` (CLI exit 2) by design for: a non-plain-object payload, a
 * getter-carrying or prototype-polluting own key, `--authority` in any form,
 * a malformed `--repository`, a missing `--legacy-state-dir`, or `--apply`
 * without both `--grant <id>` and `--project <id>`. `grantId` and
 * `projectId` are read from the `grant` and `project` payload keys; a grant
 * id is a non-secret handle and may be printed, never a secret.
 */
export function parseMergeImportFlags(raw: unknown): MergeImportFlags {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new CliUsageError('merge import requires --repository owner/repo and --legacy-state-dir <path>');
  }
  const names = Object.keys(raw);
  if (names.length > MAX_MERGE_IMPORT_OWN_KEYS) {
    throw new CliUsageError('merge import received too many flags');
  }
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const name of names) {
    if (PROTOTYPE_POLLUTING_FLAGS.has(name)) {
      throw new CliUsageError('merge import does not accept that flag');
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, name);
    if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new CliUsageError('merge import does not accept that flag');
    }
    if (name === 'authority' && descriptor.value !== undefined) {
      throw new CliUsageError('merge import does not accept --authority; use --grant and --project');
    }
    snapshot[name] = descriptor.value;
  }
  const repository = repositoryFromPayload(snapshot as Payload);
  if (repository === undefined) {
    throw new CliUsageError('merge import requires --repository owner/repo');
  }
  const stateDir = str(snapshot as Payload, 'legacyStateDir').trim();
  if (stateDir === '' || stateDir.length > MAX_MERGE_IMPORT_FLAG_LENGTH) {
    throw new CliUsageError('merge import requires --legacy-state-dir');
  }
  const apply = snapshot['apply'] === true || snapshot['apply'] === 'true';
  const scheduled =
    snapshot['scheduled'] === true || snapshot['scheduled'] === 'true';
  const readId = (key: string): string | null => {
    const value = snapshot[key];
    return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_MERGE_IMPORT_FLAG_LENGTH
      ? value
      : null;
  };
  const grantId = readId('grant');
  const projectId = readId('project');
  if (apply && (projectId === null || (grantId === null && !scheduled))) {
    throw new CliUsageError('merge import --apply requires --grant <id> and --project <id>');
  }
  return { repository, stateDir, apply, grantId, projectId, scheduled };
}

/**
 * OD7a1: the grant/authorization refusals a scheduled import skips quietly:
 * the shadow intake timer runs every few minutes, so a missing, expired,
 * revoked or not-yet-approved grant is the normal idle state, not an error.
 * Every other `ImportTrainStateRefusal` reason stays loud and exits 1.
 */
const QUIET_SCHEDULED_REFUSALS: ReadonlySet<ImportTrainStateRefusal> = new Set([
  'grant-missing',
  'grant-expired',
  'grant-revoked',
  'grant-not-approved',
]);

function skippedResult(reason: string): {
  readonly outcome: 'skipped';
  readonly lines: readonly string[];
} {
  return { outcome: 'skipped', lines: [`shadow-intake skipped ${reason}`] };
}

export const mergeCommands: Readonly<Record<string, CommandHandler>> = { enqueue: async (p, rt) => {
    // One reading of the clock: a second one could step back, and an id older than its enqueuedAtIso never counts.
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deadlineIso = new Date(nowMs + 60_000).toISOString();
    const repository = repositoryFromPayload(p);
    if (repository === undefined) {
      throw new CliUsageError('merge enqueue requires --repository owner/repo');
    }
    const pullRequest = optNum(p, 'pullRequest');
    if (pullRequest === undefined || !Number.isSafeInteger(pullRequest) || pullRequest < 1) {
      throw new CliUsageError('merge enqueue: --pull-request must be a positive integer');
    }
    const head = str(p, 'head');
    if (!HEAD40_PATTERN.test(head)) {
      throw new CliUsageError('merge enqueue: --head must be 40 lowercase hex characters');
    }
    let tier = 2;
    const tierRaw = p['tier'];
    if (tierRaw !== undefined) {
      if (
        tierRaw !== 0 &&
        tierRaw !== 1 &&
        tierRaw !== 2 &&
        tierRaw !== '0' &&
        tierRaw !== '1' &&
        tierRaw !== '2'
      ) {
        throw new CliUsageError('merge enqueue: --tier must be 0, 1 or 2');
      }
      tier = Number(tierRaw);
    }
    // `operator` says that somebody ordered this entry: the import, a run and the merge pass never write it.
    return rt.execution.enqueueMerge.enqueue({
      repository,
      pullRequest,
      headOid: head,
      tier,
      enqueuedBy: 'operator',
      runId: null,
      entryId: newUlid(nowMs),
      successorEntryId: newUlid(nowMs),
      enqueuedAtIso: nowIso,
      deadlineIso,
    });
  },
  list: async (p, rt) => {
    const deadlineIso = new Date(Date.now() + 60_000).toISOString();
    const repository = repositoryFromPayload(p);
    return rt.execution.listMergeQueue.list({ repository, deadlineIso });
  },
  drop: async (p, rt) => {
    const deadlineIso = new Date(Date.now() + 60_000).toISOString();
    const entryId = requiredEntryId(p, 'drop');
    const decision = await rt.execution.mergeQueueRepository.dropMergeEntry({ entryId, deadlineIso });
    if (decision.outcome === 'refused') {
      return { outcome: 'refused', reason: decision.reason };
    }
    return decision;
  },
  retry: async (p, rt) => {
    // One reading of the clock: a second one could step back, and an id older than its enqueuedAtIso never counts.
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deadlineIso = new Date(nowMs + 60_000).toISOString();
    const entryId = requiredEntryId(p, 'retry');
    return rt.execution.mergeQueueRepository.retryMergeEntry({
      entryId,
      retryEntryId: newUlid(nowMs),
      enqueuedAtIso: nowIso,
      deadlineIso,
    });
  },
  import: async (p, rt) => {
    const flags = parseMergeImportFlags(p);
    let grantId = flags.grantId;
    // OD7a1: under `--scheduled` the grant handle comes from the loaded
    // installation's `daemon.shadow.grantId` at run time, never from the unit
    // file; an absent handle skips quietly (never a usage error).
    if (flags.scheduled && grantId === null) {
      const shadow = rt.installation?.daemon?.shadow;
      const runtimeGrant =
        typeof shadow?.grantId === 'string' && shadow.grantId.trim() !== ''
          ? shadow.grantId
          : null;
      // OD7a1 fix round 3: the quiet skip must not depend on `flags.apply`.
      // Under `--scheduled` the grant is checked first, so a call without
      // `--apply` also skips instead of calling `importTrainState` without a
      // grant handle.
      if (runtimeGrant === null) {
        return skippedResult('grant-missing');
      }
      grantId = runtimeGrant;
    }
    const result = await rt.execution.importTrainState.importTrainState({
      repository: flags.repository,
      stateDir: flags.stateDir,
      apply: flags.apply,
      grantId,
      projectId: flags.projectId,
    });
    if (result.outcome === 'refused' && flags.scheduled) {
      if (QUIET_SCHEDULED_REFUSALS.has(result.reason)) {
        return skippedResult(result.reason);
      }
      // Loud grant/authorization and non-grant refusals stay refused (exit 1).
    }
    return result;
  },
  export: async (p, rt) => {
    for (const key of Object.keys(p)) {
      if (key !== 'legacy' && key !== 'repository' && key !== 'positional') {
        throw new CliUsageError('merge export does not accept an unknown flag');
      }
    }
    const positional = p['positional'];
    if (positional !== undefined) {
      if (Array.isArray(positional) ? positional.length > 0 : positional !== '') {
        throw new CliUsageError('merge export does not accept an unknown flag');
      }
    }
    if (p['legacy'] !== true && p['legacy'] !== 'true') {
      throw new CliUsageError('merge export requires --legacy');
    }
    const repository = repositoryFromPayload(p);
    if (repository === undefined) {
      throw new CliUsageError('merge export requires --repository owner/repo');
    }
    return rt.execution.exportLegacyTrainState.exportLegacyTrainState({ repository });
  },
  decide: async (p, rt) => {
    const repository = repositoryFromPayload(p);
    if (repository === undefined) {
      throw new CliUsageError('merge decide requires --repository owner/repo');
    }
    const pullRequest = requiredPullRequest(p, 'decide');
    const headOid = optionalHead(p, 'decide');
    if (headOid === null) {
      throw new CliUsageError('merge decide requires --head <40 hex>');
    }
    const timeoutMs = parseDurationOption(p, 'timeout', DEFAULT_DECIDE_TIMEOUT_MS);
    if (timeoutMs <= 0 || timeoutMs > MAX_DECIDE_TIMEOUT_MS) {
      throw new CliUsageError('merge decide: --timeout must be between 1ms and 120s');
    }
    const baseBranch = decideBaseBranchOf(p);
    const deadlineIso = new Date(Date.now() + timeoutMs).toISOString();

    let policyAnswer: Awaited<ReturnType<typeof rt.daemon.mergePolicy.readMergePolicy>> | null = null;
    try {
      policyAnswer = await rt.daemon.mergePolicy.readMergePolicy();
    } catch {
      policyAnswer = null;
    }
    if (policyAnswer === null || policyAnswer.outcome !== 'known') {
      return { outcome: 'refused', reasonCode: 'policy-unavailable', journalKey: null };
    }
    const refs = toDaemonRepositoryRefs(policyAnswer);
    if (!Array.isArray(refs)) {
      return { outcome: 'refused', reasonCode: 'repository-not-configured', journalKey: null };
    }
    const ref = findMergeRepository(refs, `${repository.owner}/${repository.repo}`);
    if (ref === undefined) {
      return { outcome: 'refused', reasonCode: 'repository-not-configured', journalKey: null };
    }
    if (ref.policy.shadow !== true) {
      return { outcome: 'refused', reasonCode: 'policy-not-shadow', journalKey: null };
    }
    const request: DecideShadowMergeRequest = {
      repository: { owner: ref.owner, repo: ref.repo },
      repoDigest: ref.repoDigest,
      projectId: ref.projectId,
      policy: ref.policy,
      pullRequest,
      headOid,
      baseBranch,
      deadlineIso,
    };
    try {
      const port: unknown = rt.daemon.decideShadowMerge;
      const method = (port as { decideShadowMerge?: unknown } | null)?.decideShadowMerge;
      if (typeof method !== 'function') {
        return { outcome: 'refused', reasonCode: 'decide-failed', journalKey: null };
      }
      const result: unknown = await (method as (...args: unknown[]) => Promise<unknown>).call(port, request);
      if (!isDecideResultShape(result)) {
        return { outcome: 'refused', reasonCode: 'decide-failed', journalKey: null };
      }
      return result;
    } catch {
      return { outcome: 'refused', reasonCode: 'decide-failed', journalKey: null };
    }
  },
  ready: async (p, rt) => {
    const repository = repositoryFromPayload(p);
    if (repository === undefined) {
      throw new CliUsageError('merge ready requires --repository owner/repo');
    }
    const pullRequest = requiredPullRequest(p, 'ready');
    const expectedHeadOid = optionalHead(p, 'ready');
    const requiredContexts = requiredContextsOf(p, 'ready');
    const timeoutMs = parseDurationOption(p, 'timeout', DEFAULT_READINESS_TIMEOUT_MS);
    const deadlineIso = new Date(Date.now() + timeoutMs).toISOString();
    return rt.execution.inspectMergeReadiness.inspectMergeReadiness({
      repository,
      pullRequest,
      expectedHeadOid,
      requiredContexts,
      deadlineIso,
    });
  },
  wait: async (p, rt) => runMergeWait(p, rt, SYSTEM_WAIT_CLOCK),
};

/** The clock one `merge wait` loop reads; the system clock in production, a fake in tests. */
export interface MergeWaitClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const SYSTEM_WAIT_CLOCK: MergeWaitClock = { now: () => Date.now(), sleep };

/** The absolute deadline of one readiness read: never past the remaining `--max` budget. */
function readDeadlineIso(clock: MergeWaitClock, timeoutMs: number, remainingMs: number): string {
  return new Date(clock.now() + Math.min(timeoutMs, remainingMs)).toISOString();
}

/**
 * One `merge wait` answer: the port's answers, or the CLI-level wait-timeout
 * wrapper that adds the last read's own reason.
 */
type MergeWaitResult =
  | InspectMergeReadinessResult
  | { outcome: 'still-waiting'; reason: 'wait-timeout'; lastReason: string };

/**
 * The answer a spent budget reports: the typed wait-timeout for a read that was
 * still waiting or could not decide (unknown, for example a deadline under the
 * adapter's budget floor or a forge read cut short), the settled answer itself
 * otherwise.
 */
function budgetSpentResult(answer: InspectMergeReadinessResult): MergeWaitResult {
  if (answer.outcome === 'still-waiting' || answer.outcome === 'unknown') {
    return { outcome: 'still-waiting', reason: 'wait-timeout', lastReason: answer.reason };
  }
  return answer;
}

/**
 * CO25: `merge wait` polls the readiness read until it answers ready (or
 * answers a settled not-open reason). The `--max` budget bounds the whole
 * wait, including any in-flight read: every read's deadline is
 * `min(--timeout, remaining budget)`, so the forge read cannot run past the
 * budget, and a spent budget returns the typed `still-waiting` timeout
 * without starting another read. The clock is injectable for tests.
 */
export async function runMergeWait(
  p: Payload,
  rt: FleetCliRuntime,
  clock: MergeWaitClock,
): Promise<unknown> {
  const repository = repositoryFromPayload(p);
  if (repository === undefined) {
    throw new CliUsageError('merge wait requires --repository owner/repo');
  }
  const pullRequest = requiredPullRequest(p, 'wait');
  const expectedHeadOid = optionalHead(p, 'wait');
  const requiredContexts = requiredContextsOf(p, 'wait');
  const timeoutMs = parseDurationOption(p, 'timeout', DEFAULT_READINESS_TIMEOUT_MS);
  const maxMs = parseDurationOption(p, 'max', DEFAULT_WAIT_MAX_MS);
  const intervalMs = parseDurationOption(p, 'interval', DEFAULT_WAIT_INTERVAL_MS);
  if (maxMs <= 0) {
    throw new CliUsageError("merge wait: '--max' must be greater than zero");
  }
  if (intervalMs <= 0) {
    throw new CliUsageError("merge wait: '--interval' must be greater than zero");
  }
  const budgetEnd = clock.now() + maxMs;
  const readOnce = (deadlineIso: string) =>
    rt.execution.inspectMergeReadiness.inspectMergeReadiness({
      repository,
      pullRequest,
      expectedHeadOid,
      requiredContexts,
      deadlineIso,
    });

  let answer = await readOnce(readDeadlineIso(clock, timeoutMs, maxMs));
  for (;;) {
    if (answer.outcome === 'ready') {
      return answer;
    }
    if (answer.outcome === 'still-waiting' && answer.reason === 'not-open') {
      return answer;
    }
    if (budgetEnd - clock.now() <= 0) {
      return budgetSpentResult(answer);
    }
    await clock.sleep(Math.min(intervalMs, budgetEnd - clock.now()));
    const remainingBudget = budgetEnd - clock.now();
    if (remainingBudget <= 0) {
      return budgetSpentResult(answer);
    }
    answer = await readOnce(readDeadlineIso(clock, timeoutMs, remainingBudget));
  }
}
