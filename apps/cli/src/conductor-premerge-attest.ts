/**
 * `fleet-v2 conductor premerge attest` (Tier 2 owner receipt): the owner's
 * manual pre-merge attestation for one lane run. It performs read-only
 * pre-checks over the run's own stores and ports — the run is Tier 2, the
 * attempt's collected head is the PR's current head, the pre-merge review
 * passed and CI passed at the exact head (the conductor's own pending
 * `premerge` status aside, and with `gate` passed) — then, with `--yes`, records one
 * manual pre-merge review receipt through `RecordReviewReceiptUseCase`.
 *
 * It never posts a forge status, never merges, never edits a branch and never
 * calls the network from a new place: the only write is the receipt into the
 * assessment the attempt already has.
 *
 * Every untrusted record (the run, the attempt and its artifacts, the
 * acceptance assessment and every port response) is snapshotted with
 * `snapshotPlainDataRecord` — wrapped in `safePlainSnapshot`, which maps a
 * throwing or revoked Proxy to a typed refusal — before any field is read.
 * A getter, a non-plain prototype, a symbol key, a `__proto__` key, a
 * non-enumerable property or a throwing trap is `invalid-record`, never a
 * pass and never an invoked getter.
 *
 * Refusals: usage errors (exit 2) on stderr for flag and state-dir problems;
 * typed `{ outcome: 'refused', reason }` documents on stdout with exit 1 for
 * `not-tier-2`, `pull-request-unreadable`, `head-mismatch`, `merge-conflict`, `review-not-passed`, `ci-not-green`,
 * `no---yes`, `reviewer-unavailable`, `invalid-record` and a rejected
 * receipt write. Exit 0 only when the receipt was recorded.
 */

import {
  assessmentIdForAttempt,
  isSameModelFamily,
  underlyingModelFamily,
  type ReviewReceiptRecord,
} from '@fleet/evidence-and-acceptance';
import {
  MAX_RUN_ATTEMPT_IDS,
  decideStoredReviewOutcome,
  readBoundedDenseArray,
  snapshotPlainDataRecord,
  type PullRequestRef,
  type StoredReviewRun,
} from '@fleet/work-execution';

import { findMergeRepository, resolveConductorPolicy } from '@fleet/installation';

import type { FleetCliRuntime } from './composition.js';
import { forgeRepositoryOf, premergeCarryCommand } from './conductor-premerge-carry.js';
import { withTimeout } from './conductor-worktree-gc.js';
import { CONDUCTOR_HELP, type ConductorCliOptions } from './conductor.js';
import type { CliIo } from './index.js';

/** A collected candidate head: 40 lowercase hex characters. */
const HEX_40_PATTERN = /^[0-9a-f]{40}$/;

export interface PremergeAttestFlags {
  /** The non-empty trimmed run id, given at most once. */
  readonly run: string;
  /** The explicit confirmation; absent means "checks only". */
  readonly yes: boolean;
}

/** One usage error: the message, then the conductor help, on stderr. */
function usageError(io: CliIo, message: string): null {
  io.stderr(`${message}\n${CONDUCTOR_HELP}\n`);
  return null;
}

/** The mutable parse state of one `readPremergeAttestFlags` pass. */
interface FlagParseState {
  run: string | undefined;
  runSeen: boolean;
  yesSeen: boolean;
  pendingRunValue: boolean;
}

/**
 * The trimmed `--run` value carried by one token while a value is pending:
 * `null` when the token is empty or itself flag-shaped, which is a usage
 * error rather than a run id.
 */
function pendingRunValueOf(token: string): string | null {
  const trimmed = token.trim();
  return trimmed === '' || trimmed.startsWith('--') ? null : trimmed;
}

/**
 * One non-pending token applied to the parse state: an error message when
 * the token is an unknown flag, a repeated flag, an empty `--run=` value or
 * a positional; `undefined` when the token was consumed.
 */
