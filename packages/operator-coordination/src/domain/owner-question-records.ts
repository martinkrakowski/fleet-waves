/**
 * Owner question records are the pure, serializable facts of the
 * `OwnerQuestion` aggregate: the question an operator must answer, its
 * options, its answer and its acknowledgement. They carry no behaviour and
 * never a credential, token or client secret; the domain refuses such text
 * instead of redacting it.
 *
 * They are kept beside — never inside — the coordination request records: an
 * owner question is its own aggregate, and no authorization use case reads it.
 */

/** How the question's answer may be delivered. */
export type OwnerQuestionDoorKind = 'one-way' | 'two-way';

/** Lifecycle state of one owner question. */
export type OwnerQuestionState = 'open' | 'answered' | 'rejected' | 'expired' | 'acknowledged';

/**
 * How an answer reached the record. A `default` answer is the record's own
 * default answer applied at expiry, never a person's.
 */
export type OwnerQuestionAnswerVia = 'web' | 'cli' | 'signed-decision' | 'default';

/** The record schema version this reader writes; absent on disk reads as 1. */
export const OWNER_QUESTION_RECORD_VERSION = 2 as const;

/** Who may read a question's answer. Anything unknown reads as 'owner-only'. */
export const OWNER_QUESTION_AUDIENCES = ['owner-only', 'any'] as const;
export type OwnerQuestionAudience = (typeof OWNER_QUESTION_AUDIENCES)[number];

/** One selectable option with the consequence of choosing it. */
export interface OwnerQuestionOptionRecord {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
}

/** The asker's recommended option and the reason for recommending it. */
export interface OwnerQuestionRecommendationRecord {
  readonly optionId: string;
  readonly because: string;
}

/** What an unanswered question does at expiry: apply its option or escalate. */
export type OwnerQuestionDefaultAnswerAtExpiry = 'apply' | 'escalate';

/** The answer an unanswered question falls back to, and what happens at expiry. */
export interface OwnerQuestionDefaultAnswerRecord {
  readonly optionId: string;
  readonly atExpiry: OwnerQuestionDefaultAnswerAtExpiry;
}

/** One work item the question blocks until it is decided. */
export interface OwnerQuestionBlockRecord {
  readonly kind: 'plan' | 'pr' | 'lane' | 'work-order';
  readonly ref: string;
}

/** The recorded answer. It grants nothing by itself; authority stays where it is. */
export interface OwnerQuestionAnswerRecord {
  readonly shape: 'accept' | 'reject' | 'answer';
  readonly optionId: string | null;
  readonly text: string | null;
  readonly reason: string | null;
  readonly questionRevision: number;
  readonly answeredVia: OwnerQuestionAnswerVia;
  readonly answeredAt: string;
  readonly sessionId: string | null;
  /**
   * Who answered: 'owner', `agent:<id>`, `user:<account id>` on a web answer,
   * or `default-rule` on the default route. Optional in the TS interface until FVM2b tightens the writers.
   */
  readonly actor?: string;
}

/** The acknowledgement that the asker saw the answer. */
export interface OwnerQuestionAcknowledgementRecord {
  readonly by: string;
  readonly at: string;
}

/** Serializable snapshot of the OwnerQuestion aggregate. */
export interface OwnerQuestionRecord {
  readonly questionId: string;
  readonly revision: number;
  readonly askedBy: string;
  readonly title: string;
  readonly body: string;
  readonly options: readonly OwnerQuestionOptionRecord[];
  readonly recommendation: OwnerQuestionRecommendationRecord;
  readonly doorKind: OwnerQuestionDoorKind;
  readonly linkedRequestId: string | null;
  readonly blocks: readonly OwnerQuestionBlockRecord[];
  readonly state: OwnerQuestionState;
  readonly askedAt: string;
  readonly expiresAt: string | null;
  /**
   * The answer to use when nobody answers: its option and whether it is
   * applied or escalated at expiry. Absent on records written before it
   * existed, and absent stays absent when such a record is written back.
   */
  readonly defaultAnswer?: OwnerQuestionDefaultAnswerRecord;
  readonly answer: OwnerQuestionAnswerRecord | null;
  readonly acknowledgement: OwnerQuestionAcknowledgementRecord | null;
  /**
   * The record schema version the reader accepted (the stored value, not the
   * written one). Optional until FVM2b makes writers emit it.
   */
  readonly schemaVersion?: number;
  /** Who may read the answer; unknown or legacy reads as 'owner-only'. */
  readonly audience?: OwnerQuestionAudience;
  /** The caller's idempotency key (for the conductor, its step key); absent when the ask named none. Never changes once stored. */
  readonly idempotencyKey?: string;
}

/**
 * What a caller may hand to `OwnerQuestion.fromRecord`: `doorKind` may be
 * omitted and defaults to 'one-way'; `linkedRequestId`, `blocks`, `expiresAt`,
 * `answer` and `acknowledgement` may be omitted and default to empty;
 * `defaultAnswer` may be omitted and stays absent.
 */
export type OwnerQuestionRecordInput = Omit<
  OwnerQuestionRecord,
  'doorKind' | 'linkedRequestId' | 'blocks' | 'expiresAt' | 'answer' | 'acknowledgement'
> & {
  readonly doorKind?: OwnerQuestionDoorKind;
  readonly linkedRequestId?: string | null;
  readonly blocks?: readonly OwnerQuestionBlockRecord[];
  readonly expiresAt?: string | null;
  readonly answer?: OwnerQuestionAnswerRecord | null;
  readonly acknowledgement?: OwnerQuestionAcknowledgementRecord | null;
};
