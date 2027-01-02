// Implemented use case — the edit-only commit step (work-execution, AG-4).
/**
 * CommitEditOnlyAttemptUseCase: run the edit-only commit step for one ended
 * attempt (plan §3.9.1; 2026-10-16 plan §D7, "Edit-only flow"). The conductor
 * calls it in `collecting`, before collection. The order is fixed:
 *
 * 1. the attempt must be ended with an authoritative receipt;
 * 2. HEAD unchanged since dispatch (or already this attempt's commit — the
 *    step is idempotent, so a crash between the commit and the journal entry
 *    is never a `head-moved` refusal);
 * 3. the frozen brief unchanged (prose + manifest digest);
 * 4. the lane diff check clean against the frozen allowed prefixes;
 * 5. `WorkspacePort.commitLaneOutput` commits the change set with the dispatch
 *    head as the only parent, by compare-and-swap, re-checking the staged
 *    paths against the same frozen prefixes.
 *
 * A diff finding is refused for the owner with path, line and rule name only
 * (a finding never falls back to another seat). An empty change set is left
 * to collection's no-commit rule. Anything unreadable is `unknown`, never an
 * established refusal. Full agy and opencode lanes commit themselves and are
 * `not-applicable` here. The commit is never pushed by this step.
 *
 * Verification is not part of the commit step: the gate (S2b) runs every
 * command right after collection, and a gate failure goes to a fix round or a
 * park. The commit exists only on the lane's local branch.
 */

import { laneFolderFormOf, type AttemptRecord } from '../../domain/execution-records.js';
import { resumedFixHeadOf } from '../../domain/stopped-attempt.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { WorkspacePort } from '../ports/out/WorkspacePort.out-port.js';
import type { AttemptArtifactPort } from '../ports/out/AttemptArtifactPort.out-port.js';
import type { LaneDiffCheckPort, LaneDiffCheckResult } from '../ports/out/LaneDiffCheckPort.out-port.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';
import { simpleDeterministicHexDigest } from './PrepareBriefPackageUseCase.use-case.js';
import type {
  CommitEditOnlyAttemptRequest,
  CommitEditOnlyAttemptResult,
} from '../ports/in/CommitEditOnlyAttemptPort.in-port.js';

export interface CommitEditOnlyAttemptDependencies {
  readonly attemptRepo: AttemptRepositoryPort;
  readonly journal: Pick<ExecutionJournalPort, 'appendJournalEntry' | 'listJournalEntriesForAttempt'>;
  /**
   * SN1: the workspace may also inspect the worktree, so a not-edit-only
   * seat's dirty worktree can be normalized (committed here) at collect.
   * Absent `inspectWorktree` makes that normalization `unknown`.
   */
  readonly workspace: Pick<WorkspacePort, 'commitLaneOutput'> &
    Partial<Pick<WorkspacePort, 'inspectWorktree' | 'cleanCommitMessages'>>;
  readonly artifactPort: Pick<AttemptArtifactPort, 'readBriefManifest' | 'readBriefFile'>;
  /** The diff check on the attempt's recorded host; null when that host cannot be reached. */
  readonly laneDiffCheckFor: (attempt: AttemptRecord) => LaneDiffCheckPort | null;
  /** The recorded host's agy mode (D7): edit-only commits here; full and opencode lanes commit themselves. */
  readonly editOnlyModeOf: (attempt: AttemptRecord) => 'edit-only' | 'not-edit-only' | 'unknown';
  readonly policyProtectedPaths?: readonly string[];
  readonly computeDigest?: (content: string) => string;
}

