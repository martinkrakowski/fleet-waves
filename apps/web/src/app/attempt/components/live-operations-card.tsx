"use client";

import { useState } from "react";
import Link from "next/link";
import {
  AlertBox,
  Banner,
  Button,
  Card,
  CardBody,
  CardHeader,
  TextInput,
} from "@fleet/ui";
import type { CliHint } from "../live-view";
import type { AttemptPageData } from "../live";
import type { AttemptDetail } from "../map-inspect";
import {
  ATTEMPT_ACTION_OPS,
  ACTION_SPECS,
  actionDisabledReason,
  buildActionRequest,
  parseActionResponse,
  requestAttemptAcceptance,
  writeAnswerPayload,
  UNKNOWN_OUTCOME_FOLLOW_UP,
  type AttemptWriteOp,
} from "../attempt-actions";
import { attemptWrites, useAttemptWrite, type AttemptBanner } from "../attempt-write-state";
import {
  acceptanceConfirmCopy,
  acceptanceEligibility,
  buildAcceptanceRequest,
} from "../acceptance-view";
import {
  postWriteOperation,
  type PostWriteOperationResult,
} from "../../../lib/web-session";
import styles from "../attempt.module.css";

/**
 * The write sender, injectable for tests. The default sends through
 * `postWriteOperation`, which posts to the same-origin `/api/write` route
 * backed by `lib/write-proxy.ts` — the browser never calls `/v1` directly.
 */
export type AttemptWriteExecutor = (input: {
  operationId: AttemptWriteOp;
  params: Readonly<Record<string, string>>;
  payload: unknown;
}) => Promise<PostWriteOperationResult>;

const defaultExecuteWrite: AttemptWriteExecutor = (input) =>
  postWriteOperation(input);

