/**
 * Live executor core for adopted merge-queue entries; the merge-pass hook is a later slice.
 * Stored records and port answers are decoded once here. A forge write requires a
 * matching Tier, current pull-request head, fresh adoption re-read, doctor check and grant.
 */
import { containsSecretShape, snapshotPlainData, type IsProxy } from '@fleet/shared';
import type { MergePassEntryReport, RunMergePassRequest } from '../../ports/in/RunMergePassPort.in-port.js';
import type { ConductorHaltPort } from '../../ports/out/ConductorHaltPort.out-port.js';
import type { ForgeMergeReadPort } from '../../ports/out/ForgeMergeReadPort.out-port.js';
import type { ForgeReadPort, PullRequestSnapshot } from '../../ports/out/ForgeReadPort.out-port.js';
import type { KillallHaltMarkerPort } from '../../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../../ports/out/KillallTrainPausePort.out-port.js';
import type { LaneRunJournalPort } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { LandAdoptionRepositoryPort } from '../../ports/out/LandAdoptionRepositoryPort.out-port.js';
import type { MergeForgeActionPort } from '../../ports/out/MergeForgeActionPort.out-port.js';
import type { MergeGrantPort, MergeGrantRequest } from '../../ports/out/MergeGrantPort.out-port.js';
import { computeCallBudget } from '../../../domain/daemon-tick.js';
import { LAND_ADOPTION_STATUSES, readLandAdoption, type LandAdoptionRecord } from '../../../domain/land-adoption.js';
import { head12Of } from '../../../domain/lane-run-keys.js';
import type { MergeRepoPolicy, MergeStepDecision } from '../../../domain/merge-queue-decider.js';
import type { MergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { isMergeHex40, isMergeQueueEntryLive, readMergeQueueEntryRecord } from '../../../domain/merge-queue-records.js';
import { readDataProperty, readExactPlainRecord, readPlainRecordWithOptionalKeys, snapshotPlainDataRecord } from '../../../domain/plain-record-reads.js';
import { isTrainStepBlocked } from '../chain-pass-halt.js';
import { performMergeLiveAction, type MergeLiveActionDependencies, type MergeLiveActionKind, type MergeLiveActionOutcome } from './live-actions.js';
export type AdoptedLiveDoctorResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };
export interface AdoptedLiveDoctorPort {
  check(request: {
    readonly repository: { readonly owner: string; readonly repo: string };
    readonly deadlineIso: string;
  }): Promise<AdoptedLiveDoctorResult>;
}
export type AdoptedLiveAuthorLogin =
  | string
  | null
  | (() => Promise<string | null | undefined> | string | null | undefined);
/**
 * The dependencies of the adopted live executor. The trusted Proxy detector is
 * NOT a member: it is an argument of every entry point that reads untrusted
 * data, next to the ports it guards (the pattern of `isTrainStepBlocked`). A
 * bag that carried its own detector could not be refused before its own
 * descriptor and prototype traps ran, because reading the detector out of the
 * bag is itself a reflection on the bag.
 */
