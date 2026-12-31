/**
 * Pure, serializable facts of the `LaneRun` aggregate (plan §3.2, "State,
 * derived first"): only what cannot be derived. There is no `state` field —
 * the run's state is a projection of attempts, the keyed journal, receipts and
 * forge evidence (K1b derives it; K1-2's decider receives it as a fact). Ids,
 * enums and numbers only, never a credential or model output. Version 1,
 * stored from the first commit (plan §5).
 */

import type { SeatPlanRole } from './value-objects/SeatPlan.vo.js';
import type { LaneRunStateValue } from './value-objects/LaneRunState.vo.js';
import type { BaseBranchValue } from './base-branch.js';
import { INITIAL_RECORD_SCHEMA_VERSION } from './record-schema-version.js';
import type { LaneRunParkFindingView } from './park-findings-view.js';
import { copyParkFinding, copyParkFindings } from './park-findings-view.js';
import type { LaneRunParkClass } from './park-class.js';
import { snapshotPlainDataRecord } from './plain-record-reads.js';
import { containsSecretShape, LANE_DIFF_SECRET_PATTERNS } from '@fleet/shared';

export const LANE_RUN_RECORD_VERSION = 1 as const;

/** Record schema version for lane-run records on disk (Q5a, D6). */
export const LANE_RUN_SCHEMA_VERSION = INITIAL_RECORD_SCHEMA_VERSION;

/** Tier 0 has no lane (fleet policy), so a run is Tier 1 or Tier 2. Tier 2 waits in awaiting-premerge. */
export const LANE_RUN_TIERS = [1, 2] as const;
export type LaneRunTier = (typeof LANE_RUN_TIERS)[number];

/** Round 0 is the first pass; rounds 1 and 2 are the two fix rounds (plan §3.2 "Rounds"). */
export const LANE_RUN_MAX_ROUND = 2;

/** How many fix rounds a run may take after a failed gate, review or CI; a seat replacement stays in its round. */
export const LANE_RUN_FIX_ROUND_LIMITS = [1, 2] as const;
export type LaneRunFixRoundLimit = (typeof LANE_RUN_FIX_ROUND_LIMITS)[number];

/** Classify a value as a fix-round limit; anything else is `undefined`, never a default. */
export function parseLaneRunFixRoundLimit(value: unknown): LaneRunFixRoundLimit | undefined {
  return value === 1 || value === 2 ? value : undefined;
}

/** The run's own limit, fixed at its start; a run recorded without one keeps `LANE_RUN_MAX_ROUND`. */
export function laneRunFixRoundLimitOf(record: Pick<LaneRunRecord, 'fixRoundLimit'>): LaneRunFixRoundLimit {
  return record.fixRoundLimit ?? LANE_RUN_MAX_ROUND;
}

/** CB41: the default CI-fix round budget when `policy.conductor.ciFixRounds` is absent. */
export const DEFAULT_CI_FIX_ROUNDS = 1;
export const LANE_RUN_MAX_ATTEMPTS = 32;

/** The supported candidate counts for an additive best-of-n fan-out. */
export const FAN_OUT_MIN_N = 2 as const;
export const FAN_OUT_MAX_N = 3 as const;

/** The supported fan-out modes for a lane run. */
export const LANE_RUN_FAN_OUT_MODES = ['off', 'best-of-n'] as const;
export type LaneRunFanOutMode = (typeof LANE_RUN_FAN_OUT_MODES)[number];


/**
 * A branch name safe for a fan-out attempt: 1..200 characters, no traversal,
 * no Git-ref-forbidden suffix, no all-digit name and no secret-shaped value.
 *
 * The name is lane-run scoped on purpose. The infrastructure adapter
 * `ForgeActionAdapter` already publishes a different helper under the name
 * `isSafeBranchName`, and the package barrel (`packages/work-execution/src/index.ts`)
 * re-exports the domain and the infrastructure barrels side by side: two
 * same-named exports would make that barrel ambiguous (TS2308) and would break
 * every consumer that imports the name from `@fleet/work-execution`.
 */
export function isSafeLaneBranchName(branch: unknown): branch is string {
  if (typeof branch !== 'string') {
    return false;
  }
  return (
    branch.length <= 200 &&
    branch.length > 0 &&
    !branch.includes('..') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock') &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) &&
    !/^\d+$/.test(branch) &&
    !containsSecretShape(branch)
  );
}

