// @generated use-case scaffold — refined for lane DT9a.
/**
 * RunMergePassUseCase implements RunMergePassPort: the shadow half of the
 * daemon merge pass (plan §3.3, lane DT9a). It reads the merge queue for one
 * repository, gathers every live entry's facts through the read-only ports,
 * runs the pure decider once per entry, and journals one keyed intent and one
 * keyed `dry-run` result per acted entry under the `merge/` key family. It
 * never writes to the forge or the queue itself; with `liveActions` bound and
 * a live policy it performs one live action through `executeQueueLiveAction`.
 * Without that dependency, without a queue writer, or under a shadow policy a
 * live policy decision stays `live-deferred`.
 * A shadow pass does not forge-read a live entry whose current head already
 * has a journaled `would-already-merged` dry-run, nor one whose head has a
 * journaled `would-supersede` dry-run once that pull request has a
 * `would-already-merged` dry-run under any head. Every failure of that
 * lookup leaves the entry live.
 */

import type {
  MergePassEntryDecision,
  MergePassEntryReport,
  RunMergePassPort,
  RunMergePassRequest,
  RunMergePassResult,
} from '../ports/in/RunMergePassPort.in-port.js';
import type { MergeQueueRepositoryPort } from '../ports/out/MergeQueueRepositoryPort.out-port.js';
import type {
  ForgeMergeReadPort,
  MergeContextSnapshot,
  ReadForgeMergeResult,
} from '../ports/out/ForgeMergeReadPort.out-port.js';
import type { MergeNotificationPort } from '../ports/out/MergeNotificationPort.out-port.js';
import type { MergeVerificationPort } from '../ports/out/MergeVerificationPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import type { KillallTrainPausePort } from '../ports/out/KillallTrainPausePort.out-port.js';
import type {
  MergeContextFact,
  MergeStepDecision,
  MergeStepFacts,
} from '../../domain/merge-queue-decider.js';
import { decideMergeStep, isMergedHeadRetroMergeEligible, premergeLoginsMatch } from '../../domain/merge-queue-decider.js';
import { computeCallBudget } from '../../domain/daemon-tick.js';
import { isMergeHex40 } from '../../domain/merge-queue-records.js';
import { isZonedIsoDateTime } from '../../domain/conductor-halt.js';
import { parseBaseBranch } from '../../domain/base-branch.js';
import type { IsProxy } from '@fleet/shared';
import { isKillallHalted, isKillallTrainPaused, isRequiredPassHalted } from './chain-pass-halt.js';
import { readJournaledWouldAlreadyMerged, withoutJournaledAlreadyMerged } from './shadow-merge-skip.js';
import { scopeJournalForPass } from './merge-pass/journal-snapshot.js';
import {
  findMergeQueueHead,
  orderMergeQueue,
  type MergeQueueEntryRecord,
} from '../../domain/merge-queue-records.js';
import type { MergeVetoPort } from '../ports/out/MergeVetoPort.out-port.js';
import type {
  MergeVetoStatePort,
  MergeVetoStateResult,
} from '../ports/out/MergeVetoStatePort.out-port.js';
import type { MergeVetoStateFields } from '../ports/out/MergeVetoPort.out-port.js';
import type { MergeQueueVetoRecord } from '../../domain/merge-queue-records.js';
import { decideAfterForgeAction } from '../../domain/merge-queue-decider.js';
import { buildVetoEntry, buildExternallyMergedEntry } from '../../domain/merge-pass-transitions.js';
import {
  buildDroppedEntry,
  buildMergeReturnedEntry,
  buildParkedEntry,
  buildReadyEntry,
  buildSupersession,
  decideMergingSettle,
  isMergeParkReason,
  dropNotificationEvent,
  mergeNotificationKey,
  parkNotificationEvent,
  sameMergeEntryContent,
  type MergeNotificationEvent,
  type MergeTransitionDecision,
} from '../../domain/merge-pass-transitions.js';
import {
  buildMergeKey,
  head12Of,
  LANE_RUN_MAX_RETRY,
  type MergeKeyAction,
} from '../../domain/lane-run-keys.js';
import {
  LANE_RUN_JOURNAL_ENTRY_VERSION,
  isNonFinalLaneRunOutcome,
  laneRunJournalState,
  type LaneRunJournalEntryRecord,
} from '../../domain/lane-run-journal.js';
import { LANE_RUN_ID_PATTERN } from '../../domain/lane-run-records.js';
import type { ForgeRulesetReadPort } from '../ports/out/ForgeRulesetReadPort.out-port.js';
import { readAdoptionVerdict, type AdoptionsGuard } from './EnqueueMergeUseCase.use-case.js';
import { gatherAdoptedPremergeCarry, type AdoptedCarryDependencies } from './merge-pass/premerge-carry-facts.js';
import { gatherConductedPremergeCarry, type ConductedCarryDependencies } from './merge-pass/conducted-carry-facts.js';
import { hasOrdinaryOrigin } from './merge-pass/queue-lineage.js';
import { executeQueueLiveAction, type QueueLiveActionDependencies } from './merge-pass/queue-live-actions.js';
import { markEntryMerging, readLastMergeIntentAt, releaseEntryMerging } from './merge-pass/merging-state.js';

export interface RunMergePassDependencies {
  readonly queue: Pick<MergeQueueRepositoryPort, 'listMergeEntries'>;
  /**
   * Compare-and-set writes of entry records (DT9c). Absent, the pass stays the
   * DT9a observer: it records nothing on the queue.
   */
  readonly queueWriter?: Pick<MergeQueueRepositoryPort, 'applyMergeTransition'>;
  /** One notification per (event, id), told after the record is written. Absent, nothing is told. */
  readonly notifier?: MergeNotificationPort;
  readonly forgeRead: ForgeMergeReadPort;
  readonly verification: MergeVerificationPort;
  readonly journal: Pick<LaneRunJournalPort, 'append' | 'listForKey' | 'listForKeyPrefix'> &
    Partial<Pick<LaneRunJournalPort, 'listForRun' | 'listAll'>>;
  readonly halt: Pick<ConductorHaltPort, 'read'>;
  /** KA3-1: the killall halt marker; absent reads as not halted. */
  readonly killallHalt?: Pick<KillallHaltMarkerPort, 'read'> | null;
  /** KA3-1: the killall train pause; absent reads as not paused. */
  readonly killallTrainPause?: Pick<KillallTrainPausePort, 'read'> | null;
  /** The trusted Proxy detector (`types.isProxy`, bound in
   * infrastructure); a Proxy port is refused before its traps run. */
  readonly isProxy: IsProxy;
  readonly newUlid: () => string;   // a fresh ULID per journal entry
  readonly nowIso: () => string;    // the pass clock, read fresh
  /**
   * The advisory Jev veto (OG-16a), shadow mode only: the state read and the
   * answer port. Either absent, or a live or off policy, and the veto row
   * stays today's no-action.
   */
  readonly vetoAdvice?: Pick<MergeVetoPort, 'adviseMergeVeto'>;
  readonly vetoState?: Pick<MergeVetoStatePort, 'readMergeVetoState'>;
  /**
   * F223B6: the adopted-entry carry facts. Any of these absent, or the policy
   * `landAdoption` off, and the carry fact stays `unknown` exactly as before.
   */
  readonly adoptedCarry?: Omit<AdoptedCarryDependencies, 'isProxy' | 'nowIso'>;
  /**
   * CUTLIVE-12: the conducted carry evidence. The pass supplies its own
   * journal, Proxy detector and clock. Absent, a conducted entry stays `unknown`.
   */
  readonly conductedCarry?: Omit<ConductedCarryDependencies, 'journal' | 'isProxy' | 'nowIso'>;
  /**
   * F223B7: whether a base branch requires up-to-date branches, read once per
   * base per pass and only for an adopted entry. Absent, the fact is left out
   * and an adopted entry's update row behaves as before.
   */
  readonly forgeRulesetRead?: Pick<ForgeRulesetReadPort, 'readBranchUpToDateRequired'>;
  /**
   * Live action dependencies. Absent, or under a shadow policy, a live action
   * stays deferred; `adoptions` is required so that a binding cannot forget it.
   */
  readonly liveActions?: Omit<
    QueueLiveActionDependencies,
    'nowIso' | 'halt' | 'killallHalt' | 'killallTrainPause' | 'markMerging' | 'releaseMerging'
  > & { readonly adoptions: AdoptionsGuard };
}

/** Inputs are size-bounded: a larger queue or id is refused or truncated, never read whole. */
const MAX_QUEUE_RECORDS = 5000;
const MAX_ENTRIES_PER_PASS = 100;
const MAX_PROJECT_ID_LENGTH = 256;
/**
 * One merge key is an intent plus at most one final result. A longer
 * `listForKey` answer is refused unread so a hostile length cannot be walked.
 */
const MAX_SHADOW_KEY_LISTING = 64;
const MAX_SHADOW_FIELD_LENGTH = 256;
const HEAD_OID_PATTERN = /^[0-9a-f]{40}$/;
const REASON_TOKEN_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Closed before `actOnShadowAlreadyMerged`, which settles both keys itself. */
const ALREADY_MERGED_CLOSE_EXEMPTIONS: ReadonlySet<string> = new Set<string>([
  'would-already-merged',
  'merge-pr',
]);

const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const REPO_DIGEST_PATTERN = /^[0-9a-f]{12}$/;
const NORMAL_CALL_TIMEOUT_MS = 30_000;
const UPDATE_WINDOW_MS = 60 * 60 * 1000;

/** A plain object answer of the veto state port, nothing more. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Fields copied off one journal row before any later branch reads them. */
interface ShadowKeyEntryView {
  readonly kind: string;
  readonly outcome: string | null;
  readonly reasonCode: string | null;
  readonly detail: string | null;
  readonly linkedId: string | null;
  readonly runId: string | null;
  readonly mintedId: string | null;
}

type ShadowKeyListing =
  | { readonly ok: true; readonly entries: readonly ShadowKeyEntryView[] }
  | { readonly ok: false };

/**
 * One key's `listForKey` answer. Refuses null, a non-array (including an
 * array-like or a primitive), a hole, an accessor, a non-plain element, a
 * prototype-polluting key, a symbol key, or a length above
 * `MAX_SHADOW_KEY_LISTING`. Own data descriptors only, so a getter is never
 * invoked. A Proxy whose traps lie consistently is an accepted residual.
 * Cost: O(k) for this one key, a fixed set of fields per entry, no nested walk.
 */
function readShadowKeyListing(list: unknown): ShadowKeyListing {
  try {
    if (!Array.isArray(list)) {
      return { ok: false };
    }
    if (Object.getOwnPropertySymbols(list).length > 0 || hasPollutingOwnKey(list)) {
      return { ok: false };
    }
    const lengthDesc = Object.getOwnPropertyDescriptor(list, 'length');
    if (lengthDesc === undefined || !isDataDescriptor(lengthDesc)) {
      return { ok: false };
    }
    const length = lengthDesc.value;
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > MAX_SHADOW_KEY_LISTING
    ) {
      return { ok: false };
    }
    const entries: ShadowKeyEntryView[] = [];
    for (let index = 0; index < length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(list, index)) {
        return { ok: false };
      }
      const elementDesc = Object.getOwnPropertyDescriptor(list, index);
      if (elementDesc === undefined || !isDataDescriptor(elementDesc)) {
        return { ok: false };
      }
      const read = readShadowKeyEntry(elementDesc.value);
      if (!read.ok) {
        return { ok: false };
      }
      entries.push(read.entry);
    }
    return { ok: true, entries };
  } catch {
    return { ok: false };
  }
}