function applyFlagToken(state: FlagParseState, token: string): string | undefined {
  if (token === '--run') {
    if (state.runSeen) {
      return 'conductor premerge attest: --run given more than once';
    }
    state.runSeen = true;
    state.pendingRunValue = true;
    return undefined;
  }
  if (token.startsWith('--run=')) {
    if (state.runSeen) {
      return 'conductor premerge attest: --run given more than once';
    }
    state.runSeen = true;
    const value = token.slice('--run='.length).trim();
    if (value === '') {
      return 'conductor premerge attest: --run requires a non-empty run id';
    }
    state.run = value;
    return undefined;
  }
  if (token === '--yes') {
    if (state.yesSeen) {
      return 'conductor premerge attest: --yes given more than once';
    }
    state.yesSeen = true;
    return undefined;
  }
  return token.startsWith('--')
    ? 'conductor premerge attest: unknown or unsupported flag'
    : 'conductor premerge attest takes no positional arguments';
}

/** The trailing checks after the token loop: a usage message, or `null` when the flags parse. */
function finishFlagParse(state: FlagParseState): string | undefined {
  if (state.pendingRunValue) {
    return 'conductor premerge attest: --run requires a value';
  }
  if (state.run === undefined) {
    return 'conductor premerge attest requires --run <runId>';
  }
  return undefined;
}

/**
 * `conductor premerge attest`'s private flag reader: `--run <runId>` (or
 * `--run=<runId>`, required, non-empty trimmed, at most once) and `--yes`
 * (optional, at most once). An unknown flag, a repeated flag, a missing
 * `--run`, a missing `--run` value or a positional is a usage error.
 * `O(N)` in `argv.length`; the values are CLI flags, never a record body.
 */
export function readPremergeAttestFlags(argv: readonly string[], io: CliIo): PremergeAttestFlags | null {
  const state: FlagParseState = { run: undefined, runSeen: false, yesSeen: false, pendingRunValue: false };
  for (const token of argv) {
    if (state.pendingRunValue) {
      state.pendingRunValue = false;
      const value = pendingRunValueOf(token);
      if (value === null) {
        return usageError(io, 'conductor premerge attest: --run requires a non-empty run id');
      }
      state.run = value;
      continue;
    }
    const error = applyFlagToken(state, token);
    if (error !== undefined) {
      return usageError(io, error);
    }
  }
  const trailingError = finishFlagParse(state);
  if (trailingError !== undefined) {
    return usageError(io, trailingError);
  }
  return { run: state.run as string, yes: state.yesSeen };
}

/**
 * `snapshotPlainDataRecord` wrapped so a revoked Proxy or a throwing trap
 * (`getPrototypeOf`, `ownKeys`, `getOwnPropertyDescriptor`) maps to `null`
 * — a typed refusal — instead of an exception. `O(1)` pre-checks plus one
 * `Reflect.ownKeys` pass and one descriptor read per own key.
 */
function safePlainSnapshot(value: unknown): Record<string, unknown> | null {
  try {
    return snapshotPlainDataRecord(value);
  } catch {
    return null;
  }
}

/**
 * One awaited port call with its rejection mapped to `undefined`: a thrown
 * or rejected read is a not-found shape, never an escape.
 */
async function readPortSafely(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return await call();
  } catch {
    return undefined;
  }
}

/**
 * The plain snapshot of one own key of a snapshotted record: `absent` when
 * the key is missing (a legitimate not-found shape), `invalid` when the key
 * is present but not a plain data record, `plain` with its snapshot
 * otherwise.
 */
function fieldSnapshot(
  record: Record<string, unknown>,
  key: string,
): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'plain'; value: Record<string, unknown> } {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return { kind: 'absent' };
  }
  const snapshot = safePlainSnapshot(record[key]);
  return snapshot === null ? { kind: 'invalid' } : { kind: 'plain', value: snapshot };
}

/** One typed refusal document on stdout, mapped to exit 1. */
function refuseRecord(io: CliIo, body: Record<string, unknown>): number {
  io.stdout(`${JSON.stringify(body)}\n`);
  return 1;
}

