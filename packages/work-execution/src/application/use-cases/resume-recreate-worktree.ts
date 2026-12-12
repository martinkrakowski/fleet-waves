/**
 * GCPARK1b: recreate a parked run's released worktree before a resume or a fix
 * round conducts on it. The release fact is the newest `worktree-released/v1`
 * entry of the run's attempts; its identity is journalled as a
 * `worktree-recreate/v1` intent before the first workspace mutation and as a
 * completion only after the dependencies are installed, so a fact is recreated
 * at most once and an interrupted recreate is never repeated.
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
  findLatestWorktreeReleasedFact,
  formatWorktreeRecreateDetail,
  snapshotWorktreeJournal,
  worktreeRecreateStateOf,
} from '../../domain/park-release.js';
import type { WorktreeRecreateRefusalReason, WorktreeReleasedFact } from '../../domain/park-release.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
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
  /** Create the worktree at `worktreePath` on `branchName`, at `expectedHead`, never moving the ref. */
  createWorktreeFromRef?(request: {
    readonly clonePath: string;
    readonly worktreeRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly expectedHead: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'recreated' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
  /** Apply the saved patch of uncommitted edits to the recreated worktree. */
  applySavedPatch?(request: {
    readonly worktreePath: string;
    readonly patchPath: string;
    readonly recordedHost: AttemptRunnerRecord;
  }): Promise<{ readonly outcome: 'applied' } | { readonly outcome: 'refused'; readonly reason: string } | { readonly outcome: 'unknown'; readonly reason: string }>;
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
  /** The deadline of one outbound call. Default 15 s. */
  readonly storeCallTimeoutMs?: number;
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

type Called<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: 'timeout' | 'store-unreadable' };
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

async function recreate(
  deps: ResumeRecreateDependencies,
  run: ResumeRecreateRun,
  nowIso: string,
): Promise<RecreateReleasedWorktreeResult> {
  const limit = deps.storeCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  if (run.attemptIds.length === 0) {
    return NOT_RELEASED;
  }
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
  const latest = findLatestWorktreeReleasedFact(journal, run.runId, deps.isProxy);
  if (latest.kind === 'none') {
    return NOT_RELEASED;
  }
  if (latest.kind === 'refused') {
    return refuse(latest.reason);
  }
  const fact = latest.fact;
  const state = worktreeRecreateStateOf(journal, fact, deps.isProxy);
  if (state === 'completed') {
    return NOT_RELEASED;
  }
  if (state === 'refused') {
    return refuse('record-malformed');
  }
  if (state === 'intent') {
    return refuse('recreate-failed');
  }

  const ws = deps.workspace;
  if (
    ws === undefined ||
    typeof ws.readRefHead !== 'function' ||
    typeof ws.createWorktreeFromRef !== 'function' ||
    typeof ws.installWorktreeDependencies !== 'function' ||
    typeof ws.resolveContainedPath !== 'function' ||
    (fact.patchPath !== null && typeof ws.applySavedPatch !== 'function')
  ) {
    return refuse('not-configured');
  }

  const scope = await loadScope(deps, run, fact, limit);
  if (scope.kind === 'refused') {
    return scope;
  }
  const { clonePath, worktreeRoot, branchName, recordedHost, attemptBaseCommit, workOrderId } = scope;

  if (!isContainedPath(worktreeRoot, fact.worktreePath)) {
    return refuse('record-malformed');
  }
  if (fact.patchPath !== null && !isPermittedPatchPath(fact.worktreePath, fact.attemptId, fact.patchPath)) {
    return refuse('record-malformed');
  }
  for (const path of fact.patchPath === null ? [fact.worktreePath] : [fact.worktreePath, fact.patchPath]) {
    const contained = await answerOf(limit, deps.isProxy, () =>
      ws.resolveContainedPath!({ root: worktreeRoot, path, recordedHost }),
    );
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

  const head = await answerOf(limit, deps.isProxy, () => ws.readRefHead!({ clonePath, branchName, recordedHost }));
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
  if (headSha !== fact.headSha) {
    return refuse('head-mismatch');
  }


  const intent = await journalRecreate(deps, limit, 'intent', fact, workOrderId, attemptBaseCommit, nowIso);
  if (intent !== null) {
    return refuse(intent);
  }

  const created = await answerOf(limit, deps.isProxy, () =>
    ws.createWorktreeFromRef!({
      clonePath,
      worktreeRoot,
      worktreePath: fact.worktreePath,
      branchName,
      expectedHead: fact.headSha,
      recordedHost,
    }),
  );
  if (!created.ok) {
    return refuse(created.reason);
  }
  if (created.answer['outcome'] === 'refused' || created.answer['outcome'] === 'unknown') {
    return refuse('recreate-failed');
  }
  if (created.answer['outcome'] !== 'recreated') {
    return refuse('store-unreadable');
  }

  if (fact.patchPath !== null) {
    const patch = await answerOf(limit, deps.isProxy, () =>
      ws.applySavedPatch!({ worktreePath: fact.worktreePath, patchPath: fact.patchPath as string, recordedHost }),
    );
    if (!patch.ok) {
      return refuse(patch.reason);
    }
    if (patch.answer['outcome'] === 'refused' || patch.answer['outcome'] === 'unknown') {
      return refuse('patch-apply-failed');
    }
    if (patch.answer['outcome'] !== 'applied') {
      return refuse('store-unreadable');
    }
  }

  const installed = await answerOf(limit, deps.isProxy, () =>
    ws.installWorktreeDependencies!({ worktreePath: fact.worktreePath, recordedHost }),
  );
  if (!installed.ok) {
    return refuse(installed.reason);
  }

  if (installed.answer['outcome'] === 'refused' || installed.answer['outcome'] === 'unknown') {
    return refuse('install-failed');
  }
  if (installed.answer['outcome'] !== 'installed') {
    return refuse('store-unreadable');
  }

  const completed = await journalRecreate(deps, limit, 'completed', fact, workOrderId, attemptBaseCommit, nowIso);
  if (completed !== null) {
    return refuse(completed);
  }
  return { kind: 'recreated', fact };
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
    id: fact.attemptId + ':collect:worktree-recreate:' + phase + ':' + String(Date.parse(nowIso)),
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
  return appended.ok ? null : appended.reason;
}

/** One outbound call under the deadline; a throw or a timeout is a typed failure. */
async function call<T>(limit: number, fn: () => Promise<T>): Promise<Called<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), limit);
  });
  try {
    const outcome = await Promise.race([fn(), deadline]);
    return outcome === TIMED_OUT ? { ok: false, reason: 'timeout' } : { ok: true, value: outcome };
  } catch {
    return { ok: false, reason: 'store-unreadable' };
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