/** Classify a value as a declared lane-run fan-out mode; anything else is `undefined`. */
export function parseLaneRunFanOutMode(value: unknown): LaneRunFanOutMode | undefined {
  return value === 'off' || value === 'best-of-n' ? value : undefined;
}

/** `run-` followed by a ULID: no `/` or `@`, so it can never break a key. */
export const LANE_RUN_ID_PATTERN = /^run-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** The prefix of every branch a conducted run works on. */
export const CONDUCTOR_BRANCH_PREFIX = 'fleet/';

/** A conducted branch named after the run it was created for. */
export const LANE_RUN_BRANCH_PATTERN = /^fleet\/(run-[0-7][0-9A-HJKMNP-TV-Z]{25})$/;

const CONDUCTOR_BRANCH_MIN_LENGTH = 7;
const CONDUCTOR_BRANCH_MAX_LENGTH = 200;

/**
 * An existing `fleet/` branch a run may be started from: 7 to 200 characters,
 * a name `isSafeLaneBranchName` accepts (its character list already leaves out
 * whitespace, control characters, `\` and `@{`), no `//`, no path component
 * that starts with `.` or ends in `.lock` (git refuses both), a remainder that
 * is not all digits, and no secret-shaped value.
 * A value that is not a string is `false`; never throws. The length is checked
 * before any pattern runs.
 */
export function isSafeConductorBranch(branch: unknown): branch is string {
  if (
    typeof branch !== 'string' ||
    branch.length < CONDUCTOR_BRANCH_MIN_LENGTH ||
    branch.length > CONDUCTOR_BRANCH_MAX_LENGTH ||
    !branch.startsWith(CONDUCTOR_BRANCH_PREFIX) ||
    !isSafeLaneBranchName(branch) ||
    branch.includes('//') ||
    branch.includes('/.') ||
    branch.includes('.lock/')
  ) {
    return false;
  }
  const remainder = branch.slice(CONDUCTOR_BRANCH_PREFIX.length);
  return (
    !/^\d+$/.test(remainder) &&
    !LANE_DIFF_SECRET_PATTERNS.some((pattern) => pattern.regex.test(branch))
  );
}

/** The run id a `fleet/<runId>` branch names, else `undefined`. Never throws. */
export function resumedRunIdFromBranch(branch: unknown): string | undefined {
  return typeof branch === 'string' && LANE_RUN_BRANCH_PATTERN.test(branch)
    ? branch.slice(CONDUCTOR_BRANCH_PREFIX.length)
    : undefined;
}

/**
 * The action steps that carry a step key (plan §3.2, §3.3). `prepare` mints a fresh attempt for
 * (round, seat) (initial or fix, with the handover brief); `dispatch` starts it. The three review
 * kinds are separate steps so a brief check and a code review at one head never share a key.
 * `receive` takes the collected head of a lane repository of its own into the project's clone.
 * `reconcile` reconciles an attempt before a forced stop (K1-2b G4j); not one-way, so it may carry a retry.
 */
export const LANE_RUN_KEY_STEPS = [
  'prepare', 'dispatch', 'stop', 'collect', 'receive', 'gate', 'brief-check', 'code-review', 'pre-merge',
  'accept', 'open-pr', 'push', 'merge', 'premerge', 'merge-enqueue', 'ci', 'park', 'reconcile',
] as const;
export type LaneRunKeyStep = (typeof LANE_RUN_KEY_STEPS)[number];

/** One-way steps are never issued twice for one key and never retried under a retry key (§3.5). */
export const LANE_RUN_ONE_WAY_STEPS = ['prepare', 'dispatch', 'open-pr', 'push', 'merge', 'park'] as const satisfies readonly LaneRunKeyStep[];

/** Whether a step key carries `@<head12>`. */
export const LANE_RUN_KEY_HEAD_RULE = {
  prepare: 'absent', dispatch: 'absent', stop: 'absent', collect: 'absent', receive: 'required',
  gate: 'required', 'brief-check': 'required', 'code-review': 'required', 'pre-merge': 'required',
  accept: 'required', 'open-pr': 'required', push: 'required', merge: 'required', premerge: 'required', 'merge-enqueue': 'required', ci: 'required', park: 'absent',
  reconcile: 'absent',
} as const satisfies Record<LaneRunKeyStep, 'required' | 'absent'>;

