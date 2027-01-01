/**
 * Pure answer-flow decisions for an open two-way owner question. No React or
 * DOM: the control renders the state this object exposes, and every send goes
 * through `answerQuestionViaProxy` behind one explicit confirmation.
 */
import {
  answerConfirmBody,
  answerQuestionViaProxy,
  canAnswerQuestion,
  type AnswerableQuestion,
  type OwnerQuestionAnswerAction,
  type QuestionAnswerOutcome,
} from "../../../lib/api/question-answers";
import type { QuestionOption } from "../map-question";

export const QUESTION_CHANGED_MESSAGE =
  "This question changed while the dialog was open. Nothing was sent.";

/** The copy of a question the flow keeps between `open` and `confirm`. */
export interface AnswerFlowQuestion {
  readonly questionId: string;
  readonly revision: number;
  readonly title: string;
  readonly doorKind: string;
  readonly state: string;
}

export interface AnswerFlowState {
  readonly open: boolean;
  readonly busy: boolean;
  readonly locked: boolean;
  readonly question: AnswerFlowQuestion | null;
  readonly action: OwnerQuestionAnswerAction | null;
  readonly message: string | null;
  readonly outcome: QuestionAnswerOutcome | null;
}

export type AnswerSender = (
  question: AnswerFlowQuestion,
  action: OwnerQuestionAnswerAction,
) => Promise<QuestionAnswerOutcome>;

export interface AnswerFlow {
  readonly state: AnswerFlowState;
  open(question: AnswerableQuestion, action: OwnerQuestionAnswerAction): boolean;
  cancel(): void;
  sync(question: AnswerableQuestion): void;
  confirm(question: AnswerableQuestion): Promise<QuestionAnswerOutcome | null>;
  /** Listen for the end of a send; returns the function that ends the subscription. */
  subscribe(listener: () => void): () => void;
}

export interface AnswerFlowOptions {
  readonly send?: AnswerSender;
}

/** Flows kept for the life of the page, by question id, while a send or a lock is live. */
const keptFlows = new Map<string, AnswerFlow>();

function forget(flow: AnswerFlow, questionId: string): void {
  if (keptFlows.get(questionId) === flow) {
    keptFlows.delete(questionId);
  }
}

/**
 * The kept flow of this question id, or a fresh one. No flow is kept until a
 * send starts, so rendering on the server keeps nothing.
 */
export function answerFlowFor(
  question: AnswerableQuestion,
  options?: AnswerFlowOptions,
): AnswerFlow {
  const copy = copyQuestion(question);
  if (copy === null) {
    return createAnswerFlow(options);
  }
  return keptFlows.get(copy.questionId) ?? createAnswerFlow(options);
}

/** For tests only: forget every kept flow between cases. */
export function clearKeptAnswerFlows(): void {
  keptFlows.clear();
}

export interface AnswerDialogCopy {
  readonly title: string;
  readonly confirmLabel: string;
  readonly does: string;
  readonly doesNot: string;
  readonly route: string;
  readonly recorded: readonly string[];
}

function copyQuestion(question: AnswerableQuestion): AnswerFlowQuestion | null {
  try {
    if (
      typeof question?.questionId !== "string" ||
      typeof question.revision !== "number" ||
      typeof question.title !== "string" ||
      typeof question.doorKind !== "string" ||
      typeof question.state !== "string"
    ) {
      return null;
    }
    return {
      questionId: question.questionId,
      revision: question.revision,
      title: question.title,
      doorKind: question.doorKind,
      state: question.state,
    };
  } catch {
    return null;
  }
}

/**
 * A copy of the caller's action. The flow keeps this copy, so a later change
 * to the caller's object cannot change what `confirm` sends. An action the
 * flow cannot copy has no copy to keep, so it is refused.
 */
