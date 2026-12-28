/**
 * Recreate a parked run's released worktree before a resume or a fix round conducts on it.
 * The release fact is the newest `worktree-released/v1` entry of the run's attempts; its identity
 * is journalled as a `worktree-recreate/v1` intent before the first workspace mutation and as a
 * completion only after the dependencies are installed, so a fact is recreated at most once.
 *
 * A later resume may finish an intent cut short when exactly one intent of the run is open, it
 * names that newest fact and its entry time is more than 60 minutes old. It appends one
 * `worktree-recreate-finish/v1` claim before any workspace step, adopts or creates the worktree,
 * repeats the patch and install steps in their idempotent form, and writes no second intent.
 * A step that refuses, throws or times out leaves the intent open; nothing is removed or
 * overwritten, and the worktree, the branch and every saved patch are kept.
 *
 * Operator recovery when finishing refuses: first copy out any edits the saved patch lacks,
 * then run `git worktree remove --force` (`-f -f` when the worktree is locked), so the next
 * resume starts from an empty path. After three tries finish by hand and append the matching
 * `phase=completed` entry for that fact. Keep that hand-appended `phase=completed` entry when
 * two intents are open or the open intent does not name the newest fact. Do not delete the
 * folder by hand.
 *
 * Concurrency: intent and claim entry ids are deterministic, so the journal's id uniqueness
 * (`DuplicateJournalEntryError`) rejects a second concurrent pass before any workspace mutation.
 * Resume and fix rounds also run serialised under the conductor lock.
 *
 * Never throws: every outbound call runs under a deadline and a `try/catch`,
 * every workspace answer is read once through `snapshotPlainData`, and every
 * failure is a typed refusal.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';
import type { ActionJournalEntryRecord, AttemptRunnerRecord } from '../../domain/execution-records.js';
import { runnerHasHostName } from '../../domain/execution-records.js';
import {
  PARK_RELEASE_MAX_PATCH_SIBLINGS,
  WORKTREE_RECREATE_FINISH_MAX_TRIES,
  WORKTREE_RECREATE_FINISH_MIN_AGE_MS,
  formatWorktreeRecreateDetail,
  formatWorktreeRecreateFinishDetail,
  isZonedInstant,
  latestWorktreeReleasedFactOf,
  openWorktreeRecreateIntentOf,
  snapshotWorktreeJournal,
  unfinishedWorktreeRecreateOf,
  unfinishedWorktreeReleaseOf,
  worktreeRecreateFinishClaimsOf,
  worktreeRecreateNamesFact,
  worktreeRecreateStateOfItems,
} from '../../domain/park-release.js';
import type { WorktreeRecreateFinishClaim, WorktreeRecreateIntentEntry, WorktreeRecreateRefusalReason, WorktreeReleasedFact } from '../../domain/park-release.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import { DuplicateJournalEntryError } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import { PARK_PATCH_SUFFIX } from './advance-lane-run/park-preserve.js';

/**
 * The workspace side of a recreate. Structural and optional until the adapter
 * and manifest unit promotes it onto `WorkspacePort`: a missing method makes
 * every recreate refuse `not-configured`.
 */