export function LiveOperationsCard({
  data,
  attempt,
  hints,
  isOffline,
  onCopied,
  executeWrite = defaultExecuteWrite,
}: {
  data: AttemptPageData;
  /** The live attempt when `data.view === "found"`, else null. */
  attempt: AttemptDetail | null;
  hints: readonly CliHint[];
  isOffline: boolean;
  onCopied: (message: string) => void;
  executeWrite?: AttemptWriteExecutor;
}) {
  const [pendingOp, setPendingOp] = useState<AttemptWriteOp | null>(null);
  const { running, banner } = useAttemptWrite(data.attemptId);
  const inFlightOp = running === "acceptance" ? null : running;
  const acceptancePending = running === "acceptance";
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [reviewerModel, setReviewerModel] = useState("");
  const eligibility = acceptanceEligibility(data);
  const acceptanceRequest =
    eligibility.eligible && attempt !== null
      ? buildAcceptanceRequest(
          attempt.id,
          eligibility.candidateHeadSha,
          reviewerModel,
        )
      : null;
  const confirmCopy =
    eligibility.eligible && attempt !== null
      ? acceptanceConfirmCopy(
          attempt.id,
          eligibility.candidateHeadSha,
          reviewerModel,
        )
      : null;

  async function copy(hint: CliHint): Promise<void> {
    try {
      await navigator.clipboard.writeText(hint.command);
      onCopied(`Copied: ${hint.command}`);
    } catch {
      onCopied("Copy failed; select the command text instead");
    }
  }

  const setBanner = (next: AttemptBanner): void =>
    attemptWrites.setBanner(data.attemptId, next);

  /** `reload`: completed and unknown outcomes may have changed the record. */
  function finish(outcome: string, bannerState: AttemptBanner, reload: boolean): void {
    setBanner(bannerState);
    attemptWrites.finish(data.attemptId, outcome, reload);
  }

  async function confirmAction(op: AttemptWriteOp): Promise<void> {
    if (attempt === null) {
      setPendingOp(null);
      return;
    }
    const send = () => sendAction(op, attempt);
    if (await attemptWrites.run(data.attemptId, op, ACTION_SPECS[op].label, send)) {
      setPendingOp(null);
    }
  }

  async function sendAction(op: AttemptWriteOp, attempt: AttemptDetail): Promise<void> {
    const spec = ACTION_SPECS[op];
    const request = buildActionRequest(op, attempt);
    if (!request.ok) {
      finish(
        `${spec.label} refused: ${request.reason}`,
        {
          tone: "warn",
          title: `${spec.label} refused`,
          detail: request.reason,
        },
        false,
      );
      return;
    }
    const result = await executeWrite({
      operationId: op,
      params: { attemptId: attempt.id },
      payload: request.body,
    });
    const outcome = parseActionResponse(op, result.status, writeAnswerPayload(result));
    switch (outcome.status) {
      case "completed":
        finish(
          `${outcome.summary} ${outcome.outcome}`,
          {
            tone: "ok",
            title: outcome.summary,
            detail: outcome.outcome,
          },
          true,
        );
        return;
      case "refused":
        finish(
          `${spec.label} refused: ${outcome.reason}`,
          {
            tone: "warn",
            title: `${spec.label} refused`,
            detail: outcome.reason,
            runId: outcome.runId,
          },
          false,
        );
        return;
      case "unknown":
        finish(
          `${spec.label} outcome unknown: ${outcome.reason}`,
          {
            tone: "warn",
            title: `${spec.label} outcome unknown`,
            detail: outcome.reason,
            followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
          },
          true,
        );
        return;
      default:
        finish(
          `${spec.label} failed: ${outcome.reason}`,
          {
            tone: "danger",
            title: `${spec.label} failed`,
            detail: outcome.reason,
          },
          false,
        );
    }
  }

  async function confirmAcceptance(): Promise<void> {
    if (
      attempt === null ||
      !eligibility.eligible ||
      acceptanceRequest === null ||
      !acceptanceRequest.ok
    ) {
      setAcceptanceOpen(false);
      return;
    }
    const head = eligibility.candidateHeadSha;
    const send = () => sendAcceptance(attempt, head);
    if (await attemptWrites.run(data.attemptId, "acceptance", "Request acceptance", send)) {
      setAcceptanceOpen(false);
    }
  }

  async function sendAcceptance(attempt: AttemptDetail, candidateHeadSha: string): Promise<void> {
    const result = await requestAttemptAcceptance({
      attemptId: attempt.id,
      candidateHeadSha,
      reviewerModel: reviewerModel,
    });
    let announcement = "Request acceptance did not complete";
    if (result.ok && result.outcome === "accepted") {
      announcement = `Acceptance requested for attempt ${attempt.id}`;
      setBanner({
        tone: "ok",
        title: "Acceptance requested.",
        detail: `Receipt ${result.receiptId} at head ${result.candidateHeadSha}.`,
      });
    } else if (result.ok && result.outcome === "rejected") {
      setBanner({
        tone: "warn",
        title: "Acceptance rejected.",
        detail: result.reason,
      });
    } else if (!result.ok && (result.kind === "timeout" || result.kind === "unknown")) {
      setBanner({
        tone: "warn",
        title: "Acceptance outcome unknown.",
        detail: result.reason,
        followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
      });
      announcement = `Request acceptance outcome unknown for attempt ${attempt.id}`;
    } else if (!result.ok && result.kind === "malformed-response") {
      // An acceptance was recorded, for another head than the one confirmed.
      setBanner({
        tone: "warn",
        title: "Acceptance answer named a different head.",
        detail: result.reason,
        followUp: UNKNOWN_OUTCOME_FOLLOW_UP,
      });
      announcement = `Request acceptance answered for a different head for attempt ${attempt.id}`;
    } else {
      setBanner({
        tone: "danger",
        title: "Request acceptance failed.",
        detail: result.reason,
      });
    }
    // The write has settled; the next read is the truth, never an optimistic one.
    attemptWrites.finish(data.attemptId, announcement, true);
  }

  return (
    <Card>
      <CardHeader
        title="Operations"
        subtitle="live · writes go through the same-origin web proxy"
      />
      <CardBody>
        <p>
          Each action opens a confirmation first; nothing is written on click
          alone. Whether an operation is allowed is decided by the API, not by
          this page.
        </p>
        {ATTEMPT_ACTION_OPS.map((op) => {
          const spec = ACTION_SPECS[op];
          const disabledReason = actionDisabledReason(op, data, isOffline);
          const disabled = disabledReason !== null || running !== null;
          return (
            <div key={op} className={styles.actionRow}>
              <Button
                variant="outline"
                tone={spec.tone}
                disabled={disabled}
                aria-disabled={disabled ? "true" : undefined}
                onClick={() => setPendingOp(op)}
              >
                {spec.label}
              </Button>
              {disabledReason !== null ? (
                <p className={styles.cliDisabled}>{disabledReason}</p>
              ) : null}
              <AlertBox
                open={pendingOp === op}
                tone={spec.tone === "danger" ? "danger" : "neutral"}
                title={`${spec.label} attempt ${data.attemptId}?`}
                confirmLabel={spec.label}
                confirmDisabled={inFlightOp !== null}
                busy={inFlightOp === op}
                onConfirm={() => void confirmAction(op)}
                onCancel={() => setPendingOp(null)}
              >
                <p>{spec.does}</p>
                <p>{spec.doesNot}</p>
                <p>{spec.routeNote}</p>
              </AlertBox>
            </div>
          );
        })}
        <div className={styles.actionRow}>
          <Button
            variant="outline"
            tone="neutral"
            disabled={!eligibility.eligible || running !== null}
            aria-disabled={!eligibility.eligible ? "true" : undefined}
            onClick={() => setAcceptanceOpen(true)}
          >
            Request acceptance
          </Button>
          {!eligibility.eligible ? (
            <p className={styles.cliDisabled}>{eligibility.reason}</p>
          ) : null}
          {eligibility.eligible ? (
            <>
              <TextInput
                label="Reviewer model"
                value={reviewerModel}
                onChange={(event) => setReviewerModel(event.target.value)}
                disabled={acceptancePending}
                placeholder="the reviewer's model, never a default"
              />
              {eligibility.reviewerSeat !== null ? (
                <p className={styles.cliDisabled}>
                  Recorded reviewer seat: {eligibility.reviewerSeat} (a seat
                  role, not a model).
                </p>
              ) : null}
              <AlertBox
                open={acceptanceOpen}
                tone="accent"
                title={`Request acceptance for attempt ${data.attemptId}?`}
                confirmLabel="Request acceptance"
                cancelLabel="Cancel"
                confirmDisabled={
                  acceptancePending ||
                  acceptanceRequest === null ||
                  !acceptanceRequest.ok
                }
                busy={acceptancePending}
                onConfirm={() => void confirmAcceptance()}
                onCancel={() => setAcceptanceOpen(false)}
              >
                {acceptanceRequest !== null && acceptanceRequest.ok ? (
                  <>
                    <p>{confirmCopy?.does}</p>
                    <p>{confirmCopy?.doesNot}</p>
                    <p>{confirmCopy?.route}</p>
                  </>
                ) : (
                  <p>Reviewer model is required.</p>
                )}
              </AlertBox>
            </>
          ) : null}
        </div>
        {running !== null ? (
          <p>
            {running === "acceptance" ? "Request acceptance" : ACTION_SPECS[running].label} is
            running for this attempt. Actions wait until it answers.
          </p>
        ) : null}
        {banner !== null ? (
          <Banner tone={banner.tone} title={banner.title} className={styles.actionBanner}>
            <p>{banner.detail}</p>
            {banner.followUp !== undefined ? <p>{banner.followUp}</p> : null}
            {banner.runId !== undefined ? (
              <p>
                Run <code>{banner.runId}</code> owns this attempt.{" "}
                <Link href="/conductor">Open the run in Conductor</Link>.
              </p>
            ) : null}
          </Banner>
        ) : null}
        <div className={styles.notOfferedWrap}>
          <p className={styles.cliCommand}>
            Copy a command to run the same action with the fleet-v2 CLI (add{" "}
            <code>--state-dir &lt;path&gt;</code> when your installation uses
            one).
          </p>
        </div>
        {hints.map((hint) => (
          <div key={hint.op} className={styles.cliHint}>
            <b>{hint.label}</b>
            <p>{hint.does}</p>
            <p>{hint.doesNot}</p>
            {hint.disabledReason !== null ? (
              <div className={styles.cliCommand} aria-disabled="true">
                <code>{hint.command}</code>
              </div>
            ) : (
              <div className={styles.cliCommand}>
                <code>{hint.command}</code>
              </div>
            )}
            {hint.disabledReason !== null ? (
              <p className={styles.cliDisabled}>{hint.disabledReason}</p>
            ) : null}
            <Button
              variant="outline"
              disabled={hint.disabledReason !== null}
              aria-label={`Copy command: ${hint.command}`}
              onClick={() => void copy(hint)}
            >
              Copy
            </Button>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}
