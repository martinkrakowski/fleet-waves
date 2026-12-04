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
  OwnerQuestionDoorKind,
  OwnerQuestionOptionRecord,
  OwnerQuestionRecommendationRecord,
} from '@fleet/operator-coordination';

import { LANE_RUN_PARK_REASONS } from '../../domain/lane-run-records.js';
import { boundedFindingsView, PARK_FINDINGS_MAX_COUNT } from '../../domain/park-findings-view.js';
import type { LaneRunParkFindingView } from '../../domain/park-findings-view.js';

import type {
  LaneRunParkFindResult,
  LaneRunParkNoticePort,
  LaneRunParkNoticeResult,
  LaneRunParkQuestionState,
  LaneRunParkRequest,
  LaneRunPremergeWaitRequest,
} from '../../application/ports/out/LaneRunParkNoticePort.out-port.js';

/** Supplier-side delegates; the composition root binds the real use cases. */
export interface LaneRunParkNoticeDelegate {
  readonly recordAttentionItem?: (body: unknown, actor: string) => Promise<unknown>;
  readonly askOwnerQuestion?: (request: unknown) => Promise<unknown>;
  readonly findOwnerQuestionByKey?: (request: {
    idempotencyKey: string;
  }) => Promise<unknown>;
}

/** The attention kind every conductor park notice carries. */
export const PARK_ATTENTION_KIND = 'conductor-park';

/** The attention kind of the notice for a Tier 2 run waiting at `premerge-pending`. */
export const PREMERGE_WAIT_ATTENTION_KIND = 'conductor-premerge-wait';

/** The actor the conductor raises park notices as. */
export const PARK_ACTOR = 'conductor';

/** The reasons whose owner question the conductor fixes the text of. */
export const PARK_QUESTION_REASONS: readonly string[] = [
  'one-way-door',
  'owner-merge',
  'blocker-after-round-2',
  'seat-plan-exhausted',
  'fix-no-progress',
];

