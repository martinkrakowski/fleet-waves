/**
 * LaneRunParkNoticeAdapter implements LaneRunParkNoticePort by delegating
 * in-process to operator-coordination's RecordAttentionItemPort,
 * AskOwnerQuestionPort and FindOwnerQuestionByKeyPort, bound by the
 * composition root (same delegate pattern as ActionAuthorizationAdapter).
 *
 * The attention body and the owner question's title, body, options and
 * recommendation are fixed text naming the reason code; never lane output,
 * never free text from the caller. Reasons and qualifiers are codes only.
 * Unbound delegates refuse as `not-configured`; a thrown or refused delegate
 * answer is `unreadable`, never a guess.
 */

import type {
  OwnerQuestionBlockRecord,
  OwnerQuestionDefaultAnswerRecord,
  OwnerQuestionOptionRecord,
  OwnerQuestionRecommendationRecord,
} from '@fleet/operator-coordination';

import { types } from 'node:util';

import { agyGuardCheckText, readAgyGuardChecks } from '../../domain/agy-guard-check.js';
import { LANE_RUN_PARK_REASONS } from '../../domain/lane-run-records.js';
import { boundedParkCauses, PARK_CAUSE_ESCALATION_TOKENS, PARK_CAUSES_STATES, parkCauseLine, parkCausesStateText, parkCauseText, parkReasonHasCauses } from '../../domain/park-causes.js';
import type { ParkCause, ParkCausesState } from '../../domain/park-causes.js';
import { CHECKS_DID_NOT_FINISH } from '../../domain/park-label.js';
import { boundedFindingsView, PARK_FINDINGS_MAX_COUNT } from '../../domain/park-findings-view.js';
import type { LaneRunParkFindingView } from '../../domain/park-findings-view.js';

import type {
  LaneRunParkFindResult,
  LaneRunParkNoticePort,
  LaneRunParkNoticeResult,
  LaneRunParkQuestionState,
  LaneRunParkRequest,
  LaneRunPremergeWaitClearRequest,
  LaneRunPremergeWaitRequest,
} from '../../application/ports/out/LaneRunParkNoticePort.out-port.js';

/** Supplier-side delegates; the composition root binds the real use cases. */
export interface LaneRunParkNoticeDelegate {
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly clearAttentionItem?: (request: unknown, via: string, actor: string) => Promise<unknown>;
  readonly askOwnerQuestion?: (request: unknown) => Promise<unknown>;
  readonly findOwnerQuestionByKey?: (request: {
    idempotencyKey: string;
  }) => Promise<unknown>;
  readonly recordOwnerItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly pullRequestState?: (request: {
    readonly projectId: string;
    readonly repository: string;
    readonly number: number;
  }) => Promise<unknown>;
}

/** The attention kind every conductor park notice carries. */
export const PARK_ATTENTION_KIND = 'conductor-park';

/** The attention kind of the notice a Tier 2 run raises while it waits at `premerge-pending`. */
export const PREMERGE_WAIT_ATTENTION_KIND = 'conductor-premerge-wait';

/** The actor the conductor raises park notices as. */
export const PARK_ACTOR = 'conductor';

/** The reasons whose owner question the conductor fixes the text of. */
export const PARK_QUESTION_REASONS: readonly string[] = [
  'one-way-door',
  'owner-merge',
  'blocker-after-round-2',
  'seat-plan-exhausted',
  'fix-seats-exhausted',
  'escalation-seat-unavailable',
  'fix-no-progress',
  'ambiguous',
];

/** Stopping a run parked for one of these only leaves it parked, so that answer is harmless when nobody gives one. */
export const PARK_STOP_DEFAULT_REASONS: readonly string[] = [
  'blocker-after-round-2',
  'seat-plan-exhausted',
];

/** The exact head a premerge-wait notice names: 40 lowercase hex characters, never a prefix. */
const HEAD_SHA_40 = /^[0-9a-f]{40}$/;

/** Upper bound on a request id string; the attention store enforces its own, tighter shapes. */
const WAIT_ID_MAX_CHARS = 256;

/** A run id is quoted into the notice's command text, so it is a plain token: no space, quote or shell character. */
const WAIT_RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Bounds the per-instance ordinal memory: runs remembered, and heads remembered per run. */
const WAIT_ORDINAL_MAX_RUNS = 256;
const WAIT_ORDINAL_MAX_HEADS = 64;