/** One `collect` journal entry for this step; ids and actions are stored data. */
async function appendEditOnlyJournalEntry(
  journal: CommitEditOnlyAttemptDependencies['journal'],
  attempt: AttemptRecord,
  baseCommit: string,
  sessionId: string | null,
  nowIso: string,
  status: 'completed' | 'refused',
  detail: string,
): Promise<void> {
  const priorEntries = await journal.listJournalEntriesForAttempt(attempt.id);
  await journal.appendJournalEntry({
    id: `${attempt.id}:collect:${priorEntries.length + 1}`,
    attemptId: attempt.id,
    workOrderId: attempt.workOrderId,
    action: 'collect',
    baseCommit,
    recordedAtIso: nowIso,
    status,
    sessionId,
    detail,
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * SN1: the bound on how many dirty paths one worktree inspection may report.
 * Cost of every check below: O(1) per descriptor read plus O(cap) for each
 * validated array, with cap = 4096 — a hostile enormous length is refused in
 * O(1) before any traversal.
 */
const INSPECTION_PATH_CAP = 4096;

/**
 * Fix round 2 item 1: the bound on how many allowed path prefixes one frozen
 * brief manifest may declare. Cost: `readBoundedDenseArray` refuses a length
 * above this cap in O(1) before any traversal, then O(cap) for the element
 * checks.
 */
const PREFIX_CAP = 4096;

/** A string data property read through its own descriptor, so no getter runs. */
function dataStringValue(record: Record<string, unknown>, key: string): string | null {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    return null;
  }
  if (
    descriptor === undefined ||
    descriptor.get !== undefined ||
    descriptor.set !== undefined ||
    !isNonEmptyString(descriptor.value)
  ) {
    return null;
  }
  return descriptor.value;
}

/**
 * The guarded read of one lane diff check answer. The record is snapshotted
 * through its own property descriptors (no getter ever runs), and only an
 * own enumerable data property `outcome` of exactly 'clean' or 'findings'
 * passes; everything else — null, undefined, a plain string, a missing or
 * accessor `outcome`, an unknown value, a Proxy whose trap throws — answers
 * 'error', the closed state in which the check could not run.
 */
function readLaneDiffOutcome(verdict: unknown): 'clean' | 'findings' | 'error' {
  let snapshot: Record<string, unknown> | null;
  try {
    snapshot = snapshotPlainDataRecord(verdict);
  } catch {
    return 'error';
  }
  if (snapshot === null) {
    return 'error';
  }
  const outcome = snapshot['outcome'];
  if (outcome === 'clean') {
    return 'clean';
  }
  if (outcome === 'findings') {
    return 'findings';
  }
  return 'error';
}

/**
 * SN1: a descriptor-safe read of one worktree inspection. The whole record is
 * snapshotted through its property descriptors (no getter ever runs), then
 * `checkedOutCommit` must be a non-empty string and `uncommittedPaths` /
 * `untrackedPaths` dense arrays of non-empty strings bounded by
 * `INSPECTION_PATH_CAP`. Anything else — a non-object, a getter, a Proxy that
 * lies in any descriptor, an array hole, an array-like, an enormous length —
 * reads as null, and the caller answers `unknown`, never a pass.
 */
function safeInspectionSnapshot(inspection: unknown): {
  checkedOutCommit: string;
  uncommittedPaths: readonly string[];
  untrackedPaths: readonly string[];
} | null {
  let snap: Record<string, unknown> | null;
  try {
    snap = snapshotPlainDataRecord(inspection);
  } catch {
    return null;
  }
  if (snap === null) {
    return null;
  }
  const checkedOutCommit = dataStringValue(snap, 'checkedOutCommit');
  if (checkedOutCommit === null) {
    return null;
  }
  const collected: string[][] = [];
  for (const key of ['uncommittedPaths', 'untrackedPaths']) {
    const dense = readBoundedDenseArray(snap[key], INSPECTION_PATH_CAP);
    // `filter` copies the bounded dense array once: O(cap), no getter runs.
    const items = dense?.array.filter((item): item is string => isNonEmptyString(item)) ?? null;
    if (dense === null || items === null || items.length !== dense.length) {
      return null;
    }
    collected.push(items);
  }
  return {
    checkedOutCommit,
    uncommittedPaths: collected[0]!,
    untrackedPaths: collected[1]!,
  };
}

/**
 * CB8: the bounds of one diff-findings journal detail. `readBoundedDenseArray`
 * refuses a length above the cap in O(1) before any traversal; at most five
 * findings are formatted (O(min(N, 5)) after the O(1) length check) and the
 * whole detail stays within 300 characters.
 */
const DIFF_FINDINGS_CAP = 4096;
const DIFF_FINDINGS_DETAIL_MAX_ENTRIES = 5;
const DIFF_FINDINGS_DETAIL_MAX_CHARS = 300;

/** A path or rule written into the journal detail: plain path/token characters only. */
const DETAIL_PATH_PATTERN = /^[A-Za-z0-9._/@-]+$/;
const DETAIL_RULE_PATTERN = /^[A-Za-z0-9._/@:-]+$/;

/** The fixed detail for a malformed findings value: never a pass, never a throw. */
const MALFORMED_FINDINGS_DETAIL = 'edit-only commit refused: diff-findings (malformed-findings)';

/**
 * CB8: whether a detail token matches any lane diff secret shape. A `g`/`y`
 * flag would keep `lastIndex` across `.test()` calls, so one clean copy
 * serves every check (the registry itself carries none).
 */
function secretShaped(text: string): boolean {
  for (const pattern of LANE_DIFF_SECRET_PATTERNS) {
    const matcher = new RegExp(pattern.regex.source, pattern.regex.flags.replace(/[gy]/g, ''));
    if (matcher.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Fix round 1: a finding's rule as the journal detail may carry it — the
 * rule text itself only when it is plain rule characters and matches no
 * secret shape (a hostile LaneDiffCheckPort could put a token-shaped value
 * in `rule`, e.g. `ghp_` followed by 20 alphanumerics); `<rule-omitted>`
 * otherwise. Never a matched value, never line content.
 */
function findingRuleForDetail(rule: string): string {
  if (!DETAIL_RULE_PATTERN.test(rule) || secretShaped(rule)) {
    return '<rule-omitted>';
  }
  return rule;
}

/**
 * CB8: a finding's path as the journal detail may carry it — the path text
 * itself only when it is plain path characters and matches no secret shape
 * (a path could carry a secret-shaped token); `<path-omitted>` otherwise.
 * Never a matched value, never line content.
 */
function findingPathForDetail(path: string): string {
  if (!DETAIL_PATH_PATTERN.test(path) || secretShaped(path)) {
    return '<path-omitted>';
  }
  return path;
}

/**
 * CB8: the refused collect journal entry's detail for a `diff-findings`
 * verdict — the finding rules and paths only (never matched text, never line
 * content), bounded to five findings and 300 characters. A hostile
 * `findings` value — null, undefined, a non-array, an array-like, an array
 * hole, an enormous length, a non-object element, a getter (never invoked),
 * a Proxy (its consistent-trap residual is what the descriptors report), or
 * a prototype-polluting key — never throws and never passes silently: it
 * falls back to the fixed `malformed-findings` detail.
 */
export function diffFindingsDetail(findings: unknown): string {
  const dense = readBoundedDenseArray(findings, DIFF_FINDINGS_CAP);
  if (dense === null) {
    return MALFORMED_FINDINGS_DETAIL;
  }
  const prefix = 'edit-only commit refused: diff-findings (';
  const parts: string[] = [];
  const limit = Math.min(dense.length, DIFF_FINDINGS_DETAIL_MAX_ENTRIES);
  for (let index = 0; index < limit; index += 1) {
    let snap: Record<string, unknown> | null;
    try {
      snap = snapshotPlainDataRecord(dense.array[index]);
    } catch {
      snap = null;
    }
    if (snap === null) {
      return MALFORMED_FINDINGS_DETAIL;
    }
    const rule = dataStringValue(snap, 'rule');
    const path = dataStringValue(snap, 'path');
    if (rule === null || path === null) {
      return MALFORMED_FINDINGS_DETAIL;
    }
    parts.push(
      findingRuleForDetail(rule) + '@' + findingPathForDetail(path),
    );
  }
  let body = '';
  let consumed = 0;
  for (; consumed < parts.length; consumed += 1) {
    const next = body === '' ? parts[consumed]! : body + ', ' + parts[consumed]!;
    const closed = prefix + next + '...)';
    if (closed.length > DIFF_FINDINGS_DETAIL_MAX_CHARS) {
      break;
    }
    body = next;
  }
  // Anything not formatted — a finding beyond the entry cap or beyond the
  // character budget — is named with a trailing ellipsis, never dropped
  // silently.
  const truncated = consumed < dense.length;
  return prefix + body + (truncated ? '...)' : ')');
}


/**
 * CB24: the journal and run-result detail of an unknown outcome, one lowercase
 * token `unknown-<inspect|diff|commit>-<code>` of at most 64 characters (the
 * run journal's reason-token shape); fixed vocabulary only, never raw text.
 */
export function editOnlyUnknownDetail(step: string | undefined, code: string | undefined): string {
  const safe = (token: string | undefined): string =>
    token !== undefined && /^[a-z][a-z0-9-]{0,47}$/.test(token) ? token : 'unspecified';
  return ('unknown-' + safe(step) + '-' + safe(code)).slice(0, 64).replace(/-+$/, '');
}

/**
 * CB24: the underlying error's own `code` (for example `ENOENT`) as a
 * `-<code>` suffix (lower-cased), only when it is a short upper-case token; never a
 * message, path or stderr. Reading a hostile property never throws.
 */
function errorCodeSuffix(error: unknown): string {
  try {
    if (typeof error === 'object' && error !== null) {
      const code: unknown = (error as { readonly code?: unknown }).code;
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,23}$/.test(code)) {
        return '-' + code.toLowerCase().replace(/_/g, '-');
      }
    }
  } catch {
    // a hostile error object reads as no code
  }
  return '';
}

export class CommitEditOnlyAttemptUseCase {
  constructor(private readonly deps?: CommitEditOnlyAttemptDependencies) {}

  /**
   * SN1: the not-edit-only normalization gate. The workspace must be able to
   * inspect the worktree; the inspection (on the attempt's recorded host)
   * must report the dispatch head checked out and at least one uncommitted
   * or untracked path. Every unreadable state is `unknown`, never a pass;
   * `null` means "continue to the commit steps".
   */
  private async normalizeDirtyWorktree(
    deps: CommitEditOnlyAttemptDependencies,
    attempt: AttemptRecord,
    expectedHead: string,
    nowIso: string,
  ): Promise<CommitEditOnlyAttemptResult | null> {
    // Fix round 1 item 1: bind the port method to `deps.workspace` so the
    // real `WorkspaceAdapter.inspectWorktree`, which reads `this`, never runs
    // detached (a detached call throws and reads as `unknown`).
    const inspectWorktree = deps.workspace.inspectWorktree?.bind(deps.workspace);
    if (inspectWorktree === undefined) {
      return { outcome: 'unknown', reason: 'the workspace cannot inspect the worktree', step: 'inspect', code: 'no-inspect-port' };
    }
    let inspection: unknown;
    try {
      inspection = await inspectWorktree({
        worktreePath: attempt.worktreePath,
        baseCommit: expectedHead,
        expectedArtifactPaths: [],
        recordedHost: attempt.runner ?? null,
      });
    } catch (error) {
      return {
        outcome: 'unknown',
        reason: 'inspecting the worktree failed',
        step: 'inspect',
        code: 'threw' + errorCodeSuffix(error),
      };
    }
    const snapshot = safeInspectionSnapshot(inspection);
    if (snapshot === null) {
      return { outcome: 'unknown', reason: 'worktree inspection was malformed', step: 'inspect', code: 'inspection-malformed' };
    }
    if (snapshot.checkedOutCommit !== expectedHead) {
      await this.cleanCommitMessages(deps, attempt, expectedHead, nowIso);
      return { outcome: 'not-applicable' };
    }
    if (snapshot.uncommittedPaths.length === 0 && snapshot.untrackedPaths.length === 0) {
      return { outcome: 'not-applicable' };
    }
    return null;
  }

  /**
   * Take co-author lines, session lines and tool credits out of the commits the lane made itself since the head it
   * was dispatched at, before collection records the head and anything is gated or reviewed. Never changes the
   * outcome of the step: commits that cannot be rewritten safely are collected as they are, with a journal note. The
   * clone does not hold the commits of a lane that works in a repository of its own, so those are not touched.
   */
  private async cleanCommitMessages(
    deps: CommitEditOnlyAttemptDependencies,
    attempt: AttemptRecord,
    sinceCommit: string,
    nowIso: string,
  ): Promise<void> {
    if (deps.workspace.cleanCommitMessages === undefined || laneFolderFormOf(attempt) === 'own') {
      return;
    }
    let detail = 'commit messages left as they are: no answer';
    try {
      const result = await deps.workspace.cleanCommitMessages({
        worktreePath: attempt.worktreePath, sinceCommit, recordedHost: attempt.runner ?? null,
      });
      if (result.outcome === 'clean') {
        return;
      }
      if (result.outcome === 'cleaned') {
        detail = 'commit messages cleaned, head ' + result.headCommit.slice(0, 12);
      } else if (result.outcome === 'left') {
        detail = 'commit messages left as they are: ' + result.reason;
      }
    } catch {
      // No answer: noted like a failed git command.
    }
    try {
      // A repeated collection finds the same commits again: one note per attempt says it.
      const entries = await deps.journal.listJournalEntriesForAttempt(attempt.id);
      if (!entries.some((entry) => entry.detail === detail)) {
        await appendEditOnlyJournalEntry(
          deps.journal, attempt, attempt.baseCommit, attempt.sessionId ?? null, nowIso, 'completed', detail,
        );
      }
    } catch {
      // A message line or its note never stops a collection.
    }
  }

  /**
   * CB27: the head a fix attempt bases on. Lineage is only the prior-attempt
   * chain, every record of which must belong to the fix attempt's work order
   * and worktree. The nearest recorded head wins; when the whole chain was
   * read without a break and carries no sealed head, the attempt's own resumed
   * head or that of the oldest prior read wins before the recorded base commit.
   * `null` means no base commit either (park `no-base-head`); `'ambiguous'`
   * means a missing record, foreign record, cycle, depth cap or read failure
   * (fail closed, `no-prior-head`).
   */
  private async fixLineageHead(
    deps: CommitEditOnlyAttemptDependencies,
    attempt: AttemptRecord,
  ): Promise<string | null | 'ambiguous'> {
    let oldestResumedHead: string | null = null;
    try {
      const seen = new Set<string>([attempt.id]);
      let nextId: string | null | undefined = attempt.priorAttemptId;
      while (nextId !== null && nextId !== undefined) {
        if (seen.has(nextId) || seen.size >= 64) {
          return 'ambiguous';
        }
        seen.add(nextId);
        const record = await deps.attemptRepo.findAttemptById(nextId);
        if (
          record === null ||
          record === undefined ||
          record.workOrderId !== attempt.workOrderId ||
          record.worktreePath !== attempt.worktreePath
        ) {
          return 'ambiguous';
        }
        const head = record.artifacts?.headCommit;
        if (isNonEmptyString(head)) {
          return head;
        }
        const priorResumedHead = resumedFixHeadOf(record);
        if (priorResumedHead !== null) {
          oldestResumedHead = priorResumedHead;
        }
        nextId = record.priorAttemptId;
      }
    } catch {
      return 'ambiguous';
    }
    return (
      resumedFixHeadOf(attempt) ??
      oldestResumedHead ??
      (isNonEmptyString(attempt.baseCommit) ? attempt.baseCommit : null)
    );
  }

  async commitEditOnlyAttempt(
    request: CommitEditOnlyAttemptRequest,
  ): Promise<CommitEditOnlyAttemptResult> {
    if (!this.deps) {
      throw new Error('Not implemented: CommitEditOnlyAttemptUseCase');
    }
    const deps = this.deps;

    // Step 1: the attempt must exist.
    const attempt = await deps.attemptRepo.findAttemptById(request.attemptId);
    if (!attempt) {
      return { outcome: 'refused', reason: 'attempt-missing', findings: [] };
    }

    // CB24: every unknown outcome journals one bounded `refused` collect entry
    // (fixed step and code, never raw text) so a parked `ambiguous` run keeps
    // its cause. A failed append never changes the outcome.
    const journalUnknown = async (
      result: CommitEditOnlyAttemptResult,
    ): Promise<CommitEditOnlyAttemptResult> => {
      if (result.outcome !== 'unknown') {
        return result;
      }
      try {
        await appendEditOnlyJournalEntry(
          deps.journal,
          attempt,
          attempt.baseCommit,
          attempt.sessionId ?? null,
          request.nowIso ?? new Date().toISOString(),
          'refused',
          editOnlyUnknownDetail(result.step, result.code),
        );
      } catch {
        // diagnostics only
      }
      return result;
    };

    // Step 2: only an edit-only agy seat commits here — except for SN1: a
    // not-edit-only seat that left its worktree dirty at its dispatch head
    // has its change set committed here too, so collection can refuse the
    // edits outside the owned paths (see `normalizeDirtyWorktree`).
    const editOnly = deps.editOnlyModeOf(attempt);
    if (editOnly === 'unknown') {
      return journalUnknown({ outcome: 'unknown', reason: "the recorded host's agy mode is unknown", step: 'inspect', code: 'mode-unknown' });
    }

    // Step 3: the attempt must be ended with an authoritative receipt.
    if (
      attempt.state !== 'ended' ||
      attempt.completionReceipt?.authoritative !== true
    ) {
      return { outcome: 'refused', reason: 'not-ended', findings: [] };
    }

    // Step 4: the dispatch head — a fix attempt's resumed head or prior attempt head, else the base.
    let dispatchHead: string | null;
    if (attempt.kind === 'fix') {
      const resumedHead = resumedFixHeadOf(attempt);
      if (!attempt.priorAttemptId) {
        if (resumedHead === null) {
          return journalUnknown({ outcome: 'unknown', reason: 'the fix attempt records no prior attempt', step: 'inspect', code: 'no-prior-attempt' });
        }
        dispatchHead = resumedHead;
      } else {
        const lineageHead = await this.fixLineageHead(deps, attempt);
        if (lineageHead === 'ambiguous') {
          return journalUnknown({ outcome: 'unknown', reason: 'the prior attempt lineage could not be read', step: 'inspect', code: 'no-prior-head' });
        }
        if (lineageHead === null) {
          return journalUnknown({ outcome: 'unknown', reason: 'no earlier attempt head and no recorded base commit', step: 'inspect', code: 'no-base-head' });
        }
        dispatchHead = lineageHead;
      }
    } else {
      dispatchHead = attempt.baseCommit;
    }
    const baseCommitForEntry = attempt.baseCommit;
    // SN2: a dispatch that adopted a clean strict-descendant head records it;
    // that head, not the base or the prior head, is what the worktree is
    // expected to be checked out at, so output left dirty after the adoption
    // goes through the same scan, preserve and refuse path as any other.
    const expectedHead = isNonEmptyString(attempt.adoptedHeadCommit) ? attempt.adoptedHeadCommit : dispatchHead;
    const nowIso = request.nowIso ?? new Date().toISOString();

    // SN1: a not-edit-only seat proceeds only when its worktree is still
    // checked out at the dispatch head AND dirty; a clean worktree (or a
    // moved head) keeps this step not-applicable — the seat commits itself.
    if (editOnly === 'not-edit-only') {
      const normalized = await this.normalizeDirtyWorktree(deps, attempt, expectedHead, nowIso);
      if (normalized !== null) {
        return journalUnknown(normalized);
      }
    }

    // Step 5: the frozen brief must be unchanged, and its prefixes present.
    const brief = await this.readFrozenBrief(attempt);
    if (brief.outcome === 'unknown') {
      return journalUnknown(brief);
    }
    const digest = (deps.computeDigest ?? simpleDeterministicHexDigest)(
      brief.prose + '\n' + brief.manifestRaw,
    );
    if (digest !== attempt.briefDigest) {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'refused',
        'edit-only commit refused: brief-changed',
      );
      return { outcome: 'refused', reason: 'brief-changed', findings: [] };
    }
    // Fix round 2 item 1: the prefixes are a bounded dense array, validated by
    // `readBoundedDenseArray` — non-array, array hole, accessor element,
    // foreign own key, or length above `PREFIX_CAP` (an enormous length is
    // refused in O(1) before any traversal) all read as the
    // `no-allowed-prefixes` refusal, never a skipped traversal.
    const rawPrefixes: unknown = brief.manifest['allowedPathPrefixes'];
    const densePrefixes = readBoundedDenseArray(rawPrefixes, PREFIX_CAP);
    if (
      densePrefixes === null ||
      densePrefixes.length === 0 ||
      !densePrefixes.array.every((item) => isNonEmptyString(item))
    ) {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'refused',
        'edit-only commit refused: no-allowed-prefixes',
      );
      return { outcome: 'refused', reason: 'no-allowed-prefixes', findings: [] };
    }
    const allowedPathPrefixes = densePrefixes.array as readonly string[];
    // OWN1: the owned paths are required: a missing, empty or malformed list
    // refuses before any diff check runs (fail closed, never a pass).
    const densePaths = readBoundedDenseArray(brief.manifest['ownedPaths'], PREFIX_CAP);
    if (
      densePaths === null ||
      densePaths.length === 0 ||
      !densePaths.array.every((item) => isNonEmptyString(item))
    ) {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'refused',
        'edit-only commit refused: no-owned-paths',
      );
      return { outcome: 'refused', reason: 'no-allowed-prefixes', findings: [] };
    }
    const ownedPaths = densePaths.array as readonly string[];
    // OWN1: the expected artifacts are optional; when present they must be a
    // bounded dense array of non-empty strings.
    let expectedArtifacts: readonly string[] = [];
    if (brief.manifest['expectedArtifacts'] !== undefined) {
      const denseExpected = readBoundedDenseArray(brief.manifest['expectedArtifacts'], PREFIX_CAP);
      if (denseExpected === null || !denseExpected.array.every((item) => isNonEmptyString(item))) {
        await appendEditOnlyJournalEntry(
          deps.journal,
          attempt,
          baseCommitForEntry,
          attempt.sessionId ?? null,
          nowIso,
          'refused',
          'edit-only commit refused: invalid-expected-artifacts',
        );
        return { outcome: 'refused', reason: 'no-allowed-prefixes', findings: [] };
      }
      expectedArtifacts = denseExpected.array as readonly string[];
    }

    // Step 6: the lane diff check on the recorded host, with the same prefixes.
    const diffCheck = deps.laneDiffCheckFor(attempt);
    if (diffCheck === null) {
      return journalUnknown({ outcome: 'unknown', reason: 'the recorded host cannot run the lane diff check', step: 'diff', code: 'no-diff-check' });
    }
    let diffVerdict: LaneDiffCheckResult | null = null;
    try {
      diffVerdict = await diffCheck.checkLaneDiff({
        worktreePath: attempt.worktreePath,
        laneFolder: laneFolderFormOf(attempt),
        baseCommit: attempt.baseCommit,
        allowedPathPrefixes,
        ownedPaths,
        expectedArtifacts,
        policyProtectedPaths: deps.policyProtectedPaths,
      });
    } catch {
      // Fail closed below: a rejected or throwing check could not run.
    }
    const diffOutcome = readLaneDiffOutcome(diffVerdict);
    if (diffOutcome === 'error') {
      // Fixed text: an adapter reason never reaches the result.
      return journalUnknown({ outcome: 'unknown', reason: 'the lane diff check could not run', step: 'diff', code: 'diff-error' });
    }
    if (diffOutcome === 'findings') {
      // CB8: the detail carries the finding rules and paths only (never a
      // matched value, never line content), bounded to five findings and
      // 300 characters; a hostile findings value falls back to the fixed
      // malformed-findings detail instead of throwing or passing silently.
      const findings = (diffVerdict as Extract<LaneDiffCheckResult, { outcome: 'findings' }>).findings;
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'refused',
        diffFindingsDetail(findings),
      );
      return {
        outcome: 'refused',
        reason: 'diff-findings',
        findings,
      };
    }

    // Step 7: the workspace commit. The commit re-checks the staged paths
    // against the same frozen prefixes (AG-1 fix 1), so a file written after
    // the diff check and outside them is refused by the commit itself.
    const implementerModel = attempt.runner?.model;
    if (!isNonEmptyString(implementerModel)) {
      return journalUnknown({ outcome: 'unknown', reason: 'the attempt records no runner model', step: 'commit', code: 'no-runner-model' });
    }
    if (deps.workspace.commitLaneOutput === undefined) {
      return journalUnknown({ outcome: 'unknown', reason: 'the workspace cannot commit lane output', step: 'commit', code: 'no-commit-port' });
    }
    const commitResult = await deps.workspace.commitLaneOutput({
      worktreePath: attempt.worktreePath,
      expectedHead,
      attemptId: attempt.id,
      implementerModel,
      allowedPathPrefixes,
      // SN1: the staged content is scanned again with the same check, after
      // staging and before the commit is written.
      verifyStagedContent: async () => {
        try {
          return readLaneDiffOutcome(
            await diffCheck.checkLaneDiff({
              worktreePath: attempt.worktreePath,
              laneFolder: laneFolderFormOf(attempt),
              baseCommit: attempt.baseCommit,
              allowedPathPrefixes,
              ownedPaths,
              expectedArtifacts,
              policyProtectedPaths: deps.policyProtectedPaths,
            }),
          );
        } catch {
          return 'error';
        }
      },
      recordedHost: attempt.runner ?? null,
    });

    // Step 8: map the commit result; every outcome journals under `collect`.
    if (commitResult.outcome === 'committed') {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'completed',
        'edit-only commit ' + commitResult.headCommit.slice(0, 12),
      );
      return {
        outcome: 'committed',
        headCommit: commitResult.headCommit,
        alreadyCommitted: false,
      };
    }
    if (commitResult.outcome === 'already-committed') {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'completed',
        'edit-only commit already present ' + commitResult.headCommit.slice(0, 12),
      );
      return {
        outcome: 'committed',
        headCommit: commitResult.headCommit,
        alreadyCommitted: true,
      };
    }
    if (commitResult.outcome === 'nothing-to-commit') {
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'completed',
        'edit-only commit: nothing to commit',
      );
      return { outcome: 'nothing-to-commit' };
    }
    if (commitResult.outcome === 'refused') {
      const reason = commitResult.reason;
      if (reason === 'invalid-request') {
        return journalUnknown({ outcome: 'unknown', reason: 'the workspace refused the commit request', step: 'commit', code: 'invalid-request' });
      }
      await appendEditOnlyJournalEntry(
        deps.journal,
        attempt,
        baseCommitForEntry,
        attempt.sessionId ?? null,
        nowIso,
        'refused',
        'edit-only commit refused: ' + reason,
      );
      return { outcome: 'refused', reason, findings: [] };
    }
    return journalUnknown({ outcome: 'unknown', reason: 'the edit-only commit could not complete', step: 'commit', code: 'commit-error' });
  }

  /**
   * Read the frozen brief prose and manifest through the artifact port. Either
   * method missing, a throw or a null is `unknown`; the parsed manifest is
   * returned with the raw text. Nothing else is established by this read.
   */
  private async readFrozenBrief(
    attempt: AttemptRecord,
  ): Promise<
    | { readonly outcome: 'unknown'; readonly reason: string; readonly step: 'inspect'; readonly code: string }
    | {
        readonly outcome: 'ok';
        readonly prose: string;
        readonly manifestRaw: string;
        readonly manifest: Record<string, unknown>;
      }
  > {
    if (!isNonEmptyString(attempt.briefPackagePath)) {
      return { outcome: 'unknown', reason: 'the attempt records no frozen brief package path', step: 'inspect', code: 'no-brief-path' };
    }
    const artifactPort = this.deps!.artifactPort;
    if (artifactPort.readBriefFile === undefined || artifactPort.readBriefManifest === undefined) {
      return { outcome: 'unknown', reason: 'no artifact port can read the frozen brief', step: 'inspect', code: 'no-brief-port' };
    }
    let prose: string | null;
    let manifestRaw: string | null;
    try {
      prose = await artifactPort.readBriefFile(
        attempt.worktreePath,
        attempt.briefPackagePath,
        attempt.runner ?? null,
      );
      manifestRaw = await artifactPort.readBriefManifest(
        attempt.worktreePath,
        attempt.briefPackagePath.replace(/\.md$/, '-manifest.json'),
        attempt.runner ?? null,
      );
    } catch (error) {
      return {
        outcome: 'unknown',
        reason: 'reading the frozen brief failed',
        step: 'inspect',
        code: 'brief-read-threw' + errorCodeSuffix(error),
      };
    }
    if (prose === null || manifestRaw === null) {
      return { outcome: 'unknown', reason: 'the frozen brief is missing', step: 'inspect', code: 'brief-missing' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestRaw);
    } catch {
      return { outcome: 'unknown', reason: 'the frozen brief manifest is not JSON', step: 'inspect', code: 'brief-not-json' };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { outcome: 'unknown', reason: 'the frozen brief manifest is not a JSON object', step: 'inspect', code: 'brief-not-object' };
    }
    return {
      outcome: 'ok',
      prose,
      manifestRaw,
      manifest: parsed as Record<string, unknown>,
    };
  }
}
