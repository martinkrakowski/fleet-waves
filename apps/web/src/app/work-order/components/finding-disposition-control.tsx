"use client";

/**
 * The per-finding disposition control (W8b): a compact form that records a
 * finding disposition through the same-origin write proxy, behind an explicit
 * `AlertBox` confirmation. Nothing writes on click alone, form values survive
 * a refusal, and no state changes optimistically: the typed outcome envelope
 * decides what the banner reports.
 */

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertBox, Banner, Button, Select } from "@fleet/ui";
import { postWriteOperation } from "../../../lib/web-session";
import type { PostWriteOperationResult } from "../../../lib/web-session";
import {
  DISPOSITION_STATES,
  buildDispositionRequest,
  canDisposeOnAssessment,
  confirmCopy,
  mintDispositionId,
  parseDispositionResponse,
  type DispositionResponseParse,
  type DispositionStateChoice,
} from "../disposition-view";
import type { AssessmentState } from "../map-evidence";
import styles from "../work-order.module.css";

interface OutcomeBannerState {
  readonly tone: "ok" | "danger";
  readonly title: string;
  readonly detail: string;
}

export function FindingDispositionControl({
  assessmentId,
  candidateHeadSha,
  assessmentState,
  findingId,
}: {
  assessmentId: string;
  candidateHeadSha: string;
  assessmentState: AssessmentState;
  findingId: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<DispositionStateChoice>("fixed");
  const [reason, setReason] = useState("");
  const [evidenceRef, setEvidenceRef] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeBannerState | null>(null);

  const disposal = canDisposeOnAssessment(assessmentState);

  function buildRequest() {
    return buildDispositionRequest({
      assessmentId,
      findingId,
      candidateHeadSha,
      state,
      reason,
      evidenceRef,
      recordedAtIso: new Date().toISOString(),
      id: mintDispositionId(),
    });
  }

  function openConfirmation(): void {
    // Validate before anything opens: an invalid form never reaches the
    // AlertBox and never sends a request.
    const request = buildRequest();
    if (!request.ok) {
      setRefusal(request.reason);
      return;
    }
    setRefusal(null);
    setOpen(true);
  }

  async function onConfirm(): Promise<void> {
    const request = buildRequest();
    if (!request.ok) {
      setRefusal(request.reason);
      setOpen(false);
      return;
    }
    setSubmitting(true);
    let parsed: DispositionResponseParse;
    let result: PostWriteOperationResult;
    try {
      result = await postWriteOperation({
        operationId: "recordFindingDisposition",
        params: { id: findingId },
        payload: request.body,
      });
      parsed =
        !result.ok && result.status === null
          ? { kind: "error", reason: result.error }
          : parseDispositionResponse(
              result.status,
              result.ok ? result.body : (result.body ?? { error: result.error }),
            );
    } catch (error) {
      parsed = {
        kind: "error",
        reason:
          error instanceof Error && error.message.length > 0
            ? error.message
            : "The disposition write failed unexpectedly.",
      };
    } finally {
      setSubmitting(false);
      setOpen(false);
    }
    if (parsed.kind === "recorded") {
      setOutcome({
        tone: "ok",
        title: "Disposition recorded",
        detail: `Assessment ${parsed.assessmentId} is now ${parsed.state} at revision ${parsed.revision}.`,
      });
    } else {
      setOutcome({
        tone: "danger",
        title:
          parsed.kind === "rejected"
            ? "The disposition was refused"
            : "The disposition was not recorded",
        detail: parsed.reason,
      });
    }
    if (parsed.kind === "recorded") {
      // The record may have changed server-side; re-read it, never patch it.
      void router.refresh();
    }
  }

  const copy = confirmCopy({ findingId, candidateHeadSha, assessmentId, state });

  return (
    <div className={styles.dispositionControl}>
      <p className={styles.dispositionTitle}>Record a disposition</p>
      {disposal.allowed ? (
        <>
          <div className={styles.dispositionForm}>
            <Select
              id={`disposition-state-${findingId}`}
              label="Disposition state"
              value={state}
              onChange={(event) =>
                setState(event.target.value as DispositionStateChoice)
              }
            >
              {DISPOSITION_STATES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </Select>
            <label
              className={styles.dispositionLabel}
              htmlFor={`disposition-reason-${findingId}`}
            >
              Reason
            </label>
            <textarea
              id={`disposition-reason-${findingId}`}
              className={styles.dispositionInput}
              rows={2}
              maxLength={2000}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <label
              className={styles.dispositionLabel}
              htmlFor={`disposition-evidence-${findingId}`}
            >
              Evidence reference
            </label>
            <input
              id={`disposition-evidence-${findingId}`}
              className={styles.dispositionInput}
              type="text"
              maxLength={512}
              value={evidenceRef}
              onChange={(event) => setEvidenceRef(event.target.value)}
            />
          </div>
          {refusal !== null ? (
            <p className={styles.dispositionRefusal} role="alert">
              {refusal}
            </p>
          ) : null}
          <div className={styles.dispositionRow}>
            <Button variant="outline" onClick={openConfirmation}>
              Record disposition…
            </Button>
          </div>
          <AlertBox
            open={open}
            tone="neutral"
            title={copy.title}
            confirmLabel="Record disposition"
            confirmDisabled={submitting}
            onConfirm={() => void onConfirm()}
            onCancel={() => {
              if (!submitting) {
                setOpen(false);
              }
            }}
          >
            <p>{copy.does}</p>
            <p>{copy.doesNot}</p>
            <p>{copy.routeNote}</p>
          </AlertBox>
        </>
      ) : (
        <div className={styles.dispositionRow}>
          <Button variant="outline" disabled aria-disabled="true">
            Record disposition…
          </Button>
          <p className={styles.dispositionRefusal}>{disposal.reason}</p>
        </div>
      )}
      {outcome !== null ? (
        <Banner
          tone={outcome.tone}
          title={outcome.title}
          className={styles.dispositionBanner}
        >
          <p>{outcome.detail}</p>
        </Banner>
      ) : null}
    </div>
  );
}