export interface AdoptedLiveActionDependencies {
  readonly landAdoptionRepository: Pick<LandAdoptionRepositoryPort, 'read'>;
  readonly adoptionRepositoryDigest: (repository: { readonly owner: string; readonly repo: string }) => string | null;
  readonly doctor?: AdoptedLiveDoctorPort | null;
  readonly mergeGrant: MergeGrantPort;
  readonly forgePrRead: Pick<ForgeReadPort, 'readPullRequest'>;
  readonly forgeAction: MergeForgeActionPort;
  readonly forgeRead: ForgeMergeReadPort;
  readonly journal: LaneRunJournalPort;
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
  readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'> | null;
  readonly authorLogin?: AdoptedLiveAuthorLogin;
  readonly mintId: () => string;
  readonly nowIso: () => string;
}
export interface AdoptedLiveEligibilityInput {
  readonly entry: MergeQueueEntryRecord;
  readonly adoption: LandAdoptionRecord;
  readonly policy: MergeRepoPolicy;
  readonly halted: boolean;
  readonly doctorOk: boolean;
}
type ActDecision = Extract<MergeStepDecision, { kind: 'act' }>;
type LiveActionKind = MergeLiveActionKind;
type RawRecord = Record<string, unknown>;
type AnyMethod = (...args: readonly unknown[]) => unknown;
type ExecuteResult = { readonly kind: 'report'; readonly report: MergePassEntryReport } | { readonly kind: 'budget-exhausted' };
const SNAPSHOT_LIMITS = Object.freeze({ maxDepth: 16, maxKeys: 128, maxArrayLength: 1024, maxNodes: 16_000, maxStringLength: 16_384 });
const REQUEST_KEYS = ['repository', 'repoDigest', 'projectId', 'policy', 'deadlineIso'] as const;
const ELIGIBILITY_KEYS = ['entry', 'adoption', 'policy', 'halted', 'doctorOk'] as const;
const POLICY_REQUIRED = ['policyRevision', 'updateBranch', 'veto'] as const;
const POLICY_OPTIONAL = ['shadow', 'unattended', 'requiredContexts', 'premergePosterLogin', 'landAdoption', 'updateGraceMinutes', 'macosProcedure', 'maxAttempts', 'checksGraceMinutes'] as const;
const DECISION_KEYS = ['kind', 'action', 'execution', 'shadowReason', 'expectedHeadOid', 'receiptHeadOid', 'procedure', 'vetoShadow'] as const;
const PR_KEYS = ['number', 'state', 'mergeState', 'headSha', 'headRef', 'baseRef', 'isCrossRepository', 'headRepositoryOwner', 'mergedAtIso', 'closedAtIso', 'mergeCommitSha'] as const;
const GRANT_ISSUED_KEYS = ['outcome', 'requestId', 'grantId', 'decisionRevision', 'cancelledGrantIds'] as const;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const SHA_40 = /^[0-9a-f]{40}$/;
const REPO_DIGEST = /^[0-9a-f]{12}$/;
const ADOPTION_DIGEST = /^[0-9a-f]{64}$/;
type LateAdoptionCheck = () => Promise<'ok' | 'adoption-changed' | 'budget-exhausted'>;
interface PreparedDependencies {
  readonly isProxy: IsProxy;
  readonly nowIso: () => string;
  readonly adoptionRead: (key: { readonly repositoryDigest: string; readonly pullRequest: number }, options: { readonly deadlineIso: string }) => Promise<unknown>;
  readonly repositoryDigest: (repository: { readonly owner: string; readonly repo: string }) => string | null;
  readonly grant: (request: MergeGrantRequest) => Promise<unknown>;
  readonly prRead: (request: { readonly ref: { readonly kind: 'number'; readonly number: number }; readonly repository: { readonly owner: string; readonly repo: string }; readonly timeoutMs: number }) => Promise<unknown>;
  readonly doctor?: (request: { readonly repository: { readonly owner: string; readonly repo: string }; readonly deadlineIso: string }) => Promise<unknown>;
  readonly authorLogin?: unknown;
  readonly live: MergeLiveActionDependencies;
  readonly setLateAdoptionCheck: (check: LateAdoptionCheck | null) => void;
  readonly lateAdoptionGuard: () => { readonly status: 'ok' | 'adoption-changed' | 'budget-exhausted' };
  readonly resetLateAdoptionGuard: () => void;
}
function member(target: object, key: string, isProxy: IsProxy): unknown {
  const read = readDataProperty(target, key, isProxy);
  return read.ok && read.found ? read.value : undefined;
}
function method(target: unknown, key: string, isProxy: IsProxy): AnyMethod | undefined {
  if ((typeof target !== 'object' && typeof target !== 'function') || target === null) {
    return undefined;
  }
  const value = member(target, key, isProxy);
  return typeof value === 'function' ? value.bind(target) : undefined;
}
/**
 * The dependency bag and every object the module reads are shown to the
 * trusted detector BEFORE any reflection on them: a Proxy bag is refused
 * without running its own descriptor or prototype trap, and a getter member
 * is refused without being invoked. The detector arrives as an argument (the
 * pattern of `isTrainStepBlocked`), never out of the bag it guards.
 */