/**
 * Whether a step key carries `/a<n>`.
 *
 * The two tables' rules: `collect` keys never carry `@<head12>` (`collect` stays
 * `'absent'` in LANE_RUN_KEY_HEAD_RULE), but since F87 they must carry the collected
 * attempt's ordinal: `<runId>/r<round>/collect/<seatIndex>/a<n>` (n 1..32). The legacy
 * ordinal-less form `<runId>/r<round>/collect/<seatIndex>` is still *read* by the
 * parser for journals written before this change, but is no longer buildable.
 */
export const LANE_RUN_KEY_ATTEMPT_RULE = {
  prepare: 'required', dispatch: 'required', stop: 'absent', collect: 'required', receive: 'required',
  gate: 'absent', 'brief-check': 'absent', 'code-review': 'absent', 'pre-merge': 'absent',
  accept: 'absent', 'open-pr': 'absent', push: 'absent', merge: 'absent', premerge: 'absent', 'merge-enqueue': 'absent', ci: 'absent', park: 'absent',
  reconcile: 'absent',
} as const satisfies Record<LaneRunKeyStep, 'required' | 'absent'>;

/** Why a StopAttempt for a run was refused (plan §3.8 "refused: its reason carrying the refusal's typed reason"). */
export const RUN_STOP_REFUSAL_KINDS = [
  'attempt-missing', 'attempt-terminal', 'runner-unavailable', 'runner-refused', 'other',
] as const;
export type RunStopRefusalKind = (typeof RUN_STOP_REFUSAL_KINDS)[number];

/** The receive refusals that say something about what the lane made; the lane has to change first. */
export const LANE_RECEIVE_CONTENT_REFUSALS = [
  'commit-missing', 'not-a-commit', 'no-new-commit', 'not-on-base', 'not-a-fast-forward', 'incomplete', 'objects-refused',
  'too-large', 'not-a-lane-repository',
  'lane-head-moved', // the lane's checked-out commit is not the collected one
] as const;
/** Why a lane's collected head was not received into the clone; the rest are about the clone, the record or the request. */
export const LANE_RECEIVE_REFUSALS = [
  ...LANE_RECEIVE_CONTENT_REFUSALS,
  'invalid-request', 'clone-config-untrusted', 'outside-worktree-root', 'branch-in-use', 'base-differs', 'lane-not-known',
  'branch-not-updated',
  'replace-unfinished', // the record names a replacement whose end is not recorded
  'other',
] as const;
export type LaneReceiveRefusal = (typeof LANE_RECEIVE_REFUSALS)[number];

/** Plan §3.6 and §3.8, then four K1 additions the §3.2 exits need (each documented on its line). */
export const LANE_RUN_PARK_REASONS = [
  'one-way-door', 'seat-plan-exhausted', 'fix-seats-exhausted', 'blocker-after-round-2', 'ambiguous', 'artifacts-unsealed',
  'cost-ceiling', 'ci-failed-no-rounds', 'branch-behind', 'review-seat-unavailable', 'escalation-seat-unavailable', 'halted',
  'stop-unconfirmed',
  'stop-refused',        // §3.8 row "refused": the qualifier is the RunStopRefusalKind
  'acceptance-rejected', // §3.2 accepting → parked: AssessHeadAcceptance rejected at the head
  'step-refused',        // a keyed action was refused (prepare, collect, gate, accept, open-pr, push, merge); qualifier = the step
  'owner-merge',         // merging without a policy grant (auto-merge off or not eligible): the owner merges
  'fix-no-progress',     // a fix attempt collected at its prior's head: no change to gate or review
  'gate-infrastructure', // the gate toolchain itself is missing (exit 127): park immediately, a resume re-gates
  'no-worktree',         // PF2: an active run whose recorded worktree is absent on its host, or never recorded past the grace window
  'gate-unrelated',      // GT2b: a gate whose failing test files are all outside the owned paths (or quarantined) still fails after one targeted rerun
  'base-refresh-needed', // BASE1b: a gate failed only outside the owned paths while main moved; a resume refreshes the branch from main
  'base-refresh-conflict', // BASE1b: the refresh from main conflicted; stays parked for the owner
  'second-review-unavailable', // CB21: acceptance needs a second review of a clean large diff and no other eligible reviewer seat exists
  'intent-key-spent',    // CB26: a step's intent key was refused duplicate-key on several consecutive passes; the key can never be re-appended
  'stale-base',          // CRI C6: the reviewer's workspace base is not the run's recorded base on two consecutive reviews of one head
  'ci-unreadable',       // CB16: the head's CI state read `unknown` on too many consecutive passes, or the forge named nothing that failed when a CI fix round was prepared
  'diff-too-large',      // a required reviewer role has no seat that can take the collected head's review prompt; parked right after collect
  'receive-refused',     // the collected head was not received into the clone; the qualifier is the LaneReceiveRefusal
] as const;
export type LaneRunParkReason = (typeof LANE_RUN_PARK_REASONS)[number];