/**
 * How many earlier heads a stored summary names, so a fresh instance can tell an old head from a new
 * one. Full 40-hex heads only (a prefix could not tell two heads apart), so the count is bounded by
 * the attention summary's character limit: 12 heads is 492 characters beside a fixed text of about
 * 400. A run that has left more than 12 heads names only the latest 12; a head older than those is
 * indistinguishable from a new one to a fresh instance, a bounded and accepted limit.
 */
const WAIT_EARLIER_HEADS_MAX = 12;

/** Lowercase code shape a qualifier must match when present. */
const QUALIFIER_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Fixed title and body per reason code; the codes decide, never lane output. */
function questionTexts(
  reason: string,
  request: LaneRunParkRequest,
): { readonly title: string; readonly body: string } {
  const coordinates = `run ${request.runId} of work order ${request.workOrderId} in project ${request.projectId}`;
  switch (reason) {
    case 'one-way-door':
      return {
        title: `Lane run parked: one-way door (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The run reached a one-way door. Choose stop or leave.`,
      };
    case 'owner-merge':
      return {
        title: `Lane run parked: owner merge (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. Automatic merge is off for this run, so the owner merges by hand. Choose resume or stop.`,
      };
    case 'blocker-after-round-2':
      return {
        title: `Lane run parked: no fix round left (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The run used its fix rounds and still has open findings. Cut the unit smaller: start the next brief from the open findings and causes below. Choose resume or stop.`,
      };
    case 'seat-plan-exhausted':
      return {
        title: `Lane run parked: seat plan exhausted (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The seat plan has no remaining seat for the run. Choose resume or stop.`,
      };
    case 'fix-seats-exhausted':
      return {
        title: `Lane run parked: fix seats exhausted (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. Every fix seat in the plan has been tried this round (a seat that made no progress is not tried again). A resume would fail at once: rescue the branch or stop the run.`,
      };
    case 'escalation-seat-unavailable':
      return {
        title: `Lane run parked: escalation seat unavailable (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The run was escalated to a seat that no longer exists. A resume would park again: stop the run.`,
      };
    case 'fix-no-progress':
      return {
        title: `Lane run parked: fix made no progress (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. A fix attempt was collected at its prior attempt's head, so it changed nothing to gate or review. A resume would park again: stop the run and start a new one.`,
      };
    case 'ambiguous':
      return {
        title: `Lane run parked: ambiguous outcome (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The run reached an ambiguous outcome that requires an owner decision before continuing. Choose resume or stop.`,
      };
    default:
      throw new Error(`unknown park reason code: ${reason}`);
  }
}