function copyAction(
  action: OwnerQuestionAnswerAction | null | undefined,
): OwnerQuestionAnswerAction | null {
  try {
    if (action === null || action === undefined || typeof action !== "object") {
      return null;
    }
    if (action.shape === "accept") {
      return { shape: "accept" };
    }
    if (action.shape === "reject") {
      return {
        shape: "reject",
        ...(action.reason === undefined ? {} : { reason: action.reason }),
      };
    }
    if (action.shape === "answer") {
      return {
        shape: "answer",
        ...(action.optionId === undefined ? {} : { optionId: action.optionId }),
        ...(action.text === undefined ? {} : { text: action.text }),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function changed(a: AnswerFlowQuestion, b: AnswerFlowQuestion): boolean {
  return (
    a.questionId !== b.questionId ||
    a.revision !== b.revision ||
    a.doorKind !== b.doorKind ||
    a.state !== b.state
  );
}

/** The status text comes only from the typed outcome, never from client state. */
export function answerOutcomeText(outcome: QuestionAnswerOutcome): string {
  if (outcome.ok) {
    return outcome.outcome === "replayed"
      ? "This answer was already recorded; nothing was changed."
      : "Answer recorded.";
  }
  if (outcome.recorded === "no") {
    return `Not recorded (${outcome.code}): ${outcome.reason}`;
  }
  return `This may or may not have been recorded (${outcome.code}): ${outcome.reason}. Reload the page and check before you answer again.`;
}

function optionLine(
  what: string,
  optionId: string | null,
  options: readonly QuestionOption[],
): string {
  const found =
    optionId === null
      ? undefined
      : options.find((option) => option.id === optionId);
  return found === undefined
    ? `${what}: ${optionId ?? "none"}`
    : `${what}: ${optionId} — ${found.label}: ${found.consequence}`;
}

/** The confirmation copy for the kept question and action. */
export function answerDialogCopy(
  question: AnswerFlowQuestion,
  action: OwnerQuestionAnswerAction,
  options: readonly QuestionOption[],
  recommendation: { readonly optionId: string } | null,
): AnswerDialogCopy {
  const body = answerConfirmBody(question, action);
  let title = "Record this answer?";
  let confirmLabel = "Record answer";
  let recorded: readonly string[];
  if (action.shape === "accept") {
    title = "Accept the recommendation?";
    confirmLabel = "Accept recommendation";
    recorded = [optionLine("Recommended option", recommendation?.optionId ?? null, options)];
  } else if (action.shape === "reject") {
    title = "Reject this question?";
    confirmLabel = "Reject question";
    recorded = [action.reason ? `Reason: ${action.reason}` : "Reason: none given"];
  } else {
    recorded = [
      ...(action.optionId ? [optionLine("Chosen option", action.optionId, options)] : []),
      ...(action.text ? [`Text: ${action.text}`] : []),
    ];
  }
  return {
    title,
    confirmLabel,
    does: body.does,
    doesNot: body.doesNot,
    route: body.route,
    recorded,
  };
}

interface MutableFlowState {
  open: boolean;
  busy: boolean;
  question: AnswerFlowQuestion | null;
  action: OwnerQuestionAnswerAction | null;
  message: string | null;
  outcome: QuestionAnswerOutcome | null;
  lockedFor: { readonly questionId: string; readonly revision: number } | null;
}

export function createAnswerFlow(options?: AnswerFlowOptions): AnswerFlow {
  const send: AnswerSender = options?.send ?? answerQuestionViaProxy;
  const listeners = new Set<() => void>();
  const state: MutableFlowState = {
    open: false,
    busy: false,
    question: null,
    action: null,
    message: null,
    outcome: null,
    lockedFor: null,
  };

  function notify(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  /** An old card of a question whose flow is already kept cannot send again. */
  function takeOverKept(current: AnswerFlowQuestion): boolean {
    const other = keptFlows.get(current.questionId);
    if (other === undefined || other === flow) {
      return false;
    }
    state.open = false;
    state.action = null;
    state.lockedFor = {
      questionId: current.questionId,
      revision: current.revision,
    };
    state.outcome = other.state.outcome;
    state.message = other.state.message;
    return true;
  }

  function finishSend(
    copy: AnswerFlowQuestion,
    result: QuestionAnswerOutcome,
  ): void {
    state.outcome = result;
    state.message = answerOutcomeText(result);
    const current = state.question;
    if (
      current !== null &&
      (current.questionId !== copy.questionId || current.revision !== copy.revision)
    ) {
      // A newer revision arrived while the send was busy: the old send does not
      // lock the revision now shown.
      state.lockedFor = null;
      forget(flow, copy.questionId);
      return;
    }
    if (result.ok || result.recorded === "unknown") {
      state.lockedFor = { questionId: copy.questionId, revision: copy.revision };
    } else {
      forget(flow, copy.questionId);
    }
  }

  const flow: AnswerFlow = {
    get state(): AnswerFlowState {
      return {
        open: state.open,
        busy: state.busy,
        locked: state.lockedFor !== null,
        question: state.question,
        action: state.action,
        message: state.message,
        outcome: state.outcome,
      };
    },
    open(question, action): boolean {
      if (state.busy || state.lockedFor !== null || !canAnswerQuestion(question)) {
        return false;
      }
      const copy = copyQuestion(question);
      const kept = copyAction(action);
      if (copy === null || kept === null) {
        return false;
      }
      state.question = copy;
      state.action = kept;
      state.message = null;
      state.outcome = null;
      state.open = true;
      return true;
    },
    cancel(): void {
      if (state.busy) {
        return;
      }
      state.open = false;
      state.action = null;
    },
    sync(question): void {
      const next = copyQuestion(question);
      if (next === null) {
        return;
      }
      if (state.busy) {
        // Record the current question while the send is in flight, so its
        // completion can tell the sent revision from the one now shown.
        state.question = next;
        return;
      }
      const locked = state.lockedFor;
      if (
        locked !== null &&
        (locked.questionId !== next.questionId || locked.revision !== next.revision)
      ) {
        state.lockedFor = null;
        state.message = null;
        state.outcome = null;
        forget(flow, locked.questionId);
      }
      const previous = state.question;
      if (previous !== null && state.open && changed(previous, next)) {
        state.open = false;
        state.action = null;
        state.message = QUESTION_CHANGED_MESSAGE;
      }
      state.question = next;
    },
    async confirm(question): Promise<QuestionAnswerOutcome | null> {
      const current = copyQuestion(question);
      if (current !== null && takeOverKept(current)) {
        return null;
      }
      if (state.busy || state.lockedFor !== null || !state.open) {
        return null;
      }
      const copy = state.question;
      const action = state.action;
      if (copy === null || action === null) {
        return null;
      }
      if (current === null || changed(copy, current)) {
        state.open = false;
        state.action = null;
        state.message = QUESTION_CHANGED_MESSAGE;
        if (current !== null) {
          state.question = current;
        }
        return null;
      }
      // The in-flight mark and the kept flow are set before the first await: a
      // remount takes over this flow and a second confirm cannot send again.
      state.busy = true;
      keptFlows.set(copy.questionId, flow);
      let result: QuestionAnswerOutcome;
      try {
        result = await send(copy, action);
      } catch {
        result = {
          ok: false,
          code: "malformed",
          reason: "the answer request failed unexpectedly",
          recorded: "unknown",
        };
      } finally {
        state.busy = false;
        state.open = false;
        state.action = null;
      }
      finishSend(copy, result);
      notify();
      return result;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return flow;
}