function prepareDependencies(deps: AdoptedLiveActionDependencies, isProxy: IsProxy): PreparedDependencies | null {
  try {
    if (typeof isProxy !== 'function' || isProxy(deps) !== false) {
      return null;
    }
    const nowIso = method(deps, 'nowIso', isProxy);
    const mintId = method(deps, 'mintId', isProxy);
    const repositoryDigest = method(deps, 'adoptionRepositoryDigest', isProxy);
    const adoptionRead = method(member(deps, 'landAdoptionRepository', isProxy), 'read', isProxy);
    const grant = method(member(deps, 'mergeGrant', isProxy), 'issueMergeGrant', isProxy);
    const prRead = method(member(deps, 'forgePrRead', isProxy), 'readPullRequest', isProxy);
    const journal = member(deps, 'journal', isProxy);
    const append = method(journal, 'append', isProxy);
    const listForKey = method(journal, 'listForKey', isProxy);
    const listForRun = method(journal, 'listForRun', isProxy);
    const forgeAction = method(member(deps, 'forgeAction', isProxy), 'performMergeForgeAction', isProxy);
    const forgeRead = method(member(deps, 'forgeRead', isProxy), 'readForgeMerge', isProxy);
    const halt = method(member(deps, 'halt', isProxy), 'read', isProxy);
    if (!nowIso || !mintId || !repositoryDigest || !adoptionRead || !grant || !prRead || !append || !listForKey || !listForRun || !forgeAction || !forgeRead || !halt) {
      return null;
    }
    const killallHalt = method(member(deps, 'killallHalt', isProxy), 'read', isProxy);
    const killallTrainPause = method(member(deps, 'killallTrainPause', isProxy), 'read', isProxy);
    let lateCheck: LateAdoptionCheck | null = null;
    let lateStatus: 'ok' | 'adoption-changed' | 'budget-exhausted' = 'ok';
    const guardedForgeAction: AnyMethod = async (request: unknown) => {
      if (lateCheck !== null) {
        let status: 'ok' | 'adoption-changed' | 'budget-exhausted';
        try {
          status = await lateCheck();
        } catch {
          status = 'adoption-changed';
        }
        if (status !== 'ok') {
          lateStatus = status;
          if (status === 'budget-exhausted') {
            return { outcome: 'refused', refusalKind: 'other', reason: 'budget-exhausted' };
          }
          return { outcome: 'refused', refusalKind: 'other', reason: 'adoption-changed' };
        }
      }
      return forgeAction(request);
    };
    const live: MergeLiveActionDependencies = {
      journal: { append, listForKey, listForRun } as unknown as LaneRunJournalPort,
      forgeAction: { performMergeForgeAction: guardedForgeAction } as unknown as MergeForgeActionPort,
      forgeRead: { readForgeMerge: forgeRead } as unknown as ForgeMergeReadPort,
      mintId: mintId as () => string,
      halt: { read: halt } as unknown as Pick<ConductorHaltPort, 'read'>,
      ...(killallHalt ? { killallHalt: { read: killallHalt } as unknown as Pick<KillallHaltMarkerPort, 'read'> } : {}),
      ...(killallTrainPause ? { killallTrainPause: { read: killallTrainPause } as unknown as Pick<KillallTrainPausePort, 'read'> } : {}),
      isProxy,
    };
    const doctorTarget = member(deps, 'doctor', isProxy);
    const doctor = doctorTarget === undefined || doctorTarget === null ? undefined : method(doctorTarget, 'check', isProxy);
    return {
      isProxy,
      nowIso: nowIso as () => string,
      adoptionRead: adoptionRead as PreparedDependencies['adoptionRead'],
      repositoryDigest: repositoryDigest as PreparedDependencies['repositoryDigest'],
      grant: grant as PreparedDependencies['grant'],
      prRead: prRead as PreparedDependencies['prRead'],
      doctor: doctor as PreparedDependencies['doctor'],
      authorLogin: member(deps, 'authorLogin', isProxy),
      live,
      setLateAdoptionCheck: (check) => { lateCheck = check; },
      lateAdoptionGuard: () => ({ status: lateStatus }),
      resetLateAdoptionGuard: () => { lateStatus = 'ok'; },
    };
  } catch {
    return null;
  }
}
function requestRecord(value: unknown): RawRecord | null {
  return readExactPlainRecord(value, [...REQUEST_KEYS]) ?? readExactPlainRecord(value, [...REQUEST_KEYS, 'baseBranch']);
}
function validRepository(value: unknown): { readonly owner: string; readonly repo: string } | null {
  const read = readExactPlainRecord(value, ['owner', 'repo']);
  return read !== null && typeof read.owner === 'string' && read.owner.length > 0 && typeof read.repo === 'string' && read.repo.length > 0
    ? { owner: read.owner, repo: read.repo }
    : null;
}
function validPolicy(value: unknown): MergeRepoPolicy | null {
  const read = readPlainRecordWithOptionalKeys(value, [...POLICY_REQUIRED], [...POLICY_OPTIONAL]);
  if (read === null || typeof read.policyRevision !== 'string' || read.policyRevision.length === 0 || typeof read.updateBranch !== 'boolean' ||
      (read.shadow !== undefined && typeof read.shadow !== 'boolean') ||
      (read.landAdoption !== undefined && read.landAdoption !== 'shadow' && read.landAdoption !== 'live')) {
    return null;
  }
  return read as unknown as MergeRepoPolicy;
}
function validateInput(value: unknown, isProxy: IsProxy): { readonly request: RunMergePassRequest; readonly entry: MergeQueueEntryRecord; readonly decision: ActDecision } | null {
  const snapshot = snapshotPlainData(value, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const top = readExactPlainRecord(snapshot.value, ['request', 'entry', 'decision']);
  if (top === null) {
    return null;
  }
  const request = requestRecord(top.request);
  const policy = request === null ? null : validPolicy(request.policy);
  const repository = request === null ? null : validRepository(request.repository);
  const entryRead = readMergeQueueEntryRecord(top.entry);
  const decision = readExactPlainRecord(top.decision, [...DECISION_KEYS]);
  if (request === null || policy === null || repository === null || !entryRead.ok || !isMergeQueueEntryLive(entryRead.record) || decision === null) {
    return null;
  }
  if (typeof request.projectId !== 'string' || request.projectId.length === 0 || typeof request.repoDigest !== 'string' || !REPO_DIGEST.test(request.repoDigest) || typeof request.deadlineIso !== 'string') {
    return null;
  }
  if (decision.kind !== 'act' || typeof decision.action !== 'string' || decision.execution !== 'live' || decision.shadowReason !== null || typeof decision.expectedHeadOid !== 'string' || (decision.receiptHeadOid !== null && typeof decision.receiptHeadOid !== 'string')) {
    return null;
  }
  const entry = entryRead.record;
  if (entry.repository.owner !== repository.owner || entry.repository.repo !== repository.repo || entry.repoDigest !== request.repoDigest || entry.pullRequest < 1 || (entry.tier !== 0 && entry.tier !== 1 && entry.tier !== 2)) {
    return null;
  }
  return { request: { ...request, policy, repository } as unknown as RunMergePassRequest, entry, decision: decision as unknown as ActDecision };
}
function report(entry: MergeQueueEntryRecord | null, decision: MergePassEntryReport['decision'], reasonCode: string, journalKey: string | null): MergePassEntryReport {
  return {
    entryId: entry?.entryId ?? '',
    head12: entry === null ? '' : (head12Of(entry.headOid) ?? ''),
    decision,
    reasonCode,
    journalKey,
  };
}
function noAction(entry: MergeQueueEntryRecord | null, reasonCode: string): ExecuteResult {
  return { kind: 'report', report: report(entry, 'no-action', reasonCode, null) };
}
function deferred(entry: MergeQueueEntryRecord, reasonCode: string): ExecuteResult {
  return { kind: 'report', report: report(entry, 'live-deferred', reasonCode, null) };
}
function invalidRequest(): ExecuteResult {
  return noAction(null, 'invalid-request');
}
function actionKind(action: ActDecision['action']): LiveActionKind | null {
  if (action === 'premerge-carry') {
    return 'post-status';
  }
  return action === 'merge-pr' || action === 'update-branch' ? action : null;
}
type AdoptionResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly record: LandAdoptionRecord; readonly digest: string }
  | { readonly kind: 'invalid' };
