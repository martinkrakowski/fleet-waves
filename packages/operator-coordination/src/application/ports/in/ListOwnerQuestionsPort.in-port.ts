// @generated inbound contract scaffold — refined for lane Q1b.
/**
 * ListOwnerQuestionsPort: list owner questions, optionally narrowed by state and
 * asked-at lower bound, and optionally read a page at a time. This is a thin read; it never mutates state.
 */

import type { OwnerQuestionRecord } from '../../../domain/owner-question-records.js';

export interface ListOwnerQuestionsRequest {
  /** Only questions in this state. */
  readonly state?: OwnerQuestionRecord['state'];
  /** Only questions asked at or after this ISO timestamp. */
  readonly since?: string;
  /** Ask for a page of at most this many questions, newest first: a whole number from 1 to 500. */
  readonly limit?: number;
  /** Only questions that come before this one in that order. Needs `limit`. */
  readonly before?: string;
}

export type OwnerQuestionPage =
  /** `nextBefore` is the cursor of the next page, or null when nothing older matches. */
  | { readonly outcome: 'page'; readonly nextBefore: string | null }
  | { readonly outcome: 'refused'; readonly reason: 'invalid-limit' | 'invalid-cursor' | 'unknown-cursor' };

export interface ListOwnerQuestionsResult {
  readonly questions: readonly OwnerQuestionRecord[];
  /** Present only when a page was asked for. */
  readonly page?: OwnerQuestionPage;
}

export interface ListOwnerQuestionsPort {
  /** List owner questions, optionally narrowed by state and asked-at lower bound. */
  listOwnerQuestions(request: ListOwnerQuestionsRequest): Promise<ListOwnerQuestionsResult>;
}