/** Exact retro `would-merge`: dry-run, detail `retro`, linked to this 40-hex head. */
function isRetroMergeResult(candidate: ShadowKeyEntryView, headOid: string): boolean {
  return (
    candidate.kind === 'result' &&
    candidate.outcome === 'dry-run' &&
    candidate.reasonCode === 'would-merge' &&
    candidate.detail === 'retro' &&
    typeof headOid === 'string' &&
    HEAD_OID_PATTERN.test(headOid) &&
    candidate.linkedId === headOid
  );
}

function isDataDescriptor(descriptor: PropertyDescriptor): boolean {
  return (
    typeof descriptor.get !== 'function' &&
    typeof descriptor.set !== 'function' &&
    Object.prototype.hasOwnProperty.call(descriptor, 'value')
  );
}

function hasPollutingOwnKey(value: object): boolean {
  return (
    Object.prototype.hasOwnProperty.call(value, '__proto__') ||
    Object.prototype.hasOwnProperty.call(value, 'constructor') ||
    Object.prototype.hasOwnProperty.call(value, 'prototype')
  );
}

function readShadowKeyEntry(
  value: unknown,
): { readonly ok: true; readonly entry: ShadowKeyEntryView } | { readonly ok: false } {
  if (!isPlainObject(value)) {
    return { ok: false };
  }
  if (Object.getOwnPropertySymbols(value).length > 0 || hasPollutingOwnKey(value)) {
    return { ok: false };
  }
  const kind = readOwnString(value, 'kind', true);
  const outcome = readOwnString(value, 'outcome', false);
  const reasonCode = readOwnString(value, 'reasonCode', false);
  const detail = readOwnString(value, 'detail', false);
  const linkedId = readOwnString(value, 'linkedId', false);
  const runId = readOwnString(value, 'runId', false);
  const mintedId = readOwnString(value, 'mintedId', false);
  if (
    !kind.ok ||
    kind.value === null ||
    !outcome.ok ||
    !reasonCode.ok ||
    !detail.ok ||
    !linkedId.ok ||
    !runId.ok ||
    !mintedId.ok
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    entry: {
      kind: kind.value,
      outcome: outcome.value,
      reasonCode: reasonCode.value,
      detail: detail.value,
      linkedId: linkedId.value,
      runId: runId.value,
      mintedId: mintedId.value,
    },
  };
}

function readOwnString(
  value: object,
  name: string,
  required: boolean,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, name);
  } catch {
    return { ok: false };
  }
  if (descriptor === undefined) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (!isDataDescriptor(descriptor)) {
    return { ok: false };
  }
  const field: unknown = descriptor.value;
  if (field === null) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (typeof field !== 'string' || field.length === 0 || field.length > MAX_SHADOW_FIELD_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: field };
}

/**
 * A valid answered veto advice: a known choice, a finite confidence in
 * [0, 1] and a receipt id that is a non-empty string or absent. Anything
 * else — a getter that throws, a bad choice, an out-of-range confidence —
 * is read as `unknown` and never as an answer.
 */
function isValidVetoAdvice(advice: unknown): advice is {
  readonly status: 'answered';
  readonly choice: 'merge-safe' | 'hold-for-human';
  readonly confidence: number;
  readonly decisionReceiptId?: string | null;
} {
  try {
    if (!isPlainObject(advice) || advice.status !== 'answered') {
      return false;
    }
    if (advice.choice !== 'merge-safe' && advice.choice !== 'hold-for-human') {
      return false;
    }
    const confidence: unknown = advice.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return false;
    }
    const receipt: unknown = advice.decisionReceiptId;
    return receipt === undefined || receipt === null || (typeof receipt === 'string' && receipt.length > 0);
  } catch {
    return false;
  }
}


const CONTEXT_SUCCESS_TOKENS = new Set(['SUCCESS']);
const CONTEXT_PENDING_TOKENS = new Set([
  'PENDING', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'REQUESTED', 'EXPECTED',
]);
const CONTEXT_FAILED_TOKENS = new Set([
  'FAILURE', 'ERROR', 'CANCELLED', 'SKIPPED', 'NEUTRAL', 'TIMED_OUT',
  'ACTION_REQUIRED', 'STALE',
]);

type MergeStateStatus = 'CLEAN' | 'BEHIND' | 'BLOCKED' | 'DIRTY' | 'UNKNOWN';

const MERGE_STATE_BY_TOKEN: Record<string, MergeStateStatus> = {
  clean: 'CLEAN',
  behind: 'BEHIND',
  blocked: 'BLOCKED',
  dirty: 'DIRTY',
  unknown: 'UNKNOWN',
};

/**
 * Live mode keeps main's mapping: forge `dirty` reads as UNKNOWN and the
 * decider waits. The DIRTY mapping applies only under shadow.
 */
function shadowMergeStateStatus(
  mapped: MergeStateStatus,
  shadow: boolean,
): MergeStateStatus {
  if (!shadow && mapped === 'DIRTY') return 'UNKNOWN';
  return mapped;
}

/**
 * The entry-scoped context the shadow supersede path needs to re-decide and
 * report: the selected entry, the predecessor record it journals against, and
 * the pass context needed to re-gather facts for the in-memory successor.
 */
interface ShadowSupersedeContext {
  /** The originally selected queue entry, used for reporting. */
  readonly entry: MergeQueueEntryRecord;
  /** The predecessor record the supersession journals against. */
  readonly predecessor: MergeQueueEntryRecord;
  /** The predecessor's already-gathered facts (its `isQueueHead` is preserved). */
  readonly facts: MergeStepFacts;
  /** The current queue head, passed through to fact gathering. */
  readonly head: MergeQueueEntryRecord | null;
  /** The pass's halt state, re-checked during fact gathering. */
  readonly halted: boolean;
  /** The pass's full record set, passed through to fact gathering. */
  readonly repoRecords: readonly MergeQueueEntryRecord[];
}

/**
 * At most MAX_ENTRIES_PER_PASS entries per pass: the queue head always, the
 * rest in queue order rotated by the pass minute, so a long run of parked
 * entries at the front cannot starve the entries behind it.
 */
function selectEntriesForPass(
  ordered: readonly MergeQueueEntryRecord[],
  head: MergeQueueEntryRecord | null,
  nowMs: number,
): readonly MergeQueueEntryRecord[] {
  if (ordered.length <= MAX_ENTRIES_PER_PASS) {
    return ordered;
  }
  const rest = ordered.filter((entry) => head === null || entry.entryId !== head.entryId);
  const window = MAX_ENTRIES_PER_PASS - (head === null ? 0 : 1);
  const step = Number.isFinite(nowMs) ? Math.floor(nowMs / 60_000) : 0;
  const offset = (step * window) % rest.length;
  const rotated = [...rest.slice(offset), ...rest.slice(0, offset)].slice(0, window);
  const chosen = new Set(rotated.map((entry) => entry.entryId));
  if (head !== null) {
    chosen.add(head.entryId);
  }
  return ordered.filter((entry) => chosen.has(entry.entryId));
}

/** The budget guard of D-DT9: a call is never started with under 2 s left. */
function callAllowed(nowIso: string, deadlineIso: string): boolean {
  return computeCallBudget({ nowIso, deadlineIso, normalTimeoutMs: NORMAL_CALL_TIMEOUT_MS }).allowed;
}

/** The intents of one `update-branch` key within the last hour; none when every result of the key is `dry-run`. */
function countUpdateIntents(entries: readonly LaneRunJournalEntryRecord[], nowMs: number): number {
  const results = entries.filter((candidate) => candidate.kind === 'result');
  if (results.length > 0 && results.every((candidate) => candidate.outcome === 'dry-run')) return 0; // shadow trial
  let count = 0;
  for (const candidate of entries) {
    const ageMs = nowMs - Date.parse(candidate.recordedAtIso);
    if (candidate.kind === 'intent' && ageMs >= 0 && ageMs < UPDATE_WINDOW_MS) count += 1; // last hour only
  }
  return count;
}

/**
 * The intent time of an update that may not have shown its effect yet: no result, a result that leaves the outcome
 * open, or `completed` while the forge still shows the old head. Null when the last result says it did not happen.
 */
function pendingSinceOwnHead(entries: readonly LaneRunJournalEntryRecord[] | null): string | null {
  if (entries === null) return null;
  let lastIntent: LaneRunJournalEntryRecord | null = null;
  let lastResult: LaneRunJournalEntryRecord | null = null;
  for (const candidate of entries) {
    if (candidate.kind === 'result') lastResult = candidate;
    else if (candidate.kind === 'intent') lastIntent = candidate;
  }
  if (lastIntent === null) return null;
  if (lastResult === null) return lastIntent.recordedAtIso;
  if (isNonFinalLaneRunOutcome(lastResult.outcome) || lastResult.outcome === 'completed') return lastIntent.recordedAtIso;
  return null;
}

/** The queue adapter signals a passed deadline with a dedicated error. */
function isQueueDeadlineError(error: unknown): boolean {
  return error instanceof Error && error.name === 'MergeQueueDeadlineError';
}

/** Raw check-rollup token → the decider's context state; anything else fails closed. */
function contextStateOf(snapshot: MergeContextSnapshot): MergeContextFact {
  const createdAtIso = snapshot.createdAtIso;
  if (snapshot.state === 'missing') {
    return { state: 'missing', creatorLogin: snapshot.creatorLogin, createdAtIso };
  }
  if (CONTEXT_SUCCESS_TOKENS.has(snapshot.state)) {
    return { state: 'success', creatorLogin: snapshot.creatorLogin, createdAtIso };
  }
  if (CONTEXT_PENDING_TOKENS.has(snapshot.state)) {
    return { state: 'pending', creatorLogin: snapshot.creatorLogin, createdAtIso };
  }
  if (CONTEXT_FAILED_TOKENS.has(snapshot.state)) {
    return { state: 'failure', creatorLogin: snapshot.creatorLogin, createdAtIso };
  }
  return { state: 'failure', creatorLogin: snapshot.creatorLogin, createdAtIso };
}

/** The observed-base fact: the key exists only when the forge read carried a base (OG-7). */
function observedBaseFact(read: ReadForgeMergeResult): { readonly observedBaseBranch?: unknown } {
  if (read.outcome !== 'ok' || read.baseRef === undefined) {
    return {};
  }
  return { observedBaseBranch: read.baseRef };
}

/** The only decisions a stopped run's entry may still take: leave the queue, or note it already merged. */
function leavesQueueOnly(decision: MergeStepDecision): boolean {
  return decision.kind === 'drop' || (decision.kind === 'wait' && decision.reason === 'already-merged');
}

export class RunMergePassUseCase implements RunMergePassPort {
  /** F223B6: the adopted carry's refusal code per entry this pass; journal detail only. */
  private readonly adoptedCarryReasons = new Map<string, string>();
  /** F223B6: the entries this pass found adopted; only these may take the would-park hook. */
  private readonly adoptedEntryIds = new Set<string>();
  /** Entries whose stored adoption could not be read in this pass. */
  private readonly unreadAdoptionIds = new Set<string>();
  /** The whole queue list read in this pass, under every name of the repository. */
  private queueRecords: readonly MergeQueueEntryRecord[] = [];
  /** Whether this pass may take a merging mark; one merge at a time per base. */
  private mergeOpen = true;
  /** F223B7: the ruleset answer per base branch this pass. */
  private readonly rulesetByBase = new Map<string, boolean | 'unknown'>();

  constructor(private readonly deps: RunMergePassDependencies) {}