/** What `parked.qualifier` holds for each reason. */
export const LANE_RUN_PARK_QUALIFIER = {
  'one-way-door': 'none',
  'seat-plan-exhausted': 'none',
  'fix-seats-exhausted': 'none',
  'blocker-after-round-2': 'none',
  ambiguous: 'step',
  'artifacts-unsealed': 'none',
  'cost-ceiling': 'none',
  'ci-failed-no-rounds': 'none',
  'branch-behind': 'none',
  'review-seat-unavailable': 'none',
  'escalation-seat-unavailable': 'none',
  halted: 'none',
  'stop-unconfirmed': 'none',
  'stop-refused': 'stop-refusal',
  'acceptance-rejected': 'none',
  'step-refused': 'step',
  'owner-merge': 'none',
  'fix-no-progress': 'none',
  'gate-infrastructure': 'none',
  'no-worktree': 'none',
  'gate-unrelated': 'none',
  'base-refresh-needed': 'none',
  'base-refresh-conflict': 'none',
  'ci-unreadable': 'none',
  'stale-base': 'none',
  'intent-key-spent': 'none',
  'second-review-unavailable': 'none',
  'diff-too-large': 'none',
  'receive-refused': 'receive-refusal',
} as const satisfies Record<LaneRunParkReason, 'none' | 'step' | 'stop-refusal' | 'receive-refusal'>;

export interface LaneRunParkRecord {
  readonly reason: LaneRunParkReason;
  /** A LaneRunKeyStep (`ambiguous`, `step-refused`), a RunStopRefusalKind (`stop-refused`), a LaneReceiveRefusal (`receive-refused`), else null. */
  readonly qualifier: string | null;
  /** The state `conductor resume` or the owner's answer returns to (one of LANE_RUN_RESUMABLE_STATES). */
  readonly parkedFrom: LaneRunStateValue;
  /** The keyed owner question, once asked; null when none is (e.g. stop-unconfirmed, halted). */
  readonly questionId: string | null;
  /**
   * The bounded findings snapshot of the failed code review at the parked head,
   * frozen when the park is raised so repair and every retry reuse the same
   * snapshot (GB2 correction 2); absent on records written before GB2 and for
   * non-blocker parks.
   */
  readonly findings?: readonly LaneRunParkFindingView[] | null;
  /**
   * PT1a: why the run is parked, set when the park is raised (`classifyPark`); absent on records
   * written before PT1a, which read as `other` through `parkClassOf`.
   */
  readonly class?: LaneRunParkClass;
}

/**
 * Fresh plain park record; findings (when present) is a fresh array of fresh,
 * frozen finding objects.
 */
export function copyParkRecord(parked: LaneRunParkRecord | null): LaneRunParkRecord | null {
  if (parked === null) {
    return null;
  }
  if (parked.findings === undefined) {
    return { ...parked };
  }
  return {
    ...parked,
    findings: copyParkFindings(parked.findings),
  };
}

/**
 * R7b2a: the seat escalation `checkParkEscalation` decided, kept on the run record from the
 * `parked → fixing` escalation until the escalation attempt is dispatched (or the run re-parks).
 * `seat` is the configured escalation seat, `freshSession` is always `true` (the escalation
 * attempt never resumes the parked session) and `findings` are the park's bounded findings
 * (possibly none) handed to the seat.
 */
