/**
 * AskOwnerQuestionUseCase implements AskOwnerQuestionPort. It records one new
 * open owner question at revision 1, validated by the OwnerQuestion aggregate
 * itself; the asked-at moment comes from the injected clock, never from the
 * request.
 *
 * A one-way question must reference an existing coordination request of kind
 * action-decision or policy-proposal, read through the coordination request
 * repository. Anything else is refused. Asking a question grants nothing and
 * writes nothing on the referenced request.
 *
 * With an idempotency key the ask is find-or-create: before anything else a
 * stored question holding the key is mapped to `exists` (same ask, whatever
 * its state) or a fixed refusal (different ask); a retried ask is answered
 * from the store alone. Races on the key are resolved the same way after a
 * refused save.
 */

import { CONTROL_CHARACTER } from '../../domain/entities/CoordinationRequest.js';
import { OwnerQuestion, sameOwnerQuestionAsk } from '../../domain/entities/OwnerQuestion.js';
import type {
  OwnerQuestionDefaultAnswerRecord,
  OwnerQuestionRecord,
} from '../../domain/owner-question-records.js';
import type {
  AskOwnerQuestionPort,
  AskOwnerQuestionRequest,
  AskOwnerQuestionResult,
  OwnerQuestionClock,
} from '../ports/in/AskOwnerQuestionPort.in-port.js';
import type { CoordinationRequestRepositoryPort } from '../ports/out/CoordinationRequestRepositoryPort.out-port.js';
import {
  OwnerQuestionIdempotencyKeyConflictError,
  OwnerQuestionRevisionConflictError,
} from '../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import type { OwnerQuestionRepositoryPort } from '../ports/out/OwnerQuestionRepositoryPort.out-port.js';

export interface AskOwnerQuestionDependencies {
  readonly ownerQuestionRepo: OwnerQuestionRepositoryPort;
  readonly requestRepo: CoordinationRequestRepositoryPort;
  readonly clock: OwnerQuestionClock;
}

/** The only coordination request kinds a one-way question may reference. */
const LINKABLE_KINDS: readonly string[] = ['action-decision', 'policy-proposal'];

/** How long a question without an expiry stays open by default. */
export const OWNER_QUESTION_DEFAULT_TTL_DAYS = 7 as const;

const MILLISECONDS_PER_DAY = 86_400_000;

/** The fixed refusal of a new ask whose shown text is not plain; it never echoes the value. */
const NOT_PLAIN_REASON =
  'OwnerQuestion title, questionId and block refs must not contain control, line break or bidi characters';

/** True when every text of a new ask that lists show as it stands is plain. */
function isPlainAsk(record: OwnerQuestionRecord): boolean {
  const shown = [record.title, record.questionId, ...record.blocks.map((block) => block.ref)];
  return !shown.some((text) => CONTROL_CHARACTER.test(text));
}

interface FilledOwnerQuestionFields {
  readonly defaultAnswer: OwnerQuestionDefaultAnswerRecord;
  readonly expiresAt: string;
  readonly expiryWasFilled: boolean;
}

type ValidatedOwnerQuestion =
  | {
      readonly valid: true;
      readonly question: OwnerQuestion;
      readonly expiryWasFilled: boolean;
    }
  | {
      readonly valid: false;
      readonly refusalReason: string;
    };

/**
 * Fill the fields an asker may omit. The validated record supplies the
 * recommendation and asking time; a caller-named default or expiry is kept.
 */
function fillOwnerQuestionFields(record: OwnerQuestionRecord): FilledOwnerQuestionFields {
  const defaultAnswer = record.defaultAnswer ?? {
    optionId: record.recommendation.optionId,
    atExpiry: 'escalate',
  };
  const expiryWasFilled = record.expiresAt === null;
  const expiresAt = expiryWasFilled
    ? new Date(
        Date.parse(record.askedAt) + OWNER_QUESTION_DEFAULT_TTL_DAYS * MILLISECONDS_PER_DAY,
      ).toISOString()
    : record.expiresAt;
  return { defaultAnswer, expiresAt, expiryWasFilled };
}

/** Compare an ask whose expiry was filled using the stored expiry. */
function sameOwnerQuestionAskWithFilledExpiry(
  stored: OwnerQuestionRecord,
  candidate: OwnerQuestionRecord,
  expiryWasFilled: boolean,
): boolean {
  if (!expiryWasFilled) {
    return sameOwnerQuestionAsk(stored, candidate);
  }
  return sameOwnerQuestionAsk(stored, { ...candidate, expiresAt: stored.expiresAt });
}

export class AskOwnerQuestionUseCase implements AskOwnerQuestionPort {
  constructor(private readonly deps?: AskOwnerQuestionDependencies) {}

  async askOwnerQuestion(request: AskOwnerQuestionRequest): Promise<AskOwnerQuestionResult> {
    return this.execute(request);
  }

  async execute(input: unknown): Promise<AskOwnerQuestionResult> {
    const validated = this.validate(input);
    if (!validated.valid) {
      return {
        outcome: 'refused',
        reason: validated.refusalReason,
      };
    }
    const { question, expiryWasFilled } = validated;
    const candidate = question.toRecord();

    // A keyed ask is find-or-create: a stored holder of the key answers the
    // retry from the store alone, before any other check.
    if (candidate.idempotencyKey !== undefined) {
      const keyed = await this.keyedOutcome(candidate, expiryWasFilled);
      if (keyed !== null) {
        return keyed;
      }
    }

    // For new questions only: a stored question stays readable, answerable and
    // findable by its key whatever its texts hold.
    if (!isPlainAsk(candidate)) {
      return { outcome: 'refused', reason: NOT_PLAIN_REASON };
    }

    const linked = await this.linkedRequestOutcome(question);
    if (linked !== null) {
      return linked;
    }

    return this.save(candidate, expiryWasFilled);
  }