  async runMergePass(request: RunMergePassRequest): Promise<RunMergePassResult> {
    // The pass never throws on runtime input: any escape is a typed refusal.
    this.adoptedCarryReasons.clear();
    this.adoptedEntryIds.clear();
    this.unreadAdoptionIds.clear();
    this.queueRecords = [];
    this.mergeOpen = true;
    this.rulesetByBase.clear();
    try {
      const scoped = scopeJournalForPass(this.deps.journal, this.deps.isProxy);
      if (scoped === this.deps.journal) {
        return await this.runPass(request);
      }
      return await new RunMergePassUseCase({ ...this.deps, journal: scoped }).runPass(request);
    } catch {
      return { outcome: 'refused', reasonCode: 'pass-failed', entries: [] };
    }
  }

  private async runPass(request: RunMergePassRequest): Promise<RunMergePassResult> {
    if (!this.isValidRequest(request)) {
      return { outcome: 'refused', reasonCode: 'invalid-request', entries: [] };
    }

    const entries: MergePassEntryReport[] = [];

    // Budget guard before the first outbound call (D-DT9).
    if (!callAllowed(this.deps.nowIso(), request.deadlineIso)) {
      return { outcome: 'budget-exhausted', reasonCode: null, entries };
    }

    // Read the queue once; a passed deadline is a budget outcome, any other
    // failure a refusal.
    let records: readonly MergeQueueEntryRecord[];
    try {
      records = await this.deps.queue.listMergeEntries({
        repository: request.repository,
        deadlineIso: request.deadlineIso,
      });
    } catch (error) {
      if (isQueueDeadlineError(error)) {
        return { outcome: 'budget-exhausted', reasonCode: null, entries };
      }
      return { outcome: 'refused', reasonCode: 'queue-unreadable', entries };
    }

    // A non-list or an oversized answer is refused, never read whole.
    if (!Array.isArray(records) || records.length > MAX_QUEUE_RECORDS) {
      return { outcome: 'refused', reasonCode: 'queue-unreadable', entries };
    }
    this.queueRecords = records;

    // Every record of this repository, any state: the journal-derived update
    // count reads them all, the live order filters to live entries.
    const repoRecords = records.filter(
      (record) => typeof record === 'object' && record !== null && record.repoDigest === request.repoDigest,
    );
    // Entries are ordered and the head chosen within the request's base
    // partition; an omitted base keeps the main-only read (v1 behaviour).
    const ordered = orderMergeQueue(repoRecords, request.repoDigest, request.baseBranch);
    // Shadow only: one prefix read of journaled shadow dry-runs, then drop a
    // head that already has `would-already-merged`, or that has
    // `would-supersede` after the pull request was merged under another head.
    // `repoRecords` stays whole so `updatesInLastHour` still sees every record.
    // `head` is the head of the filtered queue, shared with the shadow decide.
    const indexed = await readJournaledWouldAlreadyMerged({
      journal: this.deps.journal,
      repoDigest: request.repoDigest,
      shadow: request.policy.shadow === true,
      nowIso: this.deps.nowIso(),
      deadlineIso: request.deadlineIso,
      isProxy: this.deps.isProxy,
    });
    if (indexed.outcome === 'budget-exhausted') {
      return { outcome: 'budget-exhausted', reasonCode: null, entries };
    }
    const candidates =
      request.policy.shadow === true
        ? withoutJournaledAlreadyMerged(request.repoDigest, ordered, indexed)
        : ordered;
    const head = findMergeQueueHead(candidates, request.repoDigest, request.baseBranch);
    const live = selectEntriesForPass(candidates, head, Date.parse(this.deps.nowIso()));

    // D-DT9: the budget is checked before every entry's outbound reads,
    // including the halt re-read below.
    if (!callAllowed(this.deps.nowIso(), request.deadlineIso)) {
      return { outcome: 'budget-exhausted', reasonCode: null, entries };
    }

    // The whole list, not `ordered`: a merging entry stored under another
    // spelling of the repository still holds this base's one merge slot. Only
    // an entry of the same base holds it: one merge at a time per base, so a
    // merging entry of another base never holds this one back. A row that
    // cannot be read, its base included, is left out here; `hasOrdinaryOrigin`
    // then defers every live action of the pass.
    this.mergeOpen = !orderMergeQueue(this.queueRecords, undefined, request.baseBranch).some(
      (record) => record.state === 'merging',
    );
    await this.catchUpNotifications(request);
    for (const entry of live) {
      if (!callAllowed(this.deps.nowIso(), request.deadlineIso)) {
        return { outcome: 'budget-exhausted', reasonCode: null, entries };
      }
      // LCY4: the halt arms — the conductor halt and the killall halt marker,
      // re-read before every entry — keep the existing halt path, whose
      // decider answers `reasonCode: 'halted'`; an unreadable read is a halt
      // (fail closed). Separately, the killall train pause refuses the entry
      // without any forge read, queue write, notification or journal append.
      const halted =
        (await isRequiredPassHalted(this.deps.halt, this.deps.isProxy)) ||
        (await isKillallHalted(this.deps.killallHalt, this.deps.isProxy));
      if (!halted && (await isKillallTrainPaused(this.deps.killallTrainPause, this.deps.isProxy))) {
        entries.push(this.report(entry, 'no-action', 'killall-train-paused', null));
        continue;
      }
      try {
        entries.push(await this.dispatchEntry(request, entry, head, halted, repoRecords));
      } catch (error) {
        if (error instanceof MergePassBudgetExhausted) {
          return { outcome: 'budget-exhausted', reasonCode: null, entries };
        }
        entries.push({
          entryId: entry.entryId,
          head12: head12Of(entry.headOid) ?? '',
          decision: 'no-action',
          reasonCode: 'entry-failed',
          journalKey: null,
        });
      }
    }

    return { outcome: 'completed', reasonCode: null, entries };
  }

  private isValidRequest(request: RunMergePassRequest): boolean {
    // A null request or a missing repository is refused, never thrown on.
    if (typeof request !== 'object' || request === null) {
      return false;
    }
    const repository: unknown = (request as { repository?: unknown }).repository;
    if (typeof repository !== 'object' || repository === null) {
      return false;
    }
    const { owner, repo } = repository as { owner?: unknown; repo?: unknown };
    const validSegment = (value: unknown) =>
      typeof value === 'string' && REPOSITORY_SEGMENT_PATTERN.test(value) && value !== '.' && value !== '..';
    return (
      validSegment(owner) &&
      validSegment(repo) &&
      REPO_DIGEST_PATTERN.test(request.repoDigest) &&
      typeof request.projectId === 'string' &&
      request.projectId.length > 0 &&
      request.projectId.length <= MAX_PROJECT_ID_LENGTH &&
      typeof request.policy?.policyRevision === 'string' &&
      request.policy.policyRevision.length > 0 &&
      isZonedIsoDateTime(request.deadlineIso) &&
      (request.baseBranch === undefined || parseBaseBranch(request.baseBranch) !== undefined)
    );
  }

