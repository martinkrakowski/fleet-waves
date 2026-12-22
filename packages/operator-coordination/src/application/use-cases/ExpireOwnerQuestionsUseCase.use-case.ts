/**
 * ExpireOwnerQuestionsUseCase implements ExpireOwnerQuestionsPort. It sweeps
 * every open owner question whose expiry has passed, judged by the injected
 * clock, never by a request body. A two-way question with no default answer
 * moves to the expired state and stays blocking until it is re-asked. A
 * two-way question whose default answer applies at expiry is answered with
 * that default instead: state answered, shape answer, route default, actor
 * default-rule, at the clock's time. An escalated or one-way question with a
 * default stays open and answerable and is listed overdue. A one-way question
 * without a default stays open until SyncOneWay sees a signed owner decision.
 *
 * An applied default records advice only: it resumes nothing, authorizes
 * nothing and touches no coordination request. A question whose save loses a
 * revision race is left for the next run rather than forced.
 */

import type {
  OwnerQuestionAnswerRecord,
  OwnerQuestionRecord,
} from '../../domain/owner-question-records.js';
import { OwnerQuestion } from '../../domain/entities/OwnerQuestion.js';
import type {
  ExpireOwnerQuestionsPort,
  ExpireOwnerQuestionsResult,
} from '../ports/in/ExpireOwnerQuestionsPort.in-port.js';
import type { OwnerQuestionClock } from '../ports/in/AskOwnerQuestionPort.in-port.js';
import { OwnerQuestionRevisionConflictError } from '../ports/out/OwnerQuestionRepositoryPort.out-port.js';
import type { OwnerQuestionRepositoryPort } from '../ports/out/OwnerQuestionRepositoryPort.out-port.js';

export interface ExpireOwnerQuestionsUseCaseDependencies {
  readonly ownerQuestionRepo: OwnerQuestionRepositoryPort;
  readonly clock: OwnerQuestionClock;
}

/** What this run does with one open record. */
type ExpiryAction = 'wait' | 'overdue' | 'expire' | 'apply';

/** Where each written or skipped record of one sweep lands. */
interface ExpiryLists {
  readonly expired: OwnerQuestionRecord[];
  readonly defaulted: OwnerQuestionRecord[];
  readonly overdue: OwnerQuestionRecord[];
  readonly unchanged: OwnerQuestionRecord[];
}

/**
 * The answer a default rule records: the record's own default option, no
 * free text, reason or session, through the closed `default` route.
 */
function appliedDefaultAnswer(
  record: OwnerQuestionRecord,
  answeredAt: string,
): OwnerQuestionAnswerRecord {
  const defaultAnswer = record.defaultAnswer;
  if (defaultAnswer === undefined) {
    // Unreachable through decideExpiryAction; kept fail-closed.
    throw new Error('ExpireOwnerQuestions requires a defaultAnswer to apply one');
  }
  return {
    shape: 'answer',
    optionId: defaultAnswer.optionId,
    text: null,
    reason: null,
    questionRevision: record.revision,
    answeredVia: 'default',
    answeredAt,
    sessionId: null,
    actor: 'default-rule',
  };
}

export class ExpireOwnerQuestionsUseCase implements ExpireOwnerQuestionsPort {
  constructor(private readonly deps?: ExpireOwnerQuestionsUseCaseDependencies) {}

  async expireOwnerQuestions(): Promise<ExpireOwnerQuestionsResult> {
    return this.execute();
  }

  async execute(): Promise<ExpireOwnerQuestionsResult> {
    // Unconfigured is 501 and is checked before any work is done.
    if (!this.deps) {
      throw new Error('Not implemented: ExpireOwnerQuestionsUseCase');
    }
    const nowIso = this.deps.clock.nowIso();
    const nowMs = new Date(nowIso).getTime();
    if (!Number.isFinite(nowMs)) {
      // An unreadable clock must never expire everything: refuse the run.
      throw new Error('ExpireOwnerQuestions requires a valid clock time');
    }
    const open = await this.deps.ownerQuestionRepo.list({ state: 'open' });
    const lists: ExpiryLists = {
      expired: [],
      defaulted: [],
      overdue: [],
      unchanged: [],
    };
    for (const record of open) {
      const action = this.decideExpiryAction(record, nowMs);
      await this.applyExpiryAction(record, action, nowIso, lists);
    }
    return { outcome: 'expired', ...lists };
  }

  /**
   * Decide what this run does with one open record. A one-way question
   * without a default answer is never this step's to move; an `expiresAt`
   * that is missing, invalid or still in the future is never read as expired.
   */
  private decideExpiryAction(record: OwnerQuestionRecord, nowMs: number): ExpiryAction {
    if (record.doorKind !== 'two-way' && record.defaultAnswer === undefined) {
      return 'wait';
    }
    if (record.expiresAt === null) {
      return 'wait';
    }
    const expiresAtMs = new Date(record.expiresAt).getTime();
    if (Number.isNaN(expiresAtMs) || expiresAtMs > nowMs) {
      return 'wait';
    }
    if (record.defaultAnswer === undefined) {
      return 'expire';
    }
    // A one-way question is never answered by this step, whatever its
    // record says; only a two-way `apply` default is applied.
    if (record.doorKind !== 'two-way') {
      return 'overdue';
    }
    return record.defaultAnswer.atExpiry === 'apply' ? 'apply' : 'overdue';
  }

  /** Write one record's decided action, or record that nothing was written. */
  private async applyExpiryAction(
    record: OwnerQuestionRecord,
    action: ExpiryAction,
    nowIso: string,
    lists: ExpiryLists,
  ): Promise<void> {
    if (action === 'wait') {
      lists.unchanged.push(record);
      return;
    }
    if (action === 'overdue') {
      lists.overdue.push(record);
      return;
    }
    if (!this.deps) {
      throw new Error('Not implemented: ExpireOwnerQuestionsUseCase');
    }
    try {
      const question = OwnerQuestion.fromRecord(record);
      const next =
        action === 'apply'
          ? question.transitionTo('answered', {
              answer: appliedDefaultAnswer(record, nowIso),
            })
          : question.transitionTo('expired');
      // The repository requires record.revision === expectedRevision + 1.
      const savedRecord = { ...next.toRecord(), revision: record.revision + 1 };
      await this.deps.ownerQuestionRepo.save(savedRecord, record.revision);
      if (action === 'apply') {
        lists.defaulted.push(savedRecord);
      } else {
        lists.expired.push(savedRecord);
      }
    } catch (error) {
      // A lost revision race is another writer moving first; the question
      // stays open for the next run instead of being forced.
      if (!(error instanceof OwnerQuestionRevisionConflictError)) {
        throw error;
      }
      lists.unchanged.push(record);
    }
  }
}
