/**
 * The six calls of one test to the API of a build, and the readers of their answers. Only the declared fields leave
 * a reader; an answer that lacks one of them is `unreadable`.
 */

import type { RegisterProjectProfileRequest } from '@fleet/operator-coordination';
import { decideStoredReviewOutcome, type RegisterWorkOrderRequest } from '@fleet/work-execution';

import { asRec, call, field, textField, type CallContext, type CallSpec, type CanaryCallResult, type Rec } from './release-canary-answer.js';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const SEVERITIES: readonly string[] = ['blocker', 'major', 'minor', 'nit'];

export interface CanaryProbeCheck {
  readonly name: string;
  /** `null` for a check that is not about one host. */
  readonly host: string | null;
  readonly result: string;
}
export interface CanaryRunView {
  readonly runId: string;
  readonly state: string;
  readonly round: number;
  readonly parked: { readonly reason: string } | null;
  readonly latestAttemptId: string | null;
}
export interface CanaryAttemptView {
  readonly state: string;
  readonly sessionId: string | null;
  readonly headCommit: string | null;
  readonly commitsSinceBase: readonly string[];
  readonly costUsd: number | null;
}
export interface CanaryEvidenceView {
  readonly candidateHeadSha: string;
  readonly verificationReceipts: readonly {
    readonly procedureName: string;
    readonly result: string;
    readonly candidateHeadSha: string;
  }[];
  readonly reviewReceipts: readonly {
    readonly kind: string;
    readonly result: string;
    readonly candidateHeadSha: string;
  }[];
}

export interface CanaryCalls {
  registerProject(project: RegisterProjectProfileRequest): Promise<CanaryCallResult<{ readonly outcome: 'registered' }>>;
  probeProject(projectId: string): Promise<CanaryCallResult<{ readonly checks: readonly CanaryProbeCheck[] }>>;
  registerWorkOrder(workOrder: RegisterWorkOrderRequest): Promise<CanaryCallResult<{ readonly workOrderId: string }>>;
  readRun(runId: string): Promise<CanaryCallResult<CanaryRunView>>;
  readAttempt(attemptId: string): Promise<CanaryCallResult<CanaryAttemptView>>;
  readEvidence(headSha: string): Promise<CanaryCallResult<CanaryEvidenceView>>;
}

/** A string, or `null` when the key is present with `null`; `undefined` when absent or of another type. */
function nullableText(record: Rec, key: string): string | null | undefined {
  const value = field(record, key);
  return value === null || typeof value === 'string' ? value : undefined;
}