/** The own value of one snapshot key; a missing key reads as `undefined`. */
function fieldOf(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * The run's PR head branch name: the recorded `branchName`, else the last
 * segment of the attempt's worktree path (the same decision K5-5 takes).
 * `null` when neither is a string: the record is invalid, not invented.
 */
function branchNameOf(run: Record<string, unknown>, attempt: Record<string, unknown>): string | null {
  const recorded = fieldOf(run, 'branchName');
  if (typeof recorded === 'string') {
    return recorded;
  }
  const worktreePath = fieldOf(attempt, 'worktreePath');
  if (typeof worktreePath === 'string') {
    const segments = worktreePath.split('/');
    return segments[segments.length - 1] ?? null;
  }
  return null;
}

/** One step of the attestation: either its value or the refusal to emit. */
type AttestStep<T> = { ok: true; value: T } | { ok: false; refuse: Record<string, unknown> };

/** The pull request reference a run resolves to: by number, else by branch. */
type RunPullRequestRef = Extract<PullRequestRef, { readonly kind: 'number' | 'branch' }>;

/** The PR fact at the run's pull request reference. */
function pullRequestRefOf(run: Record<string, unknown>, attempt: Record<string, unknown>): RunPullRequestRef | null {
  const prNumber = fieldOf(run, 'prNumber');
  if (typeof prNumber === 'number') {
    return { kind: 'number', number: prNumber };
  }
  const branchName = branchNameOf(run, attempt);
  return branchName === null ? null : { kind: 'branch', branchName };
}

/** The lane run step: the Tier 2 run record and its latest attempt id. */
async function loadTier2Run(
  conductor: FleetCliRuntime['conductor'],
  runId: string,
): Promise<AttestStep<{ run: Record<string, unknown>; attemptId: string }>> {
  const invalidRecord = { outcome: 'refused', reason: 'invalid-record', runId } as const;
  // The lane run, snapshotted before any field is read.
  const runRecord = await readPortSafely(() => conductor.laneRunRepository.get(runId));
  const run = safePlainSnapshot(runRecord);
  if (run === null) {
    // A hostile run record (getter, Proxy, non-plain) is an invalid record,
    // not a tier answer; a genuinely absent run reads as not a Tier 2 run.
    const refuse =
      runRecord === null || runRecord === undefined
        ? { outcome: 'refused', reason: 'not-tier-2', runId }
        : invalidRecord;
    return { ok: false, refuse };
  }
  if (fieldOf(run, 'tier') !== 2) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'not-tier-2', runId } };
  }
  // The attempt list is read through `readBoundedDenseArray`, never indexed
  // directly: an accessor at the last index, a throwing Proxy, an array
  // hole, a foreign own key or an enormous length is refused as an
  // `invalid-record` in O(1) (the length/prototype pre-gate) without ever
  // invoking a getter, and the last element is read from the fresh dense
  // copy the helper returns.
  const attemptIds = readBoundedDenseArray(fieldOf(run, 'attemptIds'), MAX_RUN_ATTEMPT_IDS);
  const attemptIdValue = attemptIds === null || attemptIds.length === 0 ? undefined : attemptIds.array[attemptIds.length - 1];
  if (typeof attemptIdValue !== 'string' || attemptIdValue.trim() === '') {
    return { ok: false, refuse: invalidRecord };
  }
  return { ok: true, value: { run, attemptId: attemptIdValue } };
}

/** The attempt step: the latest attempt record and its collected head. */
async function loadCollectedAttempt(
  execution: FleetCliRuntime['execution'],
  attemptId: string,
  runId: string,
): Promise<AttestStep<{ attempt: Record<string, unknown>; headSha: string }>> {
  // The latest attempt and its collected artifacts.
  const attemptRecord = await readPortSafely(() => execution.attemptRepository.findAttemptById(attemptId));
  const attemptSnapshot = safePlainSnapshot(attemptRecord);
  if (attemptSnapshot === null) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  // Only a collected attempt has artifacts the conductor accepted: a running
  // or ended-but-uncollected attempt may carry a stale head, and attesting it
  // would record a receipt for a head that was never collected.
  if (fieldOf(attemptSnapshot, 'state') !== 'collected') {
    return { ok: false, refuse: { outcome: 'refused', reason: 'attempt-not-collected', runId } };
  }
  const artifacts = safePlainSnapshot(fieldOf(attemptSnapshot, 'artifacts'));
  if (artifacts === null) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  const headCommit = fieldOf(artifacts, 'headCommit');
  if (typeof headCommit !== 'string' || !HEX_40_PATTERN.test(headCommit)) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  return { ok: true, value: { attempt: attemptSnapshot, headSha: headCommit } };
}