export interface ResumeRecreateWorkspace {
  /** The commit the run branch points at in the clone, or null when the branch is absent. */
  readRefHead?(request: {
    readonly clonePath: string;
    readonly branchName: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'read'; readonly headSha: string | null } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /**
   * Create the worktree at `worktreePath` on `branchName`, at `expectedHead`, never moving the ref.
   * With `adoptExisting`, an existing linked worktree of this clone on that branch at that commit is
   * adopted and the answer says whether its status lists nothing.
   */
  createWorktreeFromRef?(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
    readonly adoptExisting?: true;
  }): Promise<{ readonly outcome: 'recreated'; readonly clean?: boolean } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Create a new worktree on a new branch starting at `startCommit`, leaving an existing branch untouched. */
  createWorktreeOnNewBranch?(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly startCommit: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'created' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Apply the saved patch of uncommitted edits to the recreated worktree. */
  applySavedPatch?(request: {
    readonly worktreePath: string;
    readonly patchPath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'applied' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Repeatable form of applySavedPatch: a tree that already holds the patch is left as it is. */
  ensureSavedPatch?(request: {
    readonly worktreePath: string;
    readonly patchPath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'applied' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Register again the ignored files of an applied patch, which applying it leaves out of the index. */
  registerForcedFiles?(request: {
    readonly worktreePath: string;
    readonly patchPath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'registered' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Install the worktree's dependencies. */
  installWorktreeDependencies?(request: {
    readonly worktreePath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'installed' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /**
   * The canonical location of `path` (its deepest existing ancestor resolved
   * through symlinks), checked against `root`. `escaped` when it lies outside.
   */
  resolveContainedPath?(request: {
    readonly root: string;
    readonly path: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'contained' } | { readonly outcome: 'escaped' } | { readonly outcome: 'unknown'; readonly reason: string }>;
}

export interface ResumeRecreateDependencies {
  readonly executionJournal: Pick<ExecutionJournalPort, 'listJournalEntriesForAttempt' | 'appendJournalEntry'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'findAttemptById'>;
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById'>;
  readonly profileRead?: ProjectProfileReadPort;
  readonly workspace?: ResumeRecreateWorkspace;
  /** The trusted Proxy detector, passed in by infrastructure. */
  readonly isProxy: IsProxy;
  /** The deadline of one journal or repository read or write. Default 15 s. */
  readonly storeCallTimeoutMs?: number;
  /**
   * The deadline of one workspace call (containment, ref read, create, patch,
   * install), which runs real git and install commands. Default: the store
   * deadline. It is a per-call ceiling, not a pass-wide budget: each command
   * also carries its own timeout in the adapter.
   */
  readonly workspaceCallTimeoutMs?: number;
}

export interface ResumeRecreateRun {
  readonly runId: string;
  readonly workOrderId: string;
  readonly attemptIds: readonly string[];
}

export type RecreateReleasedWorktreeResult =
  | { readonly kind: 'not-released' }
  | { readonly kind: 'recreated'; readonly fact: WorktreeReleasedFact }
  | { readonly kind: 'refused'; readonly reason: WorktreeRecreateRefusalReason };

const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MAX_PATH_LENGTH = 4096;
const TIMED_OUT = Symbol('timed-out');

type Refused = { readonly kind: 'refused'; readonly reason: WorktreeRecreateRefusalReason };
const refuse = (reason: WorktreeRecreateRefusalReason): Refused => ({ kind: 'refused', reason });
const NOT_RELEASED = { kind: 'not-released' } as const;

type Called<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: 'timeout' | 'store-unreadable'; readonly duplicate?: true };
type Answer = Readonly<Record<string, unknown>>;

/** Recreate the released worktree of `run`, if it has one not yet recreated. Never throws. */
export async function recreateReleasedWorktree(
  deps: ResumeRecreateDependencies,
  run: ResumeRecreateRun,
  nowIso: string = new Date().toISOString(),
): Promise<RecreateReleasedWorktreeResult> {
  try {
    return await recreate(deps, run, nowIso);
  } catch {
    return refuse('store-unreadable');
  }
}

/** What the steps of one recreating pass share. */
interface RecreatePass {
  readonly deps: ResumeRecreateDependencies;
  readonly run: ResumeRecreateRun;
  readonly fact: WorktreeReleasedFact;
  readonly nowIso: string;
  readonly limit: number;
  readonly wsLimit: number;
}

async function recreate(
  deps: ResumeRecreateDependencies,
  run: ResumeRecreateRun,
  nowIso: string,
): Promise<RecreateReleasedWorktreeResult> {
  const limit = deps.storeCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const wsLimit = deps.workspaceCallTimeoutMs ?? limit;
  if (run.attemptIds.length === 0) {
    return NOT_RELEASED;
  }
  const journal = await readRunJournal(deps, run, limit);
  if (!Array.isArray(journal)) {
    return journal as Refused;
  }
  // A release cut short may have left the worktree without its edits: the next clean-up sweep puts them back, or
  // records the removal it finds done, and only then may anything run on the worktree.
  const begun = unfinishedWorktreeReleaseOf(journal, run.runId);
  if (begun !== null) {
    return refuse(begun === 'refused' ? 'record-malformed' : 'release-unfinished');
  }
  const latest = latestWorktreeReleasedFactOf(journal, run.runId);
  if (latest.kind === 'none') {
    return NOT_RELEASED;
  }
  if (latest.kind === 'refused') {
    return refuse(latest.reason);
  }
  const fact = latest.fact;
  const gate = recreateStateGate(journal, fact, nowIso);
  const pass: RecreatePass = { deps, run, fact, nowIso, limit, wsLimit };
  if (gate === null) {
    return beginRecreate(pass);
  }
  return gate.kind === 'finish' ? finishRecreate(pass, journal, gate.intent) : gate;
}

/** The first recreate of a release fact: every check, the intent, the workspace steps, the completion. */
async function beginRecreate(pass: RecreatePass): Promise<RecreateReleasedWorktreeResult> {
  const { deps, run, fact, nowIso, limit, wsLimit } = pass;
  const ws = configuredWorkspace(deps.workspace, fact, 'first');
  if (ws === null) {
    return refuse('not-configured');
  }
  const scope = await loadScope(deps, run, fact, limit);
  if (scope.kind === 'refused') {
    return scope;
  }
  const contained = await checkContainment(deps, ws, scope, fact, wsLimit);
  if (contained !== null) {
    return contained;
  }
  const head = await checkRefHead(deps, ws, scope, fact, wsLimit);
  if (head !== null) {
    return head;
  }
  const intent = await journalRecreate(deps, limit, 'intent', fact, scope.workOrderId, scope.attemptBaseCommit, nowIso);
  if (intent !== null) {
    return refuse(intent);
  }
  const mutated = await mutateWorktree(deps, ws, scope, fact, wsLimit);
  if (mutated !== null) {
    return mutated;
  }
  const completed = await journalRecreate(deps, limit, 'completed', fact, scope.workOrderId, scope.attemptBaseCommit, nowIso);
  return completed !== null ? refuse(completed) : { kind: 'recreated', fact };
}

/** Every attempt's journal read once (each under its own cap) and merged into one plain array. */
async function readRunJournal(deps: ResumeRecreateDependencies, run: ResumeRecreateRun, limit: number): Promise<readonly unknown[] | Refused> {
  const journal: unknown[] = [];
  for (const attemptId of run.attemptIds) {
    const listed = await call(limit, () => deps.executionJournal.listJournalEntriesForAttempt(attemptId));
    if (!listed.ok) {
      return refuse(listed.reason);
    }
    const items = snapshotWorktreeJournal(listed.value, deps.isProxy);
    if (items === null) {
      return refuse('record-malformed');
    }
    journal.push(...items);
  }
  return journal;
}

type FinishGate = { readonly kind: 'finish'; readonly intent: WorktreeRecreateIntentEntry };

/** A refusal, the consumed-fact answer, a finishing intent, or null to start a first recreate. */
function recreateStateGate(
  journal: readonly unknown[],
  fact: WorktreeReleasedFact,
  nowIso: string,
): RecreateReleasedWorktreeResult | FinishGate | null {
  const unfinished = unfinishedWorktreeRecreateOf(journal, fact.runId);
  if (unfinished === 'refused') {
    return refuse('record-malformed');
  }
  if (!unfinished) {
    const state = worktreeRecreateStateOfItems(journal, fact);
    if (state === 'refused') {
      return refuse('record-malformed');
    }
    return state === 'completed' ? NOT_RELEASED : null;
  }
  const open = openWorktreeRecreateIntentOf(journal, fact.runId);
  if (open.kind === 'refused') {
    return refuse(open.reason === 'record-malformed' ? 'record-malformed' : 'recreate-intent-unfinished');
  }
  if (
    open.kind === 'none' ||
    !worktreeRecreateNamesFact(open.intent.record, fact) ||
    !isZonedInstant(nowIso) ||
    Date.parse(nowIso) - Date.parse(open.intent.recordedAtIso) <= WORKTREE_RECREATE_FINISH_MIN_AGE_MS
  ) {
    return refuse('recreate-intent-unfinished');
  }
  return { kind: 'finish', intent: open.intent };
}

/** Finish an open recreate after its claim is journalled; the intent stays open unless completion is journalled. */
async function finishRecreate(
  pass: RecreatePass,
  journal: readonly unknown[],
  intent: WorktreeRecreateIntentEntry,
): Promise<RecreateReleasedWorktreeResult> {
  const { deps, run, fact, nowIso, limit, wsLimit } = pass;
  const ws = configuredWorkspace(deps.workspace, fact, 'finish');
  if (ws === null) {
    return refuse('not-configured');
  }
  const scope = await loadScope(deps, run, fact, limit);
  if (scope.kind === 'refused') {
    return scope;
  }
  const claim = await journalFinishClaim(pass, scope, journal, intent);
  if (claim !== null) {
    return refuse(claim);
  }
  const contained = await checkContainment(deps, ws, scope, fact, wsLimit);
  if (contained !== null) {
    return contained;
  }
  const head = await checkRefHead(deps, ws, scope, fact, wsLimit);
  if (head !== null) {
    return head;
  }
  const mutated = await mutateWorktreeAgain(deps, ws, scope, fact, wsLimit);
  if (mutated !== null) {
    return mutated;
  }
  const completed = await journalRecreate(deps, limit, 'completed', fact, scope.workOrderId, scope.attemptBaseCommit, nowIso);
  return completed !== null ? refuse(completed) : { kind: 'recreated', fact };
}

/** The next try number after the claims of `intent` (already read as a whole sequence), or null when the tries are used or it is too early. */
function nextFinishTry(
  intent: WorktreeRecreateIntentEntry,
  claims: readonly WorktreeRecreateFinishClaim[],
  nowIso: string,
): number | null {
  if (claims.length >= WORKTREE_RECREATE_FINISH_MAX_TRIES) {
    return null;
  }
  const previousIso = claims.at(-1)?.recordedAtIso ?? intent.recordedAtIso;
  return Date.parse(nowIso) - Date.parse(previousIso) >= WORKTREE_RECREATE_FINISH_MIN_AGE_MS ? claims.length + 1 : null;
}

/** Append the claim of the next try for `intent`; a duplicate id means another pass was faster. */
async function journalFinishClaim(
  { deps, fact, nowIso, limit }: RecreatePass,
  scope: Scope,
  journal: readonly unknown[],
  intent: WorktreeRecreateIntentEntry,
): Promise<WorktreeRecreateRefusalReason | null> {
  const claims = worktreeRecreateFinishClaimsOf(journal, intent);
  if (claims.kind === 'refused') {
    return claims.reason === 'record-malformed' ? 'record-malformed' : 'recreate-intent-unfinished';
  }
  const next = nextFinishTry(intent, claims.kind === 'none' ? [] : claims.claims, nowIso);
  if (next === null) {
    return 'recreate-intent-unfinished';
  }
  const detail = formatWorktreeRecreateFinishDetail(next, fact);
  if (detail === null) {
    return 'record-malformed';
  }
  const entry: ActionJournalEntryRecord = {
    id: intent.entryId + ':finish:' + String(next),
    attemptId: fact.attemptId,
    workOrderId: scope.workOrderId,
    action: 'collect',
    baseCommit: scope.attemptBaseCommit,
    recordedAtIso: nowIso,
    status: 'completed',
    sessionId: null,
    detail,
  };
  const appended = await call(limit, () => deps.executionJournal.appendJournalEntry(entry));
  if (appended.ok) {
    return null;
  }
  return appended.duplicate ? 'recreate-intent-unfinished' : appended.reason;
}

type ConfiguredWorkspace = Required<ResumeRecreateWorkspace>;

/** The workspace when every method this fact's step needs is wired, else null. */
function configuredWorkspace(
  ws: ResumeRecreateWorkspace | undefined,
  fact: WorktreeReleasedFact,
  mode: 'first' | 'finish',
): ConfiguredWorkspace | null {
  if (
    ws === undefined ||
    typeof ws.readRefHead !== 'function' ||
    typeof ws.createWorktreeFromRef !== 'function' ||
    typeof ws.installWorktreeDependencies !== 'function' ||
    typeof ws.resolveContainedPath !== 'function'
  ) {
    return null;
  }
  if (fact.patchPath !== null) {
    const patchMethod = mode === 'first' ? ws.applySavedPatch : ws.ensureSavedPatch;
    if (typeof patchMethod !== 'function' || typeof ws.registerForcedFiles !== 'function') {
      return null;
    }
  }
  return ws as ConfiguredWorkspace;
}

/** Lexical, then canonical, containment of the worktree and the saved patch; a refusal or null. */
async function checkContainment(
  deps: ResumeRecreateDependencies,
  ws: ConfiguredWorkspace,
  scope: Scope,
  fact: WorktreeReleasedFact,
  limit: number,
): Promise<Refused | null> {
  const { worktreeRoot, recordedHost } = scope;
  if (!isContainedPath(worktreeRoot, fact.worktreePath)) {
    return refuse('record-malformed');
  }
  if (fact.patchPath !== null && !isPermittedPatchPath(fact.worktreePath, fact.attemptId, fact.patchPath)) {
    return refuse('record-malformed');
  }
  for (const path of fact.patchPath === null ? [fact.worktreePath] : [fact.worktreePath, fact.patchPath]) {
    const contained = await answerOf(limit, deps.isProxy, () => ws.resolveContainedPath({ root: worktreeRoot, path, recordedHost }));
    if (!contained.ok) {
      return refuse(contained.reason);
    }
    if (contained.answer['outcome'] === 'escaped') {
      return refuse('record-malformed');
    }
    if (contained.answer['outcome'] !== 'contained') {
      return refuse('store-unreadable');
    }
  }
  return null;
}

/** The run branch must still point at the recorded head; a refusal or null. */
async function checkRefHead(
  deps: ResumeRecreateDependencies,
  ws: ConfiguredWorkspace,
  scope: Scope,
  fact: WorktreeReleasedFact,
  limit: number,
): Promise<Refused | null> {
  const { clonePath, branchName, recordedHost } = scope;
  const head = await answerOf(limit, deps.isProxy, () => ws.readRefHead({ clonePath, branchName, recordedHost }));
  if (!head.ok) {
    return refuse(head.reason);
  }
  if (head.answer['outcome'] !== 'read') {
    return refuse('store-unreadable');
  }
  const headSha = head.answer['headSha'];
  if (headSha === null) {
    return refuse('ref-missing');
  }
  if (typeof headSha !== 'string') {
    return refuse('store-unreadable');
  }
  return headSha === fact.headSha ? null : refuse('head-mismatch');
}

/** Create the worktree, apply the saved patch and register its forced files (when there is one), install; a refusal or null. */
async function mutateWorktree(
  deps: ResumeRecreateDependencies,
  ws: ConfiguredWorkspace,
  scope: Scope,
  fact: WorktreeReleasedFact,
  limit: number,
): Promise<Refused | null> {
  const { clonePath, worktreeRoot, branchName, recordedHost } = scope;
  const created = await answerOf(limit, deps.isProxy, () =>
    ws.createWorktreeFromRef({ clonePath, worktreeRoot, worktreePath: fact.worktreePath, branchName, expectedHead: fact.headSha, recordedHost }),
  );
  const createdRefusal = stepRefusal(created, 'recreated', 'recreate-failed');
  if (createdRefusal !== null) {
    return createdRefusal;
  }
  if (fact.patchPath !== null) {
    const patchPath = fact.patchPath;
    const patch = await answerOf(limit, deps.isProxy, () => ws.applySavedPatch({ worktreePath: fact.worktreePath, patchPath, recordedHost }));
    const patchRefusal = stepRefusal(patch, 'applied', 'patch-apply-failed');
    if (patchRefusal !== null) {
      return patchRefusal;
    }
    const registered = await answerOf(limit, deps.isProxy, () => ws.registerForcedFiles({ worktreePath: fact.worktreePath, patchPath, recordedHost }));
    const registerRefusal = stepRefusal(registered, 'registered', 'patch-apply-failed');
    if (registerRefusal !== null) {
      return registerRefusal;
    }
  }
  const installed = await answerOf(limit, deps.isProxy, () => ws.installWorktreeDependencies({ worktreePath: fact.worktreePath, recordedHost }));
  return stepRefusal(installed, 'installed', 'install-failed');
}

/** Adopt or create the worktree, repeat the patch and registration idempotently, then install. */
async function mutateWorktreeAgain(
  deps: ResumeRecreateDependencies,
  ws: ConfiguredWorkspace,
  scope: Scope,
  fact: WorktreeReleasedFact,
  limit: number,
): Promise<Refused | null> {
  const { clonePath, worktreeRoot, branchName, recordedHost } = scope;
  const created = await answerOf(limit, deps.isProxy, () =>
    ws.createWorktreeFromRef({
      clonePath,
      worktreeRoot,
      worktreePath: fact.worktreePath,
      branchName,
      expectedHead: fact.headSha,
      recordedHost,
      adoptExisting: true,
    }),
  );
  const createdRefusal = stepRefusal(created, 'recreated', 'recreate-failed');
  if (createdRefusal !== null) {
    return createdRefusal;
  }
  if (fact.patchPath === null && !(created.ok && created.answer['clean'] === true)) {
    return refuse('recreate-failed');
  }
  const patchPath = fact.patchPath;
  if (patchPath !== null) {
    const patch = await answerOf(limit, deps.isProxy, () => ws.ensureSavedPatch({ worktreePath: fact.worktreePath, patchPath, recordedHost }));
    const patchRefusal = stepRefusal(patch, 'applied', 'patch-apply-failed');
    if (patchRefusal !== null) {
      return patchRefusal;
    }
    const registered = await answerOf(limit, deps.isProxy, () => ws.registerForcedFiles({ worktreePath: fact.worktreePath, patchPath, recordedHost }));
    const registerRefusal = stepRefusal(registered, 'registered', 'patch-apply-failed');
    if (registerRefusal !== null) {
      return registerRefusal;
    }
  }
  const installed = await answerOf(limit, deps.isProxy, () => ws.installWorktreeDependencies({ worktreePath: fact.worktreePath, recordedHost }));
  return stepRefusal(installed, 'installed', 'install-failed');
}

/** A step's answer as a refusal: the failed call, `failure` for refused or unknown, store-unreadable for anything else. */
function stepRefusal(
  step: { readonly ok: true; readonly answer: Answer } | { readonly ok: false; readonly reason: 'timeout' | 'store-unreadable' },
  success: string,
  failure: WorktreeRecreateRefusalReason,
): Refused | null {
  if (!step.ok) {
    return refuse(step.reason);
  }
  const outcome = step.answer['outcome'];
  if (outcome === success) {
    return null;
  }
  return outcome === 'refused' || outcome === 'unknown' ? refuse(failure) : refuse('store-unreadable');
}

interface Scope {
  readonly kind: 'scope';
  readonly clonePath: string;
  readonly worktreeRoot: string;
  readonly branchName: string;
  readonly recordedHost: AttemptRunnerRecord;
  readonly attemptBaseCommit: string;
  readonly workOrderId: string;
}

/**
 * The attempt, its recorded host, the work order's project, and the selected
 * clone's paths, each read once and each malformed value refused.
 */
async function loadScope(
  deps: ResumeRecreateDependencies,
  run: ResumeRecreateRun,
  fact: WorktreeReleasedFact,
  limit: number,
): Promise<Scope | Refused> {
  if (deps.workOrderRepo === undefined || deps.profileRead === undefined) {
    return refuse('not-configured');
  }
  const attemptCall = await call(limit, () => deps.attemptRepo.findAttemptById(fact.attemptId));
  if (!attemptCall.ok) {
    return refuse(attemptCall.reason);
  }
  const attempt = plainRecord(attemptCall.value, deps.isProxy);
  if (attempt === null) {
    return refuse('record-malformed');
  }
  const runner = plainRecord(attempt['runner'], deps.isProxy);
  if (runner === null || !runnerHasHostName(runner as unknown as AttemptRunnerRecord)) {
    return refuse('not-configured');
  }
  const recordedHost = runner as unknown as AttemptRunnerRecord;
  const hostName = runner['hostName'] as string;
  const attemptWorkOrderId = attempt['workOrderId'];
  const attemptBaseCommit = attempt['baseCommit'];
  const attemptWorktreePath = attempt['worktreePath'];
  if (
    attemptWorkOrderId !== run.workOrderId ||
    typeof attemptBaseCommit !== 'string' ||
    attemptWorktreePath !== fact.worktreePath
  ) {
    return refuse('record-malformed');
  }
  const workOrder = await call(limit, () => deps.workOrderRepo!.findWorkOrderById(run.workOrderId));
  if (!workOrder.ok) {
    return refuse(workOrder.reason);
  }
  const order = plainRecord(workOrder.value, deps.isProxy);
  if (order === null || order['id'] !== run.workOrderId || typeof order['projectId'] !== 'string') {
    return refuse('record-malformed');
  }
  const projectId = order['projectId'];
  const profile = await call(limit, () => deps.profileRead!.readProjectProfile(projectId));
  if (!profile.ok) {
    return refuse(profile.reason);
  }
  const view = plainRecord(profile.value, deps.isProxy);
  const clones = plainRecord(view?.['clones'], deps.isProxy);
  const clone = clones !== null && Object.hasOwn(clones, hostName) ? plainRecord(clones[hostName], deps.isProxy) : null;
  const clonePath = clone?.['path'];
  const worktreeRoot = clone?.['worktreeRoot'];
  if (
    typeof clonePath !== 'string' ||
    !isCleanAbsolutePath(clonePath) ||
    typeof worktreeRoot !== 'string' ||
    !isCleanAbsolutePath(worktreeRoot)
  ) {
    return refuse('record-malformed');
  }
  return {
    kind: 'scope',
    clonePath,
    worktreeRoot,
    branchName: fact.branchName,
    recordedHost,
    attemptBaseCommit,
    workOrderId: run.workOrderId,
  };
}

/** Append one `worktree-recreate/v1` entry; a refusal reason, or null when journalled. */
async function journalRecreate(
  deps: ResumeRecreateDependencies,
  limit: number,
  phase: 'intent' | 'completed',
  fact: WorktreeReleasedFact,
  workOrderId: string,
  baseCommit: string,
  nowIso: string,
): Promise<WorktreeRecreateRefusalReason | null> {
  const detail = formatWorktreeRecreateDetail(phase, fact);
  if (detail === null) {
    return 'record-malformed';
  }
  const entry: ActionJournalEntryRecord = {
    id: recreateEntryId(phase, fact),
    attemptId: fact.attemptId,
    workOrderId,
    action: 'collect',
    baseCommit,
    recordedAtIso: nowIso,
    status: 'completed',
    sessionId: null,
    detail,
  };
  const appended = await call(limit, () => deps.executionJournal.appendJournalEntry(entry));
  if (appended.ok) {
    return null;
  }
  // A duplicate id means another recreate of this fact is (or was) in progress.
  return appended.duplicate && phase === 'intent' ? 'recreate-intent-unfinished' : appended.reason;
}

/** The journal entry id of a recreate phase: deterministic per release fact, so a second intent is a duplicate. */
export function recreateEntryId(phase: 'intent' | 'completed', fact: WorktreeReleasedFact): string {
  return [fact.attemptId, 'collect', 'worktree-recreate', phase, String(Date.parse(fact.releasedAtIso)), fact.headSha.slice(0, 12)].join(':');
}

/** One outbound call under the deadline; a throw or a timeout is a typed failure. */
export async function call<T>(limit: number, fn: () => Promise<T>): Promise<Called<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), limit);
  });
  try {
    const outcome = await Promise.race([fn(), deadline]);
    return outcome === TIMED_OUT ? { ok: false, reason: 'timeout' } : { ok: true, value: outcome };
  } catch (error) {
    return error instanceof DuplicateJournalEntryError
      ? { ok: false, reason: 'store-unreadable', duplicate: true }
      : { ok: false, reason: 'store-unreadable' };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** A workspace answer read once as a plain record; a failed call or an unreadable answer is a typed failure. */
async function answerOf(
  limit: number,
  isProxy: IsProxy,
  fn: () => Promise<unknown>,
): Promise<{ readonly ok: true; readonly answer: Answer } | { readonly ok: false; readonly reason: 'timeout' | 'store-unreadable' }> {
  const called = await call(limit, fn);
  if (!called.ok) {
    return called;
  }
  const answer = plainRecord(called.value, isProxy);
  return answer === null ? { ok: false, reason: 'store-unreadable' } : { ok: true, answer };
}

function plainRecord(raw: unknown, isProxy: IsProxy): Record<string, unknown> | null {
  const snap = snapshotPlainData(raw, isProxy);
  return snap.ok && typeof snap.value === 'object' && snap.value !== null && !Array.isArray(snap.value)
    ? (snap.value as Record<string, unknown>)
    : null;
}

/** An absolute path with no control characters, no empty, `.` or `..` segment, and a bounded length. */
function isCleanAbsolutePath(value: string): boolean {
  if (!value.startsWith('/') || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return value
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** A clean path strictly below a clean root, judged lexically; symlinks are the port's `resolveContainedPath`. */
function isContainedPath(root: string, path: string): boolean {
  return isCleanAbsolutePath(root) && isCleanAbsolutePath(path) && path.startsWith(root + '/');
}

/** The only patch names release writes: `<worktree>.<attempt>.park.patch` and its numbered siblings. */
function isPermittedPatchPath(worktreePath: string, attemptId: string, patchPath: string): boolean {
  const base = worktreePath + '.' + attemptId;
  if (patchPath === base + PARK_PATCH_SUFFIX) {
    return true;
  }
  for (let n = 1; n <= PARK_RELEASE_MAX_PATCH_SIBLINGS; n += 1) {
    if (patchPath === base + '.' + String(n) + PARK_PATCH_SUFFIX) {
      return true;
    }
  }
  return false;
}
