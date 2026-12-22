/**
 * QANSWER-1: the web client helper for answering an open two-way owner
 * question through the same-origin write proxy (`POST /v1/questions/:id/
 * answers`, message scope). The page does not import from the `app` folder,
 * so the question is described here with a small structural type.
 *
 * A one-way question is never answered from the web: it is answered only by a
 * signed owner decision. The helper never throws and never reports success
 * before the typed envelope arrives; when a failure leaves whether the answer
 * was recorded unknown, the outcome says so with `recorded: "unknown"`.
 */

import { postWriteOperation } from "../web-session";
import { isSafePathParam } from "../write-operations";
import {
  mapWriteFailure,
  thrownWriteFailure,
  writeMayHaveHappened,
  type ProxySender,
  type WriteActionFailure,
} from "./board-actions";

/** The part of a question this helper reads; everything else is ignored. */
export interface AnswerableQuestion {
  readonly questionId?: unknown;
  readonly revision?: unknown;
  readonly title?: unknown;
  readonly doorKind?: unknown;
  readonly state?: unknown;
}

/**
 * The answer the owner chose. An accept takes the question's recommended
 * option, a reject optionally carries a reason, and an answer carries an
 * option id, text, or both.
 */
export type OwnerQuestionAnswerAction =
  | { readonly shape: "accept" }
  | { readonly shape: "reject"; readonly reason?: string }
  | { readonly shape: "answer"; readonly optionId?: string; readonly text?: string };

export type QuestionAnswerOutcome =
  | {
      readonly ok: true;
      readonly outcome: "answered" | "replayed";
      readonly revision: number;
    }
  | (WriteActionFailure & { readonly recorded: "no" | "unknown" });

export interface OwnerQuestionAnswerConfirmBody {
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
}

const MAX_TEXT_BYTES = 4096;
const ANSWER_ROUTE = "live: POST /v1/questions/:id/answers (message scope, via web proxy)";

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refusedOutcome(reason: string): QuestionAnswerOutcome {
  return { ok: false, code: "refused", reason, recorded: "no" };
}

/**
 * Only an open two-way question with a safe id can be answered through the
 * proxy. Hostile getters count as not answerable instead of throwing.
 */
export function canAnswerQuestion(
  question: AnswerableQuestion | null | undefined,
): boolean {
  try {
    if (!isRecord(question)) {
      return false;
    }
    return (
      question.state === "open" &&
      question.doorKind === "two-way" &&
      isSafePathParam(question.questionId)
    );
  } catch {
    return false;
  }
}

/**
 * The confirmation body for the answer: what is recorded, that it grants
 * nothing, merges nothing and starts nothing, and that the route is live.
 */
export function answerConfirmBody(
  question: AnswerableQuestion | null | undefined,
  answer: OwnerQuestionAnswerAction | unknown,
): OwnerQuestionAnswerConfirmBody {
  const title = isRecord(question) && typeof question.title === "string" ? question.title : "owner question";
  const shape = isRecord(answer) ? answer.shape : null;
  let does: string;
  if (shape === "accept") {
    does = 'records that you accept "' + title + '" and take the recommended option';
  } else if (shape === "reject") {
    does = 'records that you reject "' + title + '"';
  } else if (shape === "answer") {
    does = 'records your answer to "' + title + '"';
  } else {
    does = 'records an answer to "' + title + '"';
  }
  return {
    does,
    doesNot: "does not grant anything, merge anything or start anything",
    route: ANSWER_ROUTE,
  };
}

/** A reason is refused when it is not a string or is over 4096 UTF-8 bytes. */
function isReasonableText(value: unknown): value is string {
  return typeof value === "string" && utf8ByteLength(value) <= MAX_TEXT_BYTES;
}

/**
 * Build the wire payload for one answer: the question revision, the shape,
 * and only the fields that shape allows. Returns null (a refusal) for an
 * unknown shape, an answer with neither an option nor text, or a reason or
 * text over 4096 UTF-8 bytes.
 */