/**
 * The PR head must be the collected head, as one attestation step.
 */
async function verifyPullRequestHead(
  execution: FleetCliRuntime['execution'],
  ref: RunPullRequestRef,
  headSha: string,
  runId: string,
): Promise<AttestStep<undefined>> {
  const pullRequestRead = await readPortSafely(() => execution.forgeRead.readPullRequest({ ref }));
  const unreadable = { outcome: 'refused', reason: 'pull-request-unreadable', runId } as const;
  // A rejected read told nothing about the head.
  if (pullRequestRead === undefined) {
    return { ok: false, refuse: unreadable };
  }
  const readSnapshot = safePlainSnapshot(pullRequestRead);
  // A null snapshot (getter, Proxy, non-plain) is an invalid record, not a
  // head answer; a valid answer without a pull request is unreadable, and only
  // a pull request that was read and differs is a head mismatch.
  if (readSnapshot === null) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  const pullRequestField = fieldSnapshot(readSnapshot, 'pullRequest');
  if (pullRequestField.kind === 'invalid') {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  if (fieldOf(readSnapshot, 'outcome') !== 'found' || pullRequestField.kind === 'absent') {
    return { ok: false, refuse: unreadable };
  }
  if (fieldOf(pullRequestField.value, 'headSha') !== headSha) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'head-mismatch', runId } };
  }
  if (fieldOf(pullRequestField.value, 'conflicted') === true) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'merge-conflict', runId } };
  }
  return { ok: true, value: undefined };
}

/**
 * The run as the stored-review rule reads it. An unreadable journal or round lifts nothing: a review that is failed
 * by its severities then stays failed.
 */
async function storedReviewRunOf(
  conductor: FleetCliRuntime['conductor'],
  run: Record<string, unknown>,
  runId: string,
): Promise<StoredReviewRun> {
  const round = fieldOf(run, 'round');
  try {
    return { runId, round: typeof round === 'number' ? round : -1, entries: await conductor.laneRunJournal.listForRun(runId) };
  } catch {
    return { runId, round: -1, entries: [] };
  }
}

/** The pre-merge review step: the latest pre-merge receipt at the exact head, read by the conductor's own rule. */
async function loadPassedPreMergeReview(
  conductor: FleetCliRuntime['conductor'],
  run: Record<string, unknown>,
  attemptId: string,
  headSha: string,
  runId: string,
): Promise<AttestStep<{ receipt: Record<string, unknown> }>> {
  // The latest pre-merge review receipt at the exact head.
  const reviewRead = await readPortSafely(() =>
    conductor.reviewRequest.findLatestReceiptOfKind({
      attemptId,
      candidateHeadSha: headSha,
      kind: 'pre-merge',
    }),
  );
  const reviewSnapshot = safePlainSnapshot(reviewRead);
  // A null snapshot is an invalid record, not a review verdict.
  if (reviewSnapshot === null) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  const receiptField = fieldSnapshot(reviewSnapshot, 'receipt');
  if (receiptField.kind === 'invalid') {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  if (
    fieldOf(reviewSnapshot, 'outcome') !== 'found' ||
    receiptField.kind === 'absent' ||
    fieldOf(receiptField.value, 'kind') !== 'pre-merge' ||
    fieldOf(receiptField.value, 'candidateHeadSha') !== headSha ||
    decideStoredReviewOutcome(receiptField.value, await storedReviewRunOf(conductor, run, runId)) !== 'passed'
  ) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'review-not-passed', runId } };
  }
  return { ok: true, value: { receipt: receiptField.value } };
}

/** The conductor's own commit status: it turns green only after the attestation, so it cannot gate it. */
const PREMERGE_CONTEXT = 'premerge';
/** Always required present and passed, whatever the merge policy says. */
const GATE_CONTEXT = 'gate';