/** The reason code that opens a one-way door question; every other reason is two-way. */
const ONE_WAY_REASON = 'one-way-door';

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
        body: `The conductor parked ${coordinates} with reason ${reason}. The run reached a one-way door that the owner must decide before the run may continue. Choose resume or stop.`,
      };
    case 'owner-merge':
      return {
        title: `Lane run parked: owner merge (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. Automatic merge is off for this run, so the owner merges by hand. Choose resume or stop.`,
      };
    case 'blocker-after-round-2':
      return {
        title: `Lane run parked: blocker after round 2 (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The run still carries a blocker after its second fix round. Choose resume or stop.`,
      };
    case 'seat-plan-exhausted':
      return {
        title: `Lane run parked: seat plan exhausted (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. The seat plan has no remaining seat for the run. Choose resume or stop.`,
      };
    case 'fix-no-progress':
      return {
        title: `Lane run parked: fix made no progress (${reason})`,
        body: `The conductor parked ${coordinates} with reason ${reason}. A fix attempt was collected at its prior attempt's head, so it changed nothing to gate or review. A resume would park again: stop the run and start a new one.`,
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

/** `fix-no-progress` cannot resume (the same head would park again): stop is the only option. */
const STOP_ONLY_OPTIONS: readonly OwnerQuestionOptionRecord[] = [
  { id: 'stop', label: 'Stop the run', consequence: 'The lane run stops; its work order is released once no slot or other run still holds it, and the lane is re-run under a new work order.' },
];

const STOP_RECOMMENDATION: OwnerQuestionRecommendationRecord = {
  optionId: 'stop',
  because: 'A resume re-collects the same unchanged head and parks again.',
};

function doorKindFor(reason: string): OwnerQuestionDoorKind {
  return reason === ONE_WAY_REASON ? 'one-way' : 'two-way';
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

/** An id slug, never a path. */
const SLUG_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The exact 40-lowercase-hex head. */
const HEX_40 = /^[0-9a-f]{40}$/;

/**
 * The validated premerge-wait request, or null for anything but a plain
 * object with slug ids, a 40-hex head and a null or positive safe-integer PR
 * number. Every property is read once inside a try, so a throwing getter reads
 * as invalid.
 */
function premergeWaitFieldsOf(request: unknown): LaneRunPremergeWaitRequest | null {
  try {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) {
      return null;
    }
    const prototype = Object.getPrototypeOf(request);
    if (prototype !== Object.prototype && prototype !== null) {
      return null;
    }
    const fields = request as Record<string, unknown>;
    const projectId = fields.projectId;
    const workOrderId = fields.workOrderId;
    const runId = fields.runId;
    const prNumber = fields.prNumber;
    const headSha = fields.headSha;
    if (
      typeof projectId !== 'string' ||
      projectId.length === 0 ||
      typeof workOrderId !== 'string' ||
      !SLUG_REF.test(workOrderId) ||
      typeof runId !== 'string' ||
      !SLUG_REF.test(runId) ||
      typeof headSha !== 'string' ||
      !HEX_40.test(headSha)
    ) {
      return null;
    }
    if (prNumber !== null && !(typeof prNumber === 'number' && Number.isSafeInteger(prNumber) && prNumber >= 1)) {
      return null;
    }
    return { projectId, workOrderId, runId, prNumber, headSha };
  } catch {
    return null;
  }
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

export class LaneRunParkNoticeAdapter implements LaneRunParkNoticePort {
  constructor(private readonly delegate?: LaneRunParkNoticeDelegate) {}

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
      summary: `The conductor parked ${request.runId} with reason ${request.reason}${qualifier}${occurrence}.`,
    };
    try {
      const answer = await recordAttentionItem(body, PARK_ACTOR);
      if (isPlainObject(answer) && answer.outcome === 'refreshed') {
        return { outcome: 'exists' };
      }
      if (isPlainObject(answer) && (answer.outcome === 'raised' || answer.outcome === 'reopened')) {
        return { outcome: 'recorded' };
      }
      return { outcome: 'refused', reason: 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  async recordPremergeWaitAttention(request: LaneRunPremergeWaitRequest): Promise<LaneRunParkNoticeResult> {
    const recordAttentionItem = this.delegate?.recordAttentionItem;
    if (!recordAttentionItem) {
      return { outcome: 'refused', reason: 'not-configured' };
    }
    const fields = premergeWaitFieldsOf(request);
    if (fields === null) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const pullRequest = fields.prNumber === null ? 'unknown' : `#${fields.prNumber}`;
    const body = {
      projectId: fields.projectId,
      kind: PREMERGE_WAIT_ATTENTION_KIND,
      subject: { kind: 'run', ref: fields.runId },
      workOrderId: fields.workOrderId,
      summary: `The conductor is holding ${fields.runId} at premerge-pending (PR ${pullRequest}, head ${fields.headSha}); a Tier 2 run needs an independent pre-merge review receipt at that head, then \`fleet-v2 conductor premerge attest --run ${fields.runId} --yes\`.`,
    };
    try {
      const answer = await recordAttentionItem(body, PARK_ACTOR);
      if (isPlainObject(answer) && answer.outcome === 'refreshed') {
        return { outcome: 'exists' };
      }
      if (isPlainObject(answer) && (answer.outcome === 'raised' || answer.outcome === 'reopened')) {
        return { outcome: 'recorded' };
      }
      return { outcome: 'refused', reason: 'unreadable' };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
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
    const blocks: readonly OwnerQuestionBlockRecord[] = [
      { kind: 'lane', ref: request.runId },
    ];
    const ask = {
      questionId: `park-question:${request.key}`,
      askedBy: PARK_ACTOR,
      title: texts.title,
      body: texts.body + findingsBlock,
      options: request.reason === 'fix-no-progress' ? STOP_ONLY_OPTIONS : PARK_OPTIONS,
      recommendation: request.reason === 'fix-no-progress' ? STOP_RECOMMENDATION : PARK_RECOMMENDATION,
      doorKind: doorKindFor(request.reason),
      linkedRequestId: null,
      blocks,
      expiresAt: null,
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