function buildAnswerPayload(
  question: AnswerableQuestion,
  answer: unknown,
): Record<string, unknown> | null {
  if (!isRecord(answer)) {
    return null;
  }
  const payload: Record<string, unknown> = {
    questionRevision: question.revision,
    shape: answer.shape,
  };
  if (answer.shape === "accept") {
    return payload;
  }
  if (answer.shape === "reject") {
    if (answer.reason === undefined) {
      return payload;
    }
    return isReasonableText(answer.reason) ? { ...payload, reason: answer.reason } : null;
  }
  if (answer.shape === "answer") {
    const hasOption = answer.optionId !== undefined;
    const hasText = answer.text !== undefined;
    if (!hasOption && !hasText) {
      return null;
    }
    if (hasOption && (typeof answer.optionId !== "string" || answer.optionId.length === 0)) {
      return null;
    }
    if (hasText && !isReasonableText(answer.text)) {
      return null;
    }
    if (hasOption) {
      payload.optionId = answer.optionId;
    }
    if (hasText) {
      payload.text = answer.text;
    }
    return payload;
  }
  return null;
}

/**
 * Read the `OK` envelope into the typed success outcome. Anything else is
 * `malformed`, which leaves whether the answer was recorded unknown.
 */
function mapSuccessBody(body: unknown): QuestionAnswerOutcome {
  if (!isRecord(body) || typeof body.code !== "string" || body.code !== "OK") {
    return { ok: false, code: "malformed", reason: "the answer was not a recognised envelope", recorded: "unknown" };
  }
  const result = body.result;
  if (!isRecord(result)) {
    return { ok: false, code: "malformed", reason: "the answer carried no result", recorded: "unknown" };
  }
  const { outcome, replayed, question } = result;
  const revision = isRecord(question) ? question.revision : undefined;
  if (
    outcome !== "answered" ||
    typeof replayed !== "boolean" ||
    typeof revision !== "number" ||
    !Number.isInteger(revision)
  ) {
    return {
      ok: false,
      code: "malformed",
      reason: "the answer result was not a recognised answer record",
      recorded: "unknown",
    };
  }
  return { ok: true, outcome: replayed ? "replayed" : "answered", revision };
}

/**
 * Answer one open two-way owner question through the same-origin write proxy.
 * Never throws and never reports success before the typed envelope arrives.
 */
export async function answerQuestionViaProxy(
  question: AnswerableQuestion | null | undefined,
  answer: OwnerQuestionAnswerAction | unknown,
  options?: { readonly sendProxy?: ProxySender; readonly timeoutMs?: number },
): Promise<QuestionAnswerOutcome> {
  let questionId: string;
  let payload: Record<string, unknown>;
  try {
    if (!canAnswerQuestion(question)) {
      return refusedOutcome("only an open two-way question with a safe id can be answered");
    }
    if (
      !Number.isInteger(question?.revision) ||
      (question as { revision: number }).revision < 1
    ) {
      return refusedOutcome("the question revision must be a positive integer");
    }
    const built = buildAnswerPayload(question as AnswerableQuestion, answer);
    if (built === null) {
      return refusedOutcome("the answer shape and fields are not recognised");
    }
    questionId = (question as { questionId: string }).questionId;
    payload = built;
  } catch {
    return refusedOutcome("the answer could not be prepared");
  }

  const send: ProxySender = options?.sendProxy ?? postWriteOperation;
  let result: unknown;
  try {
    result = await send({
      operationId: "answerOwnerQuestion",
      params: { id: questionId },
      payload,
      timeoutMs: options?.timeoutMs,
    });
  } catch (error) {
    // The request may have reached the API: whether the answer was recorded
    // stays unknown, and it is never reported as success or as not recorded.
    return { ...thrownWriteFailure(error), recorded: "unknown" };
  }

  try {
    if (!isRecord(result)) {
      return { ok: false, code: "malformed", reason: "the proxy answer was not recognised", recorded: "unknown" };
    }
    if (result.ok !== true) {
      const failure = mapWriteFailure(result as Extract<ReturnType<ProxySender>, { ok: false }>);
      return { ...failure, recorded: writeMayHaveHappened(failure.code) ? "unknown" : "no" };
    }
    return mapSuccessBody(result.body);
  } catch {
    return { ok: false, code: "malformed", reason: "the proxy answer was not recognised", recorded: "unknown" };
  }
}