  private async dispatchEntry(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    head: MergeQueueEntryRecord | null,
    halted: boolean,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<MergePassEntryReport> {
    if (entry.state === 'merging' && !halted && this.deps.queueWriter !== undefined) {
      return this.settleMergingEntry(request, entry, head, halted, repoRecords);
    }
    return this.actOnEntry(request, entry, head, halted, repoRecords);
  }

  private async settleMergingEntry(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    head: MergeQueueEntryRecord | null,
    halted: boolean,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<MergePassEntryReport> {
    const facts = await this.gatherFacts(request, entry, head, halted, repoRecords);
    const lastIntentAtIso = await readLastMergeIntentAt(this.deps.journal, entry);
    const pr =
      facts.pr.status === 'open' || facts.pr.status === 'closed' || facts.pr.status === 'merged'
        ? { status: facts.pr.status, headOid: facts.pr.headOid }
        : { status: 'unknown' as const };
    const decision = decideMergingSettle({
      entry,
      pr,
      lastIntentAtIso,
      nowIso: this.deps.nowIso(),
    });
    if (decision === 'record-merge') {
      // A merged pull request without the observable merge-commit oid and time
      // cannot be recorded: leave the entry merging and report the outcome unknown.
      if (!isMergeHex40(facts.mergeCommitOid) || !isZonedIsoDateTime(facts.mergedAtIso)) {
        return this.report(entry, 'no-action', 'unknown', null);
      }
      return this.recordExternalMerge(request, entry, facts);
    }
    if (decision === 'return-to-ready') {
      const built = buildMergeReturnedEntry(entry);
      if (!built.ok) {
        return this.report(entry, 'no-action', 'entry-refused', null);
      }
      const persisted = await this.persist(request, entry, built.record, null, null);
      if (persisted.status === 'failed') {
        return this.report(entry, 'no-action', persisted.reasonCode, null);
      }
      return this.report(entry, 'recorded', 'merge-settled', null);
    }
    return this.report(entry, 'no-action', 'merge-settling', null);
  }

  /** Gather the facts of one live entry, run the decider, and act on its decision. */
  private async actOnEntry(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    head: MergeQueueEntryRecord | null,
    halted: boolean,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<MergePassEntryReport> {
    // A run-owned entry is read against its run: an unreadable state refuses, and a stopped
    // run only lets the entry leave the queue (a closed pull request, an already merged one).
    const runState = entry.runId === null ? 'other' : await this.readRunState(request, entry.runId);
    if (runState === 'unknown') {
      return this.report(entry, 'no-action', 'run-state-unknown', null);
    }
    const facts = await this.gatherFacts(request, entry, head, halted, repoRecords);
    let current = entry;
    let decision = decideMergeStep(current, facts, request.policy, this.deps.nowIso());
    if (decision.kind === 'wait' && decision.reason === 'updating' && facts.updatesInLastHour === 'unknown') {
      decision = { kind: 'wait', reason: 'updates-unknown' }; // the journal was not read; no update is known to run
    }
    if (runState === 'stopped' && decision.kind === 'supersede') {
      // The supersede check runs before the guards; a stopped run's entry whose pull request is
      // no longer open must still leave the queue even though its head has moved.
      if (facts.pr.status === 'closed') {
        decision = { kind: 'drop', reason: 'closed', detail: null };
      } else if (facts.pr.status === 'merged') {
        decision = { kind: 'wait', reason: 'already-merged' };
      }
    }
    if (runState === 'stopped' && !leavesQueueOnly(decision)) {
      return this.report(entry, 'no-action', 'run-stopped', null);
    }

    // The decider's `enter` is the only proof the contexts are green. The
    // verification audit is written to the entry (plan §3.6) and the decider
    // re-runs on the recorded ready entry, so the same tick still reaches the
    // action row (the shadow `would-merge`).
    if (decision.kind === 'enter' && decision.state === 'ready') {
      const built = buildReadyEntry(entry, {
        verifiedHeadOid: decision.verifiedHeadOid,
        verifiedBy: decision.verifiedBy,
        policyRevision: decision.policyRevision,
        premergeReceiptHeadOid: premergeReceiptHeadOf(request, entry, facts),
      });
      if (!built.ok) {
        return this.report(entry, 'no-action', 'entry-refused', null);
      }
      const persisted = await this.persist(request, entry, built.record, null, null);
      if (persisted.status === 'failed') {
        return this.report(entry, 'no-action', persisted.reasonCode, null);
      }
      current = persisted.status === 'written' ? persisted.record : built.record;
      const second = decideMergeStep(current, facts, request.policy, this.deps.nowIso());
      if (second.kind === 'enter' && second.state === 'ready') {
        // Owner decision A+ (2026-11-18): enter-ready persists as on main,
        // also under a shadow policy; the queue write goes through `persist`.
        return this.report(
          entry,
          persisted.status === 'written' ? 'recorded' : 'no-action',
          'enter-ready',
          null,
        );
      }
      decision = second;
    }

    if (request.policy.shadow === true && decision.kind === 'supersede') {
      // SH24a: the supersession is never persisted; the successor lives only in
      // memory for this pass, so a green moved head still reaches `would-merge`.
      return this.shadowSupersedeThenAct(request, {
        entry,
        predecessor: current,
        facts,
        head,
        halted,
        repoRecords,
      }, decision);
    }

    if (request.policy.shadow === true) {
      const closed = await this.closeOpenShadowIntents(
        request,
        current,
        this.shadowIntentExemptions(decision, current, request),
      );
      if (closed !== null) {
        return closed;
      }
    }
    if (decision.kind === 'act' && decision.action === 'veto' && this.shadowVetoBound(request)) {
      const vetoReport = await this.performShadowVeto(request, current, decision.expectedHeadOid);
      if (vetoReport !== null) {
        return vetoReport;
      }
      // No writer, or the veto entry was refused by record validation: the row
      // is unknown for this pass and never blocks (D-JV1), so the pass moves on
      // to the next row as if the veto had answered unknown. Nothing is stored,
      // so a later pass reaches this step again (advice is asked again once per
      // pass when the entry was refused; never when the writer is absent).
      // A failed write is NOT this case: it returns its reason code and stops.
      const unrecorded: MergeStepFacts = {
        ...facts,
        veto: { outcome: 'unknown', confidence: null, mode: 'shadow', decisionReceiptId: null },
      };
      decision = decideMergeStep(current, unrecorded, request.policy, this.deps.nowIso());
      if (request.policy.shadow === true) {
        const closed = await this.closeOpenShadowIntents(
          request,
          current,
          this.shadowIntentExemptions(decision, current, request),
        );
        if (closed !== null) {
          return closed;
        }
      }
    }
    return this.actOnDecision(request, current, decision, facts);
  }

  /**
   * The state of a run-owned entry's run: `stopped`, `other`, or `unknown` when the run id,
   * the journal port or its answer cannot be read safely. Total apart from the budget guard.
   */
  private async readRunState(
    request: RunMergePassRequest,
    runId: string,
  ): Promise<'stopped' | 'other' | 'unknown'> {
    const listForRun = this.deps.journal.listForRun;
    if (typeof runId !== 'string' || !LANE_RUN_ID_PATTERN.test(runId) || typeof listForRun !== 'function') {
      return 'unknown';
    }
    this.ensureBudget(request); // D-DT9: guard before the journal read
    try {
      const raw: unknown = await listForRun.call(this.deps.journal, runId);
      if (
        !Array.isArray(raw) ||
        this.deps.isProxy(raw) ||
        raw.length > MAX_QUEUE_RECORDS ||
        raw.some((el: unknown) => typeof el !== 'object' || el === null || this.deps.isProxy(el))
      ) {
        return 'unknown';
      }
      return laneRunJournalState(raw as readonly LaneRunJournalEntryRecord[], runId) === 'stopped'
        ? 'stopped'
        : 'other';
    } catch {
      return 'unknown';
    }
  }

  /** The shadow action this decision journals now, if any (its own trial open intent is completed, not closed). */
  private actingShadowAction(decision: MergeStepDecision): string | null {
    if (decision.kind === 'act' && decision.execution === 'shadow') {
      return decision.action === 'premerge-carry' ? 'post-status' : decision.action;
    }
    // Owner decision A+ (2026-11-18): only the suppressed set journals its own
    // `would-*` key — every drop, the `veto-hold` park, supersede and the
    // forge-confirmed already-merged wait. Ordinary parks and enter-ready
    // persist as on main, so an interrupted intent from a prior tick is
    // closed (not completed) when the head now persists again.
    if (decision.kind === 'drop') {
      return 'would-drop';
    }
    if (decision.kind === 'park' && decision.reason === 'veto-hold') {
      return 'would-park';
    }
    if (decision.kind === 'supersede') {
      return 'would-supersede';
    }
    if (decision.kind === 'wait' && decision.reason === 'already-merged') {
      return 'would-already-merged';
    }
    return null;
  }

  /**
   * Actions `closeOpenShadowIntents` must leave open. An already-merged wait
   * settles `merge-pr` inside `actOnShadowAlreadyMerged`; closing it here would
   * stamp `shadow-intent-closed` before retro eligibility is evaluated.
   */
  private shadowIntentExemptions(
    decision: MergeStepDecision,
    entry?: MergeQueueEntryRecord,
    request?: RunMergePassRequest,
  ): string | ReadonlySet<string> | null {
    if (decision.kind === 'wait' && decision.reason === 'already-merged') {
      return ALREADY_MERGED_CLOSE_EXEMPTIONS;
    }
    // An adopted entry's premerge park, its carry-evidence-timeout park and the wait before that timeout keep an open
    // `would-park` intent from an interrupted pass open: recordPark completes it with the closed refusal code, and the
    // wait must not close it before the timeout can.
    if (
      this.adoptedWouldParkIntentOpen(entry, request) &&
      ((decision.kind === 'park' && (decision.reason === 'premerge' || decision.reason === 'carry-evidence-timeout')) ||
        (decision.kind === 'wait' && decision.reason === 'premerge-carry-unknown'))
    ) {
      return 'would-park';
    }
    return this.actingShadowAction(decision);
  }

  /** True for an adopted, unconducted entry under a shadow or live land adoption; false when entry or request is absent. */
  private adoptedWouldParkIntentOpen(entry?: MergeQueueEntryRecord, request?: RunMergePassRequest): boolean {
    return (
      entry !== undefined &&
      request !== undefined &&
      entry.runId === null &&
      this.adoptedEntryIds.has(entry.entryId) &&
      (request.policy.landAdoption === 'shadow' || request.policy.landAdoption === 'live')
    );
  }

  /** Shadow mode with both advisory veto ports bound (OG-16a). */
  private shadowVetoBound(request: RunMergePassRequest): boolean {
    return (
      request.policy.veto.mode === 'shadow' &&
      this.deps.vetoAdvice !== undefined &&
      this.deps.vetoState !== undefined
    );
  }

  /**
   * Shadow `already-merged` (SH24a + EV2): journal the dry-run so
   * shadow-effective liveness can exclude the entry, preceded on the first
   * observation by the retro `would-merge` when the decider would have merged
   * that exact head with every required check created before the merge.
   * `already-journalled` on the retro intent is not proof a retro row exists:
   * the merge-pr key is re-read once. Only an exact retro row, a completed
   * trial open intent, a live open intent, or a terminal non-retro result
   * continues. An empty key is `retro-incomplete` and is re-read next pass.
   */
  private async actOnShadowAlreadyMerged(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    facts: MergeStepFacts,
  ): Promise<MergePassEntryReport> {
    // SH24a: the forge says the PR is merged; journal the dry-run so
    // shadow-effective liveness can exclude the entry without a write.
    // EV2: on the FIRST already-merged observation for this head12
    // (no `would-already-merged` result yet), re-evaluate the live
    // path's decider predicates on the facts already gathered; if they
    // all pass, the retro `would-merge` is journaled first, keyed with
    // the merged head as its linkedId, before `would-already-merged`.
    const head12 = head12Of(entry.headOid);
    const built = buildMergeKey({
      repoDigest: request.repoDigest,
      pullRequest: entry.pullRequest,
      head12: head12 ?? '',
      action: 'would-already-merged',
      attemptOrdinal: null,
      retry: null,
    });
    if (!built.ok) {
      return this.report(entry, 'no-action', 'key-refused', null);
    }
    this.ensureBudget(request); // D-DT9: guard before the journal read
    const existing = await this.deps.journal.listForKey(built.key);
    const existingRead = readShadowKeyListing(existing);
    if (!existingRead.ok) {
      return this.report(entry, 'no-action', 'entry-failed', null);
    }
    if (existingRead.entries.some((candidate) => candidate.kind === 'result')) {
      // The head is already settled. Close a leftover merge-pr intent.
      // Intents already closed by passes prior to this fix stay lost.
      const closed = await this.closeOpenShadowIntentForAction(request, entry, 'merge-pr');
      if (closed !== null && closed.decision !== 'journalled') {
        return closed;
      }
      return this.report(entry, 'no-action', 'already-journalled', null);
    }
    if (isMergedHeadRetroMergeEligible(entry, facts, request.policy, this.deps.nowIso())) {
      // A refused retro append must not be followed by `would-already-merged`:
      // that result is the first-observation mark, and writing it would
      // make the retro unrecoverable. `already-journalled` is re-read below;
      // it continues only when the key already holds its one result or the
      // open intent can be completed as retro.
      const retro = await this.journalShadowAct(
        request,
        entry,
        {
          kind: 'act',
          action: 'merge-pr',
          execution: 'shadow',
          shadowReason: 'would-merge',
          expectedHeadOid: entry.headOid,
          receiptHeadOid: null,
          procedure: null,
          vetoShadow: null,
        },
        'retro',
      );
      if (retro.decision !== 'journalled') {
        if (retro.reasonCode !== 'already-journalled' && retro.reasonCode !== 'live-intent-open') {
          return retro;
        }
        const settled = await this.settleRetroMergeAfterDuplicate(request, entry);
        if (settled !== null) {
          return settled;
        }
      }
    } else {
      // Not eligible. Close an open merge-pr intent before would-already-merged.
      // Intents already closed by passes prior to this fix stay lost.
      const closed = await this.closeOpenShadowIntentForAction(request, entry, 'merge-pr');
      if (closed !== null && closed.decision !== 'journalled') {
        return closed;
      }
    }
    return this.journalShadowOutcome(request, entry, 'would-already-merged', null);
  }

  /**
   * The merge-pr key after `journalWould` reported `already-journalled`.
   * Returns null to continue on to `would-already-merged`, or the refusal
   * to surface when nothing further may be written.
   */
  private async settleRetroMergeAfterDuplicate(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
  ): Promise<MergePassEntryReport | null> {
    const head12 = head12Of(entry.headOid);
    const built = buildMergeKey({
      repoDigest: request.repoDigest,
      pullRequest: entry.pullRequest,
      head12: head12 ?? '',
      action: 'merge-pr',
      attemptOrdinal: null,
      retry: null,
    });
    if (!built.ok) {
      return this.report(entry, 'no-action', 'key-refused', null);
    }
    this.ensureBudget(request); // D-DT9: guard before the retro re-list
    const listed = await this.deps.journal.listForKey(built.key);
    const read = readShadowKeyListing(listed);
    if (!read.ok) {
      return this.report(entry, 'no-action', 'entry-failed', null);
    }
    let retroFound = false;
    let hasResult = false;
    let openIntent: ShadowKeyEntryView | null = null;
    for (const candidate of read.entries) {
      if (candidate.kind === 'result') {
        hasResult = true;
        if (isRetroMergeResult(candidate, entry.headOid)) {
          retroFound = true;
        }
      } else if (candidate.kind === 'intent' && openIntent === null) {
        openIntent = candidate;
      }
    }
    if (retroFound) {
      return null;
    }
    if (openIntent !== null && openIntent.mintedId !== null) {
      // A live attempt's intent is settled only by the live path after one forge read.
      return null;
    }
    if (openIntent !== null && !hasResult) {
      // accepted: eligibility was evaluated this pass.
      const completed = await this.appendDryRunResult(
        request,
        entry,
        built.key,
        openIntent.runId,
        'would-merge',
        'retro',
        entry.headOid,
      );
      if (completed.decision !== 'journalled') {
        return completed;
      }
      return null;
    }
    if (hasResult) {
      // A non-retro result (ordinary would-merge, shadow-intent-closed, or
      // any other result) is terminal: the key holds one result, so it can
      // never become a retro row. Write no retro row and continue.
      return null;
    }
    // Only an empty listing is incomplete. would-already-merged is not
    // written, so a later pass re-reads the entry.
    return this.report(entry, 'no-action', 'retro-incomplete', null);
  }

  /** The `act` decision: two-way actions this lane never performs, one live action, or a shadow journal row. */
  private async actOnActDecision(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeStepDecision, { kind: 'act' }>,
  ): Promise<MergePassEntryReport> {
    if (decision.action === 'macos-verify') {
      // Two-way actions this lane never performs (DT9b).
      return this.report(entry, 'no-action', decision.action, null);
    }
    if (decision.action === 'veto') {
      // Live, off or an unbound port pair: the veto row stays a no-action.
      // (The bound shadow veto is performed by `actOnEntry`.)
      return this.report(entry, 'no-action', 'veto', null);
    }
    if (decision.execution === 'live') {
      const liveActions = this.deps.liveActions;
      const queueWriter = this.deps.queueWriter;
      if (liveActions === undefined || queueWriter === undefined || request.policy.shadow !== false) {
        return this.report(entry, 'live-deferred', decision.action, null);
      }
      // The stored adoption is asked for every live decision, with or without a
      // run, whatever `landAdoption` says: the setting decides whether new
      // adoptions are made, not whether a stored one counts.
      const verdict = await readAdoptionVerdict(entry, liveActions.adoptions);
      if (verdict !== 'clear') {
        return this.report(entry, 'live-deferred', verdict, null);
      }
      if (this.adoptedEntryIds.has(entry.entryId) || this.unreadAdoptionIds.has(entry.entryId)) {
        return this.report(entry, 'live-deferred', decision.action, null);
      }
      // The way out of an adopted or unknown origin is an explicit merge drop,
      // then merge retry or merge enqueue; the reason names that way out.
      if (!hasOrdinaryOrigin(entry, this.queueRecords, this.deps.nowIso())) {
        return this.report(entry, 'live-deferred', 'needs-operator-entry', null);
      }
      if (decision.action === 'merge-pr' && !this.mergeOpen) {
        return this.report(entry, 'no-action', 'merge-waits', null);
      }
      const answer = await executeQueueLiveAction(
        {
          ...liveActions,
          nowIso: this.deps.nowIso,
          halt: this.deps.halt,
          killallHalt: this.deps.killallHalt,
          killallTrainPause: this.deps.killallTrainPause,
          markMerging: (candidate) =>
            markEntryMerging({ queueWriter }, candidate, request.deadlineIso).then((result) => {
              if (result.outcome === 'marked') {
                this.mergeOpen = false;
              }
              return result;
            }),
          releaseMerging: (candidate) => releaseEntryMerging({ queueWriter }, candidate, request.deadlineIso),
        },
        { request, entry, decision },
        this.deps.isProxy,
      );
      if (answer.kind === 'budget-exhausted') {
        throw new MergePassBudgetExhausted();
      }
      // Without an entry the action could not read its input: nothing was asked
      // or written and there is no journal row, so the entry of the pass is held.
      const followUp = answer.entry === null ? 'hold' : answer.followUp;
      if (followUp === 'none') {
        return answer.report;
      }
      // The answer's entry has the newer revision after the mark was taken back.
      const current = answer.entry ?? entry;
      const after = decideAfterForgeAction(current, followUp, this.deps.nowIso());
      const written =
        after.kind === 'park'
          ? await this.recordPark(request, current, after)
          : await this.recordDrop(request, current, after);
      if (written.decision === 'recorded' && answer.report.journalKey !== null) {
        return { ...written, journalKey: answer.report.journalKey };
      }
      return written;
    }
    return this.journalShadowAct(request, entry, decision);
  }

  /** The `wait` decision: only `already-merged` does work, shadow or live. */
  private async actOnWaitDecision(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeStepDecision, { kind: 'wait' }>,
    facts: MergeStepFacts,
  ): Promise<MergePassEntryReport> {
    if (decision.reason !== 'already-merged') {
      return this.report(entry, 'no-action', decision.reason, null);
    }
    if (request.policy.shadow === true) {
      return this.actOnShadowAlreadyMerged(request, entry, facts);
    }
    // Live mode: the forge says the pull request is merged. Persist the
    // externally merged record once; a hostile read leaves the entry
    // untouched for this pass (fail closed).
    return this.recordExternalMerge(request, entry, facts);
  }

  /** One action per entry per tick (plan §3.3); shadow mode journals, live defers. */
  private async actOnDecision(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: MergeStepDecision,
    facts: MergeStepFacts,
  ): Promise<MergePassEntryReport> {
    if (decision.kind === 'act') {
      return this.actOnActDecision(request, entry, decision);
    }
    if (decision.kind === 'wait') {
      return this.actOnWaitDecision(request, entry, decision, facts);
    }
    if (decision.kind === 'park') {
      return this.recordPark(request, entry, decision);
    }
    if (decision.kind === 'drop') {
      return this.recordDrop(request, entry, decision);
    }
    if (decision.kind === 'supersede') {
      return this.recordSupersession(request, entry, decision.liveHeadOid);
    }
    // Owner decision A+ (2026-11-18): enter-ready persists as on main; the
    // write above (`persist` in `actOnEntry`) already recorded it.
    return this.report(entry, 'no-action', 'enter-ready', null);
  }

  /**
   * The external-merge reconciliation (live mode only): the forge reports the
   * pull request merged, so the entry moves to `merged` with the forge's
   * merge-commit oid and time. Fails closed: a read that does not carry a
   * 40-hex oid and a zoned merge time leaves the entry untouched for this
   * pass (never throws, never invents an audit field). Runs inside the
   * existing per-entry budget guard and the MAX_ENTRIES_PER_PASS window —
   * no extra loop; reconciled entries go terminal and leave the live set.
   */
  private async recordExternalMerge(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    facts: MergeStepFacts,
  ): Promise<MergePassEntryReport> {
    const mergeCommitOid: unknown = facts.mergeCommitOid;
    const mergedAtIso: unknown = facts.mergedAtIso;
    if (!isMergeHex40(mergeCommitOid) || !isZonedIsoDateTime(mergedAtIso)) {
      // No observable merge commit: leave the entry untouched this pass.
      return this.report(entry, 'no-action', 'already-merged', null);
    }
    const built = buildExternallyMergedEntry(entry, { mergeCommitOid, mergedAtIso }, this.deps.isProxy);
    if (!built.ok) {
      return this.report(entry, 'no-action', 'entry-refused', null);
    }
    const persisted = await this.persist(request, entry, built.record, null, {
      event: 'merged',
      id: entry.entryId,
    });
    if (persisted.status === 'failed') {
      return this.report(entry, 'no-action', persisted.reasonCode, null);
    }
    return this.report(entry, persisted.status === 'written' ? 'recorded' : 'no-action', 'already-merged', null);
  }

  /**
   * SH24a: the shadow supersession. The predecessor's `would-supersede` is
   * journalled on its own head, the successor is built in memory only (never
   * persisted), and the decider re-runs on the successor with the same facts
   * rule (its `isQueueHead` is preserved), so a green moved head can reach
   * `would-merge` on its new head within the same pass.
   */
  private async shadowSupersedeThenAct(
    request: RunMergePassRequest,
    context: ShadowSupersedeContext,
    decision: Extract<MergeStepDecision, { kind: 'supersede' }>,
  ): Promise<MergePassEntryReport> {
    const { entry, predecessor, facts, head, halted, repoRecords } = context;
    await this.journalShadowOutcome(request, predecessor, 'would-supersede', null);
    // Luna (minor): the predecessor head's own open intents are closed here —
    // the head is superseded, so nothing keyed on it can act again this pass.
    const closedPredecessor = await this.closeOpenShadowIntents(request, predecessor, 'would-supersede');
    if (closedPredecessor !== null) {
      return closedPredecessor;
    }
    const built = buildSupersession(predecessor, decision.liveHeadOid, this.deps.newUlid());
    if (!built.ok) {
      return this.report(entry, 'no-action', 'entry-refused', null);
    }
    const successor = built.successor;
    const successorFacts: MergeStepFacts = {
      ...(await this.gatherFacts(request, successor, head, halted, repoRecords)),
      isQueueHead: facts.isQueueHead,
    };
    let next = decideMergeStep(successor, successorFacts, request.policy, this.deps.nowIso());
    let acting = successor;
    if (next.kind === 'enter' && next.state === 'ready') {
      const ready = buildReadyEntry(successor, {
        verifiedHeadOid: next.verifiedHeadOid,
        verifiedBy: next.verifiedBy,
        policyRevision: next.policyRevision,
        premergeReceiptHeadOid: premergeReceiptHeadOf(request, successor, successorFacts),
      });
      if (!ready.ok) {
        return this.report(entry, 'no-action', 'entry-refused', null);
      }
      const second = decideMergeStep(ready.record, successorFacts, request.policy, this.deps.nowIso());
      if (second.kind === 'enter' && second.state === 'ready') {
        // Luna (major): the moved successor lives only in memory, so the
        // `would-ready` dry-run is journalled against the successor's own
        // head, never against the original (predecessor) entry.
        return this.journalShadowOutcome(request, ready.record, 'would-ready', null);
      }
      // The in-memory ready advance stands in for the persist the shadow mode
      // never performs; the act below keys on the advanced record's own head.
      next = second;
      acting = ready.record;
    }
    if (request.policy.shadow === true && next.kind === 'park') {
      // Fix round 2 (Fable): the successor lives only in memory, so a park
      // here would call `persist` on an UNPERSISTED entry id — the real
      // adapter refuses it (`unknown-entry`), every tick would report
      // `persist-refused`, and a `would-notify` would be journalled for a
      // park that was never stored. Any decision reached on an in-memory
      // successor is journal-only: the park is journalled as `would-park`
      // with its reason, keyed on the successor's own head.
      return this.journalShadowOutcome(request, acting, 'would-park', next.reason);
    }
    if (request.policy.shadow === true) {
      const closed = await this.closeOpenShadowIntents(
        request,
        acting,
        this.shadowIntentExemptions(next),
      );
      if (closed !== null) {
        return closed;
      }
    }
    if (next.kind === 'act' && next.action === 'veto' && this.shadowVetoBound(request)) {
      const unrecorded: MergeStepFacts = {
        ...successorFacts,
        veto: { outcome: 'unknown', confidence: null, mode: 'shadow', decisionReceiptId: null },
      };
      next = decideMergeStep(acting, unrecorded, request.policy, this.deps.nowIso());
    }
    return this.actOnDecision(request, acting, next, successorFacts);
  }

  /**
   * The advisory shadow veto (OG-16a): ask the veto state port and the veto
   * answer port once, record the answer on the entry through the CAS write,
   * and always return `no-action` — the recorded veto is log-only, the pass's
   * decision never changes here. Every failure path records `unknown` or
   * returns its typed refusal, and none blocks or throws.
   */
  private async performShadowVeto(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    verifiedHeadOid: string,
  ): Promise<MergePassEntryReport | null> {
    // Owner decision A+ (2026-11-18): the shadow-veto record persists as on
    // main, also under a shadow policy; only the drop, the `veto-hold` park
    // and the supersession are suppressed.
    const unknownRecord: MergeQueueVetoRecord = {
      outcome: 'unknown',
      confidence: null,
      mode: 'shadow',
      decisionReceiptId: null,
    };
    const vetoState = this.deps.vetoState as Pick<MergeVetoStatePort, 'readMergeVetoState'>;
    const vetoAdvice = this.deps.vetoAdvice as Pick<MergeVetoPort, 'adviseMergeVeto'>;

    // Without a queue writer the veto row cannot be stored; neither port is
    // called, and `null` tells the caller the veto is unknown for this pass.
    if (this.deps.queueWriter === undefined) {
      return null;
    }

    this.ensureBudget(request);
    let stateResult: MergeVetoStateResult;
    try {
      stateResult = await vetoState.readMergeVetoState({
        repository: request.repository,
        pullRequestNumber: entry.pullRequest,
        headOid: verifiedHeadOid,
        deadlineIso: request.deadlineIso,
      });
    } catch {
      stateResult = { status: 'unavailable', reason: 'state-read-threw' };
    }
    let state: MergeVetoStateFields | null = null;
    try {
      if (
        stateResult !== null &&
        typeof stateResult === 'object' &&
        stateResult.status === 'read' &&
        isPlainObject(stateResult.state)
      ) {
        state = stateResult.state;
      }
    } catch {
      state = null;
    }
    if (state === null) {
      return this.persistShadowVeto(request, entry, unknownRecord);
    }

    this.ensureBudget(request);
    let record: MergeQueueVetoRecord = unknownRecord;
    try {
      const advice = await vetoAdvice.adviseMergeVeto({
        repository: request.repository,
        pullRequestNumber: entry.pullRequest,
        verifiedHeadOid,
        mode: 'shadow',
        state: state,
        deadlineIso: request.deadlineIso,
      });
      if (isValidVetoAdvice(advice)) {
        record = {
          outcome: advice.choice,
          confidence: advice.confidence,
          mode: 'shadow',
          decisionReceiptId: advice.decisionReceiptId ?? null,
        };
      }
    } catch {
      // A thrown veto answer is an unknown answer; it never blocks (D-JV1).
    }
    return this.persistShadowVeto(request, entry, record);
  }

  /**
   * Build and persist one veto row. Reports `no-action` / `veto` once the row
   * is stored and the write's reason code when the write fails (the entry stops
   * for this pass); `null` only when the entry is refused, which is unknown.
   */
  private async persistShadowVeto(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    vetoRecord: MergeQueueVetoRecord,
  ): Promise<MergePassEntryReport | null> {
    const built = buildVetoEntry(entry, vetoRecord);
    if (!built.ok) {
      return null;
    }
    const persisted = await this.persist(request, entry, built.record, null, null);
    if (persisted.status === 'failed') {
      return this.report(entry, 'no-action', persisted.reasonCode, null);
    }
    return this.report(entry, 'no-action', 'veto', null);
  }

  /**
   * F223B6: the carry fact of an entry. `unknown` for every conducted entry and
   * whenever `landAdoption` is off or the adoption ports are unbound.
   */
  private async adoptedCarryFacts(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
  ): Promise<Pick<MergeStepFacts, 'premergeCarry' | 'branchUpToDateRequired' | 'carryReason' | 'carryWaitingSinceIso' | 'adopted'>> {
    this.adoptedCarryReasons.delete(entry.entryId);
    this.adoptedEntryIds.delete(entry.entryId);
    this.unreadAdoptionIds.delete(entry.entryId);
    const mode = request.policy.landAdoption;
    if (entry.runId !== null || (mode !== 'shadow' && mode !== 'live')) {
      return { premergeCarry: { status: 'unknown' } };
    }
    if (this.deps.adoptedCarry === undefined) {
      this.unreadAdoptionIds.add(entry.entryId);
      return { premergeCarry: { status: 'unknown' } };
    }
    this.ensureBudget(request); // D-DT9: guard before the evidence reads
    const gathered = await gatherAdoptedPremergeCarry(
      { ...this.deps.adoptedCarry, isProxy: this.deps.isProxy, nowIso: this.deps.nowIso },
      {
        entry,
        repository: request.repository,
        mirrorDigest: request.repoDigest,
        landAdoption: request.policy.landAdoption,
        deadlineIso: request.deadlineIso,
      },
    );
    if (gathered.reason !== null) {
      this.adoptedCarryReasons.set(entry.entryId, gathered.reason);
    }
    if (!gathered.adopted) {
      if (!gathered.adoptionMissing) {
        this.unreadAdoptionIds.add(entry.entryId);
      }
      return { premergeCarry: gathered.fact };
    }
    this.adoptedEntryIds.add(entry.entryId);
    const strict = await this.branchUpToDateRequired(request, entry);
    return {
      premergeCarry: gathered.fact,
      adopted: true,
      carryReason: gathered.reason,
      // The wait clock is the head's own enqueue time: no extra store, and a new head starts a new wait.
      carryWaitingSinceIso: gathered.fact.status === 'unknown' ? entry.enqueuedAtIso : null,
      ...(strict === undefined ? {} : { branchUpToDateRequired: strict }),
    };
  }

  /**
   * CUTLIVE-12: the carried fact of one entry. A conducted update with the
   * evidence dependency bound gathers its own fact; every other entry keeps
   * the adopted carry path unchanged. The waiting clock starts at the update
   * intent of the superseded entry, which the successor inherits enqueue time
   * from, and falls back to the enqueue time.
   */
  private async carryFacts(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<
    Pick<MergeStepFacts, 'premergeCarry' | 'branchUpToDateRequired' | 'carryReason' | 'carryWaitingSinceIso' | 'adopted'> &
    Partial<Pick<MergeStepFacts, 'headObservedAtIso'>>
  > {
    const evidence = this.deps.conductedCarry;
    const journal = this.deps.journal;
    const listForRun = journal.listForRun;
    if (
      evidence === undefined ||
      entry.runId === null ||
      entry.enqueuedBy !== 'update' ||
      request.policy.shadow !== false ||
      typeof listForRun !== 'function'
    ) {
      return this.adoptedCarryFacts(request, entry);
    }
    this.ensureBudget(request); // D-DT9: guard before the journal read
    const nowMs = Date.parse(this.deps.nowIso());
    let sinceIso = entry.enqueuedAtIso;
    if (typeof entry.supersedes === 'string') {
      const predecessor = repoRecords.find((record) => record.entryId === entry.supersedes);
      if (predecessor !== undefined) {
        const intent = await readLastMergeIntentAt(this.deps.journal, predecessor, 'update-branch');
        if (typeof intent === 'string' && intent !== 'unreadable' && isZonedIsoDateTime(intent)) {
          const ms = Date.parse(intent);
          if (Number.isFinite(ms) && ms <= nowMs) {
            sinceIso = intent;
          }
        }
      }
    }
    this.ensureBudget(request); // D-DT9: guard before the evidence reads
    const gathered = await gatherConductedPremergeCarry(
      {
        ...evidence,
        journal: { listForRun: (runId: string) => listForRun.call(journal, runId) },
        isProxy: this.deps.isProxy,
        nowIso: this.deps.nowIso,
      },
      { entry, repoRecords, mirrorDigest: request.repoDigest, deadlineIso: request.deadlineIso },
    );
    return {
      premergeCarry: gathered.fact,
      ...(gathered.reason === null ? {} : { carryReason: gathered.reason }),
      headObservedAtIso: sinceIso,
      carryWaitingSinceIso: gathered.fact.status === 'unknown' ? sinceIso : null,
      ...(entry.tier < 2 && gathered.fact.status === 'eligible' ? { adopted: true } : {}),
    };
  }

  /** F223B7: one ruleset read per base per pass; a refusal or a throw is `unknown`, never `false`. */
  private async branchUpToDateRequired(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
  ): Promise<boolean | 'unknown' | undefined> {
    const port = this.deps.forgeRulesetRead;
    if (port === undefined) {
      return undefined;
    }
    const base = entry.baseBranch ?? 'main';
    const cached = this.rulesetByBase.get(base);
    if (cached !== undefined) {
      return cached;
    }
    this.ensureBudget(request); // D-DT9: guard before the ruleset read
    let answer: boolean | 'unknown' = 'unknown';
    try {
      const read = await port.readBranchUpToDateRequired({
        repository: request.repository,
        baseBranch: base,
        deadlineIso: request.deadlineIso,
      });
      if (read.status === 'read' && (typeof read.branchUpToDateRequired === 'boolean' || read.branchUpToDateRequired === 'unknown')) {
        answer = read.branchUpToDateRequired;
      }
    } catch {
      answer = 'unknown';
    }
    this.rulesetByBase.set(base, answer);
    return answer;
  }

  /** A park is stored once; the first park of an entry notifies once (§3.3 "first parked"). */
  private async recordPark(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeStepDecision, { kind: 'park' }>,
  ): Promise<MergePassEntryReport> {
    if (
      entry.runId === null &&
      this.adoptedEntryIds.has(entry.entryId) &&
      (decision.reason === 'premerge' || decision.reason === 'carry-evidence-timeout') &&
      (request.policy.landAdoption === 'shadow' || request.policy.landAdoption === 'live')
    ) {
      // F223B6/B7: an adopted entry's carry refusal or evidence timeout never
      // writes the queue or notifies; it is journalled as `would-park` with the
      // closed refusal code (the park reason for a timeout). (The live executor
      // for adopted entries is a later slice.)
      const detail = decision.reason === 'premerge' ? (this.adoptedCarryReasons.get(entry.entryId) ?? decision.reason) : decision.reason;
      return this.journalShadowOutcome(request, entry, 'would-park', detail);
    }
    if (request.policy.shadow === true && decision.reason === 'veto-hold') {
      // Owner decision A+ (2026-11-18): the `veto-hold` park is the only park
      // the conductor treats as final, so it is suppressed and journalled as
      // `would-park` (the first park reason per head). Every other park
      // persists as on main through the compare-and-set write below.
      return this.journalShadowOutcome(request, entry, 'would-park', decision.reason);
    }
    const built = buildParkedEntry(entry, {
      reason: decision.reason,
      nextAttempt: decision.nextAttempt,
      notBeforeIso: decision.notBeforeIso,
    });
    if (!built.ok) {
      return this.report(entry, 'no-action', 'entry-refused', null);
    }
    if (entry.state === 'parked' && sameMergeEntryContent(entry, built.record)) {
      return this.report(entry, 'no-action', decision.reason, null); // already stored
    }
    // A park notifies on its first entry and again when it changes event (a
    // hold for a veto has its own line); the (event, id) key keeps each once.
    const event = parkNotificationEvent(decision.reason);
    const previousEvent =
      entry.state === 'parked' && isMergeParkReason(entry.reason) ? parkNotificationEvent(entry.reason) : null;
    const notify = previousEvent === event ? null : { event, id: entry.entryId };
    const persisted = await this.persist(request, entry, built.record, null, notify);
    if (persisted.status === 'failed') {
      return this.report(entry, 'no-action', persisted.reasonCode, null);
    }
    return this.report(entry, persisted.status === 'written' ? 'recorded' : 'no-action', decision.reason, null);
  }

  private async recordDrop(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeStepDecision, { kind: 'drop' }>,
  ): Promise<MergePassEntryReport> {
    if (request.policy.shadow === true) {
      // SH24a: shadow mode never drops the entry; the dry-run is journalled.
      return this.journalShadowOutcome(request, entry, 'would-drop', decision.reason);
    }
    const built = buildDroppedEntry(entry, decision.reason);
    if (!built.ok) {
      return this.report(entry, 'no-action', 'entry-refused', null);
    }
    const notify = { event: dropNotificationEvent(decision.reason), id: entry.entryId };
    const persisted = await this.persist(request, entry, built.record, null, notify);
    if (persisted.status === 'failed') {
      return this.report(entry, 'no-action', persisted.reasonCode, null);
    }
    return this.report(entry, persisted.status === 'written' ? 'recorded' : 'no-action', decision.reason, null);
  }

  /** The superseded predecessor and its successor are written in one compare-and-set. */
  private async recordSupersession(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    liveHeadOid: string,
  ): Promise<MergePassEntryReport> {
    if (request.policy.shadow === true) {
      // SH24a: defense in depth — the shadow supersession is handled by
      // `shadowSupersedeThenAct` in `actOnEntry`; if this row is ever reached
      // in shadow mode anyway, only the dry-run is journalled.
      return this.journalShadowOutcome(request, entry, 'would-supersede', null);
    }
    if (this.deps.queueWriter === undefined) {
      return this.report(entry, 'no-action', 'superseded', null);
    }
    const built = buildSupersession(entry, liveHeadOid, this.deps.newUlid());
    if (!built.ok) {
      return this.report(entry, 'no-action', 'entry-refused', null);
    }
    const persisted = await this.persist(request, entry, built.predecessor, built.successor, null);
    if (persisted.status === 'failed') {
      return this.report(entry, 'no-action', persisted.reasonCode, null);
    }
    return this.report(entry, 'recorded', 'superseded', null);
  }

  /**
   * Write one transition, then tell it. The record never waits for its notification: one that fails
   * stays due and is caught up at the start of the next live pass.
   */
  private async persist(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    next: MergeQueueEntryRecord,
    successor: MergeQueueEntryRecord | null,
    notify: { readonly event: MergeNotificationEvent; readonly id: string } | null,
  ): Promise<PersistResult> {
    // Owner decision A+ (2026-11-18): the queue write persists as on main.
    // The suppressed transitions (every drop, the `veto-hold` park, the
    // supersession) never reach this method; their callers journal the
    // matching `would-*` key instead.
    const writer = this.deps.queueWriter;
    if (writer === undefined) {
      return { status: 'skipped' };
    }
    // SHADOW IS SILENT (owner decision 2026-11-18): under a shadow policy the
    // notification step is skipped and journalled as `would-notify`, so a
    // persisted shadow park never notifies anyone. Live mode notifies as
    // designed.
    if (notify !== null && request.policy.shadow === true) {
      await this.journalShadowOutcome(request, entry, 'would-notify', notify.event);
    }
    this.ensureBudget(request);
    let written: MergeTransitionDecision;
    try {
      written = await writer.applyMergeTransition({
        entryId: entry.entryId,
        expectedRevision: entry.revision,
        next,
        successor,
        deadlineIso: request.deadlineIso,
      });
    } catch {
      return { status: 'failed', reasonCode: 'persist-failed' };
    }
    if (written.outcome !== 'applied') {
      return {
        status: 'failed',
        reasonCode: written.reason === 'revision-conflict' ? 'persist-conflict' : 'persist-refused',
      };
    }
    if (notify !== null && request.policy.shadow !== true) {
      await this.tellAfterWrite(request, notify);
    }
    return { status: 'written', record: written.record };
  }

  /** The record is stored. Nothing here can change that, so every failure only leaves the notice due. */
  private async tellAfterWrite(
    request: RunMergePassRequest,
    notify: { readonly event: MergeNotificationEvent; readonly id: string },
  ): Promise<void> {
    try {
      if (callAllowed(this.deps.nowIso(), request.deadlineIso)) {
        await this.deps.notifier?.notifyMergeEvent({
          event: notify.event,
          id: notify.id,
          key: mergeNotificationKey(notify.event, notify.id),
          deadlineIso: request.deadlineIso,
        });
      }
    } catch {
      // Still due; the next pass catches it up.
    }
  }

  /**
   * Tell what an earlier pass recorded and could not tell; without a live policy, close what a live pass
   * had opened. While a halt or the train pause holds, nothing is called.
   */
  private async catchUpNotifications(request: RunMergePassRequest): Promise<void> {
    try {
      const notifier = this.deps.notifier;
      if (
        notifier?.catchUpMergeNotifications === undefined ||
        (await isRequiredPassHalted(this.deps.halt, this.deps.isProxy)) ||
        (await isKillallHalted(this.deps.killallHalt, this.deps.isProxy)) ||
        (await isKillallTrainPaused(this.deps.killallTrainPause, this.deps.isProxy))
      ) {
        return;
      }
      await notifier.catchUpMergeNotifications({
        repository: request.repository,
        repoDigest: request.repoDigest,
        deadlineIso: request.deadlineIso,
        live: request.policy.shadow === false,
      });
    } catch {
      // Still due; the next pass asks again.
    }
  }

  /** The keyed idempotence: one intent, then one `dry-run` result, nothing twice. */
  private async journalShadowAct(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    decision: Extract<MergeStepDecision, { kind: 'act' }>,
    detail: string | null = null,
  ): Promise<MergePassEntryReport> {
    const action: MergeKeyAction = decision.action === 'premerge-carry' ? 'post-status' : decision.action;
    // SH24a (S1): a `would-merge` result names the head it would merge, so
    // the head12 of an unpersisted in-memory successor stays resolvable.
    return this.journalWould(request, entry, action, decision.shadowReason, detail,
      decision.action === 'merge-pr' ? entry.headOid : undefined);
  }

  /**
   * SH24a: the keyed dry-run journal for a shadow *mutation* outcome (drop,
   * park, supersede, ready, already-merged) and for the silent shadow
   * notification (`would-notify`). One `would-*` intent and one
   * `dry-run` result per `(pr, head12, action)` key, exactly like
   * `journalShadowAct`; nothing is written to the queue and nothing notifies.
   */
  private async journalShadowOutcome(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    action: MergeKeyAction,
    detail: string | null,
  ): Promise<MergePassEntryReport> {
    return this.journalWould(request, entry, action, action, detail);
  }

  /**
   * The one `would-*` journal helper every shadow path shares (SH24a fix
   * round): build the 5-segment key, honour the keyed idempotence (a result
   * present reports `already-journalled`; a trial open intent from a pass whose
   * budget ran out between the appends is completed, never re-intented), then
   * append the `dry-run` result. An open intent with a `mintedId` belongs to a
   * live attempt and reports `live-intent-open` without a write. Nothing is
   * written to the queue and nothing notifies. `reasonCode` is both the result's
   * reason and the report's; the optional `linkedId` names the head a
   * `would-merge` would merge.
   */
  private async journalWould(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    action: MergeKeyAction,
    reasonCode: string | null,
    detail: string | null,
    linkedId?: string | null,
  ): Promise<MergePassEntryReport> {
    const head12 = head12Of(entry.headOid);
    const built = buildMergeKey({
      repoDigest: request.repoDigest,
      pullRequest: entry.pullRequest,
      head12: head12 ?? '',
      action,
      attemptOrdinal: null,
      retry: null,
    });
    if (!built.ok) {
      return this.report(entry, 'no-action', 'key-refused', null);
    }
    const key = built.key;

    this.ensureBudget(request); // D-DT9: guard before the journal read
    const existing = await this.deps.journal.listForKey(key);
    const read = readShadowKeyListing(existing);
    if (!read.ok) {
      return this.report(entry, 'no-action', 'entry-failed', null);
    }
    if (read.entries.some((candidate) => candidate.kind === 'result')) {
      return this.report(entry, 'no-action', 'already-journalled', null);
    }
    const openIntent = read.entries.find((candidate) => candidate.kind === 'intent');
    if (openIntent !== undefined) {
      if (openIntent.mintedId !== null) {
        // A live attempt may have reached the forge; only the live path's
        // one forge read may settle it.
        return this.report(entry, 'no-action', 'live-intent-open', null);
      }
      // A pass whose budget ran out between the intent and its result left
      // the trial intent open: this pass completes the pair instead of
      // reporting it journalled forever. A dry-run has no external effect,
      // so only the result is written; no second intent.
      return this.appendDryRunResult(request, entry, key, openIntent.runId, reasonCode, detail, linkedId);
    }

    const intent: LaneRunJournalEntryRecord = {
      version: LANE_RUN_JOURNAL_ENTRY_VERSION,
      entryId: this.deps.newUlid(),
      kind: 'intent',
      key,
      runId: entry.runId,
      recordedAtIso: this.deps.nowIso(),
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: null,
      reasonCode: null,
      detail: null,
      grantId: null,
      state: null,
    };
    this.ensureBudget(request); // D-DT9: guard before the intent append
    const appended = await this.deps.journal.append(intent);
    if (appended.outcome === 'refused') {
      return this.report(
        entry,
        'no-action',
        appended.reason === 'duplicate-key' ? 'already-journalled' : appended.reason,
        null,
      );
    }

    return this.appendDryRunResult(request, entry, key, entry.runId, reasonCode, detail, linkedId);
  }

  /**
   * The `dry-run` result record shared by `journalWould` (mutation outcomes
   * and shadow acts) and `closeOpenShadowIntents`: one append, guarded by
   * D-DT9, with the refused append mapped to its typed report. If the budget
   * is spent the intent stays open and the next pass completes it.
   */
  private async appendDryRunResult(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    key: string,
    runId: string | null,
    reasonCode: string | null,
    detail: string | null,
    linkedId?: string | null,
  ): Promise<MergePassEntryReport> {
    const result: LaneRunJournalEntryRecord = {
      version: LANE_RUN_JOURNAL_ENTRY_VERSION,
      entryId: this.deps.newUlid(),
      kind: 'result',
      key,
      runId,
      recordedAtIso: this.deps.nowIso(),
      mode: null,
      expectedRevision: null,
      mintedId: null,
      outcome: 'dry-run',
      reasonCode,
      detail,
      grantId: null,
      state: null,
      ...(linkedId !== undefined ? { linkedId } : {}),
    };
    // D-DT9: guard before the result append too.
    this.ensureBudget(request);
    const appendedResult = await this.deps.journal.append(result);
    if (appendedResult.outcome === 'refused') {
      return this.report(
        entry,
        'no-action',
        appendedResult.reason === 'duplicate-key' ? 'already-journalled' : appendedResult.reason,
        null,
      );
    }
    return this.report(entry, 'journalled', reasonCode, key);
  }

  /**
   * Under a shadow policy a trial intent left open by an earlier pass's spent
   * budget is closed here after the decider runs, whatever it decides now (the
   * PR may have closed or its head moved). The result is `dry-run` with reason
   * `shadow-intent-closed`; nothing external ran, so nothing is re-read. An
   * intent with a `mintedId` came from a live attempt and is left for the live
   * path's one forge read. A live policy leaves open intents to DT9b's
   * reconcile, which re-reads the forge.
   */
  private async closeOpenShadowIntents(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    except: string | ReadonlySet<string> | null,
  ): Promise<MergePassEntryReport | null> {
    const head12 = head12Of(entry.headOid);
    if (head12 === null) {
      return null;
    }
    for (const action of [
      'merge-pr', 'update-branch', 'post-status', 'would-notify',
      'would-drop', 'would-park', 'would-supersede', 'would-ready', 'would-already-merged',
    ] as const) {
      if (except !== null && (typeof except === 'string' ? action === except : except.has(action))) {
        continue;
      }
      const closed = await this.closeOpenShadowIntentForAction(request, entry, action);
      if (closed !== null && closed.decision !== 'journalled') {
        return closed;
      }
    }
    return null;
  }

  /**
   * Close one open trial intent on `action` as `shadow-intent-closed`.
   * Null when there is nothing to close (no open intent, a result is already
   * on the key, or a live attempt owns the intent). A refused append is
   * returned and the caller writes nothing further for this entry.
   */
  private async closeOpenShadowIntentForAction(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    action: MergeKeyAction,
  ): Promise<MergePassEntryReport | null> {
    const head12 = head12Of(entry.headOid);
    if (head12 === null) {
      return null;
    }
    const built = buildMergeKey({
      repoDigest: request.repoDigest,
      pullRequest: entry.pullRequest,
      head12,
      action,
      attemptOrdinal: null,
      retry: null,
    });
    if (!built.ok) {
      return null;
    }
    this.ensureBudget(request); // D-DT9: guard before the journal read
    const existing = await this.deps.journal.listForKey(built.key);
    const read = readShadowKeyListing(existing);
    if (!read.ok) {
      return this.report(entry, 'no-action', 'entry-failed', null);
    }
    let openIntent: ShadowKeyEntryView | null = null;
    let hasResult = false;
    for (const candidate of read.entries) {
      if (candidate.kind === 'result') {
        hasResult = true;
      } else if (candidate.kind === 'intent' && openIntent === null) {
        openIntent = candidate;
      }
    }
    if (openIntent === null || hasResult || openIntent.mintedId !== null) {
      return null;
    }
    this.ensureBudget(request); // D-DT9: guard before the result append
    // The key has no run in it: the result names the intent's own run.
    return this.appendDryRunResult(
      request,
      entry,
      built.key,
      openIntent.runId,
      'shadow-intent-closed',
      null,
    );
  }

  /** D-DT9: no outbound call may start with under 2 s left on the pass budget. */
  private ensureBudget(request: RunMergePassRequest): void {
    if (!callAllowed(this.deps.nowIso(), request.deadlineIso)) {
      throw new MergePassBudgetExhausted();
    }
  }

  /** Gather every fact one decider run needs, exactly as plan §3.3 names them. */
  private async gatherFacts(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    head: MergeQueueEntryRecord | null,
    halted: boolean,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<MergeStepFacts> {
    const read = await this.deps.forgeRead.readForgeMerge({
      repository: request.repository,
      pullRequestNumber: entry.pullRequest,
      headSha: entry.headOid,
      requiredContexts: request.policy.requiredContexts ?? ['gate', 'premerge'],
      posterLogin: request.policy.premergePosterLogin ?? undefined,
      nowIso: this.deps.nowIso(),
      deadlineIso: request.deadlineIso,
    });

    if (read.outcome === 'budget-exhausted') {
      throw new MergePassBudgetExhausted();
    }

    let pr: MergeStepFacts['pr'];
    let reReadHeadOid: MergeStepFacts['reReadHeadOid'];
    let contexts: MergeStepFacts['contexts'];
    let unresolvedThreads: MergeStepFacts['unresolvedThreads'];
    if (read.outcome === 'ok') {
      const headOid = read.liveHeadSha;
      if (read.prState === 'open') {
        pr = {
          status: 'open',
          headOid,
          // Live mode must match main: forge `dirty` maps to UNKNOWN and the
          // decider waits. Only shadow mode keeps the DIRTY mapping.
          mergeStateStatus: shadowMergeStateStatus(
            MERGE_STATE_BY_TOKEN[read.mergeState] ?? 'UNKNOWN',
            request.policy.shadow === true,
          ),
        };
      } else if (read.prState === 'merged') {
        pr = { status: 'merged', headOid };
      } else {
        pr = { status: 'closed', headOid };
      }
      reReadHeadOid = headOid; // DT9a reads once; there is no second read.
      const contextRecord: Record<string, MergeContextFact> = {};
      for (const snapshot of read.contexts) {
        contextRecord[snapshot.name] = contextStateOf(snapshot);
      }
      contexts = contextRecord;
      unresolvedThreads =
        read.unresolvedThreads === 'unknown'
          ? { status: 'unknown' }
          : { status: 'known', count: read.unresolvedThreads };
    } else if (read.outcome === 'not-found') {
      pr = { status: 'unknown' };
      reReadHeadOid = undefined;
      contexts = 'unknown';
      unresolvedThreads = { status: 'unknown' };
    } else {
      // A fixed mapping: the adapter's codes are not the decider's codes.
      pr = { status: 'forge-error', code: 'gh-error' };
      reReadHeadOid = undefined;
      contexts = 'unknown';
      unresolvedThreads = { status: 'unknown' };
    }

    const macosVerification: MergeStepFacts['macosVerification'] =
      request.policy.macosProcedure === null
        ? { status: 'none' }
        : await this.readVerificationReceipt(request, entry);

    // The stored veto is used when present; otherwise an unknown veto never
    // blocks (D-JV1). In shadow mode with both veto ports bound (OG-16a) the
    // veto row is left undefined so the decider reads the stored record
    // (`null`) and asks for the advisory veto act; the veto step records it.
    const vetoMode = request.policy.veto.mode;
    const vetoAdvisory =
      vetoMode === 'shadow' &&
      this.deps.vetoAdvice !== undefined &&
      this.deps.vetoState !== undefined;
    const veto: MergeStepFacts['veto'] =
      entry.veto !== null || vetoMode === 'off' || vetoAdvisory
        ? undefined
        : { outcome: 'unknown', confidence: null, mode: vetoMode, decisionReceiptId: null };

    return {
      halted,
      paused: false, // the pause gate belongs to DT10's tick
      isQueueHead: head !== null && head.entryId === entry.entryId,
      pr,
      reReadHeadOid,
      headObservedAtIso: entry.enqueuedAtIso,
      contexts,
      unresolvedThreads,
      ...(await this.updateActivity(request, entry, repoRecords)),
      ...(await this.carryFacts(request, entry, repoRecords)),
      disjointness: 'not-applicable', // deferred until KS5
      macosVerification,
      veto,
      lastForgeOutcome: undefined,
      ...observedBaseFact(read),
      // EV2: the merge-commit time the forge read observed (null when the
      // forge did not report one); only the shadow retro check reads it.
      ...('mergedAtIso' in read ? { mergedAtIso: read.mergedAtIso } : {}),
      // The external-merge reconciliation reads the merge-commit oid the
      // forge reported (null when there is none); only the already-merged
      // reconciliation consumes it.
      ...('mergeCommitOid' in read ? { mergeCommitOid: read.mergeCommitOid } : {}),
    };
  }

  /** Read the procedure receipt only; `runVerification` is live behaviour (DT9b). */
  private async readVerificationReceipt(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
  ): Promise<MergeStepFacts['macosVerification']> {
    if (!callAllowed(this.deps.nowIso(), request.deadlineIso)) {
      throw new MergePassBudgetExhausted();
    }
    try {
      const answer = await this.deps.verification.readVerification({
        repoDigest: request.repoDigest,
        headOid: entry.headOid,
        macosProcedure: request.policy.macosProcedure as string,
        policyRevision: request.policy.policyRevision,
        projectId: request.projectId,
        attemptId: entry.attemptId,
        deadlineIso: request.deadlineIso,
      });
      return answer.outcome === 'verified'
        ? { status: 'passed', receiptHeadOid: answer.receiptHeadOid }
        : { status: 'unknown' };
    } catch {
      return { status: 'unknown' };
    }
  }

  /**
   * The per-PR update count derived from the journal: every head12 known for
   * the pull request (any state), the intents of its `update-branch` keys
   * within the last hour. A key whose only result is `dry-run` is a shadow
   * trial, not an update, so it does not throttle itself. Under a live
   * policy the retry keys of the head are read too, and the pending time is
   * the intent time of the newest key of the entry's own head that holds an
   * entry.
   */
  private async updateActivity(
    request: RunMergePassRequest,
    entry: MergeQueueEntryRecord,
    repoRecords: readonly MergeQueueEntryRecord[],
  ): Promise<{ updatesInLastHour: number | 'unknown'; pendingUpdateSinceIso: string | null | undefined }> {
    const isShadow = request.policy.shadow === true;
    const head12s = new Set<string>();
    for (const record of repoRecords) {
      if (record.pullRequest !== entry.pullRequest) {
        continue;
      }
      const head12 = head12Of(record.headOid);
      if (head12 !== null) {
        head12s.add(head12);
      }
    }
    const ownHead12 = head12Of(entry.headOid);
    if (head12s.size === 0) {
      return { updatesInLastHour: 0, pendingUpdateSinceIso: isShadow ? undefined : null };
    }
    const nowMs = Date.parse(this.deps.nowIso());
    let count = 0;
    let pendingUpdateSinceIso: string | null | undefined = isShadow ? undefined : null;
    try {
      for (const head12 of head12s) {
        this.ensureBudget(request); // D-DT9: guard before each journal read
        const built = buildMergeKey({
          repoDigest: request.repoDigest,
          pullRequest: entry.pullRequest,
          head12,
          action: 'update-branch',
          attemptOrdinal: null,
          retry: null,
        });
        if (!built.ok) {
          continue;
        }
        const baseEntries = await this.deps.journal.listForKey(built.key);
        count += countUpdateIntents(baseEntries, nowMs);

        let newestOwnEntries: readonly LaneRunJournalEntryRecord[] | null =
          !isShadow && head12 === ownHead12 && baseEntries.length > 0 ? baseEntries : null;

        if (!isShadow) {
          // Every retry ordinal is read: a gap in the chain is not the end of
          // it. A key that holds entries past a gap still counts towards the
          // hourly cap and can still be the newest key of the own head; a key
          // with no entry never becomes that newest key.
          for (let retry = 1; retry <= LANE_RUN_MAX_RETRY; retry += 1) {
            this.ensureBudget(request); // D-DT9: guard before each journal read
            const retryEntries = await this.deps.journal.listForKey(`${built.key}/r${retry}`);
            if (retryEntries.length === 0) {
              continue;
            }
            count += countUpdateIntents(retryEntries, nowMs);
            if (head12 === ownHead12) {
              newestOwnEntries = retryEntries;
            }
          }
        }

        if (!isShadow && head12 === ownHead12) {
          pendingUpdateSinceIso = pendingSinceOwnHead(newestOwnEntries);
        }
      }
    } catch (error) {
      if (error instanceof MergePassBudgetExhausted) {
        throw error; // a spent budget is the pass outcome, not an unknown count
      }
      // Not known is not "nothing pending": the head may still move. A time at the end of this pass makes the decider
      // wait before any row that could drop, park or merge the entry. The next pass reads again.
      return { updatesInLastHour: 'unknown', pendingUpdateSinceIso: isShadow ? undefined : request.deadlineIso };
    }
    return { updatesInLastHour: count, pendingUpdateSinceIso };
  }

  private report(
    entry: MergeQueueEntryRecord,
    decision: MergePassEntryDecision,
    reasonCode: string | null,
    journalKey: string | null,
  ): MergePassEntryReport {
    return {
      entryId: entry.entryId,
      head12: head12Of(entry.headOid) ?? '',
      decision,
      // Only a fixed lowercase token is ever reported; anything else is withheld.
      reasonCode: reasonCode !== null && REASON_TOKEN_PATTERN.test(reasonCode) ? reasonCode : 'unspecified',
      journalKey,
    };
  }
}

type PersistResult =
  | { readonly status: 'skipped' }
  | { readonly status: 'written'; readonly record: MergeQueueEntryRecord }
  | { readonly status: 'failed'; readonly reasonCode: string };

/**
 * The head the poster's `premerge` status was read green at: set only when the
 * policy requires `premerge`, the status is `SUCCESS` and its creator is the
 * poster identity at the entry's exact head; anything else is unknown (null).
 */
function premergeReceiptHeadOf(
  request: RunMergePassRequest,
  entry: MergeQueueEntryRecord,
  facts: MergeStepFacts,
): string | null {
  const required = request.policy.requiredContexts ?? ['gate', 'premerge'];
  const poster = request.policy.premergePosterLogin;
  if (!required.includes('premerge') || typeof poster !== 'string' || poster.length === 0) {
    return null;
  }
  if (typeof facts.contexts !== 'object' || facts.contexts === null || !('premerge' in facts.contexts)) {
    return null;
  }
  const fact = (facts.contexts as Record<string, MergeContextFact>).premerge;
  return fact.state === 'success' && premergeLoginsMatch(fact.creatorLogin, poster) ? entry.headOid : null;
}

/** Thrown inward when a read answers `budget-exhausted`; never leaves the use case. */
class MergePassBudgetExhausted extends Error {
  constructor() {
    super('merge pass budget exhausted');
    this.name = 'MergePassBudgetExhausted';
  }
}