export interface LaneRunSeatEscalationRecord {
  readonly seat: string;
  readonly freshSession: true;
  readonly findings: readonly LaneRunParkFindingView[];
}

/** Fresh plain copy of a seat escalation; `null` and absent are returned as they are. */
export function copySeatEscalation(escalation: LaneRunSeatEscalationRecord | null): LaneRunSeatEscalationRecord | null;
export function copySeatEscalation(
  escalation: LaneRunSeatEscalationRecord | null | undefined,
): LaneRunSeatEscalationRecord | null | undefined;
export function copySeatEscalation(
  escalation: LaneRunSeatEscalationRecord | null | undefined,
): LaneRunSeatEscalationRecord | null | undefined {
  if (escalation === undefined || escalation === null) {
    return escalation;
  }
  return {
    seat: escalation.seat,
    freshSession: true,
    findings: escalation.findings.map(copyParkFinding),
  };
}

/** The driver's lease on this run (K3 takes and renews it by CAS with a fencing revision). */
export interface LaneRunLeaseRecord {
  readonly holderId: string;
  readonly fence: number;
  readonly leaseUntilIso: string;
}

/** The seat index each role last used in this run; null before its first use (D8). */
export type LaneRunCursorsRecord = { readonly [role in SeatPlanRole]: number | null };

/**
 * How a run came to be (CO28, D-R8): `started` runs are created by `conductor start` and enter
 * `dispatching`; `adopted` runs are created by `AdoptLane` from a verified save or a clean commit and
 * enter `collecting`. A record without the field reads as `started`; any other present value is refused.
 */
export const LANE_RUN_PROVENANCES = ['started', 'adopted'] as const;
export type LaneRunProvenance = (typeof LANE_RUN_PROVENANCES)[number];

/** Classify a value as a declared provenance; anything else is `undefined`, never a default. */
export function parseLaneRunProvenance(value: unknown): LaneRunProvenance | undefined {
  return value === 'started' || value === 'adopted' ? value : undefined;
}

/**
 * The provenance of a stored run (D-R8): absent or `undefined` reads as `started`; a declared value reads as
 * itself; anything else (null, empty, unknown string, number, a non-record, a throwing getter) is `unknown`.
 * Own property only, so an inherited `provenance` never labels a record. Total: never throws.
 */