function pickArray<T>(value: unknown, pickItem: (item: Rec) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const raw of value as unknown[]) {
    const record = asRec(raw);
    const item = record === null ? null : pickItem(record);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

function pickProbe(result: Rec): { readonly checks: readonly CanaryProbeCheck[] } | null {
  const report = asRec(field(result, 'report'));
  if (report === null) return null;
  const checks = pickArray(field(report, 'checks'), (item) => {
    const name = textField(item, 'name');
    const host = nullableText(item, 'host');
    const outcome = textField(item, 'result');
    return name === null || host === undefined || outcome === null ? null : { name, host, result: outcome };
  });
  return checks === null ? null : { checks };
}

function pickRun(result: Rec): CanaryRunView | null {
  const run = asRec(field(result, 'run'));
  if (run === null) return null;
  const runId = textField(run, 'runId');
  const state = textField(run, 'state');
  const round = field(run, 'round');
  const latestAttemptId = nullableText(run, 'latestAttemptId');
  const rawParked = field(run, 'parked');
  const parked = rawParked === null ? null : asRec(rawParked);
  const reason = parked === null ? null : textField(parked, 'reason');
  const parkedBad = rawParked === undefined || (rawParked !== null && reason === null);
  if (runId === null || state === null || typeof round !== 'number' || latestAttemptId === undefined || parkedBad) {
    return null;
  }
  return { runId, state, round, parked: reason === null ? null : { reason }, latestAttemptId };
}

type ArtifactsView = Pick<CanaryAttemptView, 'headCommit' | 'commitsSinceBase'>;

/** The record holds `null` until the artifacts are collected: no head and no commits. */
function pickArtifacts(value: unknown): ArtifactsView | null {
  if (value === null) return { headCommit: null, commitsSinceBase: [] };
  const artifacts = asRec(value);
  if (artifacts === null) return null;
  const headCommit = nullableText(artifacts, 'headCommit');
  const commits = field(artifacts, 'commitsSinceBase');
  const commitsOk = Array.isArray(commits) && (commits as unknown[]).every((c) => typeof c === 'string');
  if (headCommit === undefined || !commitsOk) return null;
  return { headCommit, commitsSinceBase: commits as string[] };
}

/**
 * The cost of an attempt; `undefined` when unreadable. The record type lets `usage` be absent or `null` (not
 * measured), so for this one field a missing value is read as no cost instead of as unreadable.
 */
function pickCost(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  const usage = asRec(value);
  if (usage === null) return undefined;
  const costUsd = field(usage, 'costUsd');
  return costUsd === null || typeof costUsd === 'number' ? costUsd : undefined;
}

function pickAttempt(result: Rec): CanaryAttemptView | null {
  const attempt = asRec(field(result, 'attempt'));
  if (attempt === null) return null;
  const state = textField(attempt, 'state');
  const sessionId = nullableText(attempt, 'sessionId');
  const artifacts = pickArtifacts(field(attempt, 'artifacts'));
  const costUsd = pickCost(field(attempt, 'usage'));
  if (state === null || sessionId === undefined || artifacts === null || costUsd === undefined) return null;
  return { state, sessionId, ...artifacts, costUsd };
}

/** A receipt without a kind reads as `code-review`; `null` for a kind that is not text. */
function receiptKind(value: unknown): string | null {
  if (value === undefined) return 'code-review';
  return typeof value === 'string' ? value : null;
}

type ReviewSeverity = { readonly severity: string };

/** The severities of a review, and nothing else of its findings; `null` when one cannot be read. */
function pickSeverities(value: unknown): ReviewSeverity[] | null {
  return pickArray(value, (item) => {
    const severity = textField(item, 'severity');
    return severity !== null && SEVERITIES.includes(severity) ? { severity } : null;
  });
}

const RESULT_OF = { passed: 'pass', failed: 'fail', unknown: 'unknown' } as const;

/**
 * The result of a review by the one rule for stored reviews, which reads `passed` and `failed` where the answer says
 * `pass` and `fail`. The answer has no journal, so a failed review that its scope cleared stays failed.
 */
function reviewResult(result: string, findings: readonly ReviewSeverity[]): string {
  if (result !== 'pass' && result !== 'fail') return result;
  const verdict = result === 'pass' ? 'passed' : 'failed';
  return RESULT_OF[decideStoredReviewOutcome({ verdict, findings }, { runId: '', round: 0, entries: [] })];
}

function pickEvidence(result: Rec): CanaryEvidenceView | null {
  const assessment = asRec(field(result, 'assessment'));
  if (assessment === null) return null;
  const candidateHeadSha = textField(assessment, 'candidateHeadSha');
  if (candidateHeadSha === null) return null;
  const verificationReceipts = pickArray(field(assessment, 'verificationReceipts'), (item) => {
    const procedureName = textField(item, 'procedureName');
    const outcome = textField(item, 'result');
    const head = textField(item, 'candidateHeadSha');
    return procedureName === null || outcome === null || head === null
      ? null
      : { procedureName, result: outcome, candidateHeadSha: head };
  });
  const reviewReceipts = pickArray(field(assessment, 'reviewReceipts'), (item) => {
    const kind = receiptKind(field(item, 'kind'));
    const outcome = textField(item, 'result');
    const head = textField(item, 'candidateHeadSha');
    const findings = pickSeverities(field(item, 'findings'));
    return kind === null || outcome === null || head === null || findings === null
      ? null
      : { kind, result: reviewResult(outcome, findings), candidateHeadSha: head };
  });
  if (verificationReceipts === null || reviewReceipts === null) return null;
  return { candidateHeadSha, verificationReceipts, reviewReceipts };
}

function refusedCall(): Promise<{ readonly ok: false; readonly reason: 'refused' }> {
  return Promise.resolve({ ok: false, reason: 'refused' });
}

/** The calls of one started API. `isOver` says that the child has ended or is being ended: nothing is sent then. */
export function buildCalls(
  ctx: CallContext,
  timing: { readonly callMs: number; readonly probeMs: number },
  isOver: () => boolean,
): CanaryCalls {
  const send = <T>(spec: CallSpec<T>): Promise<CanaryCallResult<T>> =>
    isOver() ? Promise.resolve({ ok: false, reason: 'error' }) : call(ctx, spec);
  const read = <T>(path: string, outcome: string, pick: (result: Rec) => T | null): Promise<CanaryCallResult<T>> =>
    send({ method: 'GET', path, timeoutMs: timing.callMs, outcome, allowNotFound: true, pick });
  return {
    registerProject: (project) =>
      ID_PATTERN.test(project.projectId)
        ? send({
            method: 'POST',
            path: '/v1/projects',
            body: project,
            timeoutMs: timing.callMs,
            outcome: 'registered',
            allowNotFound: false,
            pick: () => ({ outcome: 'registered' as const }),
          })
        : refusedCall(),
    probeProject: (projectId) =>
      ID_PATTERN.test(projectId)
        ? send({
            method: 'POST',
            path: `/v1/projects/${projectId}/probe`,
            body: {},
            timeoutMs: timing.probeMs,
            outcome: 'probed',
            allowNotFound: true,
            pick: pickProbe,
          })
        : refusedCall(),
    registerWorkOrder: (workOrder) =>
      ID_PATTERN.test(workOrder.workOrderId)
        ? send({
            method: 'POST',
            path: '/v1/work-orders',
            body: workOrder,
            timeoutMs: timing.callMs,
            outcome: 'registered',
            allowNotFound: false,
            pick: (result) => {
              const order = asRec(field(result, 'workOrder'));
              return order !== null && textField(order, 'id') === workOrder.workOrderId
                ? { workOrderId: workOrder.workOrderId }
                : null;
            },
          })
        : refusedCall(),
    readRun: (runId) => (ID_PATTERN.test(runId) ? read(`/v1/runs/${runId}?journalLimit=1`, 'listed', pickRun) : refusedCall()),
    readAttempt: (attemptId) =>
      ID_PATTERN.test(attemptId) ? read(`/v1/attempts/${attemptId}`, 'found', pickAttempt) : refusedCall(),
    readEvidence: (headSha) =>
      HEAD_PATTERN.test(headSha) ? read(`/v1/heads/${headSha}/evidence`, 'found', pickEvidence) : refusedCall(),
  };
}
