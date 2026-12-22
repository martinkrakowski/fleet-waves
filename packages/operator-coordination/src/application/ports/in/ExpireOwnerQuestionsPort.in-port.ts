// @generated inbound contract scaffold — refined for lane Q1b.
/**
 * ExpireOwnerQuestionsPort: sweep open questions whose expiresAt has passed,
 * judged by the injected clock, never the request. A two-way question with no
 * default answer moves to the expired state and stays blocking: it is
 * re-asked, never silently dropped. A two-way question whose default answer
 * applies at expiry is answered with that default instead; an escalated or
 * one-way question with a default stays open and answerable, listed overdue.
 */

import type { OwnerQuestionRecord } from '../../../domain/owner-question-records.js';

export type ExpireOwnerQuestionsResult = {
  readonly outcome: 'expired';
  /** The questions this run moved to the expired state, in listing order. */
  readonly expired: readonly OwnerQuestionRecord[];
  /**
   * The questions this run answered with their own default answer at expiry:
   * state answered, shape answer, route default, actor default-rule.
   */
  readonly defaulted: readonly OwnerQuestionRecord[];
  /**
   * Past-expiry questions that keep their default unanswered — escalated or
   * one-way. They stay open and answerable; this step writes nothing.
   */
  readonly overdue: readonly OwnerQuestionRecord[];
  /**
   * Open questions untouched this run: time left, no expiry, or a save that
   * lost a revision race and is left for the next run.
   */
  readonly unchanged: readonly OwnerQuestionRecord[];
};

export interface ExpireOwnerQuestionsPort {
  /** Expire open questions past their expiry using the injected clock. */
  expireOwnerQuestions(): Promise<ExpireOwnerQuestionsResult>;
}