export function resolveLaneRunProvenance(record: unknown): LaneRunProvenance | 'unknown' {
  try {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      return 'unknown';
    }
    if (!Object.hasOwn(record, 'provenance')) {
      return 'started';
    }
    const value: unknown = (record as { readonly provenance?: unknown }).provenance;
    if (value === undefined) {
      return 'started';
    }
    return parseLaneRunProvenance(value) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The review steps that carry a transport-retry counter (AB-TP4A). The counter is
 * parked on the run record and cleared whenever the run parks or is resumed.
 */
export const LANE_RUN_REVIEW_RETRY_STEPS = ['brief-check', 'code-review', 'pre-merge'] as const;
export type LaneRunReviewRetryStep = (typeof LANE_RUN_REVIEW_RETRY_STEPS)[number];

export interface LaneRunReviewRetryRecord {
  readonly step: LaneRunReviewRetryStep;
  readonly head12: string;
  readonly count: number;
  readonly nextRetryAtIso: string;
  /**
   * CB43: the pass clock of the first busy/transport result of this streak (same step and head).
   * The run parks `review-seat-unavailable` only once the streak has lasted the policy window.
   * Absent on a record written before CB43; that reads as an unknown start (never a window park).
   */
  readonly firstBusyAtIso?: string;
}

/**
 * CB16: the consecutive `unknown` CI reads recorded so far at one head. The counter lives on the run
 * record (the only durable state the pure decider reads), is reset by any known read and cleared by a
 * park, so a resumed run starts counting again.
 */
export interface LaneRunCiUnreadableRecord {
  readonly head12: string;
  /** Saturates at `CI_UNREADABLE_COUNT_CAP`. */
  readonly count: number;
  /** The pass clock of the first `unknown` read of this streak (injected at the use-case layer); absent on the earlier `{ head12, count }` shape, which reads as an unknown start. */
  readonly firstUnknownAtIso?: string;
}

export const CI_UNREADABLE_COUNT_CAP = 1000;
/** CB16: unknown CI reads at one head needed before the run may park `ci-unreadable`. */
export const CI_UNKNOWN_MAX_READS = 10;
/**
 * CB16: and the streak must also have lasted this long (a policy constant: no policy home for decider
 * limits exists). Reads alone are not enough: a wait polls as fast as every 10 s, and transient
 * `unknown` reads (no checks registered yet, a brief API failure) are normal right after a push.
 */
export const CI_UNKNOWN_MIN_WINDOW_MS = 20 * 60 * 1000;

/** How long a run waits for the checks of its head in CI: a slow gate for CI's `gate`, or `watching-ci` for the checks beside a quality failure. */
export const CI_SUITE_WAIT_LIMIT_MINUTES = 45;

/**
 * Whether the wait for CI that began at `sinceIso` has reached `CI_SUITE_WAIT_LIMIT_MINUTES` at `nowMs`. A start
 * or a time that cannot be read ends the wait instead of extending it for ever. Pure; never throws.
 */
export function ciWaitLimitReached(sinceIso: string | null | undefined, nowMs: number): boolean {
  const waitedMs = nowMs - Date.parse(sinceIso ?? '');
  return Number.isNaN(waitedMs) || waitedMs >= CI_SUITE_WAIT_LIMIT_MINUTES * 60_000;
}

/**
 * Whether this `unknown` read at `head12` exhausts the allowance: the reads recorded before it plus
 * this one reach `CI_UNKNOWN_MAX_READS` AND the streak began at least `CI_UNKNOWN_MIN_WINDOW_MS`
 * before `nowMs`. Pure; never throws; false for any malformed counter.
 */
export function ciUnreadableExhausted(record: unknown, head12: string | null, nowMs: number): boolean {
  try {
    if (head12 === null || !Number.isFinite(nowMs)) {
      return false;
    }
    if (ciUnreadableCountOf(record, head12) + 1 < CI_UNKNOWN_MAX_READS) {
      return false;
    }
    const recordSnapshot = snapshotPlainDataRecord(record);
    const counter = snapshotPlainDataRecord(recordSnapshot?.ciUnreadable);
    const first = typeof counter?.firstUnknownAtIso === 'string' ? Date.parse(counter.firstUnknownAtIso) : Number.NaN;
    return Number.isFinite(first) && nowMs - first >= CI_UNKNOWN_MIN_WINDOW_MS;
  } catch {
    return false;
  }
}

/** The recorded consecutive `unknown` CI reads at `head12`; 0 for an absent, null, malformed or other-head counter. Never throws. */
export function ciUnreadableCountOf(record: unknown, head12: string | null): number {
  try {
    if (head12 === null || typeof record !== 'object' || record === null || Array.isArray(record)) {
      return 0;
    }
    if (!Object.hasOwn(record, 'ciUnreadable')) {
      return 0;
    }
    const recordSnapshot = snapshotPlainDataRecord(record);
    if (recordSnapshot === null) {
      return 0;
    }
    const counter = snapshotPlainDataRecord(recordSnapshot.ciUnreadable);
    if (counter === null || counter.head12 !== head12) {
      return 0;
    }
    const count: unknown = counter.count;
    return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && count <= CI_UNREADABLE_COUNT_CAP ? count : 0;
  } catch {
    return 0;
  }
}

/**
 * The run's outstanding review-transport retry, if any (AB-TP4A): `null` reads as
 * "no retry outstanding"; absent reads the same way for records written before
 * this field existed.
 */
export function reviewTransportRetryCountOf(
  record: unknown,
  step?: LaneRunReviewRetryStep,
  head12?: string,
): number {
  try {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      return 0;
    }
    if (!Object.hasOwn(record, 'reviewTransportRetry')) {
      return 0;
    }
    // Snapshot through the existing codec: a hostile accessor, symbol key or
    // non-enumerable key anywhere on the record or the retry returns 0, and
    // no getter is ever invoked (AB-TP4A, hostile-input ratchet).
    const recordSnapshot = snapshotPlainDataRecord(record);
    if (recordSnapshot === null) {
      return 0;
    }
    const retry = snapshotPlainDataRecord(recordSnapshot.reviewTransportRetry);
    if (retry === null) {
      return 0;
    }
    const count: unknown = retry.count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 100) {
      return 0;
    }
    if (step !== undefined && retry.step !== step) {
      return 0;
    }
    if (head12 !== undefined && retry.head12 !== head12) {
      return 0;
    }
    return count;
  } catch {
    return 0;
  }
}