/** What the attestation's CI read needs, as `ReadHeadCiStateRequest['attestation']` spells it. */
interface AttestationCi {
  readonly mustPass: readonly string[];
  readonly ignorePendingStatus?: { readonly context: string; readonly posterLogin: string };
  /** Present only when the merge policy names apps; an empty list is a rule that nothing passes. */
  readonly mustPassApps?: readonly { readonly context: string; readonly appSlug: string }[];
}

/** Marker for a missing own data property. */
const ABSENT = Symbol('absent');
/** Marker for an own property that cannot be read as data (accessor or hostile descriptor). */
const UNREADABLE = Symbol('unreadable');

/**
 * The own data value of one key, read through its descriptor so a getter never runs:
 * `ABSENT` when the key is missing, `UNREADABLE` when it is an accessor or the
 * descriptor read itself throws.
 */
function ownDataOf(source: unknown, key: string): unknown | typeof ABSENT | typeof UNREADABLE {
  if (typeof source !== 'object' || source === null) {
    return ABSENT;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined) {
      return ABSENT;
    }
    return 'value' in descriptor ? descriptor.value : UNREADABLE;
  } catch {
    return UNREADABLE;
  }
}

/**
 * Whether any repository of the installation's own `policy.merge.repos` carries an own
 * `requiredContextApps` key. Reads own data properties only, never throws and never runs a
 * getter; when a present `repos` value cannot be read as plain data, answer `true` so the
 * unusable fallback rule wins.
 */
function installationHasRequiredContextApps(runtime: FleetCliRuntime): boolean {
  let current: unknown = runtime;
  for (const key of ['installation', 'policy', 'merge', 'repos']) {
    const next = ownDataOf(current, key);
    if (next === UNREADABLE) {
      return true;
    }
    if (next === ABSENT) {
      return false;
    }
    current = next;
  }
  const snapshot = safePlainSnapshot(current);
  if (snapshot === null) {
    return true;
  }
  for (const entry of Object.values(snapshot)) {
    const apps = ownDataOf(entry, 'requiredContextApps');
    if (apps === UNREADABLE || apps !== ABSENT) {
      return true;
    }
  }
  return false;
}

/**
 * The merge policy's answer for the installation's repository. An unreadable policy, unknown
 * policy outcome, no matching repository or a throw ignores nothing, so a pending `premerge`
 * still refuses; when the installation declares `requiredContextApps` and the rule cannot be
 * read, the empty `mustPassApps` makes the rule unusable instead of falling back to name-only.
 */
export async function attestationCiRule(runtime: FleetCliRuntime): Promise<AttestationCi> {
  const fallback = (): AttestationCi =>
    installationHasRequiredContextApps(runtime)
      ? { mustPass: [GATE_CONTEXT], mustPassApps: [] }
      : { mustPass: [GATE_CONTEXT] };
  try {
    const repository = forgeRepositoryOf(runtime.installation);
    const answer = await runtime.daemon.mergePolicy.readMergePolicy();
    if (repository === undefined || answer.outcome !== 'known') {
      return fallback();
    }
    const entry = findMergeRepository(answer.repositories, `${repository.owner}/${repository.repo}`);
    if (entry === undefined) {
      return fallback();
    }
    const mustPass = [...new Set([GATE_CONTEXT, ...entry.requiredContexts])].filter((name) => name !== PREMERGE_CONTEXT);
    const posterLogin = entry.premergePosterLogin;
    // Every entry is sent: a name the readers cannot use makes their rule unusable, so a doubtful map refuses.
    const requiredContextApps = entry.requiredContextApps;
    const mustPassApps =
      requiredContextApps === undefined
        ? undefined
        : Object.entries(requiredContextApps)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([context, appSlug]) => ({ context, appSlug }));
    const base: AttestationCi = mustPassApps === undefined ? { mustPass } : { mustPass, mustPassApps };
    return typeof posterLogin === 'string' && posterLogin !== ''
      ? { ...base, ignorePendingStatus: { context: PREMERGE_CONTEXT, posterLogin } }
      : base;
  } catch {
    return fallback();
  }
}

/** The longest wait for the details of a failed head; each forge call inside has its own shorter limit. */
const CI_DETAILS_TIMEOUT_MS = 300_000;

