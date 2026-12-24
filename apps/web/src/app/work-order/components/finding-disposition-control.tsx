"use client";

/**
 * The per-finding disposition control (W8b): a compact form that records a
 * finding disposition through the same-origin write proxy, behind an explicit
 * `AlertBox` confirmation. Nothing writes on click alone, form values survive
 * a refusal, and no state changes optimistically: the typed outcome envelope
 * decides what the banner reports. An ambiguous outcome (a timeout or a lost
 * response after the request was sent) is reported as unknown, never as
 * "not recorded", and locks the control: a fresh attempt could mint a new id
 * and append a duplicate disposition to the recorded history. The lock and
 * its attempt id are persisted per finding in `sessionStorage` and restored
 * on mount, so a reload or a remount cannot reset them.
 */

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertBox, Banner, Button, Select } from "@fleet/ui";
import { postWriteOperation, readStoredWebSessionId } from "../../../lib/web-session";
import type { PostWriteOperationResult } from "../../../lib/web-session";
import {
  DISPOSITION_STATES,
  buildDispositionRequest,
  canPersistDispositionLock,
  canDisposeOnAssessment,
  clearDispositionLock,
  confirmCopy,
  mintDispositionId,
  parseDispositionResponse,
  readDispositionLock,
  writeDispositionLock,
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
  /**
   * The one disposition id for the confirmed attempt. It is minted when the
   * confirmation opens and reused by the submission itself, so a retried
   * build never mints a second identity for the same intent.
   */
  const [attemptId, setAttemptId] = useState<string | null>(null);
  /**
   * Set when a submission ends with an unknown outcome (a timeout or a lost
   * response): the API may already have committed, and resubmitting would
   * append a second disposition to the history. The control locks itself.
   */
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  /**
   * The unknown-outcome lock survives the component instance (fix round 2):
   * it is persisted per finding in `sessionStorage`, and restored on mount, so
   * a reload or a remount cannot reset it and mint a fresh attempt id for an
   * intent that may already be recorded. It is scoped to the assessment, so a
   * new assessment never inherits a stale lock.
   */
  useEffect(() => {
    const persisted = readDispositionLock(findingId, window.sessionStorage);
    if (
      persisted !== null &&
      persisted.assessmentId === assessmentId
    ) {
      setAttemptId(persisted.attemptId);
      setOutcomeUnknown(true);
    }
    // The lock is per finding/assessment pair, both fixed for an instance of
    // this control, so restoring on mount only is intended.
  }, []);

  const disposal = canDisposeOnAssessment(assessmentState);

  function buildRequest(id: string) {
    return buildDispositionRequest({
      assessmentId,
      findingId,
      candidateHeadSha,
      state,
      reason,
      evidenceRef,
      recordedAtIso: new Date().toISOString(),
      id,
    });
  }

  function openConfirmation(): void {
    // Validate before anything opens: an invalid form never reaches the
    // AlertBox and never sends a request.
    if (!canPersistDispositionLock(window.sessionStorage)) {
      setRefusal(
        "This browser tab cannot keep a record of an unfinished submission, so the disposition cannot be sent safely from here. Enable session storage for this tab and try again.",
      );
      return;
    }
    const id = attemptId ?? mintDispositionId();
    const request = buildRequest(id);
    if (!request.ok) {
      setRefusal(request.reason);
      return;
    }
    setRefusal(null);
    setAttemptId(id);
    setOpen(true);
  }

  async function onConfirm(): Promise<void> {
    const id = attemptId ?? mintDispositionId();
    setAttemptId(id);
    const request = buildRequest(id);
    if (!request.ok) {
      setRefusal(request.reason);
      setOpen(false);
      return;
    }
    if (readStoredWebSessionId() === null) {
      // Nothing is sent without a session, so this is a definite refusal.
      setOpen(false);
      setOutcome({
        tone: "danger",
        title: "The disposition was not recorded",
        detail:
          "No web session is stored in this tab, so no request was sent. Sign in again and retry.",
      });
      return;
    }
    // Persist the pending attempt BEFORE sending: a reload or close while the
    // request is in flight must still find the lock. A definite outcome
    // clears it; if it cannot be stored, nothing is sent.
    if (
      !writeDispositionLock(
        findingId,
        { attemptId: id, assessmentId },
        window.sessionStorage,
      )
    ) {
      setOpen(false);
      setRefusal(
        "This browser tab could not record the pending submission, so nothing was sent.",
      );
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
          ? // The transport failed without an HTTP answer: a timeout or a
            // lost response. The API may or may not have committed, so this
            // is an unknown outcome, never a definite failure.
            { kind: "unknown", reason: result.error }
          : parseDispositionResponse(
              result.status,
              result.ok ? result.body : (result.body ?? { error: result.error }),
            );
    } catch (error) {
      // A thrown transport failure is the same ambiguity as a lost response:
      // the request may have been sent, so the outcome is unknown.
      parsed = {
        kind: "unknown",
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
    } else if (parsed.kind === "unknown") {
      // An ambiguous result is never labelled "not recorded": the write may
      // already be in the history. Lock the control and persist the lock with
      // its attempt id, so a reload or a remount cannot mint a new id and
      // append a duplicate disposition.
      setOutcomeUnknown(true);
      setOutcome({
        tone: "danger",
        title: "The disposition outcome is unknown",
        detail: `${parsed.reason} The connection failed after the request was sent, so the disposition may or may not have been recorded. This control is locked for this finding: submitting again could record the disposition twice. Check the refreshed timeline, which shows the recorded truth.`,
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
    if (parsed.kind === "recorded" || parsed.kind === "unknown") {
      // The record may have changed server-side; re-read it, never patch it.
      void router.refresh();
    }
    if (parsed.kind !== "unknown") {
      // A definite outcome closes this attempt: the next one mints a fresh
      // id, and any persisted unknown-outcome lock is no longer needed.
      setAttemptId(null);
      clearDispositionLock(findingId, window.sessionStorage);
    }
  }

  const copy = confirmCopy({ findingId, candidateHeadSha, assessmentId, state });

  return (
    <div className={styles.dispositionControl}>
      <p className={styles.dispositionTitle}>Record a disposition</p>
      {disposal.allowed ? (
        outcomeUnknown ? (
          <p className={styles.dispositionRefusal} role="alert">
            A previous submission for this finding ended with an unknown
            outcome; it may already be recorded. Submitting again could record
            the disposition twice, so this control is locked — check the
            refreshed timeline for the recorded truth.
          </p>
        ) : (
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
              busy={submitting}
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
        )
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