async function readAdoption(
  deps: PreparedDependencies,
  repository: { readonly owner: string; readonly repo: string },
  pullRequest: number,
  deadlineIso: string,
): Promise<AdoptionResult> {
  try {
    const digest = deps.repositoryDigest(repository);
    if (typeof digest !== 'string' || !ADOPTION_DIGEST.test(digest)) {
      return { kind: 'invalid' };
    }
    const answer = await deps.adoptionRead({ repositoryDigest: digest, pullRequest }, { deadlineIso });
    const snapshot = snapshotPlainData(answer, deps.isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return { kind: 'invalid' };
    }
    const status = (snapshot.value as RawRecord).status;
    if (status === 'missing') {
      return readExactPlainRecord(snapshot.value, ['status']) === null ? { kind: 'invalid' } : { kind: 'missing' };
    }
    if (status !== 'ok') {
      return { kind: 'invalid' };
    }
    const full = readExactPlainRecord(snapshot.value, ['status', 'record']);
    if (full === null) {
      return { kind: 'invalid' };
    }
    const parsed = readLandAdoption(full.record, deps.isProxy);
    return parsed.ok ? { kind: 'ok', record: parsed.record, digest } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}
function adoptionStillMatches(
  candidate: AdoptionResult,
  baseline: LandAdoptionRecord,
  entry: MergeQueueEntryRecord,
  expectedDigest: string,
): boolean {
  return candidate.kind === 'ok' && candidate.record.mode === 'live' && candidate.record.tier === entry.tier &&
    candidate.record.status === baseline.status &&
    candidate.record.reviewedHeadOid === baseline.reviewedHeadOid && candidate.record.baseBranch === baseline.baseBranch &&
    candidate.record.receiptDigest === baseline.receiptDigest && candidate.record.pullRequest === entry.pullRequest &&
    candidate.record.repositoryDigest === expectedDigest && (entry.tier !== 2 || candidate.record.status !== 'review-stale');
}
function budget(deps: PreparedDependencies, deadlineIso: string): { readonly allowed: boolean; readonly nowIso: string; readonly timeoutMs: number } {
  try {
    const nowIso = deps.nowIso();
    const decision = computeCallBudget({ nowIso, deadlineIso, normalTimeoutMs: 30_000 });
    return { allowed: decision.allowed, nowIso, timeoutMs: decision.allowed ? decision.timeoutMs : 0 };
  } catch {
    return { allowed: false, nowIso: '', timeoutMs: 0 };
  }
}
async function doctorOk(deps: PreparedDependencies, repository: { readonly owner: string; readonly repo: string }, deadlineIso: string): Promise<boolean> {
  if (deps.doctor === undefined) {
    return false;
  }
  try {
    const snapshot = snapshotPlainData(await deps.doctor({ repository, deadlineIso }), deps.isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return false;
    }
    const ok = readExactPlainRecord(snapshot.value, ['ok']);
    return ok !== null && ok.ok === true;
  } catch {
    return false;
  }
}
async function authorLogin(deps: PreparedDependencies): Promise<string | null> {
  try {
    const value = deps.authorLogin;
    const resolved = typeof value === 'function' ? await value() : value;
    return typeof resolved === 'string' && LOGIN_PATTERN.test(resolved) && !containsSecretShape(resolved) ? resolved : null;
  } catch {
    return null;
  }
}
function validBranch(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !value.includes('..') &&
    !value.endsWith('/') && !value.endsWith('.') && !value.endsWith('.lock') && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value);
}
function pullRequestSnapshot(value: unknown, isProxy: IsProxy): PullRequestSnapshot | null {
  const snapshot = snapshotPlainData(value, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const answer = readExactPlainRecord(snapshot.value, ['outcome', 'pullRequest']);
  if (answer === null || answer.outcome !== 'found') {
    return null;
  }
  const pr = readExactPlainRecord(answer.pullRequest, [...PR_KEYS]);
  if (pr === null || typeof pr.number !== 'number' || !Number.isSafeInteger(pr.number) || pr.number < 1 || !['open', 'merged', 'closed'].includes(pr.state as string) || !['clean', 'behind', 'blocked', 'unknown'].includes(pr.mergeState as string) || typeof pr.headSha !== 'string' || !SHA_40.test(pr.headSha) || !validBranch(pr.headRef) || typeof pr.baseRef !== 'string' || pr.baseRef.length === 0 || typeof pr.isCrossRepository !== 'boolean' || typeof pr.headRepositoryOwner !== 'string' || (pr.mergedAtIso !== null && typeof pr.mergedAtIso !== 'string') || (pr.closedAtIso !== null && typeof pr.closedAtIso !== 'string') || (pr.mergeCommitSha !== null && typeof pr.mergeCommitSha !== 'string')) {
    return null;
  }
  return pr as unknown as PullRequestSnapshot;
}
function grantId(value: unknown, isProxy: IsProxy): string | null {
  const snapshot = snapshotPlainData(value, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const issued = readExactPlainRecord(snapshot.value, [...GRANT_ISSUED_KEYS]);
  if (issued === null || issued.outcome !== 'issued' || typeof issued.requestId !== 'string' || issued.requestId.length === 0 || typeof issued.grantId !== 'string' || issued.grantId.length === 0 || typeof issued.decisionRevision !== 'string' || !Array.isArray(issued.cancelledGrantIds) || !issued.cancelledGrantIds.every((id) => typeof id === 'string')) {
    return null;
  }
  return issued.grantId;
}
type MappedOutcome = { readonly kind: 'report'; readonly report: MergePassEntryReport } | { readonly kind: 'budget-exhausted' };
function mapOutcome(entry: MergeQueueEntryRecord, kind: LiveActionKind, outcome: MergeLiveActionOutcome): MappedOutcome {
  switch (outcome.outcome) {
    case 'acted': return { kind: 'report', report: report(entry, 'recorded', kind, outcome.journalKey) };
    case 'reconciled': return { kind: 'report', report: report(entry, 'recorded', outcome.reconcile, outcome.journalKey) };
    case 'skipped': return outcome.reasonCode === 'budget-exhausted' ? { kind: 'budget-exhausted' } : { kind: 'report', report: report(entry, 'no-action', outcome.reasonCode, outcome.journalKey) };
    case 'refused': return outcome.reasonCode === 'budget-exhausted'
      ? { kind: 'budget-exhausted' }
      : { kind: 'report', report: report(entry, 'no-action', outcome.refusalKind, outcome.journalKey) };
    case 'journal-refused': return { kind: 'report', report: report(entry, 'no-action', outcome.refusal, outcome.journalKey) };
    case 'invalid-request': return noAction(entry, outcome.reasonCode);
    case 'dry-run': return { kind: 'report', report: report(entry, 'no-action', outcome.shadowReason, outcome.journalKey) };
    default: return { kind: 'report', report: report(entry, 'no-action', outcome.reasonCode, outcome.journalKey) };
  }
}
/**
 * The eligibility predicate of one adopted entry. Its input is the declared
 * contract — the entry, the adoption, the policy and the two verdicts — and
 * nothing else: the helper answers from that contract alone, so a caller that
 * holds the records does not have to hand over a detector to learn whether the
 * entry may act. The trusted detector is an optional argument; with it a Proxy
 * input is refused before any reflection on it, without it every value is read
 * through its own data descriptors, so no getter ever runs. The full validity
 * of the adoption record is the reader's business (`readLandAdoption`); this
 * predicate judges the three fields it acts on.
 */
export function isLiveAdopted(input: AdoptedLiveEligibilityInput, isProxy?: IsProxy): boolean {
  try {
    if (isProxy !== undefined && isProxy(input) !== false) {
      return false;
    }
    const top = readExactPlainRecord(input, ELIGIBILITY_KEYS);
    if (top === null || typeof top.halted !== 'boolean' || typeof top.doctorOk !== 'boolean') {
      return false;
    }
    const entryRead = readMergeQueueEntryRecord(top.entry);
    const policy = validPolicy(top.policy);
    const adoption = snapshotPlainDataRecord(top.adoption);
    if (!entryRead.ok || policy === null || adoption === null) {
      return false;
    }
    const entry = entryRead.record;
    const mode = adoption['mode'];
    const tier = adoption['tier'];
    const status = adoption['status'];
    if (mode !== 'live' || typeof tier !== 'number' || tier !== entry.tier || typeof status !== 'string' ||
        !(LAND_ADOPTION_STATUSES as readonly string[]).includes(status)) {
      return false;
    }
    return entry.runId === null && policy.landAdoption === 'live' && policy.shadow !== true &&
      !top.halted && top.doctorOk === true && (entry.tier !== 2 || status !== 'review-stale');
  } catch {
    return false;
  }
}
export async function isLiveAdoptedPark(
  deps: AdoptedLiveActionDependencies,
  input: { readonly request: RunMergePassRequest; readonly entry: MergeQueueEntryRecord },
  isProxy: IsProxy,
): Promise<boolean> {
  const prepared = prepareDependencies(deps, isProxy);
  if (prepared === null) {
    return false;
  }
  try {
    const snapshot = snapshotPlainData(input, prepared.isProxy, SNAPSHOT_LIMITS);
    if (!snapshot.ok) {
      return false;
    }
    const top = readExactPlainRecord(snapshot.value, ['request', 'entry']);
    if (top === null) {
      return false;
    }
    const request = requestRecord(top.request);
    const policy = request === null ? null : validPolicy(request.policy);
    const repository = request === null ? null : validRepository(request.repository);
    const entryRead = readMergeQueueEntryRecord(top.entry);
    if (request === null || policy === null || repository === null || !entryRead.ok || typeof request.deadlineIso !== 'string' || entryRead.record.runId !== null || policy.landAdoption !== 'live' || policy.shadow === true) {
      return false;
    }
    const adoption = await readAdoption(prepared, repository, entryRead.record.pullRequest, request.deadlineIso);
    return adoption.kind === 'ok' && adoption.record.mode === 'live' && adoption.record.tier === entryRead.record.tier &&
      adoption.record.pullRequest === entryRead.record.pullRequest && adoption.record.repositoryDigest === adoption.digest;
  } catch {
    return false;
  }
}
export async function executeAdoptedLiveAction(
  deps: AdoptedLiveActionDependencies,
  input: { readonly request: RunMergePassRequest; readonly entry: MergeQueueEntryRecord; readonly decision: ActDecision },
  isProxy: IsProxy,
): Promise<ExecuteResult> {
  const prepared = prepareDependencies(deps, isProxy);
  if (prepared === null) {
    return invalidRequest();
  }
  const valid = validateInput(input, prepared.isProxy);
  if (valid === null) {
    return invalidRequest();
  }
  const { request, entry, decision } = valid;
  const policy = request.policy;
  if (policy.shadow === true || policy.landAdoption !== 'live' || entry.runId !== null) {
    return deferred(entry, decision.action);
  }
  const kind = actionKind(decision.action);
  if (kind === null) {
    return noAction(entry, decision.action);
  }
  if (!isMergeHex40(entry.headOid) || decision.expectedHeadOid !== entry.headOid) {
    return noAction(entry, 'head-mismatch');
  }
  let remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  let halted = false;
  try {
    halted = await isTrainStepBlocked(prepared.live, true, prepared.isProxy);
  } catch {
    halted = true;
  }
  if (halted) {
    return noAction(entry, 'halted');
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  const first = await readAdoption(prepared, request.repository, entry.pullRequest, request.deadlineIso);
  if (first.kind === 'missing') {
    return deferred(entry, decision.action);
  }
  if (first.kind === 'invalid' || first.record.pullRequest !== entry.pullRequest || first.record.repositoryDigest !== first.digest) {
    return noAction(entry, 'adoption-unreadable');
  }
  const adoption = first.record;
  if (adoption.mode !== 'live') {
    return deferred(entry, decision.action);
  }
  if (adoption.tier !== entry.tier) {
    return noAction(entry, 'tier-mismatch');
  }
  if (entry.tier === 2 && adoption.status === 'review-stale') {
    return noAction(entry, 'review-stale');
  }
  if (entry.tier === 2 && kind === 'post-status' && (adoption.receiptDigest === null || decision.receiptHeadOid !== adoption.reviewedHeadOid)) {
    return noAction(entry, 'record-mismatch');
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  if (!await doctorOk(prepared, request.repository, request.deadlineIso)) {
    return noAction(entry, 'doctor-unverified');
  }
  if (entry.tier === 2) {
    remaining = budget(prepared, request.deadlineIso);
    if (!remaining.allowed) {
      return { kind: 'budget-exhausted' };
    }
    if (await authorLogin(prepared) === null) {
      return noAction(entry, 'author-login-unbound');
    }
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  let prAnswer: unknown;
  try {
    prAnswer = await prepared.prRead({
      ref: { kind: 'number', number: entry.pullRequest },
      repository: request.repository,
      timeoutMs: remaining.timeoutMs,
    });
  } catch {
    return noAction(entry, 'pr-unreadable');
  }
  const pr = pullRequestSnapshot(prAnswer, prepared.isProxy);
  if (pr === null || pr.number !== entry.pullRequest || pr.state !== 'open' || pr.isCrossRepository !== false || pr.baseRef !== adoption.baseBranch) {
    return noAction(entry, 'pr-unreadable');
  }
  if (pr.headSha !== entry.headOid) {
    return noAction(entry, 'head-mismatch');
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  const second = await readAdoption(prepared, request.repository, entry.pullRequest, request.deadlineIso);
  if (!adoptionStillMatches(second, adoption, entry, first.digest)) {
    return noAction(entry, 'adoption-changed');
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  let grantAnswer: unknown;
  try {
    grantAnswer = await prepared.grant({
      kind: 'attempt-less',
      forgeKind: kind,
      projectId: request.projectId,
      repository: request.repository,
      pullRequestNumber: entry.pullRequest,
      expectedHeadSha: entry.headOid,
      settingRevision: request.policy.policyRevision,
      deadlineIso: request.deadlineIso,
    });
  } catch {
    return noAction(entry, 'grant-refused');
  }
  const granted = grantId(grantAnswer, prepared.isProxy);
  if (granted === null) {
    return noAction(entry, 'grant-refused');
  }
  remaining = budget(prepared, request.deadlineIso);
  if (!remaining.allowed) {
    return { kind: 'budget-exhausted' };
  }
  const third = await readAdoption(prepared, request.repository, entry.pullRequest, request.deadlineIso);
  if (!adoptionStillMatches(third, adoption, entry, first.digest)) {
    return noAction(entry, 'adoption-changed');
  }
  prepared.resetLateAdoptionGuard();
  prepared.setLateAdoptionCheck(async () => {
    const lateBudget = budget(prepared, request.deadlineIso);
    if (!lateBudget.allowed) {
      return 'budget-exhausted';
    }
    const late = await readAdoption(prepared, request.repository, entry.pullRequest, request.deadlineIso);
    return adoptionStillMatches(late, adoption, entry, first.digest) ? 'ok' : 'adoption-changed';
  });
  try {
    const outcome = await performMergeLiveAction(prepared.live, {
      entry,
      action: kind,
      execution: 'live',
      shadowReason: null,
      expectedHeadOid: entry.headOid,
      branchName: pr.headRef,
      grantId: granted,
      status: kind === 'post-status' ? {
        context: 'premerge',
        state: 'success',
        description: entry.tier < 2 ? 'not required for tier 1' : 'pre-merge receipt recorded',
      } : null,
      nowIso: prepared.nowIso(),
      deadlineIso: request.deadlineIso,
      retry: null,
    });
    const lateGuard = prepared.lateAdoptionGuard().status;
    if (lateGuard === 'adoption-changed') {
      return noAction(entry, 'adoption-changed');
    }
    if (lateGuard === 'budget-exhausted') {
      // The last budget check before the forge write expired: the pass stops
      // with the budget signal, never with a refusal report.
      return { kind: 'budget-exhausted' };
    }
    return mapOutcome(entry, kind, outcome);
  } catch {
    return invalidRequest();
  } finally {
    prepared.setLateAdoptionCheck(null);
  }
}