/**
 * Whether `attestAllowOldQualityFindings` is explicitly on and the details read for the exact head show that only
 * non-required quality checks failed, none with a finding on the changed lines, while every check the rule names
 * is present and passed. Nothing is read while the setting is off; a missing, late or partial answer is `false`.
 */
async function hasOldQualityFindingsOnly(
  runtime: FleetCliRuntime,
  headSha: string,
  pullRequestNumber: number | undefined,
  attestation: AttestationCi,
): Promise<boolean> {
  if (
    resolveConductorPolicy(runtime.installation?.policy).attestAllowOldQualityFindings !== true ||
    pullRequestNumber === undefined
  ) {
    return false;
  }
  const ciFailureDetails = runtime.conductor.ciFailureDetails;
  if (typeof ciFailureDetails?.readHeadCiFailureDetails !== 'function') {
    return false;
  }
  const details = safePlainSnapshot(
    await readPortSafely(() =>
      withTimeout(
        ciFailureDetails.readHeadCiFailureDetails({ headSha, pullRequestNumber, attestation }),
        CI_DETAILS_TIMEOUT_MS,
      ),
    ),
  );
  return (
    details !== null &&
    fieldOf(details, 'headSha') === headSha &&
    fieldOf(details, 'failureClass') === 'quality-only' &&
    fieldOf(details, 'qualityOnChangedLines') === 'none' &&
    fieldOf(details, 'qualityCheckRequired') === false &&
    fieldOf(details, 'mustPassPassed') === true
  );
}

/**
 * The CI step: CI must be green at the exact head, the conductor's own pending `premerge` aside.
 * With `attestAllowOldQualityFindings` explicitly on, a failed head whose only failing checks are
 * non-required quality checks with no findings on the changed lines also passes, when the required checks passed.
 */