  /** Validate and fill one ask. A malformed ask is refused without a write. */
  private validate(input: unknown): ValidatedOwnerQuestion {
    if (!this.deps) {
      throw new Error('Not implemented: AskOwnerQuestionUseCase');
    }
    if (typeof input !== 'object' || input === null) {
      throw new Error('Not implemented: AskOwnerQuestionUseCase');
    }
    const request = input as AskOwnerQuestionRequest;
    try {
      const validatedQuestion = OwnerQuestion.fromRecord({
        questionId: request.questionId,
        revision: 1,
        askedBy: request.askedBy,
        title: request.title,
        body: request.body,
        options: request.options,
        recommendation: request.recommendation,
        doorKind: request.doorKind ?? 'one-way',
        linkedRequestId: request.linkedRequestId ?? null,
        blocks: request.blocks,
        state: 'open',
        askedAt: this.deps.clock.nowIso(),
        expiresAt: request.expiresAt ?? null,
        ...(request.defaultAnswer === null || request.defaultAnswer === undefined
          ? {}
          : { defaultAnswer: request.defaultAnswer }),
        answer: null,
        acknowledgement: null,
        idempotencyKey: request.idempotencyKey,
      });
      const filled = fillOwnerQuestionFields(validatedQuestion.toRecord());
      return {
        question: OwnerQuestion.fromRecord({
          ...validatedQuestion.toRecord(),
          defaultAnswer: filled.defaultAnswer,
          expiresAt: filled.expiresAt,
        }),
        expiryWasFilled: filled.expiryWasFilled,
        valid: true,
      };
    } catch (error) {
      return {
        valid: false,
        refusalReason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Refuse a one-way ask whose linked request is not linkable. */
  private async linkedRequestOutcome(
    question: OwnerQuestion,
  ): Promise<AskOwnerQuestionResult | null> {
    if (question.getDoorKind() !== 'one-way') {
      return null;
    }
    const linkedRequestId = question.getLinkedRequestId();
    if (linkedRequestId === null) {
      return { outcome: 'refused', reason: 'a one-way question requires a linkedRequestId' };
    }
    const linked = await this.deps!.requestRepo.findRequestById(linkedRequestId);
    if (linked === null || !LINKABLE_KINDS.includes(linked.kind)) {
      return {
        outcome: 'refused',
        reason: 'the linked request was not found or is not an action-decision or policy-proposal',
      };
    }
    return null;
  }

  /** Save one validated ask and resolve typed repository races. */
  private async save(
    candidate: OwnerQuestionRecord,
    expiryWasFilled: boolean,
  ): Promise<AskOwnerQuestionResult> {
    try {
      await this.deps!.ownerQuestionRepo.save(candidate, 0);
      return { outcome: 'asked', question: candidate };
    } catch (error) {
      if (error instanceof OwnerQuestionIdempotencyKeyConflictError) {
        const keyed = await this.keyedOutcome(candidate, expiryWasFilled);
        if (keyed !== null) {
          return keyed;
        }
        return {
          outcome: 'refused',
          reason: 'another question holds this idempotency key',
        };
      }
      if (error instanceof OwnerQuestionRevisionConflictError) {
        return this.revisionConflictOutcome(candidate, expiryWasFilled);
      }
      throw error;
    }
  }

  /** Resolve a revision race as `exists` only for the same keyed ask. */
  private async revisionConflictOutcome(
    candidate: OwnerQuestionRecord,
    expiryWasFilled: boolean,
  ): Promise<AskOwnerQuestionResult> {
    if (candidate.idempotencyKey !== undefined) {
      const stored = await this.deps!.ownerQuestionRepo.get(candidate.questionId);
      if (
        stored !== null &&
        stored.idempotencyKey === candidate.idempotencyKey &&
        sameOwnerQuestionAskWithFilledExpiry(stored, candidate, expiryWasFilled)
      ) {
        return { outcome: 'exists', question: stored };
      }
    }
    return {
      outcome: 'refused',
      reason: 'another writer moved this question first; ask again',
    };
  }

  /**
   * For a keyed candidate: the stored holder of its key mapped to `exists`
   * (same ask) or a fixed refusal (different ask); null when no question
   * holds the key. Never compares by questionId: the key decides.
   */
  private async keyedOutcome(
    candidate: OwnerQuestionRecord,
    expiryWasFilled: boolean,
  ): Promise<AskOwnerQuestionResult | null> {
    const holder = candidate.idempotencyKey === undefined
      ? null
      : await this.deps!.ownerQuestionRepo.findByIdempotencyKey(candidate.idempotencyKey);
    if (holder === null) {
      return null;
    }
    if (sameOwnerQuestionAskWithFilledExpiry(holder, candidate, expiryWasFilled)) {
      return { outcome: 'exists', question: holder };
    }
    return {
      outcome: 'refused',
      reason: 'another question holds this idempotency key with a different ask',
    };
  }
}