/** Serializable snapshot of the LaneRun aggregate (version 1). */
export interface LaneRunRecord {
  readonly version: typeof LANE_RUN_RECORD_VERSION;
  readonly runId: string;
  readonly workOrderId: string;
  readonly tier: LaneRunTier;
  /** sha256 hex of the frozen SeatPlan's canonical JSON (computed outside the domain). */
  readonly seatPlanRef: string;
  readonly cursors: LaneRunCursorsRecord;
  /** 0 first pass; 1 and 2 the fix rounds. Raised when a later round's dispatch intent is recorded. */
  readonly round: number;
  /** Every attempt of the run, oldest first. */
  readonly attemptIds: readonly string[];
  readonly prNumber: number | null;
  readonly parked: LaneRunParkRecord | null;
  /** Parks so far, the current one included: `<n>` of `<runId>/park/<n>/resume@web`. */
  readonly parkCount: number;
  readonly lease: LaneRunLeaseRecord | null;
  /** CAS revision of this record; a resume or stop from the web carries it as expectedRevision. */
  readonly revision: number;
  /** The policy revision the run started under; a merge's journal entry names it (plan §5). */
  readonly runPolicyRevision: string;
  /**
   * The run's worktree branch (`fleet/<runId>` by K7-D7), recorded at start so forge
   * acts and reads name the branch the run created; absent on records written before
   * KF-5a (readers fall back to the worktree path's last segment).
   */
  readonly branchName?: string;
  /**
   * The run's base branch, copied from the work order at `conductor start`
   * (lane CB1); a later work-order edit never rewrites a started run.
   * Optional on records written before CB1 — read it through
   * `resolveLaneRunBaseBranch`, which treats an absent value as `main`.
   */
  readonly baseBranch?: BaseBranchValue;
  /**
   * How the run was created (CO28, D-R8). Absent on every record written before CO28 and read as
   * `started` through `resolveLaneRunProvenance`; an adopted run entered `collecting` without a dispatch.
   */
  readonly provenance?: LaneRunProvenance;
  /**
   * The earlier run whose branch this run resumed from, when it was started as
   * a salvage of that run. Absent for every run not started from an existing branch.
   */
  readonly resumedFromRunId?: string;
  /**
   * How many fix rounds this run may take, fixed at its start from the brief or
   * `policy.conductor.reviewFixRounds`; absent reads as `LANE_RUN_MAX_ROUND` (`laneRunFixRoundLimitOf`).
   */
  readonly fixRoundLimit?: LaneRunFixRoundLimit;
  /** The additive fan-out mode; absent or `off` means no fan-out was requested. */
  readonly fanOut?: LaneRunFanOutMode;
  /** The candidate count for a best-of-n fan-out: 2 or 3. */
  readonly fanOutN?: number;
  /** The positive USD budget for a best-of-n fan-out. */
  readonly fanOutBudgetUsd?: number;
  /** The winning attempt id, or null while no winner is recorded. */
  readonly fanOutWinnerAttemptId?: string | null;
  /** Record schema version on disk (Q5a, D6); absent reads as 1. */
  readonly schemaVersion?: number;
  /**
   * The run's outstanding review-transport retry (AB-TP4A); `null` or absent reads as
   * none. Cleared whenever the run parks or is resumed. Read through
   * `reviewTransportRetryCountOf`.
   */
  readonly reviewTransportRetry?: LaneRunReviewRetryRecord | null;
  /**
   * R7b2a: the seat escalation decided when a park at round 2 was escalated (`tryEscalatePark`);
   * `null` or absent reads as none. Cleared when the escalation attempt is dispatched and whenever
   * the run re-parks, so a failed escalation round can never carry it into a second escalation.
   */
  readonly seatEscalation?: LaneRunSeatEscalationRecord | null;
  /** CB16: consecutive `unknown` CI reads at one head; `null` or absent reads as none. Read through `ciUnreadableCountOf`. */
  readonly ciUnreadable?: LaneRunCiUnreadableRecord | null;
}