const PARK_OPTIONS: readonly OwnerQuestionOptionRecord[] = [
  { id: 'resume', label: 'Resume the run', consequence: 'The lane run continues from its parked state.' },
  { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops and stays parked.' },
];

const PARK_RECOMMENDATION: OwnerQuestionRecommendationRecord = {
  optionId: 'resume',
  because: 'The parked run should continue once the owner has seen the notice.',
};

/**
 * A resume of a run parked for `one-way-door`, `fix-no-progress`, `fix-seats-exhausted` or `escalation-seat-unavailable`
 * cannot work, so it is not offered. A question needs two options: `leave` is the second one and changes nothing.
 */
const CANNOT_CONTINUE_OPTIONS: readonly OwnerQuestionOptionRecord[] = [
  { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops; its work order is released once no slot or other run still holds it, and the lane is re-run under a new work order.' },
  { id: 'leave', label: 'Leave the run parked', consequence: 'Nothing changes; the work order stays held until the run is stopped.' },
];

/** Why stop is recommended, per reason that offers no resume. */
const CANNOT_CONTINUE_BECAUSE: ReadonlyMap<string, string> = new Map([
  ['one-way-door', 'A resume is refused at a one-way door; the decision itself is made outside this question.'],
  ['fix-no-progress', 'A resume re-collects the same unchanged head and parks again.'],
  ['fix-seats-exhausted', 'Every fix seat in the plan was tried this round; a resume would fail at once.'],
  ['escalation-seat-unavailable', 'The escalation seat no longer exists, so a resume parks again.'],
]);

/** What the question does at expiry: apply `stop` for the closed list, else escalate the recommendation. */
export function parkDefaultAnswer(reason: string, recommendedOptionId: string): OwnerQuestionDefaultAnswerRecord {
  return PARK_STOP_DEFAULT_REASONS.includes(reason)
    ? { optionId: 'stop', atExpiry: 'apply' }
    : { optionId: recommendedOptionId, atExpiry: 'escalate' };
}

/** Map an owner-question record's state onto the conductor's three read states; null for unknown states. */
function parkState(state: unknown): LaneRunParkQuestionState | null {
  switch (state) {
    case 'open':
      return 'open';
    case 'expired':
      return 'expired';
    case 'answered':
    case 'acknowledged':
    case 'rejected':
      return 'answered';
    default:
      return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A plain object: prototype `Object.prototype` or `null`, never an array or a class instance. */
function isStrictPlainObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The own data property `key` of `source`; undefined for a missing key (an inherited one included) or an accessor. */
function ownDataValue(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) {
    return undefined;
  }
  return descriptor.value;
}

function waitIdOf(value: unknown): string | null {
  return typeof value === 'string' && value.length >= 1 && value.length <= WAIT_ID_MAX_CHARS ? value : null;
}

/** The request as validated own data, or null for anything else; never throws and never runs a getter. */
function readPremergeWaitRequest(raw: unknown): LaneRunPremergeWaitRequest | null {
  try {
    if (!isStrictPlainObject(raw)) {
      return null;
    }
    const projectId = waitIdOf(ownDataValue(raw, 'projectId'));
    const workOrderId = waitIdOf(ownDataValue(raw, 'workOrderId'));
    const runId = waitIdOf(ownDataValue(raw, 'runId'));
    const prNumber = ownDataValue(raw, 'prNumber');
    const headSha = ownDataValue(raw, 'headSha');
    if (
      projectId === null ||
      workOrderId === null ||
      runId === null ||
      !WAIT_RUN_ID_SHAPE.test(runId) ||
      typeof headSha !== 'string' ||
      !HEAD_SHA_40.test(headSha) ||
      !(prNumber === null || (typeof prNumber === 'number' && Number.isSafeInteger(prNumber) && prNumber >= 1))
    ) {
      return null;
    }
    return { projectId, workOrderId, runId, prNumber, headSha };
  } catch {
    return null;
  }
}

function readPremergeWaitClearRequest(raw: unknown): LaneRunPremergeWaitClearRequest | null {
  try {
    if (!isStrictPlainObject(raw)) {
      return null;
    }
    const projectId = waitIdOf(ownDataValue(raw, 'projectId'));
    const runId = waitIdOf(ownDataValue(raw, 'runId'));
    return projectId === null || runId === null ? null : { projectId, runId };
  } catch {
    return null;
  }
}

/** The head, earlier heads, ordinal and state of the stored premerge-wait answer, or null when the answer carries none. */
function storedWaitOf(answer: Record<string, unknown>): {
  readonly headSha: string;
  readonly earlier: readonly string[];
  readonly ordinal: number;
  readonly state: string;
} | null {
  const item = answer.item;
  if (!isPlainObject(item) || typeof item.summary !== 'string') {
    return null;
  }
  const head = / at head ([0-9a-f]{40}):/.exec(item.summary);
  const ordinal = / \(wait (\d+)\)\.$/.exec(item.summary);
  if (head === null || ordinal === null) {
    return null;
  }
  const earlier = / \(earlier heads: ((?:[0-9a-f]{40})(?: [0-9a-f]{40})*)\) \(wait \d+\)\.$/.exec(item.summary);
  return {
    headSha: head[1],
    earlier: earlier === null ? [] : earlier[1].split(' '),
    ordinal: Number.parseInt(ordinal[1], 10),
    state: typeof item.state === 'string' ? item.state : 'unknown',
  };
}

function questionIdOf(answer: unknown): string | undefined {
  if (isPlainObject(answer) && isPlainObject(answer.question) && typeof answer.question.questionId === 'string') {
    return answer.question.questionId;
  }
  return undefined;
}

/**
 * The fixed-format findings block appended to the blocker-after-round-2 owner
 * question body, one line per bounded finding: `- [<severity>] <summary>`,
 * with ` (<filePath>:<line>)` appended only when both are non-null (GB2
 * correction 4). Re-applies the bounded view's caps defensively; empty when
 * there is nothing to show.
 */
function findingsBodyBlock(findings: readonly LaneRunParkFindingView[] | undefined): string {
  const bounded = boundedFindingsView(findings).slice(0, PARK_FINDINGS_MAX_COUNT);
  if (bounded.length === 0) {
    return '';
  }
  const lines = bounded.map((finding) => {
    const location =
      finding.filePath !== null && finding.line !== null
        ? ` (${finding.filePath}:${finding.line})`
        : '';
    return `- [${finding.severity}] ${finding.summary}${location}`;
  });
  return '\n' + lines.join('\n');
}

/** The re-checked causes of a request for a covered reason: a state, its causes and an allow-listed escalation code. */
function causesOfRequest(request: LaneRunParkRequest): {
  readonly state: ParkCausesState;
  readonly causes: readonly ParkCause[];
  readonly escalation: string | null;
} | null {
  if (!parkReasonHasCauses(request.reason)) {
    return null;
  }
  // A request that carries neither a state nor causes predates this field and keeps today's text byte for byte;
  // the conductor's own notice always states one, and a stated value outside the closed set reads unreadable.
  if (request.causesState === undefined && request.causes === undefined) {
    return null;
  }
  // Only an absent value (undefined) takes the default; an explicit null or any other value is stated and checked.
  const stated: unknown = request.causesState === undefined ? 'listed' : request.causesState;
  const state: ParkCausesState = typeof stated === 'string' && (PARK_CAUSES_STATES as readonly string[]).includes(stated)
    ? (stated as ParkCausesState)
    : 'unreadable';
  if (state !== 'listed') {
    return { state, causes: [], escalation: null };
  }
  const causes = boundedParkCauses(request.causes, types.isProxy);
  const escalation = typeof request.escalation === 'string' && PARK_CAUSE_ESCALATION_TOKENS.includes(request.escalation)
    ? request.escalation
    : null;
  // A listed state with nothing that survives the re-check is never shown as none.
  return causes.length === 0 && escalation === null
    ? { state: 'unreadable', causes, escalation }
    : { state, causes, escalation };
}

/**
 * The causes block appended to a park's owner question body: one fixed line per re-bounded cause
 * (`- cause: <text>`) and one for a refused escalation, or one fixed line naming why there is none (none
 * recorded, could not be read, not available). A blocker park with no findings says so first. Empty for a
 * reason that carries no causes.
 */
function causesBodyBlock(request: LaneRunParkRequest, hasFindings: boolean): string {
  const read = causesOfRequest(request);
  if (read === null) {
    return '';
  }
  const lead = request.reason === 'blocker-after-round-2' && !hasFindings ? 'no review findings; ' : '';
  if (read.state !== 'listed') {
    return `\n${lead}${parkCausesStateText(read.state)}`;
  }
  const lines = read.causes.map(parkCauseLine);
  if (read.escalation !== null) {
    lines.push(`- escalation refused: ${read.escalation}`);
  }
  return `\n${lead}last refusals:\n` + lines.join('\n');
}

/** What to do next when a run ended at its fix-round limit; empty for every other reason, and when checks did not finish. */
function smallerUnitPart({ reason, qualifier }: Pick<LaneRunParkRequest, 'reason' | 'qualifier'>): string {
  if (qualifier === CHECKS_DID_NOT_FINISH) {
    return '; CI checks did not finish';
  }
  return reason === 'blocker-after-round-2' || reason === 'ci-failed-no-rounds'
    ? '; no fix round left, cut the unit smaller'
    : '';
}

/** The attention summary's causes part, placed before the occurrence suffix. */
function causesSummaryPart(request: LaneRunParkRequest): string {
  const read = causesOfRequest(request);
  if (read === null) {
    return '';
  }
  if (read.state !== 'listed') {
    return '; ' + parkCausesStateText(read.state);
  }
  const parts = read.causes.map(parkCauseText);
  if (read.escalation !== null) {
    parts.push(`escalation refused: ${read.escalation}`);
  }
  return '; causes: ' + parts.join('; ');
}

/** The attention summary's guard part: the call point, the exit code and the failed checks, re-read as closed codes. */
function guardSummaryPart(request: LaneRunParkRequest): string {
  const [check] = readAgyGuardChecks([request.agyGuardCheck]) ?? [];
  if (check === undefined || check.outcome === 'clean') {
    return '';
  }
  return `; agy guard check ${check.callPoint === 'before-run' ? 'before' : 'after'} the run: ${check.outcome} (${agyGuardCheckText(check)})`;
}

/** The wait ordinals this instance assigned to one run, per full head sha in first-seen order. */
interface RunWaitOrdinals {
  highest: number;
  readonly heads: Map<string, number>;
}

export class LaneRunParkNoticeAdapter implements LaneRunParkNoticePort {
  /**
   * Per run, the ordinal first assigned to each full head sha. The summary
   * names it as ` (wait N).`, so the attention store can tell a head the run
   * already left (`A -> B -> A`) from a new one: a lower ordinal never
   * refreshes or reopens a newer item. Keyed on the full 40-hex head only. The
   * memory lives as long as the instance; a head this instance has not seen
   * takes the next ordinal after the stored item's (see below).
   */
  private readonly waitOrdinals = new Map<string, RunWaitOrdinals>();

  constructor(private readonly delegate?: LaneRunParkNoticeDelegate) {}

  /** The ordinal held for the head, first assigning the next one; `above` forces it past a stored ordinal. */
  private waitOrdinalOf(runKey: string, headSha: string, above?: number): number {
    let run = this.waitOrdinals.get(runKey);
    if (run === undefined) {
      run = { highest: 0, heads: new Map() };
      this.waitOrdinals.set(runKey, run);
      if (this.waitOrdinals.size > WAIT_ORDINAL_MAX_RUNS) {
        const oldest = this.waitOrdinals.keys().next().value;
        if (oldest !== undefined) {
          this.waitOrdinals.delete(oldest);
        }
      }
    }
    const known = run.heads.get(headSha);
    if (known !== undefined && above === undefined) {
      return known;
    }
    const ordinal = Math.max(run.highest + 1, above === undefined ? 0 : above + 1);
    run.highest = ordinal;
    run.heads.set(headSha, ordinal);
    if (run.heads.size > WAIT_ORDINAL_MAX_HEADS) {
      const oldest = run.heads.keys().next().value;
      if (oldest !== undefined && oldest !== headSha) {
        run.heads.delete(oldest);
      }
    }
    return ordinal;
  }

  /** The heads this instance saw for the run before the given one, oldest first, bounded. */
  private earlierHeadsOf(runKey: string, headSha: string): readonly string[] {
    const heads = [...(this.waitOrdinals.get(runKey)?.heads.keys() ?? [])];
    const at = heads.indexOf(headSha);
    return heads.slice(0, at === -1 ? heads.length : at).slice(-WAIT_EARLIER_HEADS_MAX);
  }

  async recordPremergeWaitAttention(request: LaneRunPremergeWaitRequest): Promise<LaneRunParkNoticeResult> {
    const recordAttentionItem = this.delegate?.recordAttentionItem;
    if (!recordAttentionItem) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const wait = readPremergeWaitRequest(request);
    if (wait === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const runKey = `${wait.projectId}\u0000${wait.runId}`;
    const pr = wait.prNumber === null ? 'unknown' : `#${wait.prNumber}`;
    const summaryAt = (ordinal: number, earlier: readonly string[]): string => {
      const history = earlier.length === 0 ? '' : ` (earlier heads: ${earlier.join(' ')})`;
      return `The conductor is waiting on ${wait.runId} (PR ${pr}) at pre-merge pending at head ${wait.headSha}: it needs an independent pre-merge review receipt at that head, then \`fleet-v2 conductor premerge attest --run ${wait.runId} --yes\`${history} (wait ${ordinal}).`;
    };
    try {
      const seenBefore = this.waitOrdinals.get(runKey)?.heads.has(wait.headSha) === true;
      let ordinal = this.waitOrdinalOf(runKey, wait.headSha);
      let earlier = this.earlierHeadsOf(runKey, wait.headSha);
      // At most one retry. An item another instance stored answers `refreshed`
      // with its own head, earlier heads and ordinal when ours is not higher.
      // The stored summary names the heads the run already left, so a head it
      // names (A -> B -> A, open or cleared, in another instance or after this
      // instance's memory was evicted) is an old head: nothing is written and
      // the newer item is never overwritten or reopened. Only a head neither
      // this instance nor the stored summary has seen is new; it takes the next
      // ordinal after the stored one and names the stored head among its
      // earlier heads. A head this instance did see keeps its first ordinal.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = await recordAttentionItem(
          {
            projectId: wait.projectId,
            kind: PREMERGE_WAIT_ATTENTION_KIND,
            subject: { kind: 'run', ref: wait.runId },
            workOrderId: wait.workOrderId,
            summary: summaryAt(ordinal, earlier),
          },
          PARK_ACTOR,
        );
        if (isPlainObject(answer) && answer.outcome === 'refreshed') {
          const stored = storedWaitOf(answer);
          if (
            attempt === 0 &&
            !seenBefore &&
            stored !== null &&
            stored.headSha !== wait.headSha &&
            !stored.earlier.includes(wait.headSha) &&
            stored.ordinal >= ordinal
          ) {
            ordinal = this.waitOrdinalOf(runKey, wait.headSha, stored.ordinal);
            earlier = [...stored.earlier, stored.headSha].slice(-WAIT_EARLIER_HEADS_MAX);
            continue;
          }
          return { outcome: 'exists' };
        }
        if (isPlainObject(answer) && (answer.outcome === 'raised' || answer.outcome === 'reopened')) {
          return { outcome: 'recorded' };
        }
        return { outcome: 'refused', reason: 'unreadable' };
      }
      return { outcome: 'exists' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async clearPremergeWaitAttention(request: LaneRunPremergeWaitClearRequest): Promise<LaneRunParkNoticeResult> {
    const clearAttentionItem = this.delegate?.clearAttentionItem;
    if (!clearAttentionItem) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const clear = readPremergeWaitClearRequest(request);
    if (clear === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    try {
      const answer = await clearAttentionItem(
        {
          action: 'resolve',
          projectId: clear.projectId,
          kind: PREMERGE_WAIT_ATTENTION_KIND,
          subject: { kind: 'run', ref: clear.runId },
          reason: 'resolved',
        },
        'machine',
        PARK_ACTOR,
      );
      if (isPlainObject(answer) && answer.outcome === 'cleared') {
        return { outcome: 'recorded' };
      }
      if (isPlainObject(answer) && (answer.outcome === 'unchanged' || answer.outcome === 'not-found')) {
        return { outcome: 'exists' };
      }
      return { outcome: 'refused', reason: 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async recordParkAttention(request: LaneRunParkRequest): Promise<LaneRunParkNoticeResult> {
    const recordAttentionItem = this.delegate?.recordAttentionItem;
    if (!recordAttentionItem) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    if (request.qualifier !== undefined && !QUALIFIER_CODE.test(request.qualifier)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    if (request.parkCount !== undefined && !(Number.isSafeInteger(request.parkCount) && request.parkCount >= 1)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // Every park reason raises its attention item (K6-3); only the four owner
    // reasons also ask the keyed owner question, so the question texts stay
    // out of this path and an unknown reason code is still refused.
    if (!(LANE_RUN_PARK_REASONS as readonly string[]).includes(request.reason)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const qualifier = request.qualifier === undefined ? '' : `, qualifier ${request.qualifier}`;
    const occurrence = request.parkCount === undefined ? '' : ` (park ${request.parkCount})`;
    const body = {
      projectId: request.projectId,
      kind: PARK_ATTENTION_KIND,
      subject: { kind: 'run', ref: request.runId },
      workOrderId: request.workOrderId,
      summary: `The conductor parked ${request.runId} with reason ${request.reason}${qualifier}${smallerUnitPart(request)}${causesSummaryPart(request)}${guardSummaryPart(request)}${occurrence}.`,
    };
    let result: LaneRunParkNoticeResult;
    try {
      const answer = await recordAttentionItem(body, PARK_ACTOR);
      if (isPlainObject(answer) && answer.outcome === 'refreshed') {
        result = { outcome: 'exists' };
      } else if (isPlainObject(answer) && (answer.outcome === 'raised' || answer.outcome === 'reopened')) {
        result = { outcome: 'recorded' };
      } else {
        result = { outcome: 'refused', reason: 'unreadable' };
      }
    } catch {
      result = { outcome: 'refused', reason: 'unreadable' };
    }
    if (request.mergeItem !== undefined) {
      await this.recordMergeItem(request.mergeItem, request);
    }
    return result;
  }

  /** Open the merge owner item beside the park notice; any failure leaves the notice result unchanged. */
  private async recordMergeItem(
    mergeItem: NonNullable<LaneRunParkRequest['mergeItem']>,
    request: LaneRunParkRequest,
  ): Promise<void> {
    const recordOwnerItem = this.delegate?.recordOwnerItem;
    if (!recordOwnerItem) {
      return;
    }
    if (await this.mergeItemAlreadyResolved(mergeItem, request.projectId)) {
      return;
    }
    const subject = Array.from(`Merge pull request ${mergeItem.repository}#${mergeItem.number}`).slice(0, 120).join('');
    const refs = [
      { kind: 'pr', repository: mergeItem.repository, number: mergeItem.number },
      { kind: 'run', id: request.runId },
      { kind: 'work-order', id: request.workOrderId },
    ];
    const blocks = mergeItem.planId === null
      ? [{ kind: 'work-order', ref: request.workOrderId }]
      : [{ kind: 'lane', ref: `${mergeItem.planId}/${mergeItem.laneId}` }];
    try {
      await recordOwnerItem(
        { projectId: request.projectId, kind: 'merge', subject, refs, blocks },
        PARK_ACTOR,
      );
    } catch {
      // A failure to record the merge item never changes the attention result.
    }
  }

  /** True when the latest forge observation already saw this pull request closed or merged. */
  private async mergeItemAlreadyResolved(
    mergeItem: NonNullable<LaneRunParkRequest['mergeItem']>,
    projectId: string,
  ): Promise<boolean> {
    const readState = this.delegate?.pullRequestState;
    if (!readState) {
      return false;
    }
    try {
      const state = await readState({
        projectId,
        repository: mergeItem.repository,
        number: mergeItem.number,
      });
      return state === 'closed' || state === 'merged';
    } catch {
      return false;
    }
  }

  async askParkQuestion(request: LaneRunParkRequest): Promise<LaneRunParkNoticeResult> {
    const askOwnerQuestion = this.delegate?.askOwnerQuestion;
    if (!askOwnerQuestion) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    let texts: { readonly title: string; readonly body: string };
    try {
      texts = questionTexts(request.reason, request);
    } catch {
      return { outcome: 'refused', reason: 'unknown-reason' };
    }
    const findingsBlock = request.reason === 'blocker-after-round-2' ? findingsBodyBlock(request.findings) : '';
    const causesBlock = causesBodyBlock(request, findingsBlock !== '');
    const blocks: readonly OwnerQuestionBlockRecord[] = [
      { kind: 'lane', ref: request.runId },
    ];
    const stopBecause = CANNOT_CONTINUE_BECAUSE.get(request.reason);
    const recommendation: OwnerQuestionRecommendationRecord =
      stopBecause === undefined ? PARK_RECOMMENDATION : { optionId: 'stop', because: stopBecause };
    const ask = {
      questionId: `park-question:${request.key}`,
      askedBy: PARK_ACTOR,
      title: texts.title,
      body: texts.body + findingsBlock + causesBlock,
      options: stopBecause === undefined ? PARK_OPTIONS : CANNOT_CONTINUE_OPTIONS,
      recommendation,
      doorKind: 'two-way' as const,
      linkedRequestId: null,
      blocks,
      defaultAnswer: parkDefaultAnswer(request.reason, recommendation.optionId),
      idempotencyKey: request.key,
    };
    try {
      const answer = await askOwnerQuestion(ask);
      if (isPlainObject(answer) && (answer.outcome === 'asked' || answer.outcome === 'exists')) {
        return { outcome: answer.outcome === 'asked' ? 'recorded' : 'exists', questionId: questionIdOf(answer) };
      }
      return { outcome: 'refused', reason: 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async findParkQuestion(request: { readonly key: string }): Promise<LaneRunParkFindResult> {
    const findOwnerQuestionByKey = this.delegate?.findOwnerQuestionByKey;
    if (!findOwnerQuestionByKey) {
      return { outcome: 'unavailable' };
    }
    try {
      const answer = await findOwnerQuestionByKey({ idempotencyKey: request.key });
      if (isPlainObject(answer) && answer.outcome === 'found') {
        const question = answer.question;
        if (isPlainObject(question) && typeof question.questionId === 'string') {
          const state = parkState(question.state);
          if (state === null) {
            return { outcome: 'unavailable' };
          }
          return {
            outcome: 'found',
            questionId: question.questionId,
            state,
          };
        }
        return { outcome: 'unavailable' };
      }
      if (isPlainObject(answer) && answer.outcome === 'not-found') {
        return { outcome: 'not-found' };
      }
      return { outcome: 'unavailable' };
    } catch {
      return { outcome: 'unavailable' };
    }
  }
}