async function verifyCiGreen(
  runtime: FleetCliRuntime,
  headSha: string,
  pullRequestNumber: number | undefined,
  runId: string,
): Promise<AttestStep<{ oldQualityFindingsOnly: boolean }>> {
  // CI passed at the exact head.
  const attestation = await attestationCiRule(runtime);
  const ciRead = await readPortSafely(() => runtime.conductor.ciState.readHeadCiState({ headSha, attestation }));
  const ciSnapshot = safePlainSnapshot(ciRead);
  // A null snapshot is an invalid record, not a CI verdict.
  if (ciSnapshot === null) {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  const ciNotGreen = { ok: false, refuse: { outcome: 'refused', reason: 'ci-not-green', runId } } as const;
  const sameHead = fieldOf(ciSnapshot, 'headSha') === headSha;
  const state = fieldOf(ciSnapshot, 'state');
  if (sameHead && state === 'passed') {
    return { ok: true, value: { oldQualityFindingsOnly: false } };
  }
  if (!sameHead || state !== 'failed') {
    return ciNotGreen;
  }
  return (await hasOldQualityFindingsOnly(runtime, headSha, pullRequestNumber, attestation))
    ? { ok: true, value: { oldQualityFindingsOnly: true } }
    : ciNotGreen;
}

/** The assessment step: the acceptance assessment bound to the attempt. */
async function loadAcceptanceAssessment(
  evidence: FleetCliRuntime['evidence'],
  attemptId: string,
  runId: string,
): Promise<AttestStep<{ assessment: Record<string, unknown> }>> {
  // The acceptance assessment bound to the attempt.
  const assessmentId = assessmentIdForAttempt(attemptId);
  const inspected = await readPortSafely(() => evidence.inspectAcceptanceEvidence.inspectAcceptanceEvidence({ assessmentId }));
  const inspectedSnapshot = safePlainSnapshot(inspected);
  const assessment = inspectedSnapshot === null ? null : safePlainSnapshot(fieldOf(inspectedSnapshot, 'assessment'));
  if (inspectedSnapshot === null || assessment === null || fieldOf(inspectedSnapshot, 'outcome') !== 'found') {
    return { ok: false, refuse: { outcome: 'refused', reason: 'invalid-record', runId } };
  }
  return { ok: true, value: { assessment } };
}

/** The reviewer identity is unusable: the attestation is refused. */
function reviewerUnavailable(runId: string): AttestStep<never> {
  return { ok: false, refuse: { outcome: 'refused', reason: 'reviewer-unavailable', runId } };
}

/** The reviewer step: the receipt's reviewer identity, as one attestation step. */
function resolveReviewerModel(
  assessment: Record<string, unknown>,
  receipt: Record<string, unknown>,
  runId: string,
): AttestStep<{ reviewerModel: string; implementerModel: string }> {
  // The reviewer identity, with no fallback: a requested reviewer is named
  // exactly, and every reviewer must differ from the implementer's model family.
  const implementerModel = fieldOf(assessment, 'implementerModel');
  if (typeof implementerModel !== 'string' || implementerModel.trim() === '') {
    return reviewerUnavailable(runId);
  }
  const implementerFamily = underlyingModelFamily(implementerModel);
  const requestedReviewerModel = fieldOf(assessment, 'requestedReviewerModel');
  if (requestedReviewerModel !== undefined) {
    // The use case compares the receipt's model with the assessment's value
    // exactly, so a value with surrounding whitespace can never be recorded:
    // it is refused here rather than rewritten and rejected downstream.
    if (
      typeof requestedReviewerModel !== 'string' ||
      requestedReviewerModel === '' ||
      requestedReviewerModel !== requestedReviewerModel.trim()
    ) {
      return reviewerUnavailable(runId);
    }
    if (isSameModelFamily(underlyingModelFamily(requestedReviewerModel), implementerFamily)) {
      return reviewerUnavailable(runId);
    }
    // The recorded identity must be the one that performed the passed pre-merge review.
    if (fieldOf(receipt, 'reviewerModel') !== requestedReviewerModel) {
      return reviewerUnavailable(runId);
    }
    return { ok: true, value: { reviewerModel: requestedReviewerModel, implementerModel } };
  }
  const preMergeReviewer = fieldOf(receipt, 'reviewerModel');
  if (
    typeof preMergeReviewer !== 'string' ||
    preMergeReviewer.trim() === '' ||
    isSameModelFamily(underlyingModelFamily(preMergeReviewer), implementerFamily)
  ) {
    return reviewerUnavailable(runId);
  }
  return { ok: true, value: { reviewerModel: preMergeReviewer, implementerModel } };
}

/** The record step: the manual receipt written through the evidence use case. */
async function recordOwnerReceipt(
  evidence: FleetCliRuntime['evidence'],
  receipt: ReviewReceiptRecord,
  nowIso: string,
  runId: string,
): Promise<AttestStep<undefined>> {
  const recorded = await readPortSafely(() =>
    evidence.recordReviewReceipt.recordReviewReceipt({
      assessmentId: receipt.assessmentId,
      receipt,
      nowIso,
    }),
  );
  const recordedSnapshot = safePlainSnapshot(recorded);
  if (recordedSnapshot === null || fieldOf(recordedSnapshot, 'outcome') !== 'recorded') {
    // The use case's own rejection reason is never echoed: fixed token only.
    return { ok: false, refuse: { outcome: 'refused', reason: 'rejected', runId } };
  }
  return { ok: true, value: undefined };
}

/**
 * `fleet-v2 conductor premerge attest --run <runId> [--yes]`. Returns 0 only
 * when the manual receipt was recorded; every other exit is a typed refusal
 * (1) or a usage error (2). Each repository or port call is `O(1)` lookups
 * plus one bounded snapshot per returned record; there are no loops over
 * findings, receipts or runs.
 */
export async function premergeAttestCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const flags = readPremergeAttestFlags(argv, io);
  if (flags === null) {
    return 2;
  }
  if (options.stateDir === undefined) {
    io.stderr(
      `conductor premerge attest needs a durable state directory (--state-dir or FLEET_STATE_DIR)\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  const runId = flags.run;
  const conductor = runtime.conductor;

  const runStep = await loadTier2Run(conductor, runId);
  if (!runStep.ok) {
    return refuseRecord(io, runStep.refuse);
  }
  const { run, attemptId } = runStep.value;

  const attemptStep = await loadCollectedAttempt(runtime.execution, attemptId, runId);
  if (!attemptStep.ok) {
    return refuseRecord(io, attemptStep.refuse);
  }
  const { attempt, headSha } = attemptStep.value;

  const ref = pullRequestRefOf(run, attempt);
  if (ref === null) {
    return refuseRecord(io, { outcome: 'refused', reason: 'invalid-record', runId });
  }
  const headStep = await verifyPullRequestHead(runtime.execution, ref, headSha, runId);
  if (!headStep.ok) {
    return refuseRecord(io, headStep.refuse);
  }

  const reviewStep = await loadPassedPreMergeReview(conductor, run, attemptId, headSha, runId);
  if (!reviewStep.ok) {
    return refuseRecord(io, reviewStep.refuse);
  }

  const pullRequestNumber = ref.kind === 'number' ? ref.number : undefined;
  const ciStep = await verifyCiGreen(runtime, headSha, pullRequestNumber, runId);
  if (!ciStep.ok) {
    return refuseRecord(io, ciStep.refuse);
  }
  // Every answer from here on says so when CI passed only because old quality findings are allowed.
  const ciNote = ciStep.value.oldQualityFindingsOnly ? { oldQualityFindingsOnly: true } : {};

  // Confirmation gate: without --yes nothing is written and nothing changes.
  if (!flags.yes) {
    io.stdout(`${JSON.stringify({ outcome: 'refused', reason: 'no---yes', runId, attemptId, headSha, ...ciNote })}\n`);
    return 1;
  }

  const assessmentStep = await loadAcceptanceAssessment(runtime.evidence, attemptId, runId);
  if (!assessmentStep.ok) {
    return refuseRecord(io, { ...assessmentStep.refuse, ...ciNote });
  }

  const reviewerStep = resolveReviewerModel(assessmentStep.value.assessment, reviewStep.value.receipt, runId);
  if (!reviewerStep.ok) {
    return refuseRecord(io, { ...reviewerStep.refuse, ...ciNote });
  }

  // The manual receipt: no requestId (that is what makes it an owner
  // receipt), recorded through the evidence use case.
  const nowIso = options.now !== undefined ? options.now() : new Date().toISOString();
  const assessment = assessmentStep.value.assessment;
  const receipt: ReviewReceiptRecord = {
    id: 'rcp-' + conductor.newUlid(),
    assessmentId: fieldOf(assessment, 'id') as string,
    projectId: fieldOf(assessment, 'projectId') as string,
    attemptId,
    candidateHeadSha: headSha,
    reviewerModel: reviewerStep.value.reviewerModel,
    implementerModel: reviewerStep.value.implementerModel,
    readOnlyVerified: true,
    result: 'pass',
    findings: [],
    // The receipt's keys are a closed set, so the note is part of this free text.
    evidenceRef:
      'conductor-premerge-attest:' +
      runId +
      '@' +
      headSha.slice(0, 12) +
      (ciStep.value.oldQualityFindingsOnly ? '#old-quality-findings-only' : ''),
    policyRevision: fieldOf(assessment, 'policyRevision') as string,
    completedAtIso: nowIso,
    kind: 'pre-merge',
  };

  const recordStep = await recordOwnerReceipt(runtime.evidence, receipt, nowIso, runId);
  if (!recordStep.ok) {
    return refuseRecord(io, { ...recordStep.refuse, ...ciNote });
  }
  io.stdout(
    `${JSON.stringify({
      outcome: 'attested',
      reason: 'attested',
      runId,
      attemptId,
      headSha,
      receiptId: receipt.id,
      ...ciNote,
    })}\n`,
  );
  return 0;
}

/** `fleet-v2 conductor premerge <subcommand>` dispatch: `attest` and `carry`. */
export async function premergeCommand(
  argv: readonly string[],
  io: CliIo,
  runtime: FleetCliRuntime,
  options: ConductorCliOptions,
): Promise<number> {
  const subcommand = argv[0] ?? '';
  if (subcommand === 'carry') {
    return await premergeCarryCommand(argv.slice(1), io, runtime, options);
  }
  if (subcommand !== 'attest') {
    io.stderr(
      `Unknown conductor premerge subcommand: ${subcommand === '' ? '(none)' : subcommand}\n${CONDUCTOR_HELP}\n`,
    );
    return 2;
  }
  return await premergeAttestCommand(argv.slice(1), io, runtime, options);
}
