"use client";

/**
 * Web answer controls for an open two-way owner question. Nothing is sent on
 * click: each button opens one `AlertBox` whose confirmation runs the answer
 * flow through the same-origin write proxy. The refreshed read, never client
 * state, shows the recorded answer.
 */
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertBox, Button, Select } from "@fleet/ui";
import { canAnswerQuestion } from "../../../lib/api/question-answers";
import type { QuestionView } from "../map-question";
import {
  answerDialogCopy,
  answerFlowFor,
  type AnswerFlowState,
} from "./question-answer-flow";
import styles from "../questions.module.css";

// 1365 * 3 UTF-8 bytes = 4095, always within the helper's 4096-byte limit.
const MAX_FIELD_LENGTH = 1365;

export function QuestionAnswerControls({ question }: { question: QuestionView }) {
  const router = useRouter();
  const [heldFlow, setHeldFlow] = useState(() => answerFlowFor(question));
  const [heldForId, setHeldForId] = useState(() => question.questionId);
  const flow =
    heldForId === question.questionId ? heldFlow : answerFlowFor(question);
  if (heldForId !== question.questionId) {
    setHeldFlow(flow);
    setHeldForId(question.questionId);
  }
  const [state, setState] = useState<AnswerFlowState>(() => flow.state);
  const [optionId, setOptionId] = useState("");
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");

  useEffect(() => {
    flow.sync(question);
    setState(flow.state);
  }, [flow, question]);

  useEffect(() => flow.subscribe(() => setState(flow.state)), [flow]);

  useEffect(() => {
    setOptionId("");
    setText("");
    setReason("");
  }, [question.questionId, question.revision]);

  if (!canAnswerQuestion(question)) {
    return null;
  }

  const blocked = state.busy || state.locked;
  const recommendationMissing = !question.options.some(
    (option) => option.id === question.recommendation.optionId,
  );
  const answerBlank = optionId.trim().length === 0 && text.trim().length === 0;
  let status: string | null = state.message;
  if (recommendationMissing) {
    const missing = "The recommended option is not in the list.";
    status = status === null ? missing : `${status} ${missing}`;
  }
  const copy =
    state.open && state.question !== null && state.action !== null
      ? answerDialogCopy(
          state.question,
          state.action,
          question.options,
          question.recommendation,
        )
      : null;
  const textId = `question-answer-text-${question.questionId}`;
  const reasonId = `question-answer-reason-${question.questionId}`;

  function openDialog(action: Parameters<typeof flow.open>[1]): void {
    if (action.shape === "accept" && recommendationMissing) {
      return;
    }
    flow.open(question, action);
    setState(flow.state);
  }

  function cancelDialog(): void {
    flow.cancel();
    setState(flow.state);
  }

  async function onConfirm(): Promise<void> {
    const pending = flow.confirm(question);
    setState(flow.state);
    const result = await pending;
    setState(flow.state);
    if (result !== null) {
      void router.refresh();
    }
  }

  return (
    <div>
      <p>Answer on the web (after confirmation):</p>
      <p>
        <Button
          variant="outline"
          size="sm"
          disabled={blocked || recommendationMissing}
          onClick={() => openDialog({ shape: "accept" })}
        >
          Accept recommendation
        </Button>
      </p>
      <p>
        <Select
          label="Answer option"
          value={optionId}
          disabled={blocked}
          onChange={(event) => setOptionId(event.target.value)}
        >
          <option value="">No option selected</option>
          {question.options.map((option) => (
            <option key={option.id} value={option.id}>
              {`${option.id} — ${option.label}: ${option.consequence}`}
            </option>
          ))}
        </Select>
      </p>
      <p>
        <label className={styles.muted} htmlFor={textId}>
          Answer text
        </label>{" "}
        <input
          id={textId}
          type="text"
          maxLength={MAX_FIELD_LENGTH}
          value={text}
          disabled={blocked}
          onChange={(event) => setText(event.target.value)}
        />{" "}
        <Button
          variant="outline"
          size="sm"
          disabled={blocked || answerBlank}
          onClick={() =>
            openDialog({
              shape: "answer",
              ...(optionId.trim().length > 0 ? { optionId } : {}),
              ...(text.trim().length > 0 ? { text } : {}),
            })
          }
        >
          Record answer
        </Button>
      </p>
      <p>
        <label className={styles.muted} htmlFor={reasonId}>
          Reject reason
        </label>{" "}
        <input
          id={reasonId}
          type="text"
          maxLength={MAX_FIELD_LENGTH}
          value={reason}
          disabled={blocked}
          onChange={(event) => setReason(event.target.value)}
        />{" "}
        <Button
          variant="outline"
          size="sm"
          disabled={blocked}
          onClick={() =>
            openDialog({
              shape: "reject",
              ...(reason.trim().length > 0 ? { reason } : {}),
            })
          }
        >
          Reject question
        </Button>
      </p>
      {copy !== null && state.question !== null ? (
        <AlertBox
          open={state.open}
          tone="neutral"
          title={copy.title}
          confirmLabel={copy.confirmLabel}
          busy={state.busy}
          confirmDisabled={state.busy}
          onConfirm={() => void onConfirm()}
          onCancel={() => cancelDialog()}
        >
          <p>{copy.does}</p>
          <p>{copy.doesNot}</p>
          <p>{copy.route}</p>
          <p>{`question ${state.question.questionId} · revision ${state.question.revision}`}</p>
          {copy.recorded.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </AlertBox>
      ) : null}
      {status === null ? null : <p role="status">{status}</p>}
    </div>
  );
}
